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

/** ASCII 开头（数字/英文/半角符号）整体排在非 ASCII（中文等）之前 */
export function isAsciiLead(text: string): boolean {
    if (!text) return false;
    const code = text.charCodeAt(0);
    return code < 0x80;
}

/**
 * 名称比较：ASCII 组在前、非 ASCII 组在后，各自组内自然序。
 * 严禁对全体直接用 "zh-CN"——那会把中文排到英文前面。
 */
export function compareLabelAsciiFirst(a: string, b: string): number {
    const aAscii = isAsciiLead(a);
    const bAscii = isAsciiLead(b);
    if (aAscii !== bAscii) return aAscii ? -1 : 1;
    if (aAscii && bAscii) {
        return a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
    }
    return a.localeCompare(b, "zh-CN", { numeric: true });
}

function labelOf(config: ApiConfig): string {
    return config.name || config.defaultModel || config.provider || "";
}

/** "name" 模式排序；"time" 模式直接返回副本（保持存储顺序） */
export function sortApiConfigsByName(configs: ApiConfig[]): ApiConfig[] {
    if (loadApiSortMode() === "time") return [...configs];
    return [...configs].sort((a, b) => compareLabelAsciiFirst(labelOf(a), labelOf(b)));
}

export function sortApiGroupsByName(groups: ApiGroup[]): ApiGroup[] {
    if (loadApiSortMode() === "time") return [...groups];
    return [...groups].sort((a, b) => compareLabelAsciiFirst(a.name, b.name));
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