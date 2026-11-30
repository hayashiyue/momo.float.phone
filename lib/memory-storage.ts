// lib/memory-storage.ts
// IndexedDB persistence for long-term memory entries + short-term events + localStorage config.

import type { MemoryEntry, MemoryConfig } from "./memory-types";
import { DEFAULT_MEMORY_CONFIG } from "./memory-types";
import { kvGet, kvSet, registerKvMigration, registerDynamicPrefix } from "./kv-db";
import { openIndexedDbAtLeast } from "./idb-open";
import { deletedSourceMemoryIds, rememberDeletedDerivedMemories } from "./memory-source-deletions";

// ── Long-term memory DB (unchanged from v1) ──

const DB_NAME = "ai_phone_memory_db_v1";
const DB_VERSION = 3;
const STORE_NAME = "memories";

const CONFIG_KEY = "ai_phone_memory_config_v1";

function hasBrowserApi(): boolean {
    return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function ensureMemoryIndexes(store: IDBObjectStore): void {
    if (!store.indexNames.contains("by_character")) {
        store.createIndex("by_character", "characterId", { unique: false });
    }
    if (!store.indexNames.contains("by_character_type")) {
        store.createIndex("by_character_type", ["characterId", "type"], { unique: false });
    }
    if (!store.indexNames.contains("by_character_created")) {
        store.createIndex("by_character_created", ["characterId", "createdAt"], { unique: false });
    }
}

// 单例连接：原实现每次 load/save 都 openDb() + db.close()，在 iOS 跨进程 IndexedDB 上
// 每次都要付一次完整握手开销，而生成开始时记忆检索会被读两遍。
let _memoryDbPromise: Promise<IDBDatabase | null> | null = null;

async function openDb(): Promise<IDBDatabase | null> {
    if (!hasBrowserApi()) return null;
    if (_memoryDbPromise) return _memoryDbPromise;
    // Open at >= DB_VERSION: a backup restore may have bumped the stored version
    // higher, and opening at a fixed lower version would throw a VersionError.
    _memoryDbPromise = openIndexedDbAtLeast(DB_NAME, DB_VERSION, (db, _oldVersion, tx) => {
        let store: IDBObjectStore;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
            store = db.createObjectStore(STORE_NAME, { keyPath: "id" });
        } else {
            store = tx!.objectStore(STORE_NAME);
        }
        ensureMemoryIndexes(store);
    }).then(db => {
        // WebKit 会静默关闭空闲连接：版本变更或连接失效时把单例置空，下次重新打开。
        db.addEventListener("versionchange", () => {
            try { db.close(); } catch { /* ignore */ }
            _memoryDbPromise = null;
        });
        db.addEventListener("close", () => { _memoryDbPromise = null; });
        return db;
    }).catch(() => {
        _memoryDbPromise = null;
        return null;
    });
    return _memoryDbPromise;
}

// 每个角色的记忆缓存：第一次读完常驻内存，之后的生成不再跨进程反序列化 8200 条。
// 失效策略只有一种——写/删时按 characterId 整份失效（简单可靠，绝不做原地维护升序）。
const _memoryCacheByCharacter = new Map<string, MemoryEntry[]>();

function invalidateMemoryCache(characterId: string | undefined): void {
    if (characterId) _memoryCacheByCharacter.delete(characterId);
    else _memoryCacheByCharacter.clear();
}

function runRequest<T>(req: IDBRequest<T>): Promise<T> {
    return new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

// ── Long-term Entry CRUD ──

export class DeletedMemorySourceError extends Error {
    constructor() { super("记忆来源已删除，已取消保存旧摘要。"); this.name = "DeletedMemorySourceError"; }
}

export async function saveMemoryEntry(entry: MemoryEntry): Promise<void> {
    const db = await openDb();
    if (!db) return;
    if (deletedSourceMemoryIds(entry.characterId, [entry]).has(entry.id)) throw new DeletedMemorySourceError();
    let tx: IDBTransaction;
    try {
        tx = db.transaction(STORE_NAME, "readwrite");
    } catch {
        // iOS WebKit 静默关闭空闲连接时不一定触发 close 事件：置空单例，下次重开
        _memoryDbPromise = null;
        throw new Error("记忆库连接已失效，请重试");
    }
    tx.objectStore(STORE_NAME).put(entry);
    await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
    });
    // 单例连接不再 close，改由缓存失效来保证下次读到最新数据。
    invalidateMemoryCache(entry.characterId);
}

export async function loadMemoryEntries(characterId: string): Promise<MemoryEntry[]> {
    const cached = _memoryCacheByCharacter.get(characterId);
    if (cached) return cached.slice();
    const db = await openDb();
    if (!db) return [];
    let entries: MemoryEntry[];
    try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const store = tx.objectStore(STORE_NAME);
        const idx = store.index("by_character");
        entries = await runRequest(idx.getAll(characterId));
    } catch {
        try {
            const tx = db.transaction(STORE_NAME, "readonly");
            const allEntries: MemoryEntry[] = await runRequest(tx.objectStore(STORE_NAME).getAll());
            entries = allEntries.filter(entry => entry.characterId === characterId);
        } catch {
            // iOS WebKit 静默关闭空闲连接时不一定触发 close 事件：
            // 置空单例，让下一次调用重新握手，否则整次会话都会一直读到空数组。
            _memoryDbPromise = null;
            return [];
        }
    }
    entries.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const removed = deletedSourceMemoryIds(characterId, entries);
    const discarded = entries.filter(entry => removed.has(entry.id));
    if (discarded.length) {
        // The KV deletion ledger takes effect immediately, even if physical cleanup must retry.
        try {
            await rememberDeletedDerivedMemories(characterId, discarded.map(entry => entry.id));
            await deleteMemoryEntries(discarded.map(entry => entry.id));
        } catch (error) { console.warn("[Memory] Deferred deleted-source cleanup:", error); }
    }
    const visible = entries.filter(entry => !removed.has(entry.id));
    _memoryCacheByCharacter.set(characterId, visible);
    return visible.slice();
}

export async function loadMemoryEntriesByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<MemoryEntry[]> {
    const entries = await loadMemoryEntries(characterId);
    return entries.filter(entry => entry.type === type);
}

export async function deleteMemoryEntry(id: string): Promise<void> {
    const db = await openDb();
    if (!db) return;
    let tx: IDBTransaction;
    try {
        tx = db.transaction(STORE_NAME, "readwrite");
    } catch {
        _memoryDbPromise = null;
        throw new Error("记忆库连接已失效，请重试");
    }
    tx.objectStore(STORE_NAME).delete(id);
    await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
    });
    // 删单条时拿不到 characterId，整份清空最安全（下次读库重建）。
    invalidateMemoryCache(undefined);
}

export async function deleteMemoryEntries(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const db = await openDb();
    if (!db) return;
    let tx: IDBTransaction;
    try {
        tx = db.transaction(STORE_NAME, "readwrite");
    } catch {
        _memoryDbPromise = null;
        throw new Error("记忆库连接已失效，请重试");
    }
    const store = tx.objectStore(STORE_NAME);
    for (const id of ids) {
        store.delete(id);
    }
    await new Promise<void>((res, rej) => {
        tx.oncomplete = () => res();
        tx.onerror = () => rej(tx.error);
    });
    // 批量删同样只有 id 没有 characterId，整份清空。
    invalidateMemoryCache(undefined);
}

export async function deleteCharacterMemories(characterId: string): Promise<void> {
    const entries = await loadMemoryEntries(characterId);
    await deleteMemoryEntries(entries.map(e => e.id));
}

export async function deleteCharacterMemoriesByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<void> {
    const entries = await loadMemoryEntriesByType(characterId, type);
    await deleteMemoryEntries(entries.map(e => e.id));
}

export async function getAllCharacterIdsWithMemories(): Promise<string[]> {
    const db = await openDb();
    if (!db) return [];
    try {
        const tx = db.transaction(STORE_NAME, "readonly");
        const entries: MemoryEntry[] = await runRequest(tx.objectStore(STORE_NAME).getAll());
        const ids = new Set<string>();
        for (const e of entries) ids.add(e.characterId);
        return Array.from(ids);
    } catch {
        return [];
    }
}

export async function getMemoryCount(characterId: string): Promise<number> {
    const entries = await loadMemoryEntries(characterId);
    return entries.length;
}

export async function getMemoryCountByType(
    characterId: string,
    type: MemoryEntry["type"],
): Promise<number> {
    const entries = await loadMemoryEntriesByType(characterId, type);
    return entries.length;
}

// ── Config (localStorage for fast sync access) ──

export function loadMemoryConfig(): MemoryConfig {
    if (typeof window === "undefined") return { ...DEFAULT_MEMORY_CONFIG };
    try {
        const raw = kvGet(CONFIG_KEY);
        if (!raw) return { ...DEFAULT_MEMORY_CONFIG };
        return { ...DEFAULT_MEMORY_CONFIG, ...JSON.parse(raw) };
    } catch {
        return { ...DEFAULT_MEMORY_CONFIG };
    }
}

export function saveMemoryConfig(config: MemoryConfig): void {
    if (typeof window === "undefined") return;
    kvSet(CONFIG_KEY, JSON.stringify(config));
}

// ── Per-character event counter (localStorage) ──

const EVENT_COUNTER_PREFIX = "ai_phone_mem_evt_count_";
const LAST_SUMMARY_TS_PREFIX = "ai_phone_mem_last_sum_";
const CORE_COUNTER_PREFIX = "ai_phone_mem_core_count_";
const LAST_CORE_SUMMARY_TS_PREFIX = "ai_phone_mem_last_core_sum_";
registerKvMigration(CONFIG_KEY);
registerDynamicPrefix(EVENT_COUNTER_PREFIX);
registerDynamicPrefix(LAST_SUMMARY_TS_PREFIX);
registerDynamicPrefix(CORE_COUNTER_PREFIX);
registerDynamicPrefix(LAST_CORE_SUMMARY_TS_PREFIX);

export function getEventCounter(characterId: string): number {
    if (typeof window === "undefined") return 0;
    const val = kvGet(EVENT_COUNTER_PREFIX + characterId);
    return val ? parseInt(val, 10) || 0 : 0;
}

export function incrementEventCounter(characterId: string): number {
    const next = getEventCounter(characterId) + 1;
    if (typeof window !== "undefined") {
        kvSet(EVENT_COUNTER_PREFIX + characterId, String(next));
    }
    return next;
}

export function resetEventCounter(characterId: string): void {
    if (typeof window === "undefined") return;
    kvSet(EVENT_COUNTER_PREFIX + characterId, "0");
}

export function getLastSummarizedTimestamp(characterId: string): string | null {
    if (typeof window === "undefined") return null;
    return kvGet(LAST_SUMMARY_TS_PREFIX + characterId) || null;
}

export function setLastSummarizedTimestamp(characterId: string, ts: string): void {
    if (typeof window === "undefined") return;
    kvSet(LAST_SUMMARY_TS_PREFIX + characterId, ts);
}

export function getCoreMemoryCounter(characterId: string): number {
    if (typeof window === "undefined") return 0;
    const val = kvGet(CORE_COUNTER_PREFIX + characterId);
    return val ? parseInt(val, 10) || 0 : 0;
}

export function incrementCoreMemoryCounter(characterId: string): number {
    const next = getCoreMemoryCounter(characterId) + 1;
    if (typeof window !== "undefined") {
        kvSet(CORE_COUNTER_PREFIX + characterId, String(next));
    }
    return next;
}

export function resetCoreMemoryCounter(characterId: string): void {
    if (typeof window === "undefined") return;
    kvSet(CORE_COUNTER_PREFIX + characterId, "0");
}

export function getLastCoreSummarizedTimestamp(characterId: string): string | null {
    if (typeof window === "undefined") return null;
    return kvGet(LAST_CORE_SUMMARY_TS_PREFIX + characterId) || null;
}

export function setLastCoreSummarizedTimestamp(characterId: string, ts: string): void {
    if (typeof window === "undefined") return;
    kvSet(LAST_CORE_SUMMARY_TS_PREFIX + characterId, ts);
}
