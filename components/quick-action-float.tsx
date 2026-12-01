"use client";

import { OPEN_FLOATING_TOOL } from "@/lib/roleplay-discussion";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type CSSProperties } from "react";
import { BookOpen, Check, ChevronDown, ChevronRight, Code2, FlaskConical, Folder, FolderPlus, ImageIcon, Loader2, RefreshCw, SlidersHorizontal, UserRound, X } from "lucide-react";
import { CHAT_APP_SETTINGS_UPDATED_EVENT, loadChatAppSettings } from "@/lib/chat-storage";
import {
    getFloatingDockState,
    subscribeFloatingDockState,
    expandFloatingDock,
    collapseFloatingDock,
    setFloatingDockAnchor,
    setActiveFloatingTool,
    clampFloatingDockAnchor,
} from "@/lib/floating-dock-store";
import {
    getCharacterBinding,
    loadApiConfigs,
    loadBindingConfig,
    loadWorldBooks,
    saveBindingConfig,
    saveApiConfigs,
    setCharacterBinding,
    loadImageGenerationSettings,
    saveImageGenerationSettings,
} from "@/lib/settings-storage";
import type { ApiConfig, BindingConfig, BindingSlot, WorldBookConfig, ImageGenerationSettings } from "@/lib/settings-types";
import { buildGroupedApiView, createApiGroup, loadApiGroups, sortApiConfigsByName, sortModelIds, type ApiGroup } from "@/lib/api-groups";
import { useApiDrag } from "@/lib/use-api-drag";
import { applyImageGenerationBinding, getActiveImageGenerationBindingId, getImageGenerationBindingOptions } from "@/lib/image-generation-binding";
import { fetchImageGenerationModels, fetchNovelAiModels, filterLikelyImageModels, generateImageFromConfiguredApi } from "@/lib/image-generation-service";
import { NOVELAI_COMMON_MODELS } from "@/lib/novelai-image-config";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { determineBaseUrl, simpleLLMCall } from "@/lib/api-helpers";
import { generateEmbedding, isEmbeddingModelName } from "@/lib/memory-embedding";

type QuickScope = "global" | "character";
type FloatingPosition = { left: number; top: number };
type PopoverPosition = { left: number; top: number };
type FloatingDragState = {
    pointerId: number;
    startClientX: number;
    startClientY: number;
    left: number;
    top: number;
    maxLeft: number;
    maxTop: number;
    moved: boolean;
};

const EMPTY_BINDING_CONFIG: BindingConfig = { globalDefaults: {}, characterBindings: [] };

function clampFloatingPosition(value: number, max: number): number {
    return Math.min(Math.max(12, value), max);
}

function itemName<T extends { id: string; name?: string }>(items: T[], id?: string): string {
    if (!id) return "";
    return items.find(item => item.id === id)?.name || "已删除的配置";
}

function getStatusSafeTop(element: HTMLElement): number {
    const raw = window.getComputedStyle(element).getPropertyValue("--safe-area-top");
    const safeAreaTop = Number.parseFloat(raw);
    return Math.max(72, (Number.isFinite(safeAreaTop) ? safeAreaTop : 48) + 18);
}

export function QuickActionFloat({ combined = false }: { combined?: boolean } = {}) {
    const [enabled, setEnabled] = useState(false);
    const [open, setOpen] = useState(false);
    const [scope, setScope] = useState<QuickScope>("global");
    const [selectedCharId, setSelectedCharId] = useState("");
    const [config, setConfig] = useState<BindingConfig>(EMPTY_BINDING_CONFIG);
    const [apiConfigs, setApiConfigs] = useState<ApiConfig[]>([]);
    const [apiGroups, setApiGroups] = useState<ApiGroup[]>([]);
    // 折叠状态是面板内临时态：默认全折叠，当前正在用的 API 所在文件夹自动展开；
    // 每关一次面板就复位（设置页的折叠才是持久化的）
    const [groupCollapsedOverride, setGroupCollapsedOverride] = useState<Record<string, boolean>>({});
    const [worldBooks, setWorldBooks] = useState<WorldBookConfig[]>([]);
    const [characters, setCharacters] = useState<Character[]>([]);
    const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({});
    const [modelBusy, setModelBusy] = useState<null | "fetch" | "test">(null);
    const [modelStatus, setModelStatus] = useState<{ success: boolean; message: string } | null>(null);
    const [imageSettings, setImageSettings] = useState<ImageGenerationSettings>(loadImageGenerationSettings);
    const [imageModels, setImageModels] = useState<Record<string, string[]>>({});
    const [imageBusy, setImageBusy] = useState<null | "fetch" | "test">(null);
    const imageBusyRef = useRef(false);
    const [imageStatuses, setImageStatuses] = useState<Record<string, { success: boolean; message: string }>>({});
    const [imagePreview, setImagePreview] = useState<{ key: string; url: string } | null>(null);
    const [floatingPosition, setFloatingPosition] = useState<FloatingPosition | null>(null);
    const [popoverPosition, setPopoverPosition] = useState<PopoverPosition | null>(null);
    const [draggingFloatingButton, setDraggingFloatingButton] = useState(false);
    const [floatingDockEnabled, setFloatingDockEnabled] = useState(false);
    const [promptViewerEnabled, setPromptViewerEnabled] = useState(false);
    const dockState = useSyncExternalStore(subscribeFloatingDockState, getFloatingDockState, getFloatingDockState);
    const layerRef = useRef<HTMLDivElement | null>(null);
    const floatingButtonRef = useRef<HTMLButtonElement | null>(null);
    const floatingDragRef = useRef<FloatingDragState | null>(null);
    const suppressFloatingClickRef = useRef(false);

    const handleClose = useCallback(() => {
        setOpen(false);
        if (floatingDockEnabled) {
            collapseFloatingDock();
        }
    }, [floatingDockEnabled]);

    const reloadData = useCallback(() => {
        const nextCharacters = loadCharacters();
        setConfig(loadBindingConfig());
        // 展示按名称排序；写回仍以 loadApiConfigs() 原始顺序为骨架（见 updateApiModel）
        setApiConfigs(sortApiConfigsByName(loadApiConfigs()));
        setApiGroups(loadApiGroups());
        setImageSettings(loadImageGenerationSettings());
        setWorldBooks(loadWorldBooks());
        setCharacters(nextCharacters);
        setSelectedCharId(prev => {
            if (prev && nextCharacters.some(character => character.id === prev)) return prev;
            return nextCharacters[0]?.id || "";
        });
    }, []);

    useEffect(() => {
        const syncEnabled = (event?: Event) => {
            const detail = (event as CustomEvent | undefined)?.detail;
            const settings = loadChatAppSettings();
            const nextEnabled = typeof detail?.quickActionEnabled === "boolean"
                ? detail.quickActionEnabled
                : settings.quickActionEnabled === true;
            setEnabled(nextEnabled);
            setPromptViewerEnabled(typeof detail?.promptViewerEnabled === "boolean" ? detail.promptViewerEnabled : settings.promptViewerEnabled === true);
            setFloatingDockEnabled(typeof detail?.floatingDockEnabled === "boolean" ? detail.floatingDockEnabled : settings.floatingDockEnabled === true);
            if (!nextEnabled) setOpen(false);
        };
        syncEnabled();
        window.addEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, syncEnabled);
        return () => window.removeEventListener(CHAT_APP_SETTINGS_UPDATED_EVENT, syncEnabled);
    }, []);

    useEffect(() => {
        if (!enabled) return;
        reloadData();
        const handleBindingsUpdated = () => reloadData();
        const handleFocus = () => reloadData();
        window.addEventListener("settings-bindings-updated", handleBindingsUpdated);
        window.addEventListener("settings-image-generation-updated", handleBindingsUpdated);
        window.addEventListener("focus", handleFocus);
        // 在设置页切换「按名称 / 按时间」后，悬浮球的列表顺序也要同步刷新
        window.addEventListener("api-sort-mode-changed", handleBindingsUpdated);
        window.addEventListener("api-groups-updated", handleBindingsUpdated);
        return () => {
            window.removeEventListener("settings-bindings-updated", handleBindingsUpdated);
            window.removeEventListener("settings-image-generation-updated", handleBindingsUpdated);
            window.removeEventListener("focus", handleFocus);
            window.removeEventListener("api-sort-mode-changed", handleBindingsUpdated);
            window.removeEventListener("api-groups-updated", handleBindingsUpdated);
        };
    }, [enabled, reloadData]);

    useEffect(() => {
        if (!open) return;
        const handlePointerDown = (event: PointerEvent) => {
            if (!layerRef.current?.contains(event.target as Node)) {
                handleClose();
            }
        };
        document.addEventListener("pointerdown", handlePointerDown);
        return () => document.removeEventListener("pointerdown", handlePointerDown);
    }, [open, handleClose]);

    useEffect(() => {
        if (!floatingDockEnabled || !dockState.isExpanded || open) return;
        const handleOutside = (e: PointerEvent) => {
            const target = e.target as HTMLElement | null;
            if (!target?.closest(".prompt-viewer-float-button")) {
                collapseFloatingDock();
            }
        };
        const timer = setTimeout(() => {
            document.addEventListener("pointerdown", handleOutside);
        }, 60);
        return () => {
            clearTimeout(timer);
            document.removeEventListener("pointerdown", handleOutside);
        };
    }, [floatingDockEnabled, dockState.isExpanded, open]);

    // 贴边坐标是按像素持久化的，换了视口尺寸要先夹回屏幕内，否则球可能落在屏幕外碰不到
    useLayoutEffect(() => {
        if (!floatingDockEnabled) return;
        const layer = layerRef.current;
        if (!layer) return;
        const apply = () => {
            const rect = layer.getBoundingClientRect();
            clampFloatingDockAnchor(rect.width, rect.height);
        };
        apply();
        window.addEventListener("resize", apply);
        return () => window.removeEventListener("resize", apply);
    }, [floatingDockEnabled, enabled]);

    useLayoutEffect(() => {
        const layer = layerRef.current;
        const button = floatingButtonRef.current;
        if (!open || !layer || !button) {
            setPopoverPosition(null);
            return;
        }
        const rect = layer.getBoundingClientRect();
        const buttonRect = button.getBoundingClientRect();
        const posAnchor = (draggingFloatingButton && floatingPosition)
            ? floatingPosition
            : (dockState.anchorPosition)
                ? dockState.anchorPosition
                : (floatingPosition ?? {
                    left: buttonRect.left - rect.left,
                    top: buttonRect.top - rect.top,
                });
        const width = Math.min(344, rect.width - 32);
        const statusSafeTop = getStatusSafeTop(layer);
        const estimatedHeight = Math.min(560, Math.max(0, rect.height - statusSafeTop - 12));
        const left = posAnchor.left - width - 8;
        const top = posAnchor.top - estimatedHeight - 8;
        const maxTop = Math.max(statusSafeTop, rect.height - estimatedHeight - 12);
        setPopoverPosition({
            left: Math.min(Math.max(12, left), Math.max(12, rect.width - width - 12)),
            top: Math.min(Math.max(statusSafeTop, top), maxTop),
        });
    }, [open, floatingPosition, dockState.anchorPosition, draggingFloatingButton]);

    const currentSlot: BindingSlot = useMemo(() => {
        if (scope === "global") return config.globalDefaults || {};
        if (!selectedCharId) return {};
        return getCharacterBinding(config, selectedCharId).defaults;
    }, [config, scope, selectedCharId]);

    const selectedCharacter = useMemo(
        () => characters.find(character => character.id === selectedCharId) || null,
        [characters, selectedCharId]
    );
    const selectedWorldBookIds = currentSlot.worldBookIds || [];
    const selectedWorldBookNames = selectedWorldBookIds.map(id => itemName(worldBooks, id)).filter(Boolean);
    const inheritedApiName = scope === "character" ? itemName(apiConfigs, config.globalDefaults.apiConfigId) : "";
    const inheritedWorldBookNames = scope === "character"
        ? (config.globalDefaults.worldBookIds || []).map(id => itemName(worldBooks, id)).filter(Boolean)
        : [];
    const activeApiConfigId = currentSlot.apiConfigId || (scope === "character" ? config.globalDefaults.apiConfigId : undefined);
    const activeApiConfig = apiConfigs.find(api => api.id === activeApiConfigId) || null;
    const activeFetchedModels = activeApiConfig ? (fetchedModels[activeApiConfig.id] || []) : [];
    const imageOptions = useMemo(() => getImageGenerationBindingOptions(imageSettings), [imageSettings]);
    const activeImageId = currentSlot.imageConfigId
        || (scope === "character" ? config.globalDefaults.imageConfigId : undefined)
        || getActiveImageGenerationBindingId(imageSettings) || "";
    const activeImageSettings = useMemo(() => applyImageGenerationBinding(imageSettings, activeImageId), [imageSettings, activeImageId]);
    const activeNaiPreset = activeImageSettings.novelai?.presets.find(preset => preset.id === activeImageSettings.novelai?.activePresetId);
    const activeImageModel = activeImageSettings.provider === "novelai" ? activeNaiPreset?.model || "" : activeImageSettings.model;
    const imageStatus = imageStatuses[activeImageId];
    const availableImageModels = imageModels[activeImageId] || [];
    const hasImageSelection = imageOptions.some(option => option.id === activeImageId);
    const activeImageName = imageOptions.find(option => option.id === activeImageId)?.name || (activeImageId ? "已删除的预设，请重新选择" : "未设置");

    useEffect(() => () => { if (imagePreview) URL.revokeObjectURL(imagePreview.url); }, [imagePreview]);

    const persistConfig = useCallback((next: BindingConfig) => {
        setConfig(next);
        saveBindingConfig(next);
    }, []);

    // 分组视图：文件夹顺序与组内 API 顺序都遵循当前排序模式（与 API 设置页完全一致）
    const groupedApiView = useMemo(
        () => buildGroupedApiView(apiConfigs, apiGroups),
        [apiConfigs, apiGroups],
    );

    // 拖拽归组：松手落在哪个文件夹行就把该 API 移进去，落在「未分组」行则移出。
    // 写库必须用 loadApiConfigs() 的原始顺序做骨架——本组件持有的是排序后的展示副本。
    const { drag, onPointerDown, onPointerMove, onPointerUp } = useApiDrag({
        onDrop: (configId, groupId) => {
            const stored = loadApiConfigs();
            const next = stored.map(api => api.id === configId ? { ...api, groupId: groupId || "" } : api);
            saveApiConfigs(next);
            setApiConfigs(sortApiConfigsByName(next));
            setApiGroups(loadApiGroups());
        },
    });

    // 每次重新打开面板，折叠状态复位：默认全折叠，当前在用的 API 所在文件夹自动展开
    useEffect(() => {
        if (!open) return;
        setGroupCollapsedOverride({});
    }, [open]);

    // 面板内直接新建文件夹，不必再跑去设置页；建完立刻展开，让用户看到它
    const createGroupInPanel = useCallback(() => {
        const created = createApiGroup("新文件夹");
        setApiGroups(loadApiGroups());
        setGroupCollapsedOverride(prev => ({ ...prev, [created.id]: false }));
    }, []);

    const renderQuickApiOption = (api: ApiConfig) => (
        <button
            type="button"
            key={api.id}
            className="quick-action-option api-drag-source"
            data-selected={currentSlot.apiConfigId === api.id}
            data-api-drop-group={api.groupId || ""}
            disabled={characterDisabled || modelBusy !== null}
            onClick={event => { updateApiConfig(api.id); event.currentTarget.closest("details")?.removeAttribute("open"); }}
            onPointerDown={onPointerDown(api.id, api.name || api.defaultModel || api.provider || "API")}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
        >
            <span>{api.name || api.defaultModel || api.provider}</span>
            {currentSlot.apiConfigId === api.id ? <Check size={15} /> : null}
        </button>
    );

    const updateApiConfig = useCallback((apiConfigId: string | undefined) => {
        setModelStatus(null);
        if (scope === "global") {
            persistConfig({ ...config, globalDefaults: { ...config.globalDefaults, apiConfigId: apiConfigId || undefined } });
            return;
        }
        if (!selectedCharId) return;
        const binding = getCharacterBinding(config, selectedCharId);
        persistConfig(setCharacterBinding(config, {
            ...binding,
            defaults: { ...binding.defaults, apiConfigId: apiConfigId || undefined },
        }));
    }, [config, persistConfig, scope, selectedCharId]);

    const updateApiModel = useCallback((model: string) => {
        if (!activeApiConfig || !model) return;
        // 本组件持有的是排序后的展示副本：必须用 loadApiConfigs() 的原始顺序做骨架，
        // 只替换目标条目的 defaultModel，否则会把名称序持久化、连带改掉 API 设置页的卡片顺序。
        const stored = loadApiConfigs();
        const nextStored = stored.map(api => api.id === activeApiConfig.id ? { ...api, defaultModel: model } : api);
        saveApiConfigs(nextStored);
        setApiConfigs(sortApiConfigsByName(nextStored));
        setModelStatus({ success: true, message: `已选择模型：${model}` });
    }, [activeApiConfig]);

    const updateImageBinding = (imageConfigId?: string) => {
        if (scope === "global") {
            persistConfig({ ...config, globalDefaults: { ...config.globalDefaults, imageConfigId } });
        } else if (selectedCharId) {
            const binding = getCharacterBinding(config, selectedCharId);
            persistConfig(setCharacterBinding(config, { ...binding, defaults: { ...binding.defaults, imageConfigId } }));
        }
    };

    const updateImageModel = (model: string) => {
        if (!hasImageSelection) return;
        const latest = loadImageGenerationSettings();
        const bound = applyImageGenerationBinding(latest, activeImageId);
        const next = bound.provider === "novelai" && latest.novelai
            ? { ...latest, novelai: { ...latest.novelai, presets: latest.novelai.presets.map(preset => `novelai:${preset.id}` === activeImageId ? { ...preset, model } : preset) } }
            : { ...latest, openaiPresets: latest.openaiPresets?.map(preset => `openai:${preset.id}` === activeImageId ? { ...preset, model } : preset) };
        saveImageGenerationSettings(next);
        setImageSettings(loadImageGenerationSettings());
        setImageStatuses(previous => {
            const nextStatuses = { ...previous };
            delete nextStatuses[activeImageId];
            return nextStatuses;
        });
        setImagePreview(previous => previous?.key === activeImageId ? null : previous);
    };

    const runImageAction = async (action: "fetch" | "test") => {
        if (!hasImageSelection || imageBusyRef.current) return;
        const key = activeImageId;
        const status = (success: boolean, message: string) => setImageStatuses(previous => ({ ...previous, [key]: { success, message } }));
        imageBusyRef.current = true;
        setImageBusy(action);
        try {
            if (action === "fetch") {
                const nai = activeImageSettings.novelai;
                const models = activeImageSettings.provider === "novelai"
                    ? nai?.customUrlEnabled ? [...NOVELAI_COMMON_MODELS] : await fetchNovelAiModels(nai?.apiKey || "")
                    : filterLikelyImageModels(await fetchImageGenerationModels(activeImageSettings));
                setImageModels(previous => ({ ...previous, [key]: models }));
                status(true, activeImageSettings.provider === "novelai"
                    ? `已加载 ${models.length} 个常用模型${nai?.customUrlEnabled ? "，请确认中转站支持情况" : ""}`
                    : `已拉取 ${models.length} 个模型`);
            } else {
                const result = await generateImageFromConfiguredApi({
                    description: activeImageSettings.provider === "novelai"
                        ? "white coffee cup on a wooden table, soft window light"
                        : "一张放在木桌上的白色咖啡杯，柔和自然光，真实照片风格",
                    settings: { ...activeImageSettings, enabled: true },
                    useReferenceImage: false, includeUserReferenceImage: false,
                });
                if (!result) throw new Error("生图配置未启用或不完整");
                setImagePreview({ key, url: URL.createObjectURL(result.blob) });
                status(true, "测试生图成功");
            }
        } catch (error) {
            status(false, `${action === "fetch" ? "拉取" : "测试"}失败：${error instanceof Error ? error.message : String(error)}`);
        } finally { imageBusyRef.current = false; setImageBusy(null); }
    };

    const fetchApiModels = useCallback(async () => {
        if (!activeApiConfig || modelBusy) return;
        setModelBusy("fetch");
        setModelStatus(null);
        try {
            const baseUrl = determineBaseUrl(activeApiConfig);
            if (!baseUrl) throw new Error("缺少 Base URL");
            if (!activeApiConfig.apiKey) throw new Error("缺少 API Key");
            const isGoogleNative = activeApiConfig.provider === "Google";
            const modelsBase = baseUrl.replace(/\/$/, "").replace(/\/(chat\/completions|completions|embeddings|messages)$/i, "");
            const modelsUrl = /\/models$/i.test(modelsBase) ? modelsBase : `${modelsBase}/models`;
            const url = isGoogleNative ? `${modelsUrl}?key=${encodeURIComponent(activeApiConfig.apiKey)}` : modelsUrl;
            const headers: Record<string, string> = { "Content-Type": "application/json" };
            if (!isGoogleNative) headers.Authorization = `Bearer ${activeApiConfig.apiKey}`;
            const response = await fetch(url, { method: "GET", headers });
            if (!response.ok) {
                const payload = await response.json().catch(() => ({}));
                throw new Error(payload?.error?.message || `HTTP ${response.status}`);
            }
            const payload = await response.json();
            const models = isGoogleNative && Array.isArray(payload?.models)
                ? payload.models.map((item: { name?: string }) => String(item.name || "").replace(/^models\//, "")).filter(Boolean)
                : Array.isArray(payload?.data)
                    ? payload.data.map((item: { id?: string }) => String(item.id || "")).filter(Boolean)
                    : [];
            if (models.length === 0) throw new Error("接口没有返回可用模型");
            // 去重后统一走 sortModelIds：数字段按真实数值升序，gpt-image-2.5 在 2.6 之前
            const ordered = sortModelIds(Array.from(new Set(models)));
            setFetchedModels(previous => ({ ...previous, [activeApiConfig.id]: ordered }));
            setModelStatus({ success: true, message: `已拉取 ${models.length} 个模型` });
        } catch (error) {
            setModelStatus({ success: false, message: `拉取失败：${error instanceof Error ? error.message : String(error)}` });
        } finally {
            setModelBusy(null);
        }
    }, [activeApiConfig, modelBusy]);

    const testActiveApi = useCallback(async () => {
        if (!activeApiConfig || modelBusy) return;
        if (!activeApiConfig.defaultModel) {
            setModelStatus({ success: false, message: "请先拉取并选择模型" });
            return;
        }
        setModelBusy("test");
        setModelStatus(null);
        try {
            if (isEmbeddingModelName(activeApiConfig.defaultModel)) {
                const embedding = await generateEmbedding("你好", activeApiConfig, { throwOnError: true });
                if (!embedding) throw new Error("接口未返回向量数据");
                setModelStatus({ success: true, message: `测试成功，向量维度 ${embedding.length}` });
            } else {
                const result = await simpleLLMCall(
                    activeApiConfig,
                    [{ role: "user", content: "你好，请只回复：连接成功" }],
                    { temperature: 0.2, max_tokens: 4096 },
                );
                if (result.error || !result.content) throw new Error(result.error || "模型返回为空");
                const reply = result.content.replace(/\s+/g, " ").trim();
                setModelStatus({ success: true, message: `测试成功：${reply.slice(0, 60)}${reply.length > 60 ? "…" : ""}` });
            }
        } catch (error) {
            setModelStatus({ success: false, message: `测试失败：${error instanceof Error ? error.message : String(error)}` });
        } finally {
            setModelBusy(null);
        }
    }, [activeApiConfig, modelBusy]);

    const updateWorldBooks = useCallback((worldBookIds: string[]) => {
        const nextIds = worldBookIds.length > 0 ? worldBookIds : undefined;
        if (scope === "global") {
            persistConfig({ ...config, globalDefaults: { ...config.globalDefaults, worldBookIds: nextIds } });
            return;
        }
        if (!selectedCharId) return;
        const binding = getCharacterBinding(config, selectedCharId);
        persistConfig(setCharacterBinding(config, {
            ...binding,
            defaults: { ...binding.defaults, worldBookIds: nextIds },
        }));
    }, [config, persistConfig, scope, selectedCharId]);

    const toggleWorldBook = useCallback((worldBookId: string) => {
        const next = selectedWorldBookIds.includes(worldBookId)
            ? selectedWorldBookIds.filter(id => id !== worldBookId)
            : [...selectedWorldBookIds, worldBookId];
        updateWorldBooks(next);
    }, [selectedWorldBookIds, updateWorldBooks]);

    function getFloatingButtonBounds(button: HTMLButtonElement, currentPos: FloatingPosition | null) {
        const parent = button.offsetParent instanceof HTMLElement ? button.offsetParent : null;
        const parentRect = parent?.getBoundingClientRect() ?? {
            left: 0,
            top: 0,
            width: window.innerWidth,
            height: window.innerHeight,
        };
        // 始终使用未变换的纯净布局坐标：优先使用 state 中的位置，若初始未拖拽则取 offsetLeft / offsetTop（不受 CSS transform 影响）
        const left = currentPos ? currentPos.left : button.offsetLeft;
        const top = currentPos ? currentPos.top : button.offsetTop;
        return {
            left,
            top,
            maxLeft: Math.max(12, parentRect.width - 56 - 12),
            maxTop: Math.max(12, parentRect.height - 56 - 12),
            parentWidth: parentRect.width,
            parentHeight: parentRect.height,
        };
    }

    function handleFloatingPointerDown(event: ReactPointerEvent<HTMLButtonElement>) {
        const isDual = floatingDockEnabled && promptViewerEnabled && enabled;
        const isQuickPrimary = !isDual || dockState.primaryTool === "quick-action";
        if (dockState.isExpanded || (isDual && !isQuickPrimary)) {
            // 展开挑选模式、或并非当前停靠的主球时，不接受拖拽
            return;
        }
        event.stopPropagation();
        const button = event.currentTarget;
        const anchor = isDual ? dockState.anchorPosition : null;
        const bounds = getFloatingButtonBounds(button, (isDual && anchor) ? anchor : floatingPosition);
        floatingDragRef.current = {
            pointerId: event.pointerId,
            startClientX: event.clientX,
            startClientY: event.clientY,
            left: bounds.left,
            top: bounds.top,
            maxLeft: bounds.maxLeft,
            maxTop: bounds.maxTop,
            moved: false,
        };
        // 不在 pointerDown 立即 setDraggingFloatingButton(true)，避免普通点击时瞬间取消 is-docked 产生动画抖动
        button.setPointerCapture(event.pointerId);
    }

    function handleFloatingPointerMove(event: ReactPointerEvent<HTMLButtonElement>) {
        const drag = floatingDragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.stopPropagation();
        const deltaX = event.clientX - drag.startClientX;
        const deltaY = event.clientY - drag.startClientY;
        if (!drag.moved) {
            // 超过 3px 移动阈值才判定为拖拽，杜绝手指/鼠标微小震颤把贴边位移写入 floatingPosition
            if (Math.abs(deltaX) > 3 || Math.abs(deltaY) > 3) {
                drag.moved = true;
                setDraggingFloatingButton(true);
            } else {
                return;
            }
        }
        setFloatingPosition({
            left: clampFloatingPosition(drag.left + deltaX, drag.maxLeft),
            top: clampFloatingPosition(drag.top + deltaY, drag.maxTop),
        });
    }

    function handleFloatingPointerEnd(event: ReactPointerEvent<HTMLButtonElement>) {
        const drag = floatingDragRef.current;
        if (!drag || drag.pointerId !== event.pointerId) return;
        event.stopPropagation();
        if (drag.moved) {
            suppressFloatingClickRef.current = true;
            if (floatingDockEnabled) {
                // Auto-snap to closest edge (left or right)
                const bounds = getFloatingButtonBounds(event.currentTarget, floatingPosition);
                const midX = bounds.parentWidth / 2;
                const currentX = drag.left + (event.clientX - drag.startClientX);
                const currentTop = drag.top + (event.clientY - drag.startClientY);
                const isLeft = currentX < midX;
                const snappedLeft = isLeft ? 18 : Math.max(18, bounds.parentWidth - 56 - 18);
                const snappedTop = clampFloatingPosition(currentTop, bounds.maxTop);
                const newPos = { left: snappedLeft, top: snappedTop };
                setFloatingPosition(newPos);
                setFloatingDockAnchor({ ...newPos, dockSide: isLeft ? "left" : "right" });
                if (!open) {
                    collapseFloatingDock();
                }
            }
        }

        floatingDragRef.current = null;
        setDraggingFloatingButton(false);
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
        }
    }

    function handleFloatingButtonClick(event: ReactMouseEvent<HTMLButtonElement>) {
        event.stopPropagation();
        if (suppressFloatingClickRef.current) {
            suppressFloatingClickRef.current = false;
            return;
        }

        // If already open, clicking it collapses back to dock
        if (open) {
            handleClose();
            return;
        }

        if (floatingDockEnabled) {
            const isDual = promptViewerEnabled && enabled;
            const isQuickPrimary = !isDual || dockState.primaryTool === "quick-action";
            // Dual-ball mode: if currently docked as primary and not expanded, clicking expands both balls!
            if (isDual && isQuickPrimary && dockState.isDocked && !dockState.isExpanded) {
                expandFloatingDock();
                return;
            }
            setActiveFloatingTool("quick-action");
        }

        reloadData();
        setOpen(true);
    }

    useEffect(() => {
        if (!combined || !enabled) return;
        const openTool = (event: Event) => {
            if ((event as CustomEvent).detail !== "quick-action") return;
            reloadData();
            setOpen(true);
        };
        window.addEventListener(OPEN_FLOATING_TOOL, openTool);
        return () => window.removeEventListener(OPEN_FLOATING_TOOL, openTool);
    }, [combined, enabled, reloadData]);

    if (!enabled) return null;

    const characterDisabled = scope === "character" && characters.length === 0;
    const inheritApiLabel = scope === "global"
        ? "未设置"
        : inheritedApiName
            ? `继承全局：${inheritedApiName}`
            : "继承全局";
    const inheritWorldBookLabel = scope === "global"
        ? "未设置"
        : inheritedWorldBookNames.length > 0
            ? `继承全局：${inheritedWorldBookNames.join("、")}`
            : "继承全局";
    const popoverStyle: CSSProperties | undefined = popoverPosition
        ? { left: popoverPosition.left, top: popoverPosition.top }
        : undefined;

    const isDual = floatingDockEnabled && promptViewerEnabled && enabled;
    const isQuickPrimary = !isDual || dockState.primaryTool === "quick-action";
    const isPromptViewerActive = floatingDockEnabled && promptViewerEnabled && dockState.activeTool === "prompt-viewer";

    const isHiddenBehind = isDual && !isQuickPrimary && !open && !dockState.isExpanded;
    const isDocked = floatingDockEnabled && !open && (
        isQuickPrimary ? (dockState.isDocked && !draggingFloatingButton) : false
    );
    const isOpen = open;
    const isExpanded = floatingDockEnabled && !open && dockState.isExpanded;
    const isPaired = isDual && !isQuickPrimary && !open && dockState.isExpanded;
    const dockSide = dockState.dockSide;
    const anchor = isDual ? dockState.anchorPosition : null;

    const buttonClass = [
        "prompt-viewer-float-button",
        "quick-action-float-button",
        isHiddenBehind ? "is-hidden-behind" : "",
        isDocked ? "is-docked" : "",
        isOpen ? "is-open" : "",
        isExpanded ? "is-expanded" : "",
        isPaired ? "is-paired" : "",
    ].filter(Boolean).join(" ");

    let buttonStyle: CSSProperties | undefined;
    if (draggingFloatingButton && floatingPosition) {
        buttonStyle = { left: floatingPosition.left, top: floatingPosition.top };
    } else if (isDual && anchor) {
        buttonStyle = { left: anchor.left, top: anchor.top };
    } else if (floatingPosition) {
        buttonStyle = { left: floatingPosition.left, top: floatingPosition.top };
    } else if (isDual) {
        buttonStyle = { bottom: 148, right: 18 };
    }
    if (isPromptViewerActive) {
        buttonStyle = { ...buttonStyle, display: "none" };
    }

    return (
        <div className="quick-action-layer" ref={layerRef}>
            <button
                ref={floatingButtonRef}
                type="button"
                className={buttonClass}
                aria-label="打开快捷操作"
                aria-hidden={combined || undefined}
                tabIndex={combined ? -1 : undefined}
                data-positioned={(isDual ? !!anchor : !!floatingPosition) ? "" : undefined}
                data-dragging={draggingFloatingButton ? "" : undefined}
                data-dock-side={floatingDockEnabled ? dockSide : undefined}
                onPointerDown={handleFloatingPointerDown}
                onPointerMove={handleFloatingPointerMove}
                onPointerUp={handleFloatingPointerEnd}
                onPointerCancel={handleFloatingPointerEnd}
                onClick={handleFloatingButtonClick}
                style={combined ? { ...buttonStyle, visibility: "hidden", pointerEvents: "none" } : buttonStyle}
            >
                <SlidersHorizontal size={24} strokeWidth={1.9} />
            </button>

            {open ? (
                <div
                    className="quick-action-popover"
                    data-positioned={popoverPosition ? "" : undefined}
                    style={popoverStyle}
                    role="dialog"
                    aria-label="快捷操作"
                    onClick={event => event.stopPropagation()}
                >
                    <div className="quick-action-header">
                        <div className="quick-action-title">
                            <span className="quick-action-title-icon"><SlidersHorizontal size={18} /></span>
                            <div>
                                <h3>快捷操作</h3>
                                <p>{scope === "global" ? "全局默认" : selectedCharacter?.name || "角色默认"}</p>
                            </div>
                        </div>
                        <button type="button" className="quick-action-icon-btn" onClick={handleClose} aria-label="关闭快捷操作">
                            <X size={18} />
                        </button>
                    </div>

                    <div className="quick-action-body">
                        <div className="quick-action-tabs" role="tablist" aria-label="绑定范围">
                            <button
                                type="button"
                                data-active={scope === "global"}
                                disabled={imageBusy !== null || modelBusy !== null}
                                onClick={() => setScope("global")}
                            >
                                全局
                            </button>
                            <button
                                type="button"
                                data-active={scope === "character"}
                                disabled={imageBusy !== null || modelBusy !== null}
                                onClick={() => setScope("character")}
                            >
                                角色
                            </button>
                        </div>

                        {scope === "character" ? (
                            <label className="quick-action-select-wrap">
                                <span><UserRound size={15} />角色</span>
                                <div className="quick-action-select-shell">
                                    <select
                                        value={selectedCharId}
                                        onChange={event => setSelectedCharId(event.target.value)}
                                        disabled={characters.length === 0 || imageBusy !== null || modelBusy !== null}
                                    >
                                        {characters.length === 0 ? (
                                            <option value="">暂无角色</option>
                                        ) : characters.map(character => (
                                            <option key={character.id} value={character.id}>{character.name}</option>
                                        ))}
                                    </select>
                                    <ChevronDown size={16} />
                                </div>
                            </label>
                        ) : null}

                        <section className="quick-action-section" data-disabled={characterDisabled ? "" : undefined}>
                            <div className="quick-action-section-heading">
                                <span><Code2 size={16} />文字 API</span>
                                <span className="quick-action-heading-right">
                                    {currentSlot.apiConfigId ? <small>{itemName(apiConfigs, currentSlot.apiConfigId)}</small> : <small>{scope === "global" ? "未设置" : "继承"}</small>}
                                    <button
                                        type="button"
                                        className="quick-action-heading-btn"
                                        disabled={characterDisabled || modelBusy !== null}
                                        onClick={createGroupInPanel}
                                        title="新建 API 文件夹"
                                        aria-label="新建 API 文件夹"
                                    >
                                        <FolderPlus size={14} />
                                    </button>
                                </span>
                            </div>
                            {/* 有文件夹时直接展示文件夹行（与设置页一致：先点文件夹展开，再选里面的 API），
                                不再套一层 <details> 下拉——否则会变成「下拉里同时混着文件夹和 API 选项」。
                                完全没有文件夹时才退回原来的单层下拉。 */}
                            {apiGroups.length === 0 ? (
                                <details>
                                    <summary className="quick-action-option" aria-label="选择文字 API 预设" style={{ cursor: "pointer", listStyle: "none" }}>
                                        <span>{activeApiConfig?.name || activeApiConfig?.defaultModel || inheritApiLabel}</span>
                                        <ChevronDown size={15} />
                                    </summary>
                                    <div className="quick-action-option-list">
                                        {apiConfigs.length === 0 ? (
                                            <div className="quick-action-empty">暂无 API 配置</div>
                                        ) : apiConfigs.map(api => renderQuickApiOption(api))}
                                    </div>
                                </details>
                            ) : (
                            <div className="quick-action-option-list">
                                <button
                                    type="button"
                                    className="quick-action-option"
                                    data-selected={!currentSlot.apiConfigId}
                                    disabled={characterDisabled || modelBusy !== null}
                                    onClick={event => { updateApiConfig(undefined); event.currentTarget.closest("details")?.removeAttribute("open"); }}
                                >
                                    <span>{inheritApiLabel}</span>
                                    {!currentSlot.apiConfigId ? <Check size={15} /> : null}
                                </button>
                                {/* 「继承全局 / 未设置」必须常驻：建了文件夹之后，用户仍需要能把角色绑定
                                        取消回继承状态。原先只在无文件夹的平铺分支渲染，建了文件夹就再也选不回去。 */}
                                <button
                                        type="button"
                                        className="quick-action-option"
                                        data-selected={!currentSlot.apiConfigId}
                                        disabled={characterDisabled || modelBusy !== null}
                                        onClick={() => updateApiConfig(undefined)}
                                    >
                                        <span>{inheritApiLabel}</span>
                                        {!currentSlot.apiConfigId ? <Check size={15} /> : null}
                                    </button>
                                {apiConfigs.length === 0 ? (
                                    <div className="quick-action-empty">暂无 API 配置</div>
                                ) : (
                                    // 空文件夹在角色/全局选择时没有意义，会变成一排点不动的孤立行；
                                    // 但刚在面板里新建的文件夹要立刻可见，否则点了「+」像没反应。
                                    groupedApiView.groups
                                        .filter(({ group: g, configs: groupConfigs }) => groupConfigs.length > 0 || groupCollapsedOverride[g.id] === false)
                                        .map(({ group, configs: groupConfigs }) => {
                                            const override = groupCollapsedOverride[group.id];
                                            const collapsed = typeof override === "boolean"
                                                ? override
                                                : !groupConfigs.some(api => api.id === currentSlot.apiConfigId);
                                            const selectedInside = groupConfigs.some(api => api.id === currentSlot.apiConfigId);
                                            return (
                                                <div className="quick-action-group" key={group.id}>
                                                    <button
                                                        type="button"
                                                        className="quick-action-folder"
                                                        data-selected={selectedInside}
                                                        data-api-drop-group={group.id}
                                                        disabled={characterDisabled || modelBusy !== null}
                                                        onClick={() => setGroupCollapsedOverride(prev => ({ ...prev, [group.id]: !collapsed }))}
                                                    >
                                                        {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
                                                        <Folder size={15} />
                                                        <span>{group.name}</span>
                                                        <span className="quick-action-folder-count">{groupConfigs.length}</span>
                                                        {selectedInside ? <Check size={14} /> : null}
                                                    </button>
                                                    {collapsed ? null : (
                                                        <div className="quick-action-sublist">
                                                            {groupConfigs.map(api => renderQuickApiOption(api))}
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })
                                )}
                                {groupedApiView.ungrouped.length > 0 ? (
                                    <div className="quick-action-group">
                                        <div className="quick-action-ungrouped" data-api-drop-group="">未分组</div>
                                        {groupedApiView.ungrouped.map(api => renderQuickApiOption(api))}
                                    </div>
                                ) : null}
                            </div>
                            )}
                            <div className="quick-action-model-tools" data-disabled={!activeApiConfig ? "" : undefined}>
                                <label className="quick-action-model-select">
                                    <span>模型</span>
                                    <div className="quick-action-select-shell">
                                        <select
                                            value={activeApiConfig?.defaultModel || ""}
                                            disabled={!activeApiConfig || modelBusy !== null}
                                            onChange={event => updateApiModel(event.target.value)}
                                        >
                                            {!activeApiConfig ? (
                                                <option value="">先选择 API</option>
                                            ) : (
                                                <>
                                                    {!activeApiConfig.defaultModel && <option value="">请选择模型</option>}
                                                    {activeApiConfig.defaultModel && !activeFetchedModels.includes(activeApiConfig.defaultModel) ? (
                                                        <option value={activeApiConfig.defaultModel}>{activeApiConfig.defaultModel}</option>
                                                    ) : null}
                                                    {activeFetchedModels.map(model => <option key={model} value={model}>{model}</option>)}
                                                </>
                                            )}
                                        </select>
                                        <ChevronDown size={15} />
                                    </div>
                                </label>
                                <div className="quick-action-model-buttons">
                                    <button type="button" disabled={!activeApiConfig || modelBusy !== null} onClick={() => void fetchApiModels()}>
                                        {modelBusy === "fetch" ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
                                        <span>{modelBusy === "fetch" ? "拉取中" : "拉取模型"}</span>
                                    </button>
                                    <button type="button" disabled={!activeApiConfig || modelBusy !== null} onClick={() => void testActiveApi()}>
                                        {modelBusy === "test" ? <Loader2 size={15} className="animate-spin" /> : <FlaskConical size={15} />}
                                        <span>{modelBusy === "test" ? "测试中" : "测试模型"}</span>
                                    </button>
                                </div>
                                {modelStatus ? (
                                    <p className="quick-action-model-status" data-success={modelStatus.success ? "" : undefined}>{modelStatus.message}</p>
                                ) : null}
                            </div>
                        </section>

                        <section className="quick-action-section" data-disabled={characterDisabled ? "" : undefined}>
                            <div className="quick-action-section-heading">
                                <span><ImageIcon size={16} />生图 API</span>
                                <small>{currentSlot.imageConfigId ? "已绑定" : "继承默认"}</small>
                            </div>
                            <details>
                                <summary className="quick-action-option" aria-label="选择生图 API 预设" style={{ cursor: "pointer", listStyle: "none" }}>
                                    <span>{activeImageName}</span><ChevronDown size={15} />
                                </summary>
                                <div className="quick-action-option-list">
                                    <button type="button" className="quick-action-option" data-selected={!currentSlot.imageConfigId}
                                        disabled={characterDisabled || imageBusy !== null}
                                        onClick={event => { updateImageBinding(); event.currentTarget.closest("details")?.removeAttribute("open"); }}>
                                        <span>{scope === "global" ? "跟随生图设置" : "继承全局"}</span>{!currentSlot.imageConfigId && <Check size={15} />}
                                    </button>
                                    {imageOptions.length === 0 && <div className="quick-action-empty">请先在设置中添加生图 API 预设</div>}
                                    {imageOptions.map(option => (
                                        <button type="button" key={option.id} className="quick-action-option" data-selected={currentSlot.imageConfigId === option.id}
                                            disabled={characterDisabled || imageBusy !== null}
                                            onClick={event => { updateImageBinding(option.id); event.currentTarget.closest("details")?.removeAttribute("open"); }}>
                                            <span>{option.name}</span>{currentSlot.imageConfigId === option.id && <Check size={15} />}
                                        </button>
                                    ))}
                                </div>
                            </details>
                            <div className="quick-action-model-tools">
                                <label className="quick-action-model-select">
                                    <span>模型</span>
                                    <div className="quick-action-select-shell">
                                        <select aria-label="生图模型" value={activeImageModel} disabled={!hasImageSelection || characterDisabled || imageBusy !== null}
                                            onChange={event => updateImageModel(event.target.value)}>
                                            {!activeImageModel && <option value="">请选择模型</option>}
                                            {activeImageModel && !availableImageModels.includes(activeImageModel) && <option value={activeImageModel}>{activeImageModel}</option>}
                                            {availableImageModels.map(model => <option key={model} value={model}>{model}</option>)}
                                        </select><ChevronDown size={15} />
                                    </div>
                                </label>
                                <div className="quick-action-model-buttons">
                                    <button type="button" disabled={!hasImageSelection || characterDisabled || imageBusy !== null} onClick={() => void runImageAction("fetch")}>
                                        {imageBusy === "fetch" ? <Loader2 size={15} className="animate-spin" /> : <RefreshCw size={15} />}
                                        <span>{imageBusy === "fetch" ? "拉取中" : activeImageSettings.provider === "novelai" ? "加载模型" : "拉取模型"}</span>
                                    </button>
                                    <button type="button" disabled={!hasImageSelection || !activeImageModel || characterDisabled || imageBusy !== null} onClick={() => void runImageAction("test")}>
                                        {imageBusy === "test" ? <Loader2 size={15} className="animate-spin" /> : <FlaskConical size={15} />}
                                        <span>{imageBusy === "test" ? "测试中" : "测试生图"}</span>
                                    </button>
                                </div>
                                <small>手动点击测试会生成一张图片并消耗 API 额度；模型修改会同步到该预设。</small>
                                {imageStatus && <p className="quick-action-model-status" data-success={imageStatus.success ? "" : undefined}>{imageStatus.message}</p>}
                                {imagePreview?.key === activeImageId && <img src={imagePreview.url} alt="生图 API 测试结果" style={{ width: "100%", maxHeight: 180, objectFit: "contain", borderRadius: 12 }} />}
                            </div>
                        </section>

                        <section className="quick-action-section" data-disabled={characterDisabled ? "" : undefined}>
                            <div className="quick-action-section-heading">
                                <span><BookOpen size={16} />世界书</span>
                                <button
                                    type="button"
                                    className="quick-action-clear-btn"
                                    disabled={characterDisabled || selectedWorldBookIds.length === 0}
                                    onClick={() => updateWorldBooks([])}
                                >
                                    清空
                                </button>
                            </div>
                            <button
                                type="button"
                                className="quick-action-option quick-action-inherit-option"
                                data-selected={selectedWorldBookIds.length === 0}
                                disabled={characterDisabled}
                                onClick={() => updateWorldBooks([])}
                            >
                                <span>{selectedWorldBookIds.length === 0 ? inheritWorldBookLabel : selectedWorldBookNames.join("、")}</span>
                                {selectedWorldBookIds.length === 0 ? <Check size={15} /> : null}
                            </button>
                            {worldBooks.length === 0 ? (
                                <div className="quick-action-empty">暂无世界书</div>
                            ) : (
                                <div className="quick-action-chip-grid">
                                    {worldBooks.map(book => {
                                        const selected = selectedWorldBookIds.includes(book.id);
                                        return (
                                            <button
                                                type="button"
                                                key={book.id}
                                                className="quick-action-chip"
                                                data-selected={selected}
                                                disabled={characterDisabled}
                                                onClick={() => toggleWorldBook(book.id)}
                                            >
                                                <span>{book.name}</span>
                                                {selected ? <Check size={14} /> : null}
                                            </button>
                                        );
                                    })}
                                </div>
                            )}
                        </section>
                    </div>
                </div>
            ) : null}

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
