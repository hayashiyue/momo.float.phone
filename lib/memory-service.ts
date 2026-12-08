// lib/memory-service.ts
// High-level memory orchestration: retrieve long-term memories for prompt injection.

import type { MemoryConfig, MemoryEntry } from "./memory-types";
import { loadMemoryEntriesByType } from "./memory-storage";
import { resolveAuxiliaryApiConfig } from "./settings-storage";
import { generateEmbedding, resolveEmbeddingModel, cosineSimilarity } from "./memory-embedding";
import { estimateTokens } from "./token-counter";

// 单条记忆的 token 数缓存：每轮生成都要对全部记忆跑一遍 estimateTokens（全文正则）。
// 不能用 WeakMap 以对象引用作键——memory-storage 的 saveMemoryEntry 会整库失效缓存，
// 下次 loadMemoryEntries 重新 getAll 产出一批全新对象，引用全换，缓存必然 100% 未命中。
// 改用稳定键：id + 更新时间 + 内容长度，重读后仍是同一批 id，缓存能跨过这一层。
// 上限 12000 条（远超实际记忆量），超限按插入序淘汰最旧的。
const MEMORY_TOKEN_MEMO_MAX = 12_000;
const _memoryTokenMemo = new Map<string, number>();

function memoryTokenKey(entry: MemoryEntry): string {
    const stamp = entry.updatedAt || entry.createdAt || "";
    return `${entry.id}:${stamp}:${entry.content.length}`;
}

function memoryTokenCost(entry: MemoryEntry): number {
    const key = memoryTokenKey(entry);
    const cached = _memoryTokenMemo.get(key);
    if (cached !== undefined) return cached;
    const cost = estimateTokens(entry.content) + 4;
    if (_memoryTokenMemo.size >= MEMORY_TOKEN_MEMO_MAX) {
        const oldest = _memoryTokenMemo.keys().next();
        if (!oldest.done) _memoryTokenMemo.delete(oldest.value);
    }
    _memoryTokenMemo.set(key, cost);
    return cost;
}

/**
 * Retrieve relevant long-term memories for prompt injection.
 * Strategy:
 *   1. Total tokens <= longTermTokenBudget → return all
 *   2. Over budget + embedding API configured → vector-rank, fill until budget
 *   3. Over budget + no embedding → time-sorted (newest first), fill until budget
 * Embedding API is resolved from auxiliary binding (global, not per-character).
 */
export async function retrieveMemoriesForPrompt(
    characterId: string,
    currentContext: string,
    config: MemoryConfig
): Promise<MemoryEntry[]> {
    const longTermEntries = await loadMemoryEntriesByType(characterId, "long_term");
    if (longTermEntries.length === 0 || !currentContext.trim()) return [];

    const budget = config.longTermTokenBudget;

    // Calculate total tokens for all entries（只算一遍，后面复用，不重复跑 estimateTokens 正则）
    const tokenCosts: number[] = new Array(longTermEntries.length);
    let totalTokens = 0;
    for (let i = 0; i < longTermEntries.length; i += 1) {
        const cost = memoryTokenCost(longTermEntries[i]);
        tokenCosts[i] = cost;
        totalTokens += cost;
    }

    // Strategy 1: all fit within budget → return all
    if (totalTokens <= budget) {
        return longTermEntries;
    }

    // Strategy 2: vector recall enabled + embedding API configured → vector search, fill by relevance
    const embeddingApiConfig = config.vectorRecallEnabled ? resolveAuxiliaryApiConfig("embeddingApiConfigId") : null;
    if (embeddingApiConfig && resolveEmbeddingModel(embeddingApiConfig)) {
        const queryEmbedding = await generateEmbedding(currentContext, embeddingApiConfig);
        if (queryEmbedding) {
            const withEmbeddings = longTermEntries.filter(m => m.embedding && m.embedding.length > 0);
            if (withEmbeddings.length > 0) {
                const scored = withEmbeddings.map(entry => ({
                    entry,
                    score: cosineSimilarity(queryEmbedding, entry.embedding!),
                }));
                scored.sort((a, b) => b.score - a.score);
                return fillByBudget(scored.map(s => s.entry), budget);
            }
        }
    }

    // Strategy 3: no embedding support → newest first, fill by budget
    // loadMemoryEntries 返回的数组本来就按 createdAt 升序排好（memory-storage 里排过），
    // 原实现 [...] 克隆 3000 条再 sort、比较器里每次都 new Date() 两个对象（约 7 万次分配），
    // 只是为了从最新往最旧取。这里直接从尾部倒序遍历，语义等价、零分配。
    const picked: MemoryEntry[] = [];
    let used = 0;
    for (let i = longTermEntries.length - 1; i >= 0; i -= 1) {
        const cost = tokenCosts[i];
        if (used + cost > budget) break;
        picked.push(longTermEntries[i]);
        used += cost;
    }
    return picked;
}

export async function retrieveCoreMemoriesForPrompt(
    characterId: string,
    config: MemoryConfig,
): Promise<MemoryEntry[]> {
    const coreEntries = await loadMemoryEntriesByType(characterId, "core");
    if (coreEntries.length === 0) return [];

    // 5200 条全量排序。localeCompare 走完整本地化规则，比原始比较慢 1~2 个数量级；
    // 这里比较的是 ISO 时间戳字符串，字典序即时间序，直接用 > < 比较，语义完全等价。
    // 排序结果按「数组引用 + 长度 + 首尾签名」缓存：记忆库没变动时直接复用，
    // 否则每次生成都要对 5200 条重新全排（实测 150~530ms）。
    const sorted = sortCoreEntriesCached(characterId, coreEntries);

    return fillByBudget(sorted, config.coreMemoryTokenBudget);
}

/**
 * 核心记忆排序结果缓存。
 *
 * 5200 条全量排序在每次生成时都要跑一遍，实测 150~530ms。记忆库在两次生成之间
 * 通常完全没变（只有总结触发时才写），所以按「输入数组引用 + 长度 + 首尾条目签名」
 * 做缓存：三者任一变化就重排，否则直接返回上次排好的数组。
 *
 * 不缓存 MemoryEntry 对象本身，只缓存排好序的引用数组，内存增量可忽略。
 */
// 按角色分槽：原先是全局单槽（一组 key + 一份结果），在几个角色之间来回切时
// 每次都必然未命中，5200 条核心记忆重排一遍（实测 150~530ms）。
// 上限 6 个角色，超出按插入序淘汰最旧的。
const _CORE_SORT_CACHE_MAX = 6;
const _coreSortCache = new Map<string, { key: string; result: MemoryEntry[] }>();

function coreEntrySignature(entry: MemoryEntry): string {
    return `${entry.id}:${entry.metadata?.active ? 1 : 0}:${entry.metadata?.eventDate ?? entry.updatedAt ?? entry.createdAt}`;
}

function sortCoreEntriesCached(characterId: string, coreEntries: MemoryEntry[]): MemoryEntry[] {
    const head = coreEntries.length > 0 ? coreEntrySignature(coreEntries[0]) : "";
    const tail = coreEntries.length > 0 ? coreEntrySignature(coreEntries[coreEntries.length - 1]) : "";
    const key = `${characterId}|${coreEntries.length}|${head}|${tail}`;
    const cachedSlot = _coreSortCache.get(characterId);
    if (cachedSlot && cachedSlot.key === key && cachedSlot.result.length === coreEntries.length) {
        // 命中即刷新 LRU 位置（Map 的 set 不改变已有键的插入序）
        _coreSortCache.delete(characterId);
        _coreSortCache.set(characterId, cachedSlot);
        return cachedSlot.result;
    }
    const sorted = [...coreEntries].sort((a, b) => {
        const aActive = a.metadata?.active ? 1 : 0;
        const bActive = b.metadata?.active ? 1 : 0;
        if (aActive !== bActive) return bActive - aActive;
        const aDate = String(a.metadata?.eventDate ?? a.updatedAt ?? a.createdAt);
        const bDate = String(b.metadata?.eventDate ?? b.updatedAt ?? b.createdAt);
        return bDate > aDate ? 1 : bDate < aDate ? -1 : 0;
    });
    _coreSortCache.delete(characterId);
    _coreSortCache.set(characterId, { key, result: sorted });
    while (_coreSortCache.size > _CORE_SORT_CACHE_MAX) {
        const oldest = _coreSortCache.keys().next();
        if (oldest.done) break;
        _coreSortCache.delete(oldest.value);
    }
    return sorted;
}

/** Pick entries in order until token budget is exhausted. */
function fillByBudget(entries: MemoryEntry[], budget: number): MemoryEntry[] {
    const result: MemoryEntry[] = [];
    let used = 0;
    for (const entry of entries) {
        const tokens = memoryTokenCost(entry);
        if (used + tokens > budget) break;
        result.push(entry);
        used += tokens;
    }
    return result;
}
