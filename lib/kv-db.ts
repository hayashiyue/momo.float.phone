// lib/kv-db.ts
// Generic IndexedDB-backed key-value store with synchronous in-memory cache.
// Replaces all localStorage usage to avoid the ~5-10MB quota limit.

import Dexie from "dexie";

class KvDatabase extends Dexie {
    entries!: Dexie.Table<{ key: string; value: string }, string>;
    constructor() {
        super("AiPhoneKvDB");
        this.version(1).stores({ entries: "key" });
    }
}

const kvDb = new KvDatabase();

// ── In-memory cache ──
const _cache = new Map<string, string>();
let _hydrated = false;
let _hydratePromise: Promise<void> | null = null;
let _hydrateError: unknown = null;

// ── Migration registry ──
const _fixedKeys: string[] = [];
const _dynamicPrefixes: string[] = [];

export function registerKvMigration(lsKey: string): void {
    _fixedKeys.push(lsKey);
    // If hydration already ran, this module was imported late (e.g. a lazily
    // loaded app). Migrate its key now so its localStorage data isn't stranded
    // forever — hydrateKvDb only migrates keys registered before it ran.
    if (_hydrated) migrateLegacyKey(lsKey);
}

export function registerDynamicPrefix(prefix: string): void {
    _dynamicPrefixes.push(prefix);
    if (_hydrated) migrateLegacyPrefix(prefix);
}

// Migrate a single legacy localStorage key into the cache + IDB, then drop it
// from localStorage. Used by both initial hydration and late registration.
function migrateLegacyKey(lsKey: string): void {
    if (typeof window === "undefined") return;
    const raw = localStorage.getItem(lsKey);
    if (raw === null) return;
    if (_cache.get(lsKey) !== raw) {
        _cache.set(lsKey, raw);
        kvDb.entries.put({ key: lsKey, value: raw }).catch(() => {});
    }
    localStorage.removeItem(lsKey);
}

function migrateLegacyPrefix(prefix: string): void {
    if (typeof window === "undefined") return;
    const matched: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && k.startsWith(prefix)) matched.push(k);
    }
    for (const k of matched) migrateLegacyKey(k);
}

function matchesDynamicPrefix(key: string): boolean {
    return _dynamicPrefixes.some(prefix => key.startsWith(prefix));
}

function isManagedLegacyKey(key: string): boolean {
    return _fixedKeys.includes(key) || matchesDynamicPrefix(key);
}

function removeLegacyLocalStorageKey(key: string): void {
    if (typeof window === "undefined") return;
    try {
        localStorage.removeItem(key);
    } catch {
        // Ignore localStorage cleanup failures; IndexedDB remains the source of truth.
    }
}

function removeLegacyLocalStorageKeyIfValue(key: string, value: string): void {
    if (typeof window === "undefined") return;
    try {
        if (localStorage.getItem(key) === value) localStorage.removeItem(key);
    } catch {
        // Ignore localStorage cleanup failures; IndexedDB remains the source of truth.
    }
}

// localStorage 配额只有 ~5MB,超过这个量级的 value(如自定义APP的整批
// 音频/封面 dataURL)镜像必失败,setItem 前还得整份拷贝一次内存——直接跳过。
const LOCAL_STORAGE_MIRROR_MAX_LENGTH = 400_000;

function writeFallbackLocalStorage(key: string, value: string): void {
    if (typeof window === "undefined" || !isManagedLegacyKey(key)) return;
    if (value.length > LOCAL_STORAGE_MIRROR_MAX_LENGTH) return;
    try {
        localStorage.setItem(key, value);
    } catch {
        // Ignore fallback persistence failures; in-memory cache is already updated.
    }
}

function isAbortLikeError(err: unknown): boolean {
    if (!err || typeof err !== "object") return false;
    const maybe = err as { name?: string; message?: string; inner?: unknown };
    return (
        maybe.name === "AbortError"
        || maybe.message?.includes("transaction was aborted") === true
        || isAbortLikeError(maybe.inner)
    );
}

// ── Hydration (call once at app startup) ──
// 语义与 chat-storage 对齐：成功才置 _hydrated，失败清掉在途 promise 允许下次重试。
// 此前失败也置 _hydrated=true：IndexedDB 一次临时读不出来，缓存就是空的，kvGet
// 全部返回 null，「读取失败」和「本来就没有」无法区分——下一次任何整包
// 读改写（如线下记录追加）都会拿空数据把 IndexedDB 里的真实历史覆盖掉。
export function hydrateKvDb(): Promise<void> {
    if (_hydrated || typeof window === "undefined") return Promise.resolve();
    if (_hydratePromise) return _hydratePromise;
    _hydratePromise = (async () => {
        // Load existing IDB data into cache
        const all = await kvDb.entries.toArray();
        for (const { key, value } of all) {
            if (!_cache.has(key)) _cache.set(key, value);
        }

        // Migrate from localStorage
        const batch: { key: string; value: string }[] = [];
        const removeKeys = new Set<string>();

        // Fixed keys
        for (const lsKey of _fixedKeys) {
            const raw = localStorage.getItem(lsKey);
            if (raw === null) continue;
            if (_cache.get(lsKey) !== raw) {
                batch.push({ key: lsKey, value: raw });
                _cache.set(lsKey, raw);
            }
            removeKeys.add(lsKey);
        }

        // Dynamic prefix keys
        for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k || !matchesDynamicPrefix(k)) continue;
            const raw = localStorage.getItem(k);
            if (raw !== null) {
                if (_cache.get(k) !== raw) {
                    batch.push({ key: k, value: raw });
                    _cache.set(k, raw);
                }
                removeKeys.add(k);
            }
        }

        if (batch.length > 0) await kvDb.entries.bulkPut(batch);
        for (const k of removeKeys) localStorage.removeItem(k);
    })().then(() => {
        _hydrated = true;
        _hydrateError = null;
        _hydratePromise = null;
    }).catch(err => {
        // 不向上抛：既有调用方大多不接 catch。失败状态通过 isKvHydrated() /
        // getKvHydrationError() 暴露，入口（MainApp）负责拦住用户并提供重试。
        console.warn("[KvDB] hydration failed, will retry on next call:", err);
        _hydrateError = err;
        _hydratePromise = null;
    });
    return _hydratePromise;
}

/** 最近一次水合失败的错误（成功后清空）。配合 isKvHydrated() 判断失败态。 */
export function getKvHydrationError(): unknown {
    return _hydrateError;
}

// ── Synchronous read (IndexedDB-backed in-memory cache only) ──
/** kv 是否已从 IndexedDB 水合完成。孤儿素材清理等「以 kv 内容为安全依据」的
 *  流程必须先确认此状态：未水合时 kvEntries() 是空的，扫不到引用会导致误删。 */
export function isKvHydrated(): boolean {
    return _hydrated;
}

export function kvGet(key: string): string | null {
    const cached = _cache.get(key);
    if (cached !== undefined) return cached;
    return null;
}

// KV 内容写入版本号：跨应用时间线扫描的缓存据此判断「其它应用有没有新数据」。
// 只统计会影响时间线内容的写入；日志、打点、防抖计时这类高频非内容键不算，
// 否则发一次消息就白白让缓存失效。
let _contentWriteVersion = 0;

function isTimelineIrrelevantKey(key: string): boolean {
    // 下列键的写入不影响 assembleNativeTimeline 的任何输出，但此前漏登记：
    // 表情包/自定义APP/冷场重连/设置/主题每写一次就把时间线缓存整份作废，
    // 下一轮生成白白全量重扫十几类模块（「扫描其它应用」600~900ms 的来源）。
    return key.startsWith("ai_phone_api_logs")
        || key.startsWith("ai_phone_qa_api_logs")
        || key.startsWith("ai_phone_qa_")
        || key.startsWith("ai_phone_followup_")
        || key.startsWith("ai_phone_bridge_sync_")
        || key.startsWith("ai_phone_perf_")
        || key.startsWith("ai_phone_push_")
        || key.startsWith("ai_phone_memory_counter")
        // 记忆库的进度计数器与水位线：每轮生成结束都会写，但它们不参与
        // assembleNativeTimeline 的任何输出。原先漏登记（名单里写的
        // ai_phone_memory_counter 实际并不存在），导致每发一句消息就把刚建好的
        // 时间线缓存作废，「扫描其它应用」因此从未命中过缓存。
        || key.startsWith("ai_phone_mem_evt_count_")
        || key.startsWith("ai_phone_mem_last_sum_")
        || key.startsWith("ai_phone_mem_core_count_")
        || key.startsWith("ai_phone_mem_last_core_sum_")
        // 生成锁与模式标记：每次点生成/切线下模式都会写，同样不影响时间线内容。
        || key.startsWith("chat-generating:")
        || key.startsWith("chat-offline-mode:")
        || key.startsWith("chat-theater-mode:")
        || key.startsWith("ai_phone_weixin_cloud_")
        || key.startsWith("ai_phone_custom_app_")
        || key.startsWith("ai_phone_sticker_")
        || key.startsWith("ai_phone_idle_reconnect_")
        || key.startsWith("ai_phone_chat_settings_")
        || key.startsWith("ai_phone_theme_")
        || key.startsWith("ai_phone_removed_contacts_")
        || key.startsWith("ai_phone_roleplay_discussion_")
        || key.startsWith("screen_chat_ack_");
}

/** 内容类 KV 的写入版本号；时间线缓存靠它判断是否需要重扫 */
export function getKvContentWriteVersion(): number {
    return _contentWriteVersion;
}

function noteContentWrite(key: string): void {
    if (!isTimelineIrrelevantKey(key)) _contentWriteVersion += 1;
}

// ── Write: update cache + fire-and-forget to IDB ──
export function kvSet(key: string, value: string): void {
    _cache.set(key, value);
    noteContentWrite(key);
    // iOS 的 localStorage 是同步磁盘写，每次 kvSet 都写会阻塞主线程（点角色要等一拍的来源）。
    // 水合正常时只靠 IndexedDB 异步落盘；未水合或水合失败时保留同步兜底，
    // 保证「读不到」和「本来没有」不会混为一谈。IDB 写入失败时在 catch 里补写。
    if (isManagedLegacyKey(key) && (!_hydrated || _hydrateError)) writeFallbackLocalStorage(key, value);
    kvDb.entries.put({ key, value }).then(() => {
        if (isManagedLegacyKey(key)) removeLegacyLocalStorageKeyIfValue(key, value);
    }).catch(err => {
        writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err)) {
            console.warn("[KvDB] put failed:", key, err);
        }
    });
}

export async function kvSetAsync(key: string, value: string): Promise<void> {
    _cache.set(key, value);
    noteContentWrite(key);
    if (isManagedLegacyKey(key) && (!_hydrated || _hydrateError)) writeFallbackLocalStorage(key, value);
    try {
        await kvDb.entries.put({ key, value });
        if (isManagedLegacyKey(key)) removeLegacyLocalStorageKeyIfValue(key, value);
    } catch (err) {
        writeFallbackLocalStorage(key, value);
        if (!isAbortLikeError(err)) {
            console.warn("[KvDB] put failed:", key, err);
        }
        throw err;
    }
}

// ── Delete ──
export function kvRemove(key: string): void {
    _cache.delete(key);
    noteContentWrite(key);
    if (isManagedLegacyKey(key)) removeLegacyLocalStorageKey(key);
    kvDb.entries.delete(key).catch(err =>
        console.warn("[KvDB] delete failed:", key, err));
}

// ── Iterate keys with a prefix (for dynamic keys) ──
export function kvKeysWithPrefix(prefix: string): string[] {
    const result: string[] = [];
    for (const k of _cache.keys()) {
        if (k.startsWith(prefix)) result.push(k);
    }
    return result;
}

export function kvEntries(): Array<{ key: string; value: string }> {
    return Array.from(_cache.entries()).map(([key, value]) => ({ key, value }));
}

// 后台手记调度需跨标签页检查已保存的内容和抢占任务。
export async function kvReadPersisted(key: string): Promise<string | null> {
    return (await kvDb.entries.get(key))?.value ?? null;
}

export async function kvDeletePersisted(key: string): Promise<void> {
    await kvDb.entries.delete(key);
    _cache.delete(key);
    noteContentWrite(key);
    if (isManagedLegacyKey(key)) removeLegacyLocalStorageKey(key);
}

export async function kvClaim(key: string): Promise<boolean> {
    return kvDb.transaction("rw", kvDb.entries, async () => {
        if (await kvDb.entries.get(key)) return false;
        await kvDb.entries.add({ key, value: "1" });
        return true;
    });
}

export async function kvRemoveClaims(prefix: string): Promise<void> {
    await kvDb.entries.where("key").startsWith(prefix).delete();
}

export async function kvUpdatePersisted(key: string, update: (value: string | null) => string): Promise<void> {
    await kvDb.transaction("rw", kvDb.entries, async () => {
        const current = await kvDb.entries.get(key);
        const value = update(current?.value ?? _cache.get(key) ?? null);
        await kvDb.entries.put({ key, value });
        _cache.set(key, value);
    });
    // 时间线缓存靠内容版本号失效：写入口漏调会让缓存一直读到旧数据
    noteContentWrite(key);
}

export async function kvUpdatePersistedEntries(updates: Record<string, (value: string | null) => string>): Promise<void> {
    const entries = await kvDb.transaction("rw", kvDb.entries, async () => {
        const pending: Array<{ key: string; value: string }> = [];
        for (const [key, update] of Object.entries(updates)) {
            const current = await kvDb.entries.get(key);
            pending.push({ key, value: update(current?.value ?? _cache.get(key) ?? null) });
        }
        await kvDb.entries.bulkPut(pending);
        return pending;
    });
    for (const { key, value } of entries) {
        _cache.set(key, value);
        noteContentWrite(key);
    }
}
