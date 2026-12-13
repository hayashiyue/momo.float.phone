"use client";

import { useState, useEffect, useCallback, useContext } from "react";
import { Plus, RefreshCw, Rss, AlertCircle, FileEdit, Trash2, X, Check } from "lucide-react";
import { SettingsContext } from "../phone-settings-app";
import type { ApiConfig } from "@/lib/settings-types";
import { isApiConfigBound, loadApiConfigs, removeApiConfigReferences, saveApiConfigs } from "@/lib/settings-storage";
import {
    buildGroupedApiView,
    createApiGroup,
    deleteApiGroupAndRelease,
    loadApiGroups,
    loadApiSortMode,
    moveApiConfigToGroup,
    renameApiGroup,
    saveApiGroups,
    saveApiSortMode,
    sortModelIds,
    toggleApiGroupCollapsed,
    type ApiGroup,
    type ApiSortMode,
} from "@/lib/api-groups";
import { useApiDrag } from "@/lib/use-api-drag";
import { generateEmbedding, isEmbeddingModelName } from "@/lib/memory-embedding";
import { ConfirmDialog } from "@/components/ui/modal";
import { Toggle, Input } from "@/components/ui/form";
import { Alert } from "@/components/ui/feedback";
import { Folder, FolderPlus, Pencil, ChevronRight, ArrowUpDown } from "lucide-react";
import { determineBaseUrl, fetchWithServerProxy, simpleLLMCall } from "@/lib/api-helpers";

const DEFAULT_CONFIGS: ApiConfig[] = [
    {
        id: "default-openai",
        name: "OpenAI 官方",
        provider: "OpenAI",
        apiKey: "",
        defaultModel: "gpt-4o",
        enableNativeTools: true,
        enableImageRecognition: true,
        enableImageGeneration: true,
        preventEmptyGenerateRambling: true,
    }
];

function getNativeToolProtocolLabel(config: ApiConfig): string {
    if (config.provider === "Anthropic" && !config.baseUrl) return "Anthropic";
    if (config.provider === "Google") return "Gemini";
    return "OpenAI-compatible";
}

export function ApiSettings() {
    const { setSubpageRightAction } = useContext(SettingsContext);
    const [configs, setConfigs] = useState<ApiConfig[]>([]);
    const [groups, setGroups] = useState<ApiGroup[]>([]);
    const [sortMode, setSortMode] = useState<ApiSortMode>("name");
    const [editingId, setEditingId] = useState<string | null>(null);
    const [isNewConfig, setIsNewConfig] = useState(false);
    const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
    const [isLoaded, setIsLoaded] = useState(false);
    // 文件夹弹窗：null=关闭；mode 决定新建 / 重命名
    const [groupDialog, setGroupDialog] = useState<{ mode: "create" } | { mode: "rename"; groupId: string; name: string } | null>(null);
    const [confirmDeleteGroupId, setConfirmDeleteGroupId] = useState<string | null>(null);

    // Testing and Fetching states
    const [isFetching, setIsFetching] = useState<Record<string, boolean>>({});
    const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({});
    const [isTesting, setIsTesting] = useState<Record<string, boolean>>({});
    const [testResult, setTestResult] = useState<Record<string, { success: boolean; message: string }>>({});

    // Load from localStorage on mount
    useEffect(() => {
        const loaded = loadApiConfigs();
        if (loaded.length > 0) {
            setConfigs(loaded);
        } else {
            setConfigs(DEFAULT_CONFIGS);
            saveApiConfigs(DEFAULT_CONFIGS);
        }
        setGroups(loadApiGroups());
        setSortMode(loadApiSortMode());
        setIsLoaded(true);
        const onGroupsUpdated = () => setGroups(loadApiGroups());
        const onSortModeChanged = () => setSortMode(loadApiSortMode());
        window.addEventListener("api-groups-updated", onGroupsUpdated);
        window.addEventListener("api-sort-mode-changed", onSortModeChanged);
        return () => {
            window.removeEventListener("api-groups-updated", onGroupsUpdated);
            window.removeEventListener("api-sort-mode-changed", onSortModeChanged);
        };
    }, []);

    const persist = useCallback((newConfigs: ApiConfig[]) => {
        setConfigs(newConfigs);
        saveApiConfigs(newConfigs);
    }, []);

    // 长按拖拽归组：松手落在哪个文件夹区域，就把该 API 归到哪个文件夹
    const { drag, onPointerDown, onPointerMove, onPointerUp } = useApiDrag({
        onDrop: (configId, groupId) => {
            const stored = loadApiConfigs();
            const next = stored.map(config => config.id === configId ? { ...config, groupId } : config);
            saveApiConfigs(next);
            setConfigs(next);
        },
    });

    const handleCreateGroup = () => setGroupDialog({ mode: "create" });
    const handleRenameGroup = (groupId: string, name: string) => setGroupDialog({ mode: "rename", groupId, name });
    const handleToggleSortMode = () => {
        const next: ApiSortMode = sortMode === "name" ? "time" : "name";
        saveApiSortMode(next);
        setSortMode(next);
    };

    const addConfig = useCallback(() => {
        const newConfig: ApiConfig = {
            id: `config-${Date.now()}`,
            name: "新配置",
            provider: "Custom",
            apiKey: "",
            defaultModel: "",
            enableNativeTools: true,
            enableImageRecognition: false,
            enableImageGeneration: false,
            preventEmptyGenerateRambling: true,
        };
        persist([...configs, newConfig]);
        setIsNewConfig(true);
        setEditingId(newConfig.id);
    }, [configs, persist]);

    useEffect(() => {
        setSubpageRightAction("api",
            <button
                onClick={addConfig}
                className="inline-flex h-10 items-center justify-center gap-1.5 whitespace-nowrap rounded-[20px] bg-black px-4 text-xs font-bold text-white shadow-sm transition-all hover:bg-gray-800 hover:shadow-md active:scale-95 focus:outline-none"
            >
                <Plus size={15} strokeWidth={1.8} />
                <span>新增API方案</span>
            </button>
        );
        return () => setSubpageRightAction("api", null);
    }, [addConfig, setSubpageRightAction]);

    const updateConfig = (id: string, updates: Partial<ApiConfig>) => {
        // 隐藏是「暂时不用」的收纳动作，只对未被任何绑定引用的配置开放。
        // 正在用的配置一旦隐藏，下拉里又看不到它，用户就既选不到也取消不了，
        // 绑定被锁死在暗处。UI 上开关已置灰，这里再兜一道，防止其它入口绕过。
        if (updates.hidden === true && isApiConfigBound(id)) return;
        persist(configs.map(c => c.id === id ? { ...c, ...updates } : c));
    };

    const removeConfig = (id: string) => {
        persist(configs.filter(c => c.id !== id));
        removeApiConfigReferences(id);
        const newFetchedModels = { ...fetchedModels };
        delete newFetchedModels[id];
        setFetchedModels(newFetchedModels);

        const newTestResults = { ...testResult };
        delete newTestResults[id];
        setTestResult(newTestResults);
    };

    // Use unified determineBaseUrl from api-helpers

    const fetchModels = async (config: ApiConfig) => {
        setIsFetching(prev => ({ ...prev, [config.id]: true }));
        setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: "" } }));

        try {
            const baseUrl = determineBaseUrl(config);
            if (!baseUrl) throw new Error("缺少 Base URL");
            if (!config.apiKey) throw new Error("缺少 API Key");

            // Gemini 原生协议（/v1beta）：URL 用 ?key= 鉴权，响应是 { models: [{ name }] }
            // OpenAI 兼容（/v1）：Authorization: Bearer + 响应是 { data: [{ id }] }
            const isGoogleNative = config.provider === "Google";
            // 用户常把完整端点填进 Base URL（如 .../v1/embeddings、.../v1/chat/completions），
            // 拼 /models 前剥掉这类端点后缀；已以 /models 结尾则原样使用。
            const modelsBase = baseUrl
                .replace(/\/$/, "")
                .replace(/\/(chat\/completions|completions|embeddings|messages)$/i, "");
            const modelsUrl = /\/models$/i.test(modelsBase) ? modelsBase : `${modelsBase}/models`;
            const url = isGoogleNative
                ? `${modelsUrl}?key=${encodeURIComponent(config.apiKey)}`
                : modelsUrl;
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (!isGoogleNative) headers["Authorization"] = `Bearer ${config.apiKey}`;

            // 走统一出口：开了「服务端转发」的跨域渠道，拉取模型列表同样要由服务端代发，
            // 否则测试连接能过、一拉模型就 Load failed。
            const response = await fetchWithServerProxy(url, { method: "GET", headers }, config.serverProxy === true);

            if (!response.ok) {
                const errorData = await response.json().catch(() => ({}));
                throw new Error(errorData.error?.message || `HTTP error! status: ${response.status}`);
            }

            const data = await response.json();
            let modelNames: string[] = [];
            if (isGoogleNative && Array.isArray(data?.models)) {
                // Gemini 原生：name 可能是 "models/gemini-2.5-pro" 或纯名字
                modelNames = data.models.map((m: { name: string }) => (m.name || "").replace(/^models\//, ""));
            } else if (Array.isArray(data?.data)) {
                modelNames = data.data.map((m: { id: string }) => m.id);
            } else {
                throw new Error("返回数据格式不符合预期");
            }
            // 去重后按统一自然序排列：数字段按真实数值升序（gpt-image-2.5 在 2.6 之前），
            // 不能沿用 localeCompare 的 numeric——它只认整数段，会把 2.6 排到 2.5 前面。
            const orderedModels = sortModelIds(Array.from(new Set(modelNames)));
            setFetchedModels(prev => ({ ...prev, [config.id]: orderedModels }));
            setTestResult(prev => ({ ...prev, [config.id]: { success: true, message: `成功获取 ${modelNames.length} 个模型` } }));
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: `拉取失败: ${msg}` } }));
            setFetchedModels(prev => ({ ...prev, [config.id]: [] }));
        } finally {
            setIsFetching(prev => ({ ...prev, [config.id]: false }));
        }
    };

    const testConnection = async (config: ApiConfig) => {
        if (!config.defaultModel) {
            setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: "请先输入或选择默认模型" } }));
            return;
        }

        setIsTesting(prev => ({ ...prev, [config.id]: true }));
        setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: "" } }));

        try {
            // 向量模型配置：测 /embeddings 端点。原来一律测 /chat/completions，
            // 导致 embedding 配置永远 404「测试失败」。
            if (isEmbeddingModelName(config.defaultModel)) {
                const embedding = await generateEmbedding("你好", config, { throwOnError: true });
                if (!embedding) throw new Error("接口未返回向量数据");
                setTestResult(prev => ({
                    ...prev,
                    [config.id]: { success: true, message: `测试成功! 向量模型可用，维度 ${embedding.length}` },
                }));
                return;
            }
            const result = await simpleLLMCall(
                config,
                [{ role: "user", content: "你好" }],
                // Cap (not spend): reasoning models (deepseek-reasoner / gemini-pro 等) burn
                // tokens on hidden reasoning first, so a tiny cap leaves the visible
                // content empty and the test falsely fails (finishReason=length).
                // 4096 covers heavy thinkers; a "你好" reply still stops well before it.
                { temperature: 0.2, max_tokens: 4096 },
            );
            if (result.error || !result.content) {
                throw new Error(result.error || "模型返回了空内容");
            }
            const reply = result.content.replace(/\s+/g, " ").trim();
            const preview = reply.length > 80 ? `${reply.slice(0, 80)}...` : reply;
            setTestResult(prev => ({
                ...prev,
                [config.id]: { success: true, message: `测试成功! 模型回复: ${preview}` },
            }));
        } catch (error: unknown) {
            const msg = error instanceof Error ? error.message : String(error);
            setTestResult(prev => ({ ...prev, [config.id]: { success: false, message: `测试失败: ${msg}` } }));
        } finally {
            setIsTesting(prev => ({ ...prev, [config.id]: false }));
        }
    };

    const renderConfigCard = (config: ApiConfig) => (
        <div
            key={config.id}
            className="ui-config-card min-w-0 cursor-pointer"
            style={{
                aspectRatio: "3 / 2",
                padding: "12px",
                justifyContent: "space-between",
                // 藏起来的配置压暗，文件夹里一眼能分出哪些当前不参与选择
                opacity: config.hidden === true ? 0.6 : undefined,
            }}
            role="button"
            tabIndex={0}
            aria-label={`编辑 ${config.name || config.provider}`}
            onClick={() => setEditingId(config.id)}
            onKeyDown={(event) => {
                if (event.target !== event.currentTarget) return;
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    setEditingId(config.id);
                }
            }}
            onPointerDown={onPointerDown(config.id, config.name || config.provider || "API")}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
        >
            <div className="min-w-0 flex flex-col gap-1">
                <span className="flex min-w-0 items-center gap-1.5">
                    <span className="truncate text-[calc(14.4px*var(--app-text-scale,1))] font-bold leading-tight text-[var(--c-text-title)]">{config.name || config.provider}</span>
                    {config.hidden === true && (
                        <span className="shrink-0 rounded-[6px] bg-black/10 px-1.5 py-[1px] text-[10px] font-semibold leading-[1.4] text-black/55">已隐藏</span>
                    )}
                </span>
                <span className="menu-desc truncate">{config.defaultModel || config.provider || "未设置模型"}</span>
            </div>
            <div className="flex gap-2 shrink-0 items-center justify-end">
                <button
                    type="button"
                    onClick={(event) => {
                        event.stopPropagation();
                        setEditingId(config.id);
                    }}
                    className="ui-link-btn"
                >
                    <FileEdit size={18} />
                </button>
                <button
                    type="button"
                    onClick={(event) => {
                        event.stopPropagation();
                        setConfirmDeleteId(config.id);
                    }}
                    className="ui-link-btn"
                    data-variant="danger"
                >
                    <Trash2 size={18} />
                </button>
            </div>
        </div>
    );

    if (!isLoaded) return null;

    return (
        <div className="flex flex-col gap-6">
            <div className="flex items-center">
                <h2 className="m-0 mx-2 ts-28 font-bold italic leading-none text-black">API Settings</h2>
            </div>

            {configs.length === 0 && groups.length === 0 ? (
                <div className="ui-empty">
                    <div className="ui-icon-circle">
                        <AlertCircle size={24} />
                    </div>
                    <span className="menu-label font-semibold">没有 API 配置</span>
                    <span className="menu-desc max-w-[240px]">
                        配置 API 密钥和模型以连接到 AI 服务。
                    </span>
                    <button onClick={addConfig} className="ui-btn ui-btn-primary rounded-[20px] mt-2">
                        <Plus size={16} /> 添加配置
                    </button>
                </div>
            ) : (
                <div className="flex flex-col gap-3">
                    <div className="flex justify-end gap-2">
                        <button
                            onClick={handleToggleSortMode}
                            title={sortMode === "name"
                                ? "当前：按名称排序（中文 → 特殊符号 → 英文，组内数字按数值升序）。点击切换为按时间（保持存储顺序）"
                                : "当前：按时间排序（保持存储顺序，configs[0] 仍为默认取值）。点击切换为按名称"}
                            className="api-sort-btn inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-[18px] bg-black/5 px-3 text-xs font-bold text-black transition-all hover:bg-black/10 active:scale-95"
                        >
                            <ArrowUpDown size={14} strokeWidth={1.8} />
                            <span>{sortMode === "name" ? "按名称" : "按时间"}</span>
                        </button>
                        <button
                            onClick={handleCreateGroup}
                            className="api-sort-btn inline-flex h-9 items-center justify-center gap-1.5 whitespace-nowrap rounded-[18px] bg-black/5 px-3 text-xs font-bold text-black transition-all hover:bg-black/10 active:scale-95"
                        >
                            <FolderPlus size={14} strokeWidth={1.8} />
                            <span>新建文件夹</span>
                        </button>
                    </div>

                    {(() => {
                        const view = buildGroupedApiView(configs, groups);
                        return (
                            <div className="api-group-list">
                                {view.groups.map(({ group, configs: groupConfigs }) => (
                                    <section key={group.id} className="api-group" data-api-drop-group={group.id}>
                                        <div
                                            className="api-group-head"
                                            onClick={() => {
                                                toggleApiGroupCollapsed(group.id);
                                                setGroups(loadApiGroups());
                                            }}
                                        >
                                            <Folder size={15} strokeWidth={1.8} />
                                            <span className="api-group-head-title">{group.name}</span>
                                            <span className="api-group-head-count">{groupConfigs.length}</span>
                                            <div className="api-group-head-actions">
                                                <button
                                                    type="button"
                                                    className="ui-link-btn"
                                                    aria-label="重命名文件夹"
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        handleRenameGroup(group.id, group.name);
                                                    }}
                                                >
                                                    <Pencil size={15} />
                                                </button>
                                                <button
                                                    type="button"
                                                    className="ui-link-btn"
                                                    data-variant="danger"
                                                    aria-label="删除文件夹"
                                                    onClick={(event) => {
                                                        event.stopPropagation();
                                                        setConfirmDeleteGroupId(group.id);
                                                    }}
                                                >
                                                    <Trash2 size={15} />
                                                </button>
                                                <ChevronRight
                                                    size={15}
                                                    style={{
                                                        transform: group.collapsed ? "rotate(0deg)" : "rotate(90deg)",
                                                        transition: "transform 0.2s ease",
                                                    }}
                                                />
                                            </div>
                                        </div>
                                        {!group.collapsed && (
                                            groupConfigs.length > 0 ? (
                                                <div className="api-group-body">
                                                    {groupConfigs.map(renderConfigCard)}
                                                </div>
                                            ) : (
                                                <div className="api-group-empty">长按左侧 API 卡片拖到这里</div>
                                            )
                                        )}
                                    </section>
                                ))}

                                <section className="api-ungrouped-zone" data-api-drop-group="">
                                    <div className="api-ungrouped-title">未分组</div>
                                    {view.ungrouped.length > 0 ? (
                                        <div className="grid grid-cols-2 gap-3">
                                            {view.ungrouped.map(renderConfigCard)}
                                        </div>
                                    ) : (
                                        <div className="api-group-empty">没有未分组的 API</div>
                                    )}
                                </section>
                            </div>
                        );
                    })()}
                </div>
            )}

            {editingId && (
                <div className="modal-overlay modal-overlay-bottom">
                    <div className="modal-sheet" data-ui="modal-sheet">
                        <div className="modal-header" data-ui="modal-header">
                            <button onClick={() => { if (isNewConfig && editingId) removeConfig(editingId); setIsNewConfig(false); setEditingId(null); }} className="modal-header-btn modal-header-btn-muted"><X size={18} /></button>
                            <span className="modal-header-title">{isNewConfig ? "添加配置" : "编辑配置"}</span>
                            <button onClick={() => { setIsNewConfig(false); setEditingId(null); }} className="modal-header-btn modal-header-btn-action"><Check size={18} /></button>
                        </div>

                        <div className="modal-body hide-scrollbar flex flex-col gap-4 pb-10" data-ui="modal-body">
                            {(() => {
                                const config = configs.find(c => c.id === editingId);
                                if (!config) return null;
                                return (
                                    <>
                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">配置名称 (Name)</label>
                                            <Input
                                                type="text"
                                                value={config.name || ""}
                                                onChange={(e) => updateConfig(config.id, { name: e.target.value })}
                                                placeholder="例如: 我的 OpenAI"
                                            />
                                        </div>

                                        {/* 所属文件夹：紧贴配置名称下方，属于「这条配置归到哪」而不是服务商信息 */}
                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">所属文件夹</label>
                                            <select
                                                value={config.groupId || ""}
                                                onChange={(e) => {
                                                    const nextGroupId = e.target.value || undefined;
                                                    const stored = loadApiConfigs();
                                                    const next = stored.map(item => item.id === config.id ? { ...item, groupId: nextGroupId } : item);
                                                    saveApiConfigs(next);
                                                    setConfigs(next);
                                                }}
                                                className="ui-select"
                                            >
                                                <option value="">未分组</option>
                                                {groups.map(group => (
                                                    <option key={group.id} value={group.id}>{group.name}</option>
                                                ))}
                                            </select>
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">服务商 (Provider)</label>
                                            <select
                                                value={config.provider}
                                                onChange={(e) => updateConfig(config.id, { provider: e.target.value })}
                                                className="ui-select"
                                            >
                                                <option value="OpenAI">OpenAI</option>
                                                <option value="Anthropic">Anthropic</option>
                                                <option value="Google">Google Gemini</option>
                                                <option value="DeepSeek">DeepSeek</option>
                                                <option value="Groq">Groq</option>
                                                <option value="OpenRouter">OpenRouter</option>
                                                <option value="Moonshot">Kimi (Moonshot)</option>
                                                <option value="Zhipu">Zhipu (GLM)</option>
                                                <option value="SiliconFlow">SiliconFlow</option>
                                                <option value="TogetherAI">Together AI</option>
                                                <option value="Custom">自定义 (Custom)</option>
                                            </select>
                                        </div>

                                        {/* Custom 必填 Base URL；其他 provider 可选填中转站地址 */}
                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">
                                                Base URL {config.provider === "Custom" ? "（必填）" : "（可选，留空用官方端点）"}
                                                {config.provider === "Google" && (
                                                    <span style={{ color: "#888", marginLeft: 6, fontSize: "0.85em" }}>
                                                        中转站填 https://xxx/v1beta 走原生协议
                                                    </span>
                                                )}
                                            </label>
                                            <Input
                                                type="url"
                                                value={config.baseUrl || ""}
                                                onChange={(e) => updateConfig(config.id, { baseUrl: e.target.value })}
                                                placeholder={
                                                    config.provider === "Custom"
                                                        ? "https://api.example.com/v1"
                                                        : config.provider === "Google"
                                                            ? "https://your-proxy.example.com/v1beta"
                                                            : "默认用官方端点，留空即可"
                                                }
                                            />
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">API Key</label>
                                            <Input
                                                type="password"
                                                value={config.apiKey}
                                                onChange={(e) => updateConfig(config.id, { apiKey: e.target.value })}
                                                placeholder="sk-..."
                                            />
                                        </div>

                                        <div className="flex flex-col gap-1">
                                            <label className="menu-desc ml-1">默认模型 (Default Model)</label>
                                            <div className="flex gap-2">
                                                {fetchedModels[config.id] && fetchedModels[config.id].length > 0 ? (
                                                    <select
                                                        value={config.defaultModel}
                                                        onChange={(e) => updateConfig(config.id, { defaultModel: e.target.value })}
                                                        className="ui-select flex-1"
                                                    >
                                                        <option value="">请选择模型...</option>
                                                        {fetchedModels[config.id].map(m => (
                                                            <option key={m} value={m}>{m}</option>
                                                        ))}
                                                    </select>
                                                ) : (
                                                    <input
                                                        type="text"
                                                        value={config.defaultModel}
                                                        onChange={(e) => updateConfig(config.id, { defaultModel: e.target.value })}
                                                        placeholder="gpt-4o, claude-3-opus..."
                                                        className="ui-input flex-1"
                                                    />
                                                )}
                                            </div>
                                        </div>

                                        <div className="flex gap-3 mt-1">
                                            <button
                                                onClick={() => fetchModels(config)}
                                                disabled={isFetching[config.id]}
                                                className="ui-btn ui-btn ui-btn-soft-action flex-1"
                                            >
                                                <RefreshCw size={16} className={isFetching[config.id] ? "animate-spin" : ""} />
                                                {isFetching[config.id] ? "拉取中..." : "拉取模型列表"}
                                            </button>

                                            <button
                                                onClick={() => testConnection(config)}
                                                disabled={isTesting[config.id]}
                                                className="ui-btn ui-btn ui-btn-success flex-1"
                                            >
                                                <Rss size={16} className={isTesting[config.id] ? "animate-spin" : ""} />
                                                {isTesting[config.id] ? "测试中..." : "测试连接"}
                                            </button>
                                        </div>

                                        {testResult[config.id] && testResult[config.id].message && (
                                            <Alert variant={testResult[config.id].success ? "success" : "danger"}>
                                                <AlertCircle size={16} className="mt-[2px] shrink-0" />
                                                <span className="break-all leading-[1.5]">{testResult[config.id].message}</span>
                                            </Alert>
                                        )}

                                        <div
                                            className="ui-toggle-row mt-2 overflow-visible"
                                            style={{ display: "block", position: "relative", height: "auto", flexShrink: 0, padding: "14px 76px 14px 16px" }}
                                        >
                                            <span className="menu-label font-medium">启用原生工具调用</span>
                                            <span className="menu-desc whitespace-normal break-words leading-[1.45]">
                                                开启后自动选择该服务商可用的原生工具格式（当前：{getNativeToolProtocolLabel(config)}）；关闭后使用文本动作协议。
                                            </span>
                                            <span style={{ position: "absolute", top: 0, bottom: 0, right: 16, display: "flex", alignItems: "center" }}>
                                                <Toggle
                                                    checked={config.enableNativeTools !== false}
                                                    onChange={(v) => updateConfig(config.id, { enableNativeTools: v })}
                                                />
                                            </span>
                                        </div>

                                        <div className="ui-toggle-row mt-2">
                                            <span className="menu-label font-medium">启用图像识别</span>
                                            <Toggle checked={config.enableImageRecognition} onChange={(v) => updateConfig(config.id, { enableImageRecognition: v })} />
                                        </div>

                                        <div className="ui-toggle-row mt-2">
                                            <span className="flex min-w-0 flex-col">
                                                <span className="menu-label font-medium">防胡言乱语</span>
                                                <span className="menu-desc">防止没有用户输入时胡言乱语</span>
                                            </span>
                                            <Toggle
                                                checked={config.preventEmptyGenerateRambling === true}
                                                onChange={(v) => updateConfig(config.id, { preventEmptyGenerateRambling: v })}
                                            />
                                        </div>

                                        <div
                                            className="ui-toggle-row mt-2 overflow-visible"
                                            style={{ display: "block", position: "relative", height: "auto", flexShrink: 0, padding: "14px 76px 14px 16px" }}
                                        >
                                            <span className="menu-label font-medium">服务端转发</span>
                                            <span className="menu-desc whitespace-normal break-words leading-[1.45]">
                                                该渠道浏览器直连报 Load failed（跨域被挡）时开启：请求改由本站 /api/llm-proxy 代发。原生 App 能连、这里连不上，就是这个问题。
                                            </span>
                                            <span style={{ position: "absolute", top: 0, bottom: 0, right: 16, display: "flex", alignItems: "center" }}>
                                                <Toggle
                                                    checked={config.serverProxy === true}
                                                    onChange={(v) => updateConfig(config.id, { serverProxy: v })}
                                                />
                                            </span>
                                        </div>

                                        <div
                                            className="ui-toggle-row mt-2 overflow-visible"
                                            style={{ display: "block", position: "relative", height: "auto", flexShrink: 0, padding: "14px 76px 14px 16px" }}
                                        >
                                            <span className="menu-label font-medium">隐藏此 API</span>
                                            <span className="menu-desc whitespace-normal break-words leading-[1.45]">
                                                {isApiConfigBound(config.id)
                                                    ? "该 API 正在被绑定使用，无法隐藏。请先在「配置绑定」里把它换成别的 API，再来这里隐藏。"
                                                    : "开启后所有「选 API / 选模型」下拉都不再列出它，配置与令牌仍保留在这里可改。"}
                                            </span>
                                            <span style={{ position: "absolute", top: 0, bottom: 0, right: 16, display: "flex", alignItems: "center" }}>
                                                <Toggle
                                                    checked={config.hidden === true}
                                                    disabled={config.hidden !== true && isApiConfigBound(config.id)}
                                                    onChange={(v) => updateConfig(config.id, { hidden: v })}
                                                />
                                            </span>
                                        </div>

                                    </>
                                )
                            })()}
                        </div>
                    </div>
                </div>
            )}

            {confirmDeleteId && (
                <ConfirmDialog
                    title="确认删除？"
                    message="删除配置后无法恢复。是否继续？"
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="确认删除"
                    cancelLabel="取消"
                    onConfirm={() => {
                        removeConfig(confirmDeleteId);
                        setConfirmDeleteId(null);
                    }}
                    onCancel={() => setConfirmDeleteId(null)}
                />
            )}

            {groupDialog && (
                <div className="modal-overlay modal-overlay-bottom">
                    <div className="modal-sheet" data-ui="modal-sheet">
                        <div className="modal-header" data-ui="modal-header">
                            <button onClick={() => setGroupDialog(null)} className="modal-header-btn modal-header-btn-muted"><X size={18} /></button>
                            <span className="modal-header-title">{groupDialog.mode === "create" ? "新建文件夹" : "重命名文件夹"}</span>
                            <button
                                onClick={() => {
                                    const input = document.getElementById("api-group-name-input") as HTMLInputElement | null;
                                    const name = input?.value?.trim();
                                    if (!name) return;
                                    if (groupDialog.mode === "create") {
                                        createApiGroup(name);
                                    } else {
                                        renameApiGroup(groupDialog.groupId, name);
                                    }
                                    setGroups(loadApiGroups());
                                    setGroupDialog(null);
                                }}
                                className="modal-header-btn modal-header-btn-action"
                            >
                                <Check size={18} />
                            </button>
                        </div>
                        <div className="modal-body hide-scrollbar flex flex-col gap-4 pb-10" data-ui="modal-body">
                            <div className="flex flex-col gap-1">
                                <label className="menu-desc ml-1">文件夹名称</label>
                                <Input
                                    id="api-group-name-input"
                                    type="text"
                                    defaultValue={groupDialog.mode === "rename" ? groupDialog.name : ""}
                                    placeholder="例如：主力 / 备用 / 向量"
                                />
                            </div>
                            <p className="menu-desc leading-[1.5]">
                                文件夹只影响展示分组，不会改变 API 的存储顺序与默认取值（configs[0]）。
                            </p>
                        </div>
                    </div>
                </div>
            )}

            {confirmDeleteGroupId && (
                <ConfirmDialog
                    title="删除文件夹？"
                    message="文件夹内的 API 会回到「未分组」，不会被删除。是否继续？"
                    icon={AlertCircle}
                    variant="danger"
                    confirmLabel="确认删除"
                    cancelLabel="取消"
                    onConfirm={() => {
                        // 必须传 loadApiConfigs() 的原始顺序：deleteApiGroupAndRelease 会整份落库，
                        // 传排序后的展示副本会把名称序持久化、连带改掉 configs[0] 的默认取值。
                        const stored = loadApiConfigs();
                        deleteApiGroupAndRelease(confirmDeleteGroupId, stored);
                        setGroups(loadApiGroups());
                        setConfigs(loadApiConfigs());
                        setConfirmDeleteGroupId(null);
                    }}
                    onCancel={() => setConfirmDeleteGroupId(null)}
                />
            )}

            {drag && (
                <div
                    className="api-drag-ghost"
                    data-over-target={drag.targetGroupId !== null ? "true" : undefined}
                    style={{ left: drag.x, top: drag.y }}
                >
                    <div className="api-drag-ghost-card">{drag.label}</div>
                </div>
            )}
        </div>
    );
}
