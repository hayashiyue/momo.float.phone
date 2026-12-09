// lib/custom-sticker-storage.ts
// Custom sticker pack system.
// Data model: StickerPack[] + assignments (packId → characterId[]).
// Metadata in localStorage, images in IndexedDB (ThemeAssetType "sticker").

import {
    saveThemeAssetFromBlob,
    deleteThemeAsset,
    getThemeAssetDataUrl,
    getThemeAssetMap,
    isAnimatedImageBlob,
    checkAnimatedAssetSize,
    listThemeAssetIdsByType,
} from "./theme-storage";
import { kvGet, kvSet, registerKvMigration, isKvHydrated, registerPostHydrateHook } from "./kv-db";

const PACKS_KEY = "ai_phone_sticker_packs_v1";
const ASSIGN_KEY = "ai_phone_sticker_assign_v1";
registerKvMigration(PACKS_KEY);
registerKvMigration(ASSIGN_KEY);
// 水合完成后自检一次：索引若被写空，从残留或素材库重建，避免表情包永久空白。
registerPostHydrateHook(ensureStickerPacksRecovered);
const STICKER_MAX_SIZE = 200; // px

// ── Types ──

export interface StickerItem {
    id: string;
    name: string;       // name used in [表情包:name]
    assetId: string;    // IndexedDB asset ID (empty when using externalUrl)
    externalUrl?: string; // external image URL (when provided, assetId is unused)
}

export interface StickerPack {
    id: string;
    name: string;
    /** Optional note for the whole pack. Missing on legacy data. */
    note?: string;
    stickers: StickerItem[];
    createdAt: string;
}

/** packId → characterId[] */
type AssignmentMap = Record<string, string[]>;

// ── localStorage helpers ──
// 私改.md 第 17 条：图集索引与角色绑定都是纯 KV JSON，聊天室每条表情包消息都要读一次，
// 没缓存就意味着每张气泡两次全量 JSON.parse。按 raw 字符串引用比对，命中直接返回上次结果。

let _packsMemoRaw: string | null = null;
let _packsMemoResult: StickerPack[] = [];
let _assignMemoRaw: string | null = null;
let _assignMemoResult: AssignmentMap = {};

function readPacks(): StickerPack[] {
    if (typeof window === "undefined") return [];
    try {
        const raw = kvGet(PACKS_KEY);
        if (!raw) return [];
        if (raw === _packsMemoRaw) return _packsMemoResult;
        const parsed = raw ? JSON.parse(raw) : [];
        _packsMemoRaw = raw;
        _packsMemoResult = parsed;
        return parsed;
    } catch { return []; }
}

function writePacks(packs: StickerPack[]): void {
    if (typeof window === "undefined") return;
    // 红线 30：kv 未水合时缓存是空的，「读失败」和「本来没有」无法区分，
    // 此时写盘会把空数组覆盖进 IndexedDB，外链地址/图集配置永久丢失。
    if (!isKvHydrated()) return;
    const next = JSON.stringify(packs);
    kvSet(PACKS_KEY, next);
    _packsMemoRaw = next;
    _packsMemoResult = packs;
}

function readAssignments(): AssignmentMap {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(ASSIGN_KEY);
        if (!raw) return {};
        if (raw === _assignMemoRaw) return _assignMemoResult;
        const parsed = raw ? JSON.parse(raw) : {};
        _assignMemoRaw = raw;
        _assignMemoResult = parsed;
        return parsed;
    } catch { return {}; }
}

function writeAssignments(map: AssignmentMap): void {
    if (typeof window === "undefined") return;
    // 红线 30：未水合禁写盘，否则会把角色绑定关系整表覆盖成空。
    if (!isKvHydrated()) return;
    const next = JSON.stringify(map);
    kvSet(ASSIGN_KEY, next);
    _assignMemoRaw = next;
    _assignMemoResult = map;
}

// ── 自检与无损恢复 ──

let _lastRecoveryNote = "";

function isShellJson(value: string | null): boolean {
    if (value === null) return true;
    const trimmed = value.trim();
    return trimmed === "" || trimmed === "[]" || trimmed === "{}" || trimmed === "null";
}

/**
 * 表情包自检与恢复，水合完成后调用一次。
 *
 * 三层兜底，顺序即优先级：
 * 1. 已有图集 → 不动；
 * 2. localStorage 还有非空残留副本 → 以它为准写回（切版本时旧代码可能写过 "[]"，
 *    所以只接受非空值，空壳一律忽略）；
 * 3. 两边都空 → 扫素材库里仍存在的 sticker 图片，重建成「恢复的表情包」。
 *
 * 第 3 层救不回外链表情：外链地址只存在图集索引 JSON 里，素材库没有对应记录，
 * 索引一旦被写空就无从得知。能救的只有本地上传过的图片。
 */
export async function ensureStickerPacksRecovered(): Promise<void> {
    if (typeof window === "undefined") return;
    if (readPacks().length > 0) return;

    try {
        const residue = window.localStorage.getItem(PACKS_KEY);
        if (!isShellJson(residue) && residue) {
            const parsed: unknown = JSON.parse(residue);
            if (Array.isArray(parsed) && parsed.length > 0) {
                writePacks(parsed as StickerPack[]);
                _lastRecoveryNote = `已从 localStorage 残留恢复 ${parsed.length} 个图集`;
                window.localStorage.removeItem(PACKS_KEY);
                return;
            }
        }
    } catch { /* 残留不可解析，继续走第 3 层 */ }

    try {
        const assetIds = await listThemeAssetIdsByType("sticker");
        if (assetIds.length === 0) {
            _lastRecoveryNote = "图集索引为空，素材库也无 sticker 图片";
            return;
        }
        const recovered: StickerPack = {
            id: `pack_recovered_${Date.now()}`,
            name: "恢复的表情包",
            note: "索引丢失后从本地素材自动重建，外链表情无法恢复",
            stickers: assetIds.map((assetId, index) => ({
                id: `stk_rec_${index}_${assetId.slice(-6)}`,
                name: `恢复表情${index + 1}`,
                assetId,
            })),
            createdAt: new Date().toISOString(),
        };
        writePacks([recovered]);
        _lastRecoveryNote = `已从素材库重建 ${assetIds.length} 张表情`;
    } catch {
        _lastRecoveryNote = "素材库读取失败，未能重建";
    }
}

/** 恢复摘要，供界面展示。 */
export function getStickerRecoveryNote(): string {
    return _lastRecoveryNote;
}

// ── Pack CRUD ──

export function loadStickerPacks(): StickerPack[] {
    return readPacks();
}

/** 图集名称/备注的长度上限：两者都会随备份与云同步走，不设限的话一次粘贴就能把整份索引撑大。 */
export const STICKER_PACK_NAME_MAX = 40;
export const STICKER_PACK_NOTE_MAX = 500;

function cleanPackName(value: string): string {
    return value.trim().slice(0, STICKER_PACK_NAME_MAX);
}

function cleanPackNote(value: string): string {
    return value.trim().slice(0, STICKER_PACK_NOTE_MAX);
}

export function createStickerPack(name: string, note = ""): StickerPack {
    const cleanedNote = cleanPackNote(note);
    const pack: StickerPack = {
        id: `pack_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name: cleanPackName(name),
        // 空备注不落字段，保持与 note?: string 的可选语义一致
        ...(cleanedNote ? { note: cleanedNote } : {}),
        stickers: [],
        createdAt: new Date().toISOString(),
    };
    const packs = readPacks();
    packs.push(pack);
    writePacks(packs);
    return pack;
}

export async function deleteStickerPack(packId: string): Promise<void> {
    const packs = readPacks();
    const idx = packs.findIndex(p => p.id === packId);
    if (idx === -1) return;
    const [removed] = packs.splice(idx, 1);
    writePacks(packs);
    // Remove all sticker assets
    for (const s of removed.stickers) {
        await deleteThemeAsset(s.assetId);
    }
    // Remove assignments
    const assignments = readAssignments();
    delete assignments[packId];
    writeAssignments(assignments);
}

export function renameStickerPack(packId: string, newName: string): void {
    updateStickerPackInfo(packId, { name: newName });
}

/** 一次写完名称与备注：分两次读改写会在中途失败时留下「名字改了、备注没改」的半更新状态。 */
export function updateStickerPackInfo(packId: string, info: { name?: string; note?: string }): void {
    const packs = readPacks();
    const pack = packs.find(p => p.id === packId);
    if (!pack) return;
    if (typeof info.name === "string") {
        const name = cleanPackName(info.name);
        if (!name) return; // 空名字不接受，避免把图集改成无名
        pack.name = name;
    }
    if (typeof info.note === "string") {
        const note = cleanPackNote(info.note);
        if (note) pack.note = note;
        else delete pack.note;
    }
    writePacks(packs);
}

// ── Sticker items within a pack ──

/** GIF 原样保留(不经 canvas 重编码,避免动图变静帧);其余图片走压缩。 */
export async function addStickerToPack(packId: string, name: string, imageBlob: Blob): Promise<StickerItem | null> {
    const packs = readPacks();
    const pack = packs.find(p => p.id === packId);
    if (!pack) return null;
    const prepared = isAnimatedImageBlob(imageBlob) ? imageBlob : await compressStickerImage(imageBlob);
    const assetId = await saveThemeAssetFromBlob(prepared, "sticker");
    const item: StickerItem = {
        id: `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        assetId,
    };
    pack.stickers.push(item);
    writePacks(packs);
    return item;
}

/**
 * 批量添加表情：一次性写入(只触发一次保存),按张回调进度。
 * GIF 原样保留(不经 canvas 重编码,避免动图变静帧);其余图片走压缩。
 * 单张失败只跳过该张,不影响其余。
 */
export async function addStickersToPack(
    packId: string,
    items: { name: string; blob: Blob }[],
    onProgress?: (done: number, total: number) => void,
): Promise<{ added: number; failed: number }> {
    const packs = readPacks();
    const pack = packs.find(p => p.id === packId);
    if (!pack) return { added: 0, failed: items.length };
    let added = 0;
    let failed = 0;
    for (let i = 0; i < items.length; i++) {
        try {
            const src = items[i].blob;
            const prepared = isAnimatedImageBlob(src) ? src : await compressStickerImage(src);
            const assetId = await saveThemeAssetFromBlob(prepared, "sticker");
            pack.stickers.push({
                id: `stk_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`,
                name: items[i].name,
                assetId,
            });
            added++;
        } catch {
            failed++;
        }
        onProgress?.(i + 1, items.length);
    }
    writePacks(packs);
    return { added, failed };
}

/** 上传前预检：通过返回 null，否则返回给用户看的错误文案（目前只有动图体积限制）。 */
export function checkStickerBlob(blob: Blob): string | null {
    return checkAnimatedAssetSize(blob);
}

export function addStickerByUrlToPack(packId: string, name: string, url: string): StickerItem | null {
    const packs = readPacks();
    const pack = packs.find(p => p.id === packId);
    if (!pack) return null;
    const item: StickerItem = {
        id: `stk_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        name,
        assetId: "",
        externalUrl: url,
    };
    pack.stickers.push(item);
    writePacks(packs);
    return item;
}

export function renameStickerInPack(packId: string, stickerId: string, newName: string): void {
    const packs = readPacks();
    const pack = packs.find(p => p.id === packId);
    if (!pack) return;
    const sticker = pack.stickers.find(s => s.id === stickerId);
    if (!sticker) return;
    sticker.name = newName;
    writePacks(packs);
}

export async function removeStickerFromPack(packId: string, stickerId: string): Promise<void> {
    const packs = readPacks();
    const pack = packs.find(p => p.id === packId);
    if (!pack) return;
    const idx = pack.stickers.findIndex(s => s.id === stickerId);
    if (idx === -1) return;
    const [removed] = pack.stickers.splice(idx, 1);
    writePacks(packs);
    if (removed.assetId) await deleteThemeAsset(removed.assetId);
}

// ── Pack ↔ Character assignments ──

export function getPackAssignments(packId: string): string[] {
    return readAssignments()[packId] ?? [];
}

export function togglePackAssignment(packId: string, characterId: string): void {
    const map = readAssignments();
    const list = map[packId] ?? [];
    const idx = list.indexOf(characterId);
    if (idx === -1) {
        list.push(characterId);
    } else {
        list.splice(idx, 1);
    }
    map[packId] = list;
    writeAssignments(map);
}

/** Get all pack IDs assigned to a character. */
export function getCharacterPackIds(characterId: string): string[] {
    const map = readAssignments();
    const result: string[] = [];
    for (const [packId, charIds] of Object.entries(map)) {
        if (charIds.includes(characterId)) result.push(packId);
    }
    return result;
}

/** Get sticker packs assigned to any of these characters, preserving the user's pack order. */
export function loadStickerPacksForCharacters(characterIds: string[]): StickerPack[] {
    const ids = new Set(characterIds.filter(Boolean));
    if (ids.size === 0) return [];
    const assignments = readAssignments();
    return readPacks().filter(pack => {
        const assignedIds = assignments[pack.id] ?? [];
        return assignedIds.some(id => ids.has(id));
    });
}

// ── Character-facing API (used by engines, renderer, emoji panel) ──

/** Aggregate all stickers from packs assigned to this character. */
export function loadCustomStickers(characterId: string): StickerItem[] {
    const packIds = getCharacterPackIds(characterId);
    if (packIds.length === 0) return [];
    const packs = readPacks();
    const result: StickerItem[] = [];
    for (const pid of packIds) {
        const pack = packs.find(p => p.id === pid);
        if (pack) result.push(...pack.stickers);
    }
    return result;
}

/** Get sticker names for prompt injection. */
export function getCustomStickerNames(characterId: string): string {
    const stickers = loadCustomStickers(characterId);
    if (stickers.length === 0) return "无可用表情包，该功能不可用";
    return stickers.map(s => s.name).join("，");
}

/** Get first sticker formatted as [表情包:name], or empty string. */
export function getCustomStickerExample(characterId: string): string {
    const stickers = loadCustomStickers(characterId);
    if (stickers.length === 0) return "";
    return `[表情包:${stickers[0].name}]`;
}

/** Find a custom sticker by name for a given character. */
export function findCustomStickerByName(characterId: string, name: string): StickerItem | undefined {
    return loadCustomStickers(characterId).find(s => s.name === name);
}

/** Resolve a single sticker's image URL from IndexedDB. */
export async function resolveCustomStickerUrl(assetId: string): Promise<string | null> {
    return getThemeAssetDataUrl(assetId);
}

/**
 * Resolve custom sticker URLs for a character → { name: dataUrl }.
 * onlyNames 传入时只解析这几个名字对应的图（进聊天室预热用），
 * 在收集 assetIds 之前就过滤，避免为了 30 个名字把整本图集的 base64 全读进内存。
 */
export async function resolveCustomStickerMap(characterId: string, onlyNames?: string[]): Promise<Record<string, string>> {
    const all = loadCustomStickers(characterId);
    if (all.length === 0) return {};
    const stickers = onlyNames
        ? all.filter(s => onlyNames.includes(s.name))
        : all;
    if (stickers.length === 0) return {};
    const assetIds = stickers.filter(s => s.assetId).map(s => s.assetId);
    const assetMap = assetIds.length > 0 ? await getThemeAssetMap(assetIds) : {};
    const result: Record<string, string> = {};
    for (const s of stickers) {
        if (s.externalUrl) {
            result[s.name] = s.externalUrl;
        } else if (assetMap[s.assetId]) {
            result[s.name] = assetMap[s.assetId];
        }
    }
    return result;
}

/**
 * Resolve all sticker URLs for a pack → { stickerId: dataUrl }.
 * 私改.md 第 25 条：key 必须是 sticker.id 而不是 name —— 同名表情（含空名）
 * 用 name 做 key 会互相覆盖，界面上表现为「有名字但永远显示不出来」。
 * 注意 resolveCustomStickerMap 仍以 name 为 key，因为 StickerBubble 是用
 * 消息里的 [表情包:名字] 反查的，两者用途不同。
 */
export async function resolvePackStickerMap(pack: StickerPack): Promise<Record<string, string>> {
    if (pack.stickers.length === 0) return {};
    const assetIds = pack.stickers.filter(s => s.assetId).map(s => s.assetId);
    const assetMap = assetIds.length > 0 ? await getThemeAssetMap(assetIds) : {};
    const result: Record<string, string> = {};
    for (const s of pack.stickers) {
        if (s.externalUrl) {
            result[s.id] = s.externalUrl;
        } else if (assetMap[s.assetId]) {
            result[s.id] = assetMap[s.assetId];
        }
    }
    return result;
}

// ── Image compression ──

async function compressStickerImage(blob: Blob): Promise<Blob> {
    if (typeof window === "undefined" || typeof createImageBitmap === "undefined") return blob;
    try {
        const bmp = await createImageBitmap(blob);
        const { width, height } = bmp;
        let w = width, h = height;
        if (w > STICKER_MAX_SIZE || h > STICKER_MAX_SIZE) {
            const scale = STICKER_MAX_SIZE / Math.max(w, h);
            w = Math.round(w * scale);
            h = Math.round(h * scale);
        }
        const canvas = new OffscreenCanvas(w, h);
        const ctx = canvas.getContext("2d");
        if (!ctx) return blob;
        ctx.drawImage(bmp, 0, 0, w, h);
        bmp.close();
        return await canvas.convertToBlob({ type: "image/webp", quality: 0.8 });
    } catch {
        return blob;
    }
}
