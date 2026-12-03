// lib/api-groups.ts
// API 文件夹（分组收纳）+ 列表排序模式。
// 铁律：排序与文件夹都是「纯展示」，saveApiConfigs / saveApiGroups 始终按原始数组顺序落库，
// configs[0] 的默认取值、拖拽排序结果、文件夹归属都不受影响。

import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import type { ApiConfig } from "./settings-types";

export type ApiGroup = { id: string; name: string; collapsed?: boolean };
export type ApiSortMode = "name" | "time";

export const API_GROUPS_KEY = "ai_phone_api_groups_v1";
export const API_SORT_MODE_KEY = "ai_phone_api_sort_mode_v1";

registerKvMigration(API_GROUPS_KEY);
registerKvMigration(API_SORT_MODE_KEY);

// ── 排序模式 ──────────────────────────────────────────────

let _sortModeCache: ApiSortMode | null = null;

export function loadApiSortMode(): ApiSortMode {
    if (_sortModeCache) return _sortModeCache;
    try {
        const raw = kvGet(API_SORT_MODE_KEY);
        if (raw === "time" || raw === "name") {
            _sortModeCache = raw;
            return raw;
        }
    } catch {
        // ignore
    }
    return "name";
}

export function saveApiSortMode(mode: ApiSortMode): void {
    _sortModeCache = mode;
    try {
        kvSet(API_SORT_MODE_KEY, mode);
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("api-sort-mode-changed"));
        }
    } catch {
        // ignore
    }
}

/**
 * 首字符分组：0 = 英文/数字，1 = 特殊符号，2 = 中文。
 * 列表整体顺序就是 英文/数字 → 特殊符号 → 中文。
 */
function labelClassRank(text: string): number {
    if (!text) return 2;
    const code = text.charCodeAt(0);
    // ASCII 字母与数字 → 英文组（排最前）
    if ((code >= 0x30 && code <= 0x39)
        || (code >= 0x41 && code <= 0x5a)
        || (code >= 0x61 && code <= 0x7a)) return 0;
    // 统一表意文字（含扩展 A、兼容区）、假名、谚文 → 中文组（排最后）
    if ((code >= 0x4e00 && code <= 0x9fff)
        || (code >= 0x3400 && code <= 0x4dbf)
        || (code >= 0xf900 && code <= 0xfaff)
        || (code >= 0x3040 && code <= 0x30ff)
        || (code >= 0xac00 && code <= 0xd7af)) return 2;
    // 其余（半角/全角标点、emoji 等）→ 特殊符号组
    return 1;
}

/** 切成「数字段（允许小数点）」与「非数字段」，交替排列 */
function splitNumericSegments(text: string): string[] {
    return text.split(/(\d+(?:\.\d+)?)/);
}

function isNumericSegment(segment: string): boolean {
    return segment.length > 0 && /^\d/.test(segment) && Number.isFinite(Number(segment));
}

/**
 * 名称比较：英文/数字 → 特殊符号 → 中文，组内自然序。
 *
 * 数字段一律按真实数值升序比较，不走 localeCompare 的 numeric：
 * localeCompare 只认整数段、不认小数点，会把 gpt-image-2.6 的 "2.6" 拆成 2|.|6，
 * 结果把 0.1 排到 0.09 前面、把 2.6 排到 2.5 前面。这里必须用 Number 直接比大小，
 * 保证 0.09 < 0.1 < 0.12、2 < 10、gpt-image-2.5 < gpt-image-2.6。
 */
export function compareLabelNatural(a: string, b: string): number {
    const rankA = labelClassRank(a);
    const rankB = labelClassRank(b);
    if (rankA !== rankB) return rankA - rankB;

    const segmentsA = splitNumericSegments(a);
    const segmentsB = splitNumericSegments(b);
    const shared = Math.min(segmentsA.length, segmentsB.length);
    for (let i = 0; i < shared; i += 1) {
        const segA = segmentsA[i];
        const segB = segmentsB[i];
        if (segA === segB) continue;
        const numA = isNumericSegment(segA);
        const numB = isNumericSegment(segB);
        if (numA && numB) {
            const valueA = Number(segA);
            const valueB = Number(segB);
            if (valueA !== valueB) return valueA - valueB;
            // 数值相等（如 0.1 与 0.10）时用长度定序，保证结果稳定
            if (segA.length !== segB.length) return segA.length - segB.length;
            continue;
        }
        return segA.localeCompare(segB, "zh-CN", { numeric: true, sensitivity: "base" });
    }
    return segmentsA.length - segmentsB.length;
}

/** 兼容旧调用名 */
export const compareLabelAsciiFirst = compareLabelNatural;

function labelOf(config: ApiConfig): string {
    return config.name || config.defaultModel || config.provider || "";
}

/** "name" 模式排序；"time" 模式直接返回副本（保持存储顺序） */
export function sortApiConfigsByName(configs: ApiConfig[]): ApiConfig[] {
    if (loadApiSortMode() === "time") return [...configs];
    return [...configs].sort((a, b) => compareLabelNatural(labelOf(a), labelOf(b)));
}

export function sortApiGroupsByName(groups: ApiGroup[]): ApiGroup[] {
    if (loadApiSortMode() === "time") return [...groups];
    return [...groups].sort((a, b) => compareLabelNatural(a.name, b.name));
}

/**
 * 模型 ID 自然序：模型名基本是英文，不套中文分组规则，但仍必须按真实数值升序
 * （gpt-image-2.5 在 gpt-image-2.6 之前），不能沿用 localeCompare 的 numeric。
 */
export function sortModelIds(models: string[]): string[] {
    return [...models].sort((a, b) => compareLabelNatural(a, b));
}

// ── 文件夹 ──────────────────────────────────────────────

export function loadApiGroups(): ApiGroup[] {
    try {
        const raw = kvGet(API_GROUPS_KEY);
        if (!raw) return [];
        const parsed: unknown = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item): item is ApiGroup =>
            Boolean(item) && typeof item === "object"
            && typeof (item as ApiGroup).id === "string"
            && typeof (item as ApiGroup).name === "string");
    } catch {
        return [];
    }
}

export function saveApiGroups(groups: ApiGroup[]): void {
    try {
        kvSet(API_GROUPS_KEY, JSON.stringify(groups));
        if (typeof window !== "undefined") {
            window.dispatchEvent(new CustomEvent("api-groups-updated"));
        }
    } catch {
        // ignore
    }
}

export function createApiGroup(name: string): ApiGroup {
    const group: ApiGroup = { id: `grp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, name };
    saveApiGroups([...loadApiGroups(), group]);
    return group;
}

export function renameApiGroup(groupId: string, name: string): void {
    saveApiGroups(loadApiGroups().map(group => group.id === groupId ? { ...group, name } : group));
}

export function toggleApiGroupCollapsed(groupId: string): void {
    saveApiGroups(loadApiGroups().map(group => group.id === groupId ? { ...group, collapsed: !group.collapsed } : group));
}

/** 删文件夹仅释放内部 API 回未分组，不删配置 */
export function deleteApiGroupAndRelease(groupId: string, configs: ApiConfig[]): void {
    saveApiGroups(loadApiGroups().filter(group => group.id !== groupId));
    const released = configs.map(config => config.groupId === groupId ? { ...config, groupId: undefined } : config);
    saveApiConfigsRaw(released);
}

export function moveApiConfigToGroup(configId: string, groupId: string | undefined, configs: ApiConfig[]): void {
    saveApiConfigsRaw(configs.map(config => config.id === configId ? { ...config, groupId } : config));
}

// 直接落库（不经 settings-storage，避免循环依赖）：调用方传入的已是原始顺序数组。
// 键名与 settings-storage.ts 的 API_CONFIGS_KEY 保持一致。
const API_CONFIGS_KEY_LOCAL = "ai_phone_api_configs_v1";

function saveApiConfigsRaw(configs: ApiConfig[]): void {
    kvSet(API_CONFIGS_KEY_LOCAL, JSON.stringify(configs));
    // 与 settings-storage 的 saveApiConfigs 保持同一套通知：
    // 拖拽归组 / 删除文件夹释放后，快捷球与绑定页要能立刻读到新的归属。
    if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("settings-bindings-updated"));
    }
}

export type GroupedApiView = {
    groups: { group: ApiGroup; configs: ApiConfig[] }[];
    ungrouped: ApiConfig[];
};

/** 按文件夹分组视图：文件夹顺序与组内 API 顺序都遵循当前排序模式 */
export function buildGroupedApiView(configs: ApiConfig[], groups: ApiGroup[]): GroupedApiView {
    const sortedGroups = sortApiGroupsByName(groups);
    const sortedConfigs = sortApiConfigsByName(configs);
    const view: GroupedApiView = { groups: [], ungrouped: [] };
    for (const group of sortedGroups) {
        view.groups.push({ group, configs: sortedConfigs.filter(config => config.groupId === group.id) });
    }
    view.ungrouped = sortedConfigs.filter(config => !config.groupId || !groups.some(group => group.id === config.groupId));
    return view;
}