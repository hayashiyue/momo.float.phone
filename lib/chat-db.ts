// lib/chat-db.ts
// IndexedDB persistence layer for chat data using Dexie.js.
// Provides async persistence behind the synchronous in-memory cache in chat-storage.ts.

import Dexie from "dexie";
import type { ChatMessage, ChatSession, ChatContact } from "./chat-storage";

// ── Database Schema ──────────────────────────────

class ChatDatabase extends Dexie {
    messages!: Dexie.Table<ChatMessage, string>;
    sessions!: Dexie.Table<ChatSession, string>;
    contacts!: Dexie.Table<ChatContact, string>;

    constructor() {
        super("AiPhoneChatDB");
        this.version(1).stores({
            messages: "id, sessionId, createdAt",
            sessions: "id, contactId",
            contacts: "id, characterId",
        });
    }
}

export const chatDb = new ChatDatabase();

// ── Initialization + Migration from localStorage ──

const LS_MESSAGES_KEY = "ai_phone_chat_messages_v1";
const LS_SESSIONS_KEY = "ai_phone_chat_sessions_v1";
const LS_CONTACTS_KEY = "ai_phone_chat_contacts_v1";
const LS_MIGRATED_FLAG = "ai_phone_idb_migrated_v1";

/**
 * Initialize IndexedDB and migrate data from localStorage if needed.
 * Returns the loaded data for the in-memory caches.
 */
export type ChatDbLoadResult = {
    messages: ChatMessage[];
    sessions: ChatSession[];
    contacts: ChatContact[];
    /** 每个会话的总条数与真实最大 order：热窗口只载入最近若干条，靠它补齐计数与发号 */
    sessionMeta: Map<string, { totalCount: number; maxOrder: number }>;
};

/** 开屏每个会话载入的最近消息条数。全量 toArray() 会把整库消息一次性展开进 JS 堆。 */
export const CHAT_HOT_WINDOW_SIZE = 300;

/**
 * 热窗口清单：每个会话只记最近若干条消息的 id + 真实总条数 + 最大 order。
 * 全部会话加起来约十几 KB，放 localStorage 是因为开屏同步可读。
 *
 * 为什么要它：IndexedDB 的对象仓库没有 order 索引，任何「按时间取最近 N 条」
 * 的查询都必须把候选记录反序列化一遍。有了清单，开屏只要用 count() 核对总条数
 * 没变，就能直接 bulkGet 那几百个 id——库里其余的冷消息连跨进程 IPC 都不发生。
 */
export const CHAT_HOT_INDEX_KEY = "ai_phone_chat_hot_index_v1";

export type ChatHotIndexEntry = {
    totalCount: number;
    maxOrder: number;
    hotIds: string[];
};

type ChatHotIndex = Record<string, ChatHotIndexEntry>;

/** 读清单。任何一条结构不合法就整条丢弃，让该会话走重建路径。 */
export function readHotIndex(): ChatHotIndex {
    if (typeof window === "undefined") return {};
    try {
        const raw = window.localStorage.getItem(CHAT_HOT_INDEX_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        const result: ChatHotIndex = {};
        for (const [sessionId, value] of Object.entries(parsed as Record<string, unknown>)) {
            if (!value || typeof value !== "object") continue;
            const entry = value as Partial<ChatHotIndexEntry>;
            if (typeof entry.totalCount !== "number" || !Number.isFinite(entry.totalCount)) continue;
            if (typeof entry.maxOrder !== "number" || !Number.isFinite(entry.maxOrder)) continue;
            if (!Array.isArray(entry.hotIds)) continue;
            result[sessionId] = {
                totalCount: entry.totalCount,
                maxOrder: entry.maxOrder,
                hotIds: entry.hotIds.filter((id): id is string => typeof id === "string"),
            };
        }
        return result;
    } catch {
        return {};
    }
}

export function writeHotIndex(index: ChatHotIndex): void {
    if (typeof window === "undefined") return;
    try {
        window.localStorage.setItem(CHAT_HOT_INDEX_KEY, JSON.stringify(index));
    } catch (err) {
        // 配额满只是「下次开屏要重建」，不影响数据正确性
        console.warn("[ChatDB] persist hot index failed:", err);
    }
}

export async function initChatDb(): Promise<ChatDbLoadResult> {
    if (typeof window === "undefined") {
        return { messages: [], sessions: [], contacts: [], sessionMeta: new Map() };
    }

    const alreadyMigrated = window.localStorage.getItem(LS_MIGRATED_FLAG);

    if (!alreadyMigrated) {
        // ── 防误清防线 ──────────────────────────────────────────
        // 迁移标记在易失的 localStorage，真实数据在更持久的 IndexedDB。标记可能
        // 单独消失（清「缓存」、隐私工具、配额逐出）。这里任何一步出错（包括
        // localStorage 配额满导致 setItem 抛错）都绝不允许落入下方「全新安装」的
        // 迁移分支——那个分支会把空的 localStorage 当成真数据返回并删掉旧键，
        // 水合后的第一次全量保存（dbReplaceSessions = clear + put）就会把
        // IndexedDB 里的真实会话/联系人整表清掉，也就是「小手机全部变成初始
        // 状态」的事故。
        let indexedDbHasData = false;
        try {
            const existingCount =
                (await chatDb.messages.count()) +
                (await chatDb.sessions.count()) +
                (await chatDb.contacts.count());
            indexedDbHasData = existingCount > 0;
        } catch (err) {
            // 探测失败（被占用/配额/瞬时错误）≠ 空库：改走带重试的 IndexedDB
            // 直读；仍失败就抛错保持「未水合」状态——所有写路径会自动退化为
            // 只增不改（见 chat-storage.ts），宁可见空也不能用空数据覆盖真库。
            console.warn("[ChatDB] Pre-migration IndexedDB check failed; recovering directly:", err);
            const recovered = await loadFromIndexedDbWithRetries();
            if (recovered) {
                markMigrated();
                return recovered;
            }
            throw new Error(`[ChatDB] 无法读取本地聊天数据库（${
                err instanceof Error ? err.message : String(err)
            }），已保持未水合状态以避免覆盖真实数据`);
        }

        if (indexedDbHasData) {
            const [{ messages, sessionMeta }, sessions, contacts] = await Promise.all([
                loadHotWindows(),
                chatDb.sessions.toArray(),
                chatDb.contacts.toArray(),
            ]);
            // 标记写失败（localStorage 配额满）只是性能问题，绝不能连带
            // 丢弃已读出的 IndexedDB 数据。
            markMigrated();
            console.log(`[ChatDB] Migration flag missing but IndexedDB has data; reusing it: ${messages.length} messages (hot windows), ${sessions.length} sessions, ${contacts.length} contacts`);
            return { messages, sessions, contacts, sessionMeta };
        }

        // First run after migration: move localStorage data → IndexedDB
        try {
            const rawMessages = window.localStorage.getItem(LS_MESSAGES_KEY);
            const rawSessions = window.localStorage.getItem(LS_SESSIONS_KEY);
            const rawContacts = window.localStorage.getItem(LS_CONTACTS_KEY);

            const lsMessages: ChatMessage[] = rawMessages ? JSON.parse(rawMessages) : [];
            const lsSessions: ChatSession[] = rawSessions ? JSON.parse(rawSessions) : [];
            const lsContacts: ChatContact[] = rawContacts ? JSON.parse(rawContacts) : [];

            if (lsMessages.length > 0) {
                await chatDb.messages.bulkPut(lsMessages);
            }
            if (lsSessions.length > 0) {
                await chatDb.sessions.bulkPut(lsSessions);
            }
            if (lsContacts.length > 0) {
                await chatDb.contacts.bulkPut(lsContacts);
            }

            // Mark as migrated and remove old localStorage data
            window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
            window.localStorage.removeItem(LS_MESSAGES_KEY);
            window.localStorage.removeItem(LS_SESSIONS_KEY);
            window.localStorage.removeItem(LS_CONTACTS_KEY);

            console.log(`[ChatDB] Migrated from localStorage: ${lsMessages.length} messages, ${lsSessions.length} sessions, ${lsContacts.length} contacts`);

            return { messages: lsMessages, sessions: lsSessions, contacts: lsContacts, sessionMeta: new Map() };
        } catch (err) {
            console.error("[ChatDB] Migration failed, falling back to localStorage:", err);
            // If migration fails, load from localStorage as fallback
            const fallbackMessages: ChatMessage[] = safeParse(window.localStorage.getItem(LS_MESSAGES_KEY));
            const fallbackSessions: ChatSession[] = safeParse(window.localStorage.getItem(LS_SESSIONS_KEY));
            const fallbackContacts: ChatContact[] = safeParse(window.localStorage.getItem(LS_CONTACTS_KEY));
            return { messages: fallbackMessages, sessions: fallbackSessions, contacts: fallbackContacts, sessionMeta: new Map() };
        }
    }

    // Already migrated: load from IndexedDB (with retries)
    const loaded = await loadFromIndexedDbWithRetries();
    if (!loaded) {
        throw new Error("[ChatDB] Failed to load after 3 attempts");
    }
    return loaded;
}

/** 写迁移标记；失败（如 localStorage 配额满）只是性能问题，不应升级成数据事故。 */
function markMigrated(): void {
    try {
        window.localStorage.setItem(LS_MIGRATED_FLAG, "1");
    } catch (err) {
        console.warn("[ChatDB] Failed to persist migration flag:", err);
    }
}

/**
 * 按会话载入热窗口：每个会话只把最近 HOT_WINDOW_SIZE 条消息读进内存，
 * 同时返回该会话的真实总条数与最大 order。
 *
 * 为什么不能 toArray()：整库消息（含内联语音/贴纸 Base64、拆条气泡的 rawResponseText、
 * 长思维链 reasoningText）在 JS 堆里展开后远大于磁盘占用，300MB 聊天记录足以把页面
 * 底数顶到 iOS Jetsam 红线；闪退后重开又要向系统级 WebKit.Databases 守护进程重新发起
 * 整表跨进程拷贝，于是「杀后台无效、必须重启手机」。
 *
 * 严禁为此升级 Dexie version：300MB 建索引会把手机直接卡死（红线 34）。
 */
/**
 * 库内消息排序的唯一口径：两边 order 都是有限数字且不相等时比 order，
 * 否则退回 createdAt 比较。
 *
 * 不能把「缺 order」映射成 Number.MAX_SAFE_INTEGER——那会把没有 order 的历史
 * 消息一律排到最新消息之后，列表里表现为旧消息插在新消息下面。
 */
function compareDbMessages(a: ChatMessage, b: ChatMessage): number {
    const ao = typeof a.order === "number" && Number.isFinite(a.order) ? a.order : null;
    const bo = typeof b.order === "number" && Number.isFinite(b.order) ? b.order : null;
    if (ao !== null && bo !== null && ao !== bo) return ao - bo;
    return a.createdAt.localeCompare(b.createdAt);
}

/** 消息在会话内的排序元数据（不含正文，单条约百字节）。 */
type MessageRankMeta = { id: string; order: number | null; createdAt: string };

/** 元数据重建时每批回表的条数。500 条一批，单批峰值几 MB，扫完即丢。 */
const META_SCAN_CHUNK = 500;

/**
 * 扫出该会话全部消息的排序元数据并排好序。
 *
 * 必须用 `primaryKeys()` 拿纯索引键、再分批 `bulkGet` 回表：
 * - `orderBy("createdAt")` 是全库游标，会跨会话扫过其它房间的全部消息正文
 *   （有 3 个旧会话就把整库逐行扫 3 遍），开屏比 toArray() 还慢。
 * - `where("sessionId").each()` 虽然只命中本会话，但二级索引游标每前进一步，
 *   IndexedDB 都要把整条记录（含内联 Base64、rawResponseText、reasoningText）
 *   反序列化并通过跨进程 IPC 传过来——等于一条字节都没省。
 * - 分批 bulkGet 让每批只持有 META_SCAN_CHUNK 条正文，取完元数据即丢引用。
 */
async function readSessionRankMeta(sessionId: string): Promise<MessageRankMeta[]> {
    const keys = await chatDb.messages.where("sessionId").equals(sessionId).primaryKeys();
    const meta: MessageRankMeta[] = [];
    for (let start = 0; start < keys.length; start += META_SCAN_CHUNK) {
        const chunk = keys.slice(start, start + META_SCAN_CHUNK);
        const rows = await chatDb.messages.bulkGet(chunk);
        for (const row of rows) {
            if (!row) continue;
            meta.push({
                id: row.id,
                order: typeof row.order === "number" && Number.isFinite(row.order) ? row.order : null,
                createdAt: row.createdAt,
            });
        }
    }
    meta.sort((a, b) => {
        if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
        return a.createdAt.localeCompare(b.createdAt);
    });
    return meta;
}

/** 按 id 回表取消息正文并按统一口径排序。 */
export async function dbLoadMessagesByIds(ids: string[]): Promise<ChatMessage[]> {
    if (ids.length === 0) return [];
    const rows = await chatDb.messages.bulkGet(ids);
    const messages: ChatMessage[] = [];
    for (const row of rows) {
        if (row) messages.push(row);
    }
    messages.sort(compareDbMessages);
    return messages;
}

/** 该会话的 order 是否已损坏（撞号、缺失、负数，或与时间倒挂）。 */
function needsOrderRepair(meta: MessageRankMeta[]): boolean {
    const seen = new Set<number>();
    const byOrder = [...meta].sort((a, b) => {
        if (a.order === null && b.order === null) return 0;
        if (a.order === null) return 1;
        if (b.order === null) return -1;
        return a.order - b.order;
    });
    let prevTs: number | null = null;
    for (const item of byOrder) {
        if (item.order === null || item.order < 0) return true;
        if (seen.has(item.order)) return true;
        seen.add(item.order);
        const ts = Date.parse(item.createdAt);
        if (!Number.isFinite(ts)) continue;
        if (prevTs !== null && prevTs > ts) return true;
        prevTs = ts;
    }
    return false;
}

/**
 * 找出 order 已损坏的会话。只读排序元数据，不读消息正文。
 *
 * 损坏来源：热窗口上线初期，删消息与跨会话合并路径会调
 * reindexSessionMessageOrders，而它只能看到内存里最近若干条，把这些消息
 * 重写成 0..N-1，压到库里最早那批消息前面——最新记录反而永远取不到。
 */
export async function dbFindSessionsNeedingOrderRepair(): Promise<string[]> {
    const sessions = await chatDb.sessions.toArray();
    const result: string[] = [];
    for (const session of sessions) {
        const meta = await readSessionRankMeta(session.id);
        if (meta.length > 0 && needsOrderRepair(meta)) result.push(session.id);
    }
    return result;
}

/**
 * 修复单个会话的 order：按 createdAt 升序重排为 0..N-1。
 *
 * 排序以 createdAt 为主、原 order 为辅——同一毫秒内拆出的多条气泡（一次回复
 * 拆成文字+表情包+工具调用）时间戳完全相同，只按时间排会乱序，必须用它们
 * 原本的 order 兜底。
 *
 * 写回分批（每批 300 条 bulkGet → 改 order → bulkPut）；返回值带上修好后的
 * 热窗口 id，供调用方只回表取那 300 条，绝不整表读。
 */
export async function dbRepairSessionMessageOrders(sessionId: string): Promise<{
    repaired: boolean;
    totalCount: number;
    maxOrder: number;
    hotIds: string[];
} | null> {
    const meta = await readSessionRankMeta(sessionId);
    if (meta.length === 0) return null;

    if (!needsOrderRepair(meta)) {
        const scannedMaxOrder = meta.reduce(
            (max, item) => (item.order !== null && item.order > max ? item.order : max),
            -1,
        );
        return {
            repaired: false,
            totalCount: meta.length,
            maxOrder: Math.max(scannedMaxOrder, meta.length - 1),
            hotIds: meta.slice(Math.max(0, meta.length - CHAT_HOT_WINDOW_SIZE)).map(item => item.id),
        };
    }

    const ordered = [...meta].sort((a, b) => {
        const at = Date.parse(a.createdAt);
        const bt = Date.parse(b.createdAt);
        const av = Number.isFinite(at) ? at : Number.MAX_SAFE_INTEGER;
        const bv = Number.isFinite(bt) ? bt : Number.MAX_SAFE_INTEGER;
        if (av !== bv) return av - bv;
        if (a.order !== null && b.order !== null && a.order !== b.order) return a.order - b.order;
        return a.id.localeCompare(b.id);
    });

    const updates: Array<{ id: string; order: number }> = [];
    ordered.forEach((item, index) => {
        if (item.order !== index) updates.push({ id: item.id, order: index });
    });

    const REPAIR_WRITE_CHUNK = 300;
    for (let start = 0; start < updates.length; start += REPAIR_WRITE_CHUNK) {
        const chunk = updates.slice(start, start + REPAIR_WRITE_CHUNK);
        const rows = await chatDb.messages.bulkGet(chunk.map(item => item.id));
        const nextOrderById = new Map(chunk.map(item => [item.id, item.order]));
        const updatedRows: ChatMessage[] = [];
        for (const row of rows) {
            if (!row) continue;
            const nextOrder = nextOrderById.get(row.id);
            if (nextOrder === undefined) continue;
            updatedRows.push({ ...row, order: nextOrder });
        }
        if (updatedRows.length > 0) await chatDb.messages.bulkPut(updatedRows);
    }

    return {
        repaired: true,
        totalCount: ordered.length,
        maxOrder: ordered.length - 1,
        hotIds: ordered.slice(Math.max(0, ordered.length - CHAT_HOT_WINDOW_SIZE)).map(item => item.id),
    };
}

async function loadHotWindows(): Promise<{
    messages: ChatMessage[];
    sessionMeta: Map<string, { totalCount: number; maxOrder: number }>;
}> {
    const sessions = await chatDb.sessions.toArray();
    const messages: ChatMessage[] = [];
    const sessionMeta = new Map<string, { totalCount: number; maxOrder: number }>();
    const previousIndex = readHotIndex();
    const nextIndex: ChatHotIndex = {};
    for (const session of sessions) {
        // count() 走 B-Tree 计数，不反序列化任何一条记录。
        const totalCount = await chatDb.messages.where("sessionId").equals(session.id).count();
        if (totalCount === 0) continue;
        const expected = Math.min(totalCount, CHAT_HOT_WINDOW_SIZE);
        const cached = previousIndex[session.id];
        let window: ChatMessage[] | null = null;
        let maxOrder: number | null = null;

        if (cached && cached.totalCount === totalCount && cached.hotIds.length === expected) {
            const rows = await dbLoadMessagesByIds(cached.hotIds);
            // 条数必须对得上：闪退时可能只落盘了部分记录，缺一条就说明清单已过期。
            if (rows.length === cached.hotIds.length) {
                window = rows;
                maxOrder = cached.maxOrder;
            }
        }

        if (!window) {
            // 清单未命中（首次升级、或上次闪退落库未记入）：重建一次，之后一直走上面的快路径。
            const meta = await readSessionRankMeta(session.id);
            if (meta.length === 0) continue;
            const windowIds = meta.slice(Math.max(0, meta.length - CHAT_HOT_WINDOW_SIZE)).map(item => item.id);
            window = await dbLoadMessagesByIds(windowIds);
            const scannedMaxOrder = meta.reduce(
                (max, item) => (item.order !== null && item.order > max ? item.order : max),
                -1,
            );
            maxOrder = Math.max(scannedMaxOrder, meta.length - 1);
        }

        // order 在本项目里按会话从 0 连续发号（reindexSessionMessageOrders 与导入都遵循），
        // 因此 totalCount - 1 恒为真实最大 order；与实测值取较大者，兼容历史脏数据。
        const resolvedMaxOrder = Math.max(maxOrder ?? -1, totalCount - 1);
        sessionMeta.set(session.id, { totalCount, maxOrder: resolvedMaxOrder });
        nextIndex[session.id] = {
            totalCount,
            maxOrder: resolvedMaxOrder,
            hotIds: window.map(item => item.id),
        };
        messages.push(...window);
    }
    // 清掉已删除会话的残留项，并把本轮确认过的清单写回。
    writeHotIndex(nextIndex);
    return { messages, sessionMeta };
}

/** 从 IndexedDB 读取数据（按会话热窗口），失败重试最多 3 次；全部失败返回 null（由调用方决定是否抛错）。 */
async function loadFromIndexedDbWithRetries(): Promise<ChatDbLoadResult | null> {
    let lastErr: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const [{ messages, sessionMeta }, sessions, contacts] = await Promise.all([
                loadHotWindows(),
                chatDb.sessions.toArray(),
                chatDb.contacts.toArray(),
            ]);
            console.log(`[ChatDB] Loaded from IndexedDB: ${messages.length} messages (hot windows), ${sessions.length} sessions, ${contacts.length} contacts`);
            return { messages, sessions, contacts, sessionMeta };
        } catch (err) {
            lastErr = err;
            console.warn(`[ChatDB] Load attempt ${attempt + 1}/3 failed:`, err);
            if (attempt < 2) {
                await new Promise(r => setTimeout(r, 300 * (attempt + 1)));
                try { if (!chatDb.isOpen()) await chatDb.open(); } catch {}
            }
        }
    }
    console.error("[ChatDB] All load attempts failed:", lastErr);
    return null;
}

function safeParse<T>(raw: string | null): T[] {
    try { return raw ? JSON.parse(raw) : []; } catch { return []; }
}

// ── Async persistence helpers (fire-and-forget) ──

export function dbPutMessage(msg: ChatMessage): void {
    chatDb.messages.put(msg).catch(err => console.warn("[ChatDB] put message failed:", err));
}

export function dbPutMessages(msgs: ChatMessage[]): void {
    chatDb.messages.bulkPut(msgs).catch(err => console.warn("[ChatDB] bulkPut messages failed:", err));
}

// 可等待、错误上抛、分块提交的批量写入。导入聊天记录这类大批量落库必须
// 感知真实结果（配额满/写入失败要能反馈给用户），且分块避免巨型单事务
// 卡死主线程；每块之间自然让出事件循环，页面保持可响应。
const DB_BULK_PUT_CHUNK = 2000;
export async function dbBulkPutMessages(msgs: ChatMessage[]): Promise<void> {
    if (msgs.length === 0) return;
    for (let start = 0; start < msgs.length; start += DB_BULK_PUT_CHUNK) {
        await chatDb.messages.bulkPut(msgs.slice(start, start + DB_BULK_PUT_CHUNK));
    }
}

/**
 * 按会话直读 IndexedDB 的全量消息（排序后返回，不塞回常驻 _messagesCache）。
 * 导出聊天记录、上滑翻旧页、强制全量记忆总结都必须走这里——热窗口下
 * loadChatMessages 只有最近若干条，直接用它会让导出丢数据、总结漏历史。
 */
export async function dbLoadSessionMessages(sessionId: string): Promise<ChatMessage[]> {
    const rows = await chatDb.messages.where("sessionId").equals(sessionId).toArray();
    return rows.sort(compareDbMessages);
}

/**
 * 按「距最新消息的偏移」取该会话的一段历史，供上滑翻旧页使用。
 *
 * 不返回整表、也不在调用方常驻全量：先用流式元数据扫定位目标区间，
 * 再只回表取这一段正文。offsetFromLatest = 0 表示最新一页。
 */
export async function dbLoadSessionMessageSlice(
    sessionId: string,
    offsetFromLatest: number,
    count: number,
): Promise<{ messages: ChatMessage[]; hasMore: boolean }> {
    if (count <= 0) return { messages: [], hasMore: false };
    const meta = await readSessionRankMeta(sessionId);
    const total = meta.length;
    if (total === 0) return { messages: [], hasMore: false };
    const offset = Math.max(0, Math.floor(offsetFromLatest));
    const end = Math.max(0, total - offset);
    if (end <= 0) return { messages: [], hasMore: false };
    const start = Math.max(0, end - count);
    const ids = meta.slice(start, end).map(item => item.id);
    const messages = await readMessagesByIds(ids);
    return { messages, hasMore: start > 0 };
}

export function dbDeleteMessage(id: string): void {
    chatDb.messages.delete(id).catch(err => console.warn("[ChatDB] delete message failed:", err));
}

export function dbDeleteMessagesBySession(sessionId: string): void {
    chatDb.messages.where("sessionId").equals(sessionId).delete()
        .catch(err => console.warn("[ChatDB] delete session messages failed:", err));
}

export function dbDeleteMessagesByIds(ids: string[]): void {
    chatDb.messages.bulkDelete(ids).catch(err => console.warn("[ChatDB] bulkDelete messages failed:", err));
}

export function dbPutSession(session: ChatSession): void {
    chatDb.sessions.put(session).catch(err => console.warn("[ChatDB] put session failed:", err));
}

export function dbPutSessions(sessions: ChatSession[]): void {
    chatDb.sessions.bulkPut(sessions).catch(err => console.warn("[ChatDB] bulkPut sessions failed:", err));
}

export function dbReplaceSessions(sessions: ChatSession[]): void {
    chatDb.transaction("rw", chatDb.sessions, async () => {
        await chatDb.sessions.clear();
        await chatDb.sessions.bulkPut(sessions);
    }).catch(err => console.warn("[ChatDB] replace sessions failed:", err));
}

export function dbDeleteSession(id: string): void {
    chatDb.sessions.delete(id).catch(err => console.warn("[ChatDB] delete session failed:", err));
}

export function dbPutContacts(contacts: ChatContact[]): void {
    chatDb.contacts.bulkPut(contacts).catch(err => console.warn("[ChatDB] bulkPut contacts failed:", err));
}

export function dbClearContacts(): void {
    chatDb.contacts.clear().catch(err => console.warn("[ChatDB] clear contacts failed:", err));
}

export function dbReplaceContacts(contacts: ChatContact[]): void {
    chatDb.transaction("rw", chatDb.contacts, async () => {
        await chatDb.contacts.clear();
        await chatDb.contacts.bulkPut(contacts);
    }).catch(err => console.warn("[ChatDB] replaceContacts failed:", err));
}
