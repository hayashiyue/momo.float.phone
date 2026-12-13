// lib/chat-engine.ts

import { createSseJsonParser } from "./sse-json";
import { maybeAppendShortcutCapability } from "./offline-shortcut-capability";
import { loadCharacters } from "./character-storage";
import { videoCallActionInstruction } from "./call-action-text";
import { buildScreenEffectPromptHint } from "./chat-screen-effects";
import { emitChatPluginEvent, runChatPluginTransform } from "./chat-plugin-hooks";
import { buildChatPluginPromptFragments } from "./chat-plugin-storage";
import type { LlmRequestPayload } from "./chat-plugin-types";
import type { Character } from "./character-types";
import { recordPerfTrace, createPerfTraceId } from "./perf-trace";
import {
    ChatSession,
    ChatMessage,
    loadFollowUpSchedule,
    loadChatAppSettings,
    getMaxToolRounds,
    loadChatSessions,
    saveChatSessions,
    getLatestCharacterStateValues,
    normalizeVisionImagePromptLimit,
    resolveVisionImagePromptLimit,
    createResponseBatchId,
    createToolExecutionId,
    isSessionStreamingEnabled,
    resolveMeetingInviteCardConfig,
    getSessionTotalMessageCount,
} from "./chat-storage";
import { extractTextToolDirectiveText, stripTextToolDirectives } from "./text-tool-protocol";
import { applyWithProtectedAvatarDecisionMarkers, findUserAvatarChangeIntent } from "./chat-avatar-intent";
import { coverRequestPrompt, extractCoverAction, findCoverRequest, protectCoverActions, stripCoverActions, type CoverAction, type CoverRequest } from "./chat-moments-cover-intent";
import type { ApiConfig, PresetConfig, Prompt, PromptOrderEntry, RegexConfig } from "./settings-types";
import type { CustomAppPromptProfile } from "./custom-app-types";
import {
    resolveBinding,
    loadBindingConfig,
    loadApiConfigs,
    loadPresets,
    loadWorldBooks,
    loadRegexes,
    resolveUserIdentity,
} from "./settings-storage";
import { resolveChatAccountUserIdentity } from "./chat-scope-storage";
import { buildChineseThinkingPrompt, resolveChineseThinkingPrompt, withChineseThinkingPrompt } from "./chinese-thinking-prompt";
import { assemblePromptPayload, applyOutputRegex, type LLMMessage, type LLMContentPart } from "./llm-prompt-assembler";
import { MacroEngine, postProcessTrim } from "./macro-engine";
import { getStatusRegionConfig, resolveStatusRegionSection, resolveStatusRegionExampleLine, resolveStatusRegionComposition, resolveStatusRegionFullExample } from "./chat-status-region";
import {
    buildProviderDebugMessages,
    buildProviderRequest,
    debugMessagesFromRequest,
    nativeToolProtocolForConfig,
    parseProviderResponse,
    parseProviderStreamDelta,
    stripHallucinatedTimestamps,
    toLlmRequestMessages,
    type LlmProviderKind,
    type LlmRequestMessage,
    type LlmToolCall,
    type LlmToolCallDelta,
    type LlmToolDefinition,
} from "./llm-provider-adapter";
import { setDebugPromptSnapshot, type DebugPromptSnapshot } from "./debug-store";
import { extractFinishReason } from "./api-helpers";
import { fetchLlmPayload } from "./llm-http";
import { loadMemoryConfig, incrementEventCounter } from "./memory-storage";
import { retrieveCoreMemoriesForPrompt, retrieveMemoriesForPrompt } from "./memory-service";
import { consumeEmbeddingNetworkMs } from "./memory-embedding";
import { formatCoreMemories, formatLongTermMemories } from "./memory-injector";
import { maybeRunSummarization } from "./memory-summarizer";
import { loadNativeTimelineAsync, prepareShortTermContext } from "./short-term-assembler";
import { parseActionTags, dispatchActions } from "./action-parser";
import { findEnabledToolForSchema, getEnabledTools, type EnabledTool } from "./tool-storage";
import { formatToolsForPrompt, formatToolSchema } from "./tool-prompt";
import { parseToolCalls, parseToolFetches, executeToolCalls, formatToolResults } from "./tool-executor";
import type { ToolCall, ToolResult } from "./tool-executor";
import { getCustomStickerNames, getCustomStickerExample } from "./custom-sticker-storage";
import { formatCustomAppChatDirectivesForPrompt } from "./custom-app-chat-directives";
import { loadAllTracks } from "./music-storage";
import { getActiveAppTags } from "./content-tag-utils";
import { isNeteaseConfigured, getUserPlaylists, getPlaylistTracks, checkLoginStatus, loadMusicApiConfig } from "./music-service";
import { buildCalendarScheduleMarker, getCurrentCalendarScheduleForPrompt } from "./calendar-storage";
import { getWeekStartIso } from "./calendar-utils";
import { buildCharacterTimeContext } from "./character-time";
import { getPromptTimestampOptionsForTimeContext } from "./prompt-time";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { pushApiLog } from "./api-log-store";
export { getApiLogs, clearApiLogs, type DebugInfo } from "./api-log-store";
import { stripStateAndInnerForPrompt } from "./prompt-sanitizer";
import { getInternalCapability, getInternalCapabilitySubToolDefinitions } from "./internal-capability-storage";
import { isMediaStoreRef, loadMediaBlob } from "./media-cache-storage";
import {
    DEFAULT_CHAT_BILINGUAL_PROMPT,
    DEFAULT_GROUP_CHAT_BILINGUAL_PROMPT,
    DEFAULT_GROUP_OFFLINE_CHAT_BILINGUAL_PROMPT,
    DEFAULT_OFFLINE_CHAT_BILINGUAL_PROMPT,
    resolveBilingualPrompt,
} from "./bilingual-prompt-defaults";
import { parseOfflineResponse, extractThinkingTag, type ParsedOfflineResponse } from "./chat-offline-storage";
import { throwIfAborted } from "./abort-utils";
import { armShortcutContinuation, SHORTCUT_VISION_OFF_NOTE, type ShortcutContinuationHandle, type ShortcutContinuationStyle } from "./shortcut-continuation-client";



export class ChatEngineError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ChatEngineError";
    }
}

const LLM_IMAGE_MAX_SIDE = 512;
const LLM_IMAGE_JPEG_QUALITY = 0.72;

function blobToDataUrl(blob: Blob): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result || ""));
        reader.onerror = () => reject(new Error("图片读取失败"));
        reader.readAsDataURL(blob);
    });
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const url = URL.createObjectURL(blob);
        const image = new Image();
        image.onload = () => {
            URL.revokeObjectURL(url);
            resolve(image);
        };
        image.onerror = () => {
            URL.revokeObjectURL(url);
            reject(new Error("图片解码失败"));
        };
        image.src = url;
    });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob | null> {
    return new Promise((resolve) => {
        canvas.toBlob(resolve, mimeType, quality);
    });
}

function dataUrlToBlob(dataUrl: string): Blob | null {
    const match = dataUrl.match(/^data:([^;,]+)(;base64)?,(.*)$/);
    if (!match) return null;
    const mimeType = match[1] || "application/octet-stream";
    const isBase64 = Boolean(match[2]);
    try {
        const raw = isBase64 ? atob(match[3]) : decodeURIComponent(match[3]);
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i += 1) bytes[i] = raw.charCodeAt(i);
        return new Blob([bytes], { type: mimeType });
    } catch {
        return null;
    }
}

/**
 * 栅格化失败时的原图直传上限。
 *
 * 原实现兜底是 blobToDataUrl(blob)：解码失败（大图在 iOS 上直接抛）、canvas 拿不到
 * 2d 上下文（内存紧张时返回 null）、canvasToBlob 返回 null，任一情况都会把未经缩放
 * 的原始文件整个转成 base64 塞进请求。一张 4MB 照片 base64 约 5.5MB 字符，被服务商
 * 按文本折算后足以把上下文顶到几十万 token（模型直接报 context length exceeded）。
 * 超过该体积一律放弃这张图，宁可少一张图，也不能让整轮请求爆掉。
 */
const ORIGINAL_IMAGE_FALLBACK_LIMIT = 200 * 1024;

/**
 * 正文里内嵌的裸 base64 图片（多发图插件把 data:image/... 直接写进消息文本）。
 *
 * 这类串不会进 mediaUrl，因此绕过了识图张数上限与 512px 压缩，被服务商按纯文本
 * 分词后单张就是几十万 token（模型直接报上下文超限）。只匹配足够长的串，
 * 避免误伤正文里偶然出现的短 data: 片段。
 */
const INLINE_IMAGE_DATA_URL_PATTERN = /data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=\s]{1024,}/gi;

function stripInlineImageDataUrlsFromText(text: string): string {
    if (!text || !text.includes("data:image/")) return text;
    return text.replace(INLINE_IMAGE_DATA_URL_PATTERN, "[图片]");
}

export async function readCompressedImageDataUrl(blob: Blob): Promise<string> {
    const compressed = await rasterizeImageBlobToJpegDataUrl(blob);
    if (compressed) return compressed;
    if (blob.size > ORIGINAL_IMAGE_FALLBACK_LIMIT) return "";
    return blobToDataUrl(blob);
}

async function rasterizeImageBlobToJpegDataUrl(blob: Blob): Promise<string | null> {
    if (typeof document === "undefined" || typeof Image === "undefined") {
        return null;
    }

    try {
        const image = await loadImageFromBlob(blob);
        const sourceWidth = image.naturalWidth || image.width;
        const sourceHeight = image.naturalHeight || image.height;
        if (!sourceWidth || !sourceHeight) return null;

        const scale = Math.min(1, LLM_IMAGE_MAX_SIDE / Math.max(sourceWidth, sourceHeight));
        const width = Math.max(1, Math.round(sourceWidth * scale));
        const height = Math.max(1, Math.round(sourceHeight * scale));
        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return null;

        context.fillStyle = "#fff";
        context.fillRect(0, 0, width, height);
        context.drawImage(image, 0, 0, width, height);

        const compressed = await canvasToBlob(canvas, "image/jpeg", LLM_IMAGE_JPEG_QUALITY);
        // 释放 WebKit Canvas 的 GPU 内存：多图轮次叠加时不清零会把显存顶到 Jetsam 红线
        canvas.width = 0;
        canvas.height = 0;
        return compressed ? blobToDataUrl(compressed) : null;
    } catch {
        return null;
    }
}

function getImageRefMimeType(imageRef: string): string {
    const match = imageRef.match(/^data:([^;,]+)/i);
    return match?.[1]?.toLowerCase() ?? "";
}

function isGifMimeType(mimeType: string | undefined): boolean {
    return (mimeType || "").toLowerCase().includes("image/gif");
}

function isLikelyGifImageRef(imageRef: string): boolean {
    if (/^data:image\/gif[;,]/i.test(imageRef)) return true;
    try {
        const parsed = new URL(imageRef);
        return parsed.pathname.toLowerCase().endsWith(".gif");
    } catch {
        return /\.gif(?:$|[?#])/i.test(imageRef);
    }
}

async function fetchRemoteImageBlob(url: string): Promise<Blob | null> {
    if (typeof fetch === "undefined") return null;
    // 8 秒超时：远程图挂起时不能让整轮识图流程无限等待
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    try {
        // 图床（imgdb.cn 等）常按 Referer 做防盗链，浏览器默认会带上当前站点地址，
        // 直接 403。no-referrer + omit 能让绝大多数图床在浏览器端一次就拉到，
        // 不必每次都落到服务端兜底。
        const response = await fetch(url, { signal: controller.signal, referrerPolicy: "no-referrer", credentials: "omit" });
        if (response.ok) {
            const blob = await response.blob();
            if (blob.type.startsWith("image/") || blob.type === "application/octet-stream") return blob;
        }
    } catch {
        // 浏览器直连失败（图床 CORS、防盗链、网络限制）→ 走服务端兜底
    } finally {
        clearTimeout(timer);
    }

    // 服务端兜底：/api/image-generation/download 在 Node 侧拉图，没有浏览器 CORS 限制。
    // 图床（如 pic1.imgdb.cn）常带防盗链或拒绝跨域，浏览器 fetch 必失败；
    // 不兜底就只能把裸 https 链接塞给 API，Gemini / Claude 会直接 400。
    // 服务端兜底要比浏览器直连给更多时间：/api/image-generation/download 在 Node 侧
    // 要走 DNS 解析、最多 4 次重定向、下载上限 50MB，自身超时 45 秒。8 秒经常不够。
    const fallback = new AbortController();
    const fallbackTimer = setTimeout(() => fallback.abort(), 20_000);
    try {
        const response = await fetch("/api/image-generation/download", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url }),
            signal: fallback.signal,
        });
        if (!response.ok) return null;
        const blob = await response.blob();
        return blob.size > 0 ? blob : null;
    } catch {
        return null;
    } finally {
        clearTimeout(fallbackTimer);
    }
}

// ── 识图结果缓存（有界 LRU）────────────────────────────
// 原实现每轮生成都对提示词历史里每条含图消息重做一次完整解码压缩
// （atob + new Image + Canvas），多图叠加直接触发 iOS Jetsam 闪退。
// key 用「长度:头128字符:尾96字符」指纹而不是超长 data URL 整串，命中即可跳过解码。
const _visionCache = new Map<string, string>();
// 识图上限 1~2 张，4 条足以覆盖本轮与上轮两张图及其压缩结果。
const _visionCacheMax = 4;
/**
 * 小于该体积的 data:image/jpeg 直接复用，跳过重复解码。
 * 512px / quality 0.72 压出来通常几十 KB；180KB（约 135KB 二进制）远超实际所需，
 * 等于白放过一批本该压的图。收紧到 64KB。
 */
const SMALL_JPEG_REUSE_LIMIT = 64 * 1024;

function visionCacheKey(imageRef: string): string {
    return `${imageRef.length}:${imageRef.slice(0, 128)}:${imageRef.slice(-96)}`;
}

function visionCacheGet(key: string): string | null {
    const hit = _visionCache.get(key);
    if (hit === undefined) return null;
    // 命中后重新插入，维持 LRU 顺序
    _visionCache.delete(key);
    _visionCache.set(key, hit);
    return hit;
}

function visionCacheSet(key: string, value: string): void {
    _visionCache.delete(key);
    _visionCache.set(key, value);
    while (_visionCache.size > _visionCacheMax) {
        const oldest = _visionCache.keys().next();
        if (oldest.done) break;
        _visionCache.delete(oldest.value);
    }
}

function smallJpegReusable(imageRef: string): boolean {
    if (!imageRef.startsWith("data:image/jpeg")) return false;
    const comma = imageRef.indexOf(",");
    if (comma < 0) return false;
    return imageRef.length - comma - 1 <= SMALL_JPEG_REUSE_LIMIT;
}

export async function resolveCompressedImageDataUrl(imageRef: string): Promise<string | null> {
    if (isMediaStoreRef(imageRef)) {
        // media-store:// 本身就是短字符串唯一 ID，直接拿它做 key 最省；
        // 与 data:image/ 分支的「长度:头:尾」指纹格式不会冲突。
        // 不缓存的话，这条分支每次都要从 IndexedDB 取 blob 再重新压缩。
        const cachedRef = visionCacheGet(imageRef);
        if (cachedRef !== null) return cachedRef;
        const result = await loadMediaBlob(imageRef);
        if (!result) return null;
        const compressedRef = await readCompressedImageDataUrl(result.blob);
        // 空串代表「压缩失败且原图过大，已放弃这张图」，不能当成有效结果缓存。
        if (!compressedRef) return null;
        visionCacheSet(imageRef, compressedRef);
        return compressedRef;
    }
    if (imageRef.startsWith("data:image/")) {
        // 小体积 JPEG 直接复用：它本身已经够小，再压一次只会白做解码
        if (smallJpegReusable(imageRef)) return imageRef;
        const key = visionCacheKey(imageRef);
        const cached = visionCacheGet(key);
        if (cached !== null) return cached;
        const blob = dataUrlToBlob(imageRef);
        if (!blob) return imageRef;
        const compressed = await readCompressedImageDataUrl(blob);
        if (!compressed) return null;
        visionCacheSet(key, compressed);
        return compressed;
    }
    return imageRef;
}

type VisionImageResolveResult =
    | { url: string }
    | { drop: true }
    | { keep: true };

async function resolveVisionImageRefForApi(imageRef: string): Promise<VisionImageResolveResult> {
    if (isMediaStoreRef(imageRef)) {
        // 引用型图片同样必须走 _visionCache：否则每轮生成都要重新从 IndexedDB
        // 取 blob、new Image 解码、Canvas 重编码一遍。历史里只要留着 1~2 张图，
        // 连续两次生成就是两轮完整的图像解码，WebKit 图像内存当场贴顶。
        const cachedRef = visionCacheGet(imageRef);
        if (cachedRef !== null) return { url: cachedRef };
        const result = await loadMediaBlob(imageRef);
        if (!result) return { keep: true };
        if (isGifMimeType(result.mimeType) || isGifMimeType(result.blob.type)) {
            const staticDataUrl = await rasterizeImageBlobToJpegDataUrl(result.blob);
            if (staticDataUrl) visionCacheSet(imageRef, staticDataUrl);
            return staticDataUrl ? { url: staticDataUrl } : { drop: true };
        }
        const compressedRef = await readCompressedImageDataUrl(result.blob);
        visionCacheSet(imageRef, compressedRef);
        return { url: compressedRef };
    }

    if (imageRef.startsWith("data:image/")) {
        // 关键：非 GIF 必须先走 resolveCompressedImageDataUrl，绝不能先 dataUrlToBlob。
        // dataUrlToBlob 内部要 atob 解码整串 base64 并分配 Uint8Array——几 MB 的图
        // 每轮生成都白解码一次，即使缓存命中也不省。缓存命中时这里连 atob 都不做。
        if (!isGifMimeType(getImageRefMimeType(imageRef))) {
            const compressed = await resolveCompressedImageDataUrl(imageRef);
            return { url: compressed ?? imageRef };
        }
        // GIF 要拍平成静帧，必须先拿到 blob 再走 canvas 重编码。
        const blob = dataUrlToBlob(imageRef);
        if (!blob) return { keep: true };
        const staticDataUrl = await rasterizeImageBlobToJpegDataUrl(blob);
        return staticDataUrl ? { url: staticDataUrl } : { drop: true };
    }

    try {
        const parsed = new URL(imageRef);
        const isLegacyShortcutMedia = parsed.pathname === "/api/push/shortcut-commands/media";
        const isShortcutResultMedia = parsed.pathname.endsWith("/functions/v1/push-shortcut-result")
            && parsed.searchParams.get("download") === "1";
        if (isLegacyShortcutMedia || isShortcutResultMedia) return { drop: true };
    } catch {
        // 非 URL 引用继续交给下方的常规判断。
    }

    if (isLikelyGifImageRef(imageRef)) {
        const blob = await fetchRemoteImageBlob(imageRef);
        if (!blob) return { drop: true };
        const staticDataUrl = await rasterizeImageBlobToJpegDataUrl(blob);
        return staticDataUrl ? { url: staticDataUrl } : { drop: true };
    }

    // 外链图片（http/https）必须转成 data: URL 再交给模型。
    // 原实现在这里直接 return { url: imageRef }，把裸链接原样丢给 API：
    // Gemini / Claude 不认任意 http(s) 地址，会整条消息报 400
    // 「unsupported image url ... cannot fetch arbitrary http(s) URLs」，
    // 一张图床图就能让整轮对话发不出去。这里改为下载 + 压缩，失败则丢弃该图。
    if (/^https?:\/\//i.test(imageRef)) {
        const blob = await fetchRemoteImageBlob(imageRef);
        if (!blob) return { drop: true };
        const compressed = await readCompressedImageDataUrl(blob);
        return compressed.startsWith("data:image/") ? { url: compressed } : { drop: true };
    }

    return { url: imageRef };
}

export async function prepareVisionPromptImageMessage(msg: ChatMessage): Promise<void> {
    if (msg.mediaType === "sticker") {
        if (msg.role !== "user") return;
        const stickerUrl = msg.mediaData?.stickerUrl?.trim();
        if (!stickerUrl) return;
        const result = await resolveVisionImageRefForApi(stickerUrl);
        if ("url" in result) {
            msg.mediaData = { ...(msg.mediaData ?? {}), stickerUrl: result.url };
        } else if ("drop" in result) {
            msg.mediaData = { ...(msg.mediaData ?? {}), stickerUrl: undefined };
        }
        return;
    }

    if (!isVisionPromptImageMessage(msg) || !msg.mediaUrl) return;
    const result = await resolveVisionImageRefForApi(msg.mediaUrl);
    if ("url" in result) {
        msg.mediaUrl = result.url;
    } else if ("drop" in result) {
        msg.mediaUrl = undefined;
    }
}

function isVisionPromptImageMessage(msg: ChatMessage): boolean {
    return msg.mediaType === "image"
        || (msg.role === "user" && msg.mediaType === "sticker" && Boolean(msg.mediaData?.stickerUrl))
        || (msg.mediaType === "media_file" && msg.mediaData?.fileType === "image");
}

function hasVisionPromptImageData(msg: ChatMessage): boolean {
    return msg.mediaType === "sticker"
        ? Boolean(msg.mediaData?.stickerUrl)
        : Boolean(msg.mediaUrl);
}

function stripVisionPromptImageData(msg: ChatMessage): ChatMessage {
    if (msg.mediaType === "sticker") {
        return {
            ...msg,
            mediaData: {
                ...(msg.mediaData ?? {}),
                stickerUrl: undefined,
            },
        };
    }
    return { ...msg, mediaUrl: undefined };
}

export function applyVisionImagePromptLimit(history: ChatMessage[], limitValue: unknown): ChatMessage[] {
    const limit = normalizeVisionImagePromptLimit(limitValue);
    let remaining = limit;

    for (let index = history.length - 1; index >= 0; index -= 1) {
        const msg = history[index];
        if (!isVisionPromptImageMessage(msg) || !hasVisionPromptImageData(msg)) continue;
        if (remaining > 0) {
            remaining -= 1;
            continue;
        }
        history[index] = stripVisionPromptImageData(msg);
    }

    return history;
}

// API 调用日志存储已抽到 ./api-log-store（聊天引擎与 simpleLLMCall 通用），
// 本文件通过上方 re-export 保持 getApiLogs/clearApiLogs/DebugInfo 的对外路径不变。

export type DebugPromptRequestOptions = {
    appId?: string;
    appTags?: string[];
    debugSessionId?: string;
};

type ChatPromptBuildOptions = {
    followUpCount?: number;
    followUpDelay?: number;
    timedWakeElapsedMinutes?: number;
    timedWakeIntent?: string;
    periodCareContext?: string;
    appId?: string;
    appTags?: string[];
    attachedImages?: string[];
    excludeOfflineSessionId?: string;
    promptProfile?: CustomAppPromptProfile;
    extraWorldBookIds?: string[];
    worldBookActivationContext?: string;
    activateAllWorldBooks?: boolean;
    toolsAllowed?: boolean;
    forceEnableTools?: boolean;
    allowMomentsCoverChange?: boolean;
};

function matchesPromptProfileRef(prompt: { identifier: string; name?: string }, refs: Set<string>): boolean {
    return refs.has(prompt.identifier) || Boolean(prompt.name && refs.has(prompt.name));
}

export function applyCustomPromptProfileToPreset(preset: PresetConfig, profile: CustomAppPromptProfile): PresetConfig {
    const include = new Set((profile.include ?? []).map(item => item.trim()).filter(Boolean));
    const exclude = new Set((profile.exclude ?? []).map(item => item.trim()).filter(Boolean));
    const includeEnabled = include.size > 0;
    const allowedPrompts = preset.prompts.filter(prompt => {
        if (prompt.forbid_overrides) return true;
        if (exclude.size > 0 && matchesPromptProfileRef(prompt, exclude)) return false;
        if (includeEnabled && !matchesPromptProfileRef(prompt, include)) return false;
        return true;
    });
    const allowedIdentifiers = new Set(allowedPrompts.map(prompt => prompt.identifier));
    const promptOrder = preset.prompt_order
        ?.filter(entry => {
            if (exclude.has(entry.identifier)) return false;
            if (includeEnabled) return include.has(entry.identifier) || allowedIdentifiers.has(entry.identifier);
            return allowedIdentifiers.has(entry.identifier) || !preset.prompts.some(prompt => prompt.identifier === entry.identifier);
        })
        .map(entry => ({ ...entry }));
    return {
        ...preset,
        prompts: allowedPrompts.map(prompt => ({ ...prompt })),
        prompt_order: promptOrder,
    };
}

function mergeAppTags(base: string[] | undefined, extra: string[] | undefined, fallbackAppId: string): string[] | undefined {
    const baseTags = (base ?? []).map(tag => tag.trim()).filter(Boolean);
    const extraTags = (extra ?? []).map(tag => tag.trim()).filter(Boolean);
    const hasExplicitBase = Array.isArray(base);
    const isCustomApp = fallbackAppId.startsWith("custom_app:");
    if (baseTags.length === 0 && extraTags.length === 0) {
        if (hasExplicitBase && isCustomApp) return [];
        return undefined;
    }
    const tags = new Set<string>(baseTags.length > 0 ? baseTags : (isCustomApp ? [] : [fallbackAppId]));
    for (const tag of extraTags) {
        const trimmed = tag.trim();
        if (trimmed) tags.add(trimmed);
    }
    return Array.from(tags);
}

/** 从输出正文中剥离思维链标签块（仅标签解析开启时用于清洗展示文本）。 */
export function stripOnlineThinkingTag(rawOutput: string, tag: string): string {
    if (!tag.trim()) return rawOutput;
    return rawOutput
        .replace(new RegExp(`<${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>[\\s\\S]*?</${tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}>`, "gi"), "")
        .trim();
}

/** 剔除预设配置的文本片段（如 <思考结束> 残留标签）。字面量删除，不走正则，避免编译/回溯开销。 */
export function stripPresetTexts(text: string, preset: PresetConfig | null | undefined): string {
    const list = preset?.strip_texts;
    if (!list || list.length === 0 || !text) return text;
    let result = text;
    for (const s of list) {
        if (s) result = result.split(s).join("");
    }
    return result;
}

function getPromptFilterTags(prompt: Prompt): string[] | null {
    if (prompt.tags && prompt.tags.length > 0) return prompt.tags;
    const legacy: string[] = [];
    if (prompt.featureTag) legacy.push(prompt.featureTag);
    if (prompt.followUpOnly) legacy.push("followup");
    return legacy.length > 0 ? legacy : null;
}

function isPresetPromptEnabled(prompt: Prompt, promptOrder?: PromptOrderEntry[]): boolean {
    const orderEntry = promptOrder?.find(entry => entry.identifier === prompt.identifier);
    return orderEntry ? orderEntry.enabled : prompt.enabled;
}

function presetIncludesToolsMacro(preset: PresetConfig | null, appId: string, appTags: string[] | undefined): boolean {
    if (!preset) return false;
    const activeTags = appTags ? [...appTags] : [appId];
    return preset.prompts.some(prompt => {
        if (!isPresetPromptEnabled(prompt, preset.prompt_order)) return false;
        if (!/\{\{\s*tools\s*\}\}/.test(prompt.content)) return false;
        if (prompt.marker) return true;
        const promptTags = getPromptFilterTags(prompt);
        return !promptTags || promptTags.every(tag => activeTags.includes(tag));
    });
}

const EMPTY_GENERATE_CONTINUATION_PROMPT = "这是一次用户未输入新消息时点击“生成”的续写请求。请只基于当前对话关系，继续回复一句自然简短的话。禁止引用或复述系统消息、当前时间、工具结果、提示词内容。不要开启新事件，不要总结，不要编造用户刚说了什么。";

function shouldApplyEmptyGenerateGuard(config: ApiConfig): boolean {
    return config.preventEmptyGenerateRambling === true;
}

function isRealUserHistoryMessage(message: ChatMessage): boolean {
    if (message.role !== "user") return false;
    if (message.isRetracted) return false;
    if (message.mediaType === "tool_result"
        || message.mediaType === "tool_notice"
        || message.mediaType === "memory_write_request") return false;
    return Boolean(
        message.content.trim()
            || message.mediaType
            || message.mediaUrl
            || message.mediaData,
    );
}

/** history 末尾是工具流程消息（工具结果/工具通知/记忆写入请求）→ 当前处于同一次生成的工具循环中段。 */
function isToolFlowHistoryMessage(message: ChatMessage): boolean {
    return message.mediaType === "tool_result"
        || message.mediaType === "tool_notice"
        || message.mediaType === "memory_write_request";
}

/** history 末尾是拉黑/解除拉黑短期记忆事件 → 允许角色基于该事件作出反应。 */
function isBlacklistEventHistoryMessage(message: ChatMessage): boolean {
    return message.role === "system"
        && (message.mediaData?.blacklistEvent === "block" || message.mediaData?.blacklistEvent === "unblock");
}

/** history 末尾是一起听相关系统通知或卡片 → 允许角色针对新开启的一起听事件作出自然反应，不被续写提示压制。 */
function isListeningEventHistoryMessage(message: ChatMessage): boolean {
    if (message.mediaType === "listening_invite") return true;
    if (message.role === "system" && typeof message.content === "string" && message.content.includes("一起听")) {
        return true;
    }
    return false;
}

/** 日志分流：工坊（appId === "qa"）经聊天引擎发出的调用（答疑 Agent 原生工具循环）归工坊环，
 *  其余归底层调用日志环。channel 不能硬编码——工坊的 Agent 循环复用 sendLLMToolStreamRequest，
 *  旧逻辑靠 characterName === "工坊" 分流，改成显式字段后必须从 appId 派生，否则工坊记录漏进主环。 */
function apiLogChannelFor(options?: { appId?: string }): { source: "chat" | "qa"; channel: "chat" | "qa" } {
    return options?.appId === "qa"
        ? { source: "qa", channel: "qa" }
        : { source: "chat", channel: "chat" };
}

export function appendEmptyGenerateGuardMessage(
    messages: LLMMessage[],
    config: ApiConfig,
    history: ChatMessage[],
): void {
    if (!shouldApplyEmptyGenerateGuard(config)) return;

    const hasRealUserHistory = history.some(isRealUserHistoryMessage);
    if (!hasRealUserHistory) return;

    // 判定用户这次是否真的输入了新消息：看原始对话 history 的末尾，而不是组装后的 messages。
    // 原因：预设里 role=assistant 的条目（例如「模型输出格式」放在 chatHistory 标记之后）会以
    // assistant 角色注入到 messages 末尾，旧逻辑「最后一条 assistant 之后没有 user」就会把
    // 「用户已输入」误判成「未输入」，错误追加续写提示（EMPTY_GENERATE_CONTINUATION_PROMPT）。
    // history 末尾是真实用户消息（含图片/红包等媒体输入）→ 本次是正常回复，不追加续写提示；
    // 末尾是 assistant / system（如 follow-up 静默提示）→ 用户未输入新消息，照常追加；
    // 末尾是工具流程消息（tool_result / tool_notice / memory_write_request）→ 本次请求是
    // 同一次生成在工具循环中的延续，续写提示反而会干扰模型基于工具结果作答（提示词里
    // 明确禁止引用工具结果），同样不追加。
    const lastHistoryMessage = history[history.length - 1];
    if (lastHistoryMessage && (isRealUserHistoryMessage(lastHistoryMessage) || isToolFlowHistoryMessage(lastHistoryMessage))) {
        return;
    }
    // 仿真拉黑事件豁免：末尾是拉黑/解除拉黑事件时，角色必须对此作出反应——
    // 续写压制提示里的「禁止引用或复述系统消息」会把这次知情反应整个压掉
    if (lastHistoryMessage && isBlacklistEventHistoryMessage(lastHistoryMessage)) {
        return;
    }
    // 一起听开启/邀请事件豁免：末尾刚发起或开始一起听，角色应能自然对这首歌或共同聆听作出表达
    if (lastHistoryMessage && isListeningEventHistoryMessage(lastHistoryMessage)) {
        return;
    }

    messages.push({ role: "user", content: EMPTY_GENERATE_CONTINUATION_PROMPT });
}

export function publishDebugPromptSnapshot(params: {
    request: ReturnType<typeof buildProviderRequest>;
    config: ApiConfig;
    preset: PresetConfig | null;
    meta?: { characterName?: string; userName?: string };
    options?: DebugPromptRequestOptions;
    requestKind: "completion" | "native-tools" | "native-tools-stream";
    tools?: LlmToolDefinition[];
    /** 显式预览才深拷贝整份请求快照；普通生成在未开启提示词查看器时只留轻量壳 */
    force?: boolean;
}): DebugPromptSnapshot {
    const { request, config, preset, meta, options, requestKind, tools, force } = params;
    // 私改.md 第 7 条：未开启 promptViewerEnabled 且非显式预览时，不深拷贝整份请求快照。
    // 大房间里一次生成提示词可达 66k tok，每轮工具调用都深拷贝一份并永久钉在
    // debug-store，连续两次生成就是两份巨型对象叠加，直接顶穿 iOS Jetsam 红线。
    const viewerEnabled = force === true || loadChatAppSettings().promptViewerEnabled === true;
    const snapshot: DebugPromptSnapshot = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        timestamp: new Date().toISOString(),
        requestKind,
        provider: config.provider,
        providerKind: request.providerKind,
        model: config.defaultModel,
        appId: options?.appId ?? "chat",
        appTags: options?.appTags,
        sessionId: options?.debugSessionId,
        characterName: meta?.characterName,
        presetName: preset?.name || "默认预设",
        // 未开启提示词查看器时不做深拷贝：messages 留空数组，只保留元信息，
        // 供调用方继续读取 id/timestamp/model 等字段，不影响任何业务逻辑。
        messages: viewerEnabled ? debugMessagesFromRequest(request) : [],
        tools: viewerEnabled ? tools?.map(tool => ({ name: tool.name, description: tool.description })) : undefined,
    };
    if (typeof window !== "undefined" && viewerEnabled) setDebugPromptSnapshot(snapshot);
    return snapshot;
}

// Re-export for backward compatibility — canonical source is api-helpers.ts
export { determineBaseUrl } from "./api-helpers";

type PreparedApiMessage = {
    role: string;
    content: string | LLMContentPart[];
    marker?: string;
};

/**
 * 聊天插件 llm.request 织入：让插件在请求发出前改写 messages / 采样参数。
 * 四个 sendLLM*Request 入口统一走这里；无插件时零开销直通。
 */
async function applyChatPluginLlmRequest<T extends { role: string }>(
    preset: PresetConfig | null,
    messages: T[],
    purpose: string,
    sessionId?: string,
): Promise<{ messages: T[]; preset: PresetConfig | null }> {
    if (typeof window === "undefined") return { messages, preset };
    const payload = await runChatPluginTransform("llm.request", {
        messages: messages as unknown as LlmRequestPayload["messages"],
        purpose,
        sessionId,
    });
    let nextPreset = preset;
    if (preset && (payload.temperature !== undefined || payload.maxTokens !== undefined)) {
        nextPreset = { ...preset };
        if (payload.temperature !== undefined) nextPreset.temperature = payload.temperature;
        if (payload.maxTokens !== undefined) nextPreset.openai_max_tokens = payload.maxTokens;
    }
    const nextMessages = Array.isArray(payload.messages)
        ? payload.messages as unknown as T[]
        : messages;
    return { messages: nextMessages, preset: nextPreset };
}

/** 聊天插件 llm.response 织入：模型原始回复在内置正则处理前交给插件改写 */
async function applyChatPluginLlmResponse(text: string, purpose: string, sessionId?: string): Promise<string> {
    if (typeof window === "undefined") return text;
    const payload = await runChatPluginTransform("llm.response", { text, sessionId, purpose });
    return typeof payload.text === "string" ? payload.text : text;
}

export function prepareMessagesForApi(
    provider: string,
    messages: LLMMessage[],
): {
    apiMessages: PreparedApiMessage[];
    extractedSystemPrompt?: string;
} {
    void provider;
    const apiMessages: PreparedApiMessage[] = [];
    for (const message of toLlmRequestMessages(messages)) {
        if (message.role === "tool") {
            apiMessages.push({
                role: "tool",
                content: `[tool_result name="${message.name}" tool_call_id="${message.toolCallId}"]\n${message.content}`,
                marker: message.marker,
            });
            continue;
        }
        if (message.role === "assistant" && message.toolCalls?.length) {
            const toolCallText = message.toolCalls
                .map(call => `[tool_call id="${call.id}" name="${call.name}"] ${JSON.stringify(call.args)}`)
                .join("\n");
            apiMessages.push({
                role: "assistant",
                content: [message.content, toolCallText].filter(Boolean).join("\n"),
                marker: message.marker,
            });
            continue;
        }
        apiMessages.push({
            role: message.role,
            content: message.content,
            marker: message.marker,
        });
    }
    return { apiMessages };
}

export function previewMessagesForApi(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LLMMessage[],
): LLMMessage[] {
    return buildProviderDebugMessages(config, preset, messages).map(message => ({
        role: message.role as LLMMessage["role"],
        content: message.content,
        _debugMeta: { marker: message.marker },
    }));
}

export type ChatCompletionStreamResult = {
    content: string;
    rawResponse: string;
    providerKind: LlmProviderKind;
};

export type ChatCompletionStreamCallbacks = {
    onDelta?: (text: string) => void | Promise<void>;
    onReasoningDelta?: (text: string) => void | Promise<void>;
    onToolCallStart?: (info: { id: string; name: string; index: number }) => void | Promise<void>;
};

function attachExternalAbort(internal: AbortController, external?: AbortSignal): () => void {
    if (!external) return () => {};
    if (external.aborted) {
        internal.abort();
        return () => {};
    }
    const handler = () => internal.abort();
    external.addEventListener("abort", handler);
    return () => external.removeEventListener("abort", handler);
}

function parseSseEvents(buffer: string): { events: string[]; rest: string } {
    const normalized = buffer.replace(/\r\n/g, "\n");
    const parts = normalized.split("\n\n");
    return {
        events: parts.slice(0, -1),
        rest: parts[parts.length - 1] || "",
    };
}

function createStreamingTimestampStripper() {
    const tailLength = 64;
    let pending = "";
    return {
        push(text: string): string {
            pending += text;
            if (pending.length <= tailLength) return "";
            let emitEnd = pending.length - tailLength;
            const nearbyParen = pending.lastIndexOf("(", emitEnd);
            if (nearbyParen >= Math.max(0, emitEnd - tailLength)) {
                emitEnd = nearbyParen;
            }
            if (emitEnd <= 0) return "";
            const emit = pending.slice(0, emitEnd);
            pending = pending.slice(emitEnd);
            return stripHallucinatedTimestamps(emit);
        },
        flush(): string {
            const emit = stripHallucinatedTimestamps(pending);
            pending = "";
            return emit;
        },
    };
}

function emptyResponseDetails(data: unknown): {
    finishReason?: string;
    blockReason?: string;
    safetyRatings?: unknown;
    message: string;
} {
    const d = data && typeof data === "object" ? data as Record<string, unknown> : {};
    const finishReason = extractFinishReason(d);
    const candidates = Array.isArray(d.candidates) ? d.candidates : [];
    const firstCandidate = candidates[0] && typeof candidates[0] === "object" ? candidates[0] as Record<string, unknown> : {};
    const promptFeedback = d.promptFeedback && typeof d.promptFeedback === "object" ? d.promptFeedback as Record<string, unknown> : {};
    const blockReason = typeof promptFeedback.blockReason === "string" ? promptFeedback.blockReason : undefined;
    const safetyRatings = firstCandidate.safetyRatings;
    const message = `LLM returned empty content${finishReason ? ` (finishReason: ${finishReason})` : ""}${blockReason ? ` (blockReason: ${blockReason})` : ""}.`;
    return { finishReason, blockReason, safetyRatings, message };
}

async function readSseStream(
    response: Response,
    providerKind: ChatCompletionStreamResult["providerKind"],
    callbacks?: ChatCompletionStreamCallbacks,
    stripTimestamps = true,
): Promise<{ content: string; rawResponse: string; salvageText: string }> {
    if (!response.body) throw new ChatEngineError("流式响应没有 body。");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    let rawResponse = "";
    // 抢救专用副本：rawResponse 只留前 64KB 给调试快照，而中转站回整段 JSON 时正文
    // 可能远超这个长度，拿截断的头部去 JSON.parse 必然失败，等于把已付费的响应丢掉。
    // 这份只在「一个增量都没解析出来」时才会用上，正常流式下解析出首个增量即停止累积。
    let salvageBuffer = "";
    // 时间戳剥离器会一直扣住流尾巴的 64 个字符等括号闭合，流结束才吐出来。
    // 要求"所见即模型所写"的调用方（独家特调）把它整个关掉：增量来一个字出一个字，
    // 否则模型在末尾写机括标记行（〔记〕这类）时，整行都压在扣留窗里，看起来像卡死。
    const contentStripper = stripTimestamps
        ? createStreamingTimestampStripper()
        : { push: (text: string) => text, flush: () => "" };

    // 容错解析：中转把长 JSON 行切开时做碎片重组，不再静默丢增量（见 sse-json.ts）
    const sseParser = createSseJsonParser();
    const handleParsed = async (parsed: unknown) => {
        const parts = parseProviderStreamDelta(providerKind, parsed);
        if (parts.reasoning) {
            await callbacks?.onReasoningDelta?.(parts.reasoning);
        }
        if (parts.content) {
            const cleanDelta = contentStripper.push(parts.content);
            if (cleanDelta) {
                content += cleanDelta;
                await callbacks?.onDelta?.(cleanDelta);
            }
        }
    };
    const handleEvent = async (eventText: string) => {
        // 原始流只为调试快照保留头部：长输出整条累积会把低内存设备的 WebView 顶爆
        if (rawResponse.length < 65_536) rawResponse += `${eventText}\n`;
        // 零增量抢救副本：一旦已经解析出正文就不再累积，避免白占内存
        if (!content) salvageBuffer += `${eventText}\n`;
        for (const parsed of sseParser.pushEvent(eventText)) {
            await handleParsed(parsed);
        }
    };

    while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const parsed = parseSseEvents(buffer);
        buffer = parsed.rest;
        for (const eventText of parsed.events) {
            await handleEvent(eventText);
        }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
        await handleEvent(buffer);
    }
    for (const parsed of sseParser.flush()) {
        await handleParsed(parsed);
    }
    const finalContent = contentStripper.flush();
    if (finalContent) {
        content += finalContent;
        await callbacks?.onDelta?.(finalContent);
    }
    // salvageBuffer 一并返回：外层零增量抢救要用完整原文，不能拿 rawResponse 那个
    // 只为调试快照保留的 64KB 头部。已解析出正文时它是空串，调用方优先用 rawResponse。
    return { content, rawResponse, salvageText: content.trim() ? "" : salvageBuffer };
}

/**
 * 流式请求零增量时的抢救：上游可能返回的是普通 JSON（对 stream:true 不认），
 * 也可能返回错误体。既然这次请求已经 200 并扣了费，就尽量把内容解析出来用掉，
 * 而不是直接报错让用户重发一次再扣一遍。
 */
function salvageNonStreamBody(
    rawResponse: string,
    providerKind: LlmProviderKind,
): { content: string; reasoning?: string; error?: string } | null {
    const text = rawResponse.trim();
    if (!text) return null;
    // SSE 帧拼起来不是合法 JSON，取出最后一个 data: 载荷再试
    const candidates = [text];
    const dataLines = text.split("\n").filter(line => line.trim().startsWith("data:"));
    if (dataLines.length > 0) {
        const joined = dataLines.map(line => line.trim().slice(5).trim()).filter(Boolean).join("");
        if (joined) candidates.push(joined);
    }
    for (const candidate of candidates) {
        try {
            const parsed: unknown = JSON.parse(candidate);
            const result = parseProviderResponse(providerKind, parsed);
            if (result.content?.trim()) {
                return { content: result.content, reasoning: result.reasoning || undefined };
            }
            // 200 包错误体：把上游原话给用户看，比「没有解析到文本增量」有用得多
            const record = parsed as { error?: unknown; message?: unknown };
            const detail = record?.error;
            const message = typeof detail === "string"
                ? detail
                : (detail && typeof detail === "object" && typeof (detail as { message?: unknown }).message === "string")
                    ? String((detail as { message?: unknown }).message)
                    : typeof record?.message === "string" ? record.message : "";
            if (message) return { content: "", error: message };
        } catch {
            // 继续试下一个候选
        }
    }
    return null;
}

export async function sendLLMStreamRequest(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LLMMessage[],
    regexes: RegexConfig[],
    meta?: { characterName?: string; userName?: string },
    options?: {
        skipOutputRegex?: boolean;
        /** 不剥幻觉时间戳：流式增量原样直出（不扣尾巴），落库文本与流出的一字不差 */
        skipTimestampStrip?: boolean;
        includeReasoning?: boolean;
        appId?: string;
        appTags?: string[];
        followUpCount?: number;
        debugSessionId?: string;
        signal?: AbortSignal;
    },
    callbacks?: ChatCompletionStreamCallbacks,
): Promise<ChatCompletionStreamResult> {
    const pluginPurpose = options?.appId ?? "chat";
    const afterPlugins = await applyChatPluginLlmRequest(preset, messages, pluginPurpose, options?.debugSessionId);
    const effectivePreset = afterPlugins.preset;
    const originalOnDelta = callbacks?.onDelta;
    const pluginCallbacks: ChatCompletionStreamCallbacks | undefined = callbacks ? {
        ...callbacks,
        onDelta: (text: string) => {
            emitChatPluginEvent("llm.streamChunk", { chunk: text, sessionId: options?.debugSessionId, purpose: pluginPurpose });
            return originalOnDelta?.(text);
        },
    } : undefined;
    const requestMessages = toLlmRequestMessages(afterPlugins.messages);
    const request = buildProviderRequest(config, effectivePreset, requestMessages, { stream: true });
    publishDebugPromptSnapshot({ request, config, preset: effectivePreset, meta, options, requestKind: "completion" });
    const llmAbort = new AbortController();
    const llmTimeout = setTimeout(() => llmAbort.abort(), 500_000);
    const detachExternalAbort = attachExternalAbort(llmAbort, options?.signal);

    try {
        const response = await fetchLlmPayload(request, { signal: llmAbort.signal });
        if (!response.ok) {
            const errorText = await response.text();
            throw new ChatEngineError(`API Stream Error ${response.status}: ${errorText}`);
        }
        // 流式路径收集思维链原文：readSseStream 只通过 onReasoningDelta 回调透传，
        // 不额外包一层的话日志里就只有清洗后的回复正文，思维链被吞。
        // 注意：必须无条件创建回调对象（不能 callbacks 为空就不传），否则思维链收集不到。
        let streamedReasoning = "";
        const streamLogCallbacks: ChatCompletionStreamCallbacks = {
            ...(pluginCallbacks ?? callbacks),
            onReasoningDelta: async (text: string) => {
                streamedReasoning += text;
                await (pluginCallbacks ?? callbacks)?.onReasoningDelta?.(text);
            },
        };
        let { content: streamedContent, rawResponse, salvageText } = await readSseStream(response, request.providerKind, streamLogCallbacks, !options?.skipTimestampStrip);
        if (!streamedContent.trim()) {
            // 零增量说明上游已经返回了 200 并处理完这次请求（额度已扣），
            // 绝不能重发。先尽量把这次响应的内容捞出来，别让这份钱白花：
            // 不少中转对 stream:true 不认，直接回一个普通 JSON 的完整结果。
            const salvaged = salvageNonStreamBody(salvageText || rawResponse, request.providerKind);
            if (salvaged?.content) {
                streamedContent = salvaged.content;
                if (salvaged.reasoning) {
                    // 走回调而不是直接赋值：onReasoningDelta 内部是累加，直接赋完再回调会翻倍。
                    try { await streamLogCallbacks.onReasoningDelta?.(salvaged.reasoning); } catch { /* 回调异常不影响主流程 */ }
                }
            } else {
                // 报错原样透传：上游写了什么就显示什么，不自己编文案。
                throw new ChatEngineError(salvaged?.error || "API 返回 200 但内容为空");
            }
        }
        let rawOutput = options?.skipTimestampStrip ? streamedContent.trim() : stripHallucinatedTimestamps(streamedContent.trim());
        // 与 sendLLMRequest 一致：调用方要求时把思维链拼成 <think> 块放在正文前（剧情模式用）
        if (options?.includeReasoning && streamedReasoning) {
            rawOutput = `<think>\n${streamedReasoning}\n</think>\n\n${rawOutput}`;
        }
        rawOutput = await applyChatPluginLlmResponse(rawOutput, pluginPurpose, options?.debugSessionId);

        // Store API log entry — mirror sendLLMRequest so streaming calls also show up
        // in the "底层调用大模型日志" panel. reasoning 单独存思维链原文，供「查看原始」直接展示。
        const sanitizedMessages = request.messagesForLog.map(m => ({
            ...m,
            content: typeof m.content === "string" ? m.content : "[vision: 含图片的多模态消息]",
        }));
        pushApiLog({
            characterName: meta?.characterName,
            ...apiLogChannelFor(options),
            model: config.defaultModel,
            messages: sanitizedMessages,
            rawResponse: rawOutput,
            reasoning: streamedReasoning.trim() || undefined,
        });

        if (!options?.skipOutputRegex) {
            const macroEngine = new MacroEngine(meta?.characterName ?? "", meta?.userName ?? "用户");
            const activeTags = getActiveAppTags(options?.appId ?? "chat", {
                appTags: options?.appTags,
                followUpCount: options?.followUpCount,
            });
            rawOutput = applyProtectedChatActions(
                rawOutput,
                protectedText => applyOutputRegex(protectedText, regexes, { macroEngine, activeTags }),
            );
        }
        return { content: rawOutput, rawResponse, providerKind: request.providerKind };
    } catch (error: unknown) {
        if (error instanceof DOMException && (error as DOMException).name === "AbortError") {
            if (options?.signal?.aborted) throw error;
            throw new ChatEngineError("AI 流式回复超时（500秒），请重试。");
        }
        if (error instanceof ChatEngineError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new ChatEngineError(`Stream Network Error connecting to AI Provider: ${detail}`);
    } finally {
        clearTimeout(llmTimeout);
        detachExternalAbort();
    }
}

/**
 * 和 sendLLMRequest 同签名、同返回（一次拿到全文），但传输优先走流式。
 * iOS Safari 对迟迟收不到任何响应数据的请求约 60 秒就判超时，非流式的长生成（剧情等）在 iPhone 上会必挂；
 * 流式一开始就陆续有数据，不会被判空闲。界面不变，仍是收齐后整段显示。
 * 什么都没收到就失败（接口或中转不支持 SSE 等）时退回 sendLLMRequest 重试一次；
 * 已经收到正文或思考内容后再断开，或调用方主动中止，按原样抛出（避免同一次长生成计费两次）。
 */
export async function sendLLMRequestPreferStream(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LLMMessage[],
    regexes: RegexConfig[],
    meta?: { characterName?: string; userName?: string },
    options?: Parameters<typeof sendLLMRequest>[5],
): Promise<string> {
    let received = false;
    let reasoning = "";
    try {
        const result = await sendLLMStreamRequest(config, preset, messages, regexes, meta, {
            skipOutputRegex: options?.skipOutputRegex,
            includeReasoning: options?.includeReasoning,
            appId: options?.appId,
            appTags: options?.appTags,
            followUpCount: options?.followUpCount,
            debugSessionId: options?.debugSessionId,
            signal: options?.signal,
        }, {
            onDelta: () => { received = true; },
            onReasoningDelta: (text: string) => { received = true; reasoning += text; },
        });
        if (reasoning) {
            try { options?.onReasoning?.(reasoning); } catch { /* 捕获回调异常，不影响主流程 */ }
        }
        return result.content;
    } catch (error) {
        if (received || options?.signal?.aborted) throw error;
        if (!shouldFallbackToNonStream(error)) throw error;
        console.warn("[ChatEngine] 流式请求没有收到内容，退回非流式重试：", error);
        return sendLLMRequest(config, preset, messages, regexes, meta, options);
    }
}

/**
 * 只有「中转站明确不支持流式」才允许回退非流式重发（红线 35）。
 * 网络错误（Load failed）、超时、429、5xx 都可能是服务端已经收到并计费的请求，
 * 盲目重发等于两份 48k～64k tok 提示词在等待期同时驻留，内存峰值翻倍。
 */
function shouldFallbackToNonStream(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    // 绝不因「零增量」重发。HTTP 200 意味着上游已经处理完这次请求、额度已经扣了，
    // 再发一次就是同样的钱付两遍。零增量的处理见 sendLLMStreamRequest 里的
    // salvageNonStreamBody：先试着把这次响应当普通 JSON 解析出来用掉。
    const statusMatch = /API Stream Error (\d{3})/.exec(message);
    if (!statusMatch) return false;
    const status = Number(statusMatch[1]);
    // 400/404/405/415/422：请求本身不被接受，通常是接口不认 stream 参数或路径不对，
    // 这类请求不会被上游处理，重发不会重复计费。
    // 200 只可能来自「200 但响应体是错误 JSON」，那种上游已经处理过，不重发。
    return status === 400 || status === 404 || status === 405 || status === 415 || status === 422;
}

/**
 * Shared LLM HTTP request: provider normalization → consecutive same-role merge → API call → log → output regex.
 * Used by both generateChatCompletion (1:1 chat) and generateGroupChatCompletion (group chat).
 */
export async function sendLLMRequest(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LLMMessage[],
    regexes: RegexConfig[],
    meta?: { characterName?: string; userName?: string },
    options?: {
        skipOutputRegex?: boolean;
        includeReasoning?: boolean;
        /** 供调用方捕获模型思维链（reasoning）内容，不影响返回文本 */
        onReasoning?: (text: string) => void;
        appId?: string;
        appTags?: string[];
        followUpCount?: number;
        debugSessionId?: string;
        signal?: AbortSignal;
    },
): Promise<string> {
    const pluginPurpose = options?.appId ?? "chat";
    const afterPlugins = await applyChatPluginLlmRequest(preset, messages, pluginPurpose, options?.debugSessionId);
    const effectivePreset = afterPlugins.preset;
    const requestMessages = toLlmRequestMessages(afterPlugins.messages);
    const request = buildProviderRequest(config, effectivePreset, requestMessages);
    publishDebugPromptSnapshot({ request, config, preset: effectivePreset, meta, options, requestKind: "completion" });
    const messageSizes = request.messagesForLog.map((message) => (
        typeof message.content === "string" ? message.content.length : JSON.stringify(message.content).length
    ));
    // 私改.md 第 7 条：用轻量字符累加替代 JSON.stringify(request.body)。
    // 原实现为了一句 console.log 在 fetch 之前先全量序列化一遍请求体，那个几百 KB
    // 的字符串在整个 25 秒等待期里一直钉在 sendLLMRequest 的栈帧闭包上，GC 收不走。
    // 序列化只由 fetchLlmPayload 做唯一一次（那里序列化完立即 payload.body = {} 解绑）。
    const requestBodySize = messageSizes.reduce((sum, size) => sum + size, 0);
    const requestTokenEstimate = Math.ceil(requestBodySize / 3);
    const largestMessage = messageSizes.reduce(
        (largest, size, index) => (size > largest.size ? { index, size, role: request.messagesForLog[index]?.role ?? "" } : largest),
        { index: -1, size: 0, role: "" },
    );
    const requestDebugInfo = {
        provider: config.provider,
        model: config.defaultModel,
        appId: options?.appId ?? "chat",
        messageCount: request.messagesForLog.length,
        bodySize: requestBodySize,
        bodyTokenEstimate: requestTokenEstimate,
        largestMessageIndex: largestMessage.index,
        largestMessageRole: largestMessage.role,
        largestMessageSize: largestMessage.size,
    };

    console.log("[ChatEngine] Message roles:", request.messagesForLog.map((m, i) => `${i}:${m.role}`).join(" → "));
    console.log("[ChatEngine] Request:", requestDebugInfo);

    const llmAbort = new AbortController();
    const llmTimeout = setTimeout(() => llmAbort.abort(), 500_000);
    const detachExternalAbort = attachExternalAbort(llmAbort, options?.signal);

    try {
        const response = await fetchLlmPayload(request, { signal: llmAbort.signal });

        if (!response.ok) {
            const errorText = await response.text();
            throw new ChatEngineError(`API Error ${response.status}: ${errorText}`);
        }

        const data = await response.json();
        const parsed = parseProviderResponse(request.providerKind, data);
        let rawOutput = parsed.content || "";

        if (parsed.reasoning) {
            try { options?.onReasoning?.(parsed.reasoning); } catch { /* 捕获回调异常，不影响主流程 */ }
        }

        // Prepend reasoning content as <think> block (only when caller requests it, e.g. story mode)
        if (options?.includeReasoning) {
            const reasoning = parsed.reasoning || "";
            if (reasoning) {
                rawOutput = `<think>\n${reasoning}\n</think>\n\n${rawOutput}`;
            }
        }

        rawOutput = await applyChatPluginLlmResponse(rawOutput, pluginPurpose, options?.debugSessionId);

        if (!rawOutput && parsed.toolCalls.length === 0) {
            const emptyDetails = emptyResponseDetails(parsed.raw);
            console.warn("[ChatEngine] Empty response from API!", {
                provider: config.provider,
                model: config.defaultModel,
                finishReason: emptyDetails.finishReason,
                blockReason: emptyDetails.blockReason,
                safetyRatings: emptyDetails.safetyRatings,
                fullData: JSON.stringify(data).slice(0, 1000),
            });
            throw new ChatEngineError(emptyDetails.message);
        }

        // Store API log entry (strip base64 image data to avoid bloating localStorage)
        const sanitizedMessages = request.messagesForLog.map(m => ({
            ...m,
            content: typeof m.content === "string" ? m.content : "[vision: 含图片的多模态消息]",
        }));
        pushApiLog({
            characterName: meta?.characterName,
            ...apiLogChannelFor(options),
            model: config.defaultModel,
            messages: sanitizedMessages,
            rawResponse: rawOutput,
            usage: parsed.usage,
            // 思维链只经 onReasoning 回调透传，之前没进日志；这里单独存一份原文
            reasoning: parsed.reasoning || undefined,
        });

        if (options?.skipOutputRegex) {
            return rawOutput;
        }
        // Apply Output Regex Filters
        const macroEngine = new MacroEngine(meta?.characterName ?? "", meta?.userName ?? "用户");
        const activeTags = getActiveAppTags(options?.appId ?? "chat", {
            appTags: options?.appTags,
            followUpCount: options?.followUpCount,
        });
        return applyProtectedChatActions(
            rawOutput,
            protectedText => applyOutputRegex(protectedText, regexes, { macroEngine, activeTags }),
        );
    } catch (error: unknown) {
        if (error instanceof DOMException && (error as DOMException).name === "AbortError") {
            throw new ChatEngineError("AI 回复超时（500秒），请重试。");
        }
        if (error instanceof ChatEngineError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new ChatEngineError(
            `Network Error connecting to AI Provider: ${detail}\n请求诊断：provider=${requestDebugInfo.provider}, model=${requestDebugInfo.model}, app=${requestDebugInfo.appId}, messages=${requestDebugInfo.messageCount}, bodySize=${requestDebugInfo.bodySize}, estimatedTokens=${requestDebugInfo.bodyTokenEstimate}, largestMessage=${requestDebugInfo.largestMessageSize}, largestRole=${requestDebugInfo.largestMessageRole}, largestIndex=${requestDebugInfo.largestMessageIndex}`,
        );
    } finally {
        clearTimeout(llmTimeout);
        detachExternalAbort();
    }
}

export type LLMToolRequestResult = {
    content: string;
    reasoning?: string;
    openRouterReasoningDetails?: unknown[];
    toolCalls: LlmToolCall[];
    /** 参数 JSON 被截断（输出上限/连接中断）而丢弃的调用名——调用方据此提示重试/分段 */
    truncatedToolCalls?: string[];
    rawResponse: string;
    providerKind: LlmProviderKind;
    usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
};

type StreamToolCallDraft = {
    id?: string;
    name?: string;
    argsText: string;
    args?: Record<string, unknown>;
    thoughtSignature?: string;
};

function mergeToolCallDelta(drafts: Map<number, StreamToolCallDraft>, delta: LlmToolCallDelta): void {
    const current = drafts.get(delta.index) || { argsText: "" };
    drafts.set(delta.index, {
        id: delta.id ?? current.id,
        name: delta.name ?? current.name,
        argsText: current.argsText + (delta.argsText ?? ""),
        args: delta.args ?? (delta.argsText ? undefined : current.args),
        thoughtSignature: delta.thoughtSignature ?? current.thoughtSignature,
    });
}

function finalizeStreamToolCalls(drafts: Map<number, StreamToolCallDraft>): { calls: LlmToolCall[]; truncatedNames: string[] } {
    const calls: LlmToolCall[] = [];
    const truncatedNames: string[] = [];
    for (const [index, draft] of [...drafts.entries()].sort(([a], [b]) => a - b)) {
        if (!draft.name) continue;
        let args: unknown = draft.args;
        if (args == null) {
            try {
                args = JSON.parse(draft.argsText || "{}") as unknown;
            } catch {
                // 参数 JSON 残缺：模型被输出上限/连接中断掐断在调用中途。
                // 不再抛错杀掉整轮（症状：Unterminated string）——丢弃该调用并记录，交调用方提示重试/分段
                truncatedNames.push(draft.name);
                continue;
            }
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) {
            truncatedNames.push(draft.name);
            continue;
        }
        const call: LlmToolCall = {
            id: draft.id || `tool_${Date.now()}_${index}`,
            name: draft.name,
            args: args as Record<string, unknown>,
        };
        if (draft.thoughtSignature) call.thoughtSignature = draft.thoughtSignature;
        calls.push(call);
    }
    return { calls, truncatedNames };
}

export async function sendLLMToolStreamRequest(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LlmRequestMessage[],
    tools: LlmToolDefinition[],
    regexes: RegexConfig[],
    meta?: { characterName?: string; userName?: string },
    options?: {
        appId?: string;
        appTags?: string[];
        followUpCount?: number;
        debugSessionId?: string;
        signal?: AbortSignal;
        /** 单次最大输出 token：按调用覆盖预设值（工坊输出护栏用） */
        maxTokens?: number;
    },
    callbacks?: ChatCompletionStreamCallbacks,
): Promise<LLMToolRequestResult> {
    void regexes;
    const pluginPurpose = options?.appId ?? "chat";
    const afterPlugins = await applyChatPluginLlmRequest(preset, messages, pluginPurpose, options?.debugSessionId);
    const effectivePreset = afterPlugins.preset;
    const request = buildProviderRequest(config, effectivePreset, afterPlugins.messages, { tools, stream: true, maxTokens: options?.maxTokens });
    publishDebugPromptSnapshot({ request, config, preset: effectivePreset, meta, options, requestKind: "native-tools-stream", tools });
    const llmAbort = new AbortController();
    const llmTimeout = setTimeout(() => llmAbort.abort(), 500_000);
    const detachExternalAbort = attachExternalAbort(llmAbort, options?.signal);
    let rawResponse = "";
    let content = "";
    let reasoning = "";
    const contentStripper = createStreamingTimestampStripper();
    const toolDrafts = new Map<number, StreamToolCallDraft>();
    const firedToolCallStarts = new Set<number>();

    try {
        const response = await fetchLlmPayload(request, { signal: llmAbort.signal });

        if (!response.ok) {
            const errorText = await response.text();
            throw new ChatEngineError(`API Tool Stream Error ${response.status}: ${errorText}`);
        }
        if (!response.body) throw new ChatEngineError("原生动作流式响应没有 body。");

        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        // 容错解析：中转把超长工具参数 JSON 行切开时做碎片重组，
        // 不再因单行 JSON Parse error 杀掉整条流（写 APP 大参数时高发）
        const sseParser = createSseJsonParser();
        const handleParsedDelta = async (data: unknown) => {
            {
                    const delta = parseProviderStreamDelta(request.providerKind, data);
                    if (delta.reasoning) {
                        reasoning += delta.reasoning;
                        await callbacks?.onReasoningDelta?.(delta.reasoning);
                    }
                    if (delta.content) {
                        const cleanDelta = contentStripper.push(delta.content);
                        if (cleanDelta) {
                            content += cleanDelta;
                            emitChatPluginEvent("llm.streamChunk", { chunk: cleanDelta, sessionId: options?.debugSessionId, purpose: pluginPurpose });
                            await callbacks?.onDelta?.(cleanDelta);
                        }
                    }
                    for (const toolDelta of delta.toolCallDeltas || []) {
                        mergeToolCallDelta(toolDrafts, toolDelta);
                        if (!firedToolCallStarts.has(toolDelta.index)) {
                            const draft = toolDrafts.get(toolDelta.index);
                            if (draft?.name) {
                                firedToolCallStarts.add(toolDelta.index);
                                if (!draft.id) {
                                    draft.id = `tool_${Date.now()}_${toolDelta.index}`;
                                    toolDrafts.set(toolDelta.index, draft);
                                }
                                await callbacks?.onToolCallStart?.({
                                    id: draft.id,
                                    name: draft.name,
                                    index: toolDelta.index,
                                });
                            }
                        }
                    }
            }
        };
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const parsed = parseSseEvents(buffer);
            buffer = parsed.rest;
            for (const event of parsed.events) {
                if (rawResponse.length < 65_536) rawResponse += `${event}\n`;
                for (const data of sseParser.pushEvent(event)) {
                    await handleParsedDelta(data);
                }
            }
        }

        if (buffer.trim()) {
            if (rawResponse.length < 65_536) rawResponse += buffer.trim();
            for (const data of sseParser.pushEvent(buffer)) {
                await handleParsedDelta(data);
            }
        }
        for (const data of sseParser.flush()) {
            await handleParsedDelta(data);
        }
        const finalContent = contentStripper.flush();
        if (finalContent) {
            content += finalContent;
            await callbacks?.onDelta?.(finalContent);
        }
        content = await applyChatPluginLlmResponse(content, pluginPurpose, options?.debugSessionId);

        const sanitizedMessages = request.messagesForLog.map(m => ({
            ...m,
            content: typeof m.content === "string" ? m.content : "[vision: 含图片的多模态消息]",
        }));
        const { calls: toolCalls, truncatedNames } = finalizeStreamToolCalls(toolDrafts);
        const logEntryRaw = JSON.stringify({ content, reasoning, toolCalls, raw: rawResponse });
        pushApiLog({
            characterName: meta?.characterName,
            ...apiLogChannelFor(options),
            model: config.defaultModel,
            messages: sanitizedMessages,
            rawResponse: logEntryRaw,
            reasoning: reasoning || undefined,
        });

        if (!content && toolCalls.length === 0 && truncatedNames.length === 0) {
            throw new ChatEngineError("原生动作流式响应没有解析到文本或动作。");
        }

        return {
            content,
            reasoning,
            openRouterReasoningDetails: undefined,
            toolCalls,
            truncatedToolCalls: truncatedNames.length ? truncatedNames : undefined,
            rawResponse: logEntryRaw,
            providerKind: request.providerKind,
        };
    } catch (error: unknown) {
        if (error instanceof DOMException && error.name === "AbortError") {
            if (options?.signal?.aborted) throw error;
            throw new ChatEngineError("AI 原生动作流式回复超时（500秒），请重试。");
        }
        if (error instanceof ChatEngineError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new ChatEngineError(`Tool Stream Network Error connecting to AI Provider: ${detail}`);
    } finally {
        clearTimeout(llmTimeout);
        detachExternalAbort();
    }
}

export async function sendLLMToolRequest(
    config: ApiConfig,
    preset: PresetConfig | null,
    messages: LlmRequestMessage[],
    tools: LlmToolDefinition[],
    regexes: RegexConfig[],
    meta?: { characterName?: string; userName?: string },
    options?: {
        skipOutputRegex?: boolean;
        includeReasoning?: boolean;
        appId?: string;
        appTags?: string[];
        followUpCount?: number;
        debugSessionId?: string;
        signal?: AbortSignal;
    },
): Promise<LLMToolRequestResult> {
    const pluginPurpose = options?.appId ?? "chat";
    const afterPlugins = await applyChatPluginLlmRequest(preset, messages, pluginPurpose, options?.debugSessionId);
    const effectivePreset = afterPlugins.preset;
    const request = buildProviderRequest(config, effectivePreset, afterPlugins.messages, { tools });
    publishDebugPromptSnapshot({ request, config, preset: effectivePreset, meta, options, requestKind: "native-tools", tools });
    const llmAbort = new AbortController();
    const llmTimeout = setTimeout(() => llmAbort.abort(), 500_000);
    const detachExternalAbort = attachExternalAbort(llmAbort, options?.signal);

    try {
        const response = await fetchLlmPayload(request, { signal: llmAbort.signal });

        if (!response.ok) {
            const errorText = await response.text();
            throw new ChatEngineError(`API Tool Error ${response.status}: ${errorText}`);
        }

        const data = await response.json();
        const parsed = parseProviderResponse(request.providerKind, data);
        let rawOutput = parsed.content || "";
        if (options?.includeReasoning && parsed.reasoning) {
            rawOutput = `<think>\n${parsed.reasoning}\n</think>\n\n${rawOutput}`;
        }
        rawOutput = await applyChatPluginLlmResponse(rawOutput, pluginPurpose, options?.debugSessionId);

        if (!rawOutput && parsed.toolCalls.length === 0) {
            const emptyDetails = emptyResponseDetails(parsed.raw);
            console.warn("[ChatEngine] Empty native tool response from API!", {
                provider: config.provider,
                model: config.defaultModel,
                finishReason: emptyDetails.finishReason,
                blockReason: emptyDetails.blockReason,
                safetyRatings: emptyDetails.safetyRatings,
                fullData: JSON.stringify(data).slice(0, 1000),
            });
            throw new ChatEngineError(emptyDetails.message);
        }

        const sanitizedMessages = request.messagesForLog.map(m => ({
            ...m,
            content: typeof m.content === "string" ? m.content : "[vision: 含图片的多模态消息]",
        }));
        const rawResponse = JSON.stringify({
            content: parsed.content,
            reasoning: parsed.reasoning,
            openRouterReasoningDetails: parsed.openRouterReasoningDetails,
            toolCalls: parsed.toolCalls,
            raw: parsed.raw,
        });
        pushApiLog({
            characterName: meta?.characterName,
            ...apiLogChannelFor(options),
            model: config.defaultModel,
            messages: sanitizedMessages,
            rawResponse,
            usage: parsed.usage,
        });

        if (!options?.skipOutputRegex && rawOutput) {
            const macroEngine = new MacroEngine(meta?.characterName ?? "", meta?.userName ?? "用户");
            const activeTags = getActiveAppTags(options?.appId ?? "chat", {
                appTags: options?.appTags,
                followUpCount: options?.followUpCount,
            });
            rawOutput = applyProtectedChatActions(
                rawOutput,
                protectedText => applyOutputRegex(protectedText, regexes, { macroEngine, activeTags }),
            );
        }

        return {
            content: rawOutput,
            reasoning: parsed.reasoning,
            openRouterReasoningDetails: parsed.openRouterReasoningDetails,
            toolCalls: parsed.toolCalls,
            rawResponse,
            providerKind: request.providerKind,
            usage: parsed.usage,
        };
    } catch (error: unknown) {
        if (error instanceof DOMException && error.name === "AbortError") {
            if (options?.signal?.aborted) throw error;
            throw new ChatEngineError("AI 原生动作回复超时（500秒），请重试。");
        }
        if (error instanceof ChatEngineError) throw error;
        const detail = error instanceof Error ? error.message : String(error);
        throw new ChatEngineError(`Tool Network Error connecting to AI Provider: ${detail}`);
    } finally {
        clearTimeout(llmTimeout);
        detachExternalAbort();
    }
}

// ── Persisted music sync data (localStorage, updated by user via sync button) ──
const MUSIC_SYNC_KEY = "ai_phone_music_sync_v1";
registerKvMigration(MUSIC_SYNC_KEY);

type MusicSyncData = {
    loggedIn: boolean;
    playlistSummary: string;
    localSummary: string;
    syncedAt: string; // ISO date
};

function loadMusicSyncData(): MusicSyncData | null {
    try {
        const raw = typeof window !== "undefined" ? kvGet(MUSIC_SYNC_KEY) : null;
        return raw ? JSON.parse(raw) : null;
    } catch { return null; }
}

function saveMusicSyncData(data: MusicSyncData): void {
    try { kvSet(MUSIC_SYNC_KEY, JSON.stringify(data)); } catch { }
}

export function clearMusicCloudSyncData(): void {
    const prev = loadMusicSyncData();
    saveMusicSyncData({
        loggedIn: false,
        playlistSummary: "",
        localSummary: prev?.localSummary ?? "",
        syncedAt: new Date().toISOString(),
    });
}

/** Read-only: check persisted login status (no network) */
export async function isNeteaseLoggedIn(): Promise<boolean> {
    if (!isNeteaseConfigured()) return false;
    return loadMusicSyncData()?.loggedIn ?? false;
}

/** Read-only: build local music list from persisted sync data (no network/IndexedDB) */
export async function buildMusicLocalMacro(): Promise<string> {
    return loadMusicSyncData()?.localSummary ?? "";
}

/** Read-only: build netease playlist summary from persisted sync data (no network) */
export async function buildMusicCloudMacro(): Promise<string> {
    return loadMusicSyncData()?.playlistSummary ?? "";
}

/**
 * Sync music data from all sources (local IndexedDB + Netease API).
 * Called by user via sync button. Persists results to localStorage.
 */
export async function syncMusicData(): Promise<MusicSyncData> {
    // 1. Check login status
    let loggedIn = false;
    if (isNeteaseConfigured()) {
        try {
            const cfg = loadMusicApiConfig();
            const status = await checkLoginStatus(cfg.baseUrl);
            loggedIn = status.loggedIn;
        } catch { }
    }

    // 2. Build playlist summary (only if logged in)
    let playlistSummary = "";
    if (loggedIn) {
        try {
            const playlists = await getUserPlaylists();
            const lines: string[] = [];
            const top = playlists.slice(0, 2);
            const trackResults = await Promise.all(top.map(pl => getPlaylistTracks(pl.id)));
            for (let i = 0; i < top.length; i++) {
                const songs = trackResults[i];
                if (songs.length > 0) {
                    lines.push(`歌单「${top[i].name}」：${songs.slice(0, 10).map(s => s.name).join("、")}`);
                }
            }
            playlistSummary = lines.join("\n");
        } catch { }
    }

    // 3. Build local music summary
    let localSummary = "";
    try {
        const tracks = await loadAllTracks();
        if (tracks.length > 0) {
            localSummary = tracks.slice(0, 30).map(t => t.title).join("、");
        }
    } catch { }

    const data: MusicSyncData = {
        loggedIn,
        playlistSummary,
        localSummary,
        syncedAt: new Date().toISOString(),
    };
    saveMusicSyncData(data);
    return data;
}

export type ChatCompletionPart = {
    text: string;
    toolNotice?: string;
};

export type ChatCompletionResult = {
    parts: ChatCompletionPart[];
    coverChange?: { request: CoverRequest; action: CoverAction };
};

function applyProtectedChatActions(text: string, transform: (text: string) => string): string {
    return applyWithProtectedAvatarDecisionMarkers(text, value => protectCoverActions(value, transform));
}

function resolveCoverChange(request: CoverRequest | undefined, text: string): ChatCompletionResult["coverChange"] {
    if (request?.kind === "use_image" && request.imageId) return { request, action: { kind: "use_image" } };
    if (request?.kind !== "generate") return;
    const action = extractCoverAction(stripStateAndInnerForPrompt(text));
    if (action?.kind === "generate") return { request, action };
}

/** Extract combined clean text from a ChatCompletionResult (for callers that need a plain string). */
export function flattenCompletionResult(result: ChatCompletionResult): string {
    return result.parts.map(p => stripTextToolDirectives(p.text)).filter(Boolean).join("\n\n");
}

// 单条消息工具循环轮数上限：设置项（聊天工具箱），默认 5
const MAX_NATIVE_EXPANDED_TOOL_PACKAGES = 2;

export function buildChatBilingualInstruction(
    enabled: boolean | undefined,
    mode: "single" | "group" = "single",
    customPrompt?: string,
): string {
    return resolveBilingualPrompt(
        enabled === true,
        customPrompt,
        mode === "group" ? DEFAULT_GROUP_CHAT_BILINGUAL_PROMPT : DEFAULT_CHAT_BILINGUAL_PROMPT,
    );
}

export function buildOfflineBilingualInstruction(
    enabled: boolean | undefined,
    mode: "single" | "group" = "single",
    customPrompt?: string,
): string {
    return resolveBilingualPrompt(
        enabled === true,
        customPrompt,
        mode === "group" ? DEFAULT_GROUP_OFFLINE_CHAT_BILINGUAL_PROMPT : DEFAULT_OFFLINE_CHAT_BILINGUAL_PROMPT,
    );
}

export type NativeChatToolBundle = {
    definitions: LlmToolDefinition[];
    nameMap: Map<string, string>;
    displayNameMap: Map<string, string>;
    loaderMap: Map<string, { sourceKey: string; label: string }>;
    realToolSourceMap: Map<string, string>;
};

type NativeChatToolBuildOptions = {
    actorNames?: string[];
    characterName?: string;
    userName?: string;
};

function stableToolHash(value: string): string {
    let hash = 0;
    for (const char of value) {
        hash = ((hash * 31) + char.charCodeAt(0)) >>> 0;
    }
    return hash.toString(36).slice(0, 6);
}

function makeNativeToolName(displayName: string, used: Set<string>): string {
    const base = displayName
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "")
        .slice(0, 40);
    const prefix = base && /^[a-zA-Z_]/.test(base) ? base : "action";
    let name = `${prefix}_${stableToolHash(displayName)}`.slice(0, 64);
    let index = 2;
    while (used.has(name)) {
        name = `${prefix}_${stableToolHash(displayName)}_${index}`.slice(0, 64);
        index += 1;
    }
    used.add(name);
    return name;
}

export function nativeToolSourceKey(tool: EnabledTool): string {
    return `${tool.source}:${tool.sourceId}`;
}

export function isNativeSingleTool(tool: EnabledTool): boolean {
    if (tool.source === "rest") return true;
    if (tool.source === "composite") return true;
    if (tool.source === "custom_app") return true;
    if (tool.source === "internal") {
        const capability = getInternalCapability(tool.sourceId);
        const subTools = capability ? getInternalCapabilitySubToolDefinitions(capability) : [];
        return subTools.length === 0;
    }
    return false;
}

export function normalizeNativeExpandedToolSourceIds(sourceIds: string[] | undefined, enabledTools: EnabledTool[]): string[] {
    const allowed = new Set(enabledTools.filter(tool => !isNativeSingleTool(tool)).map(nativeToolSourceKey));
    const normalized: string[] = [];
    for (const sourceId of sourceIds || []) {
        if (!allowed.has(sourceId) || normalized.includes(sourceId)) continue;
        normalized.push(sourceId);
    }
    return normalized.slice(-MAX_NATIVE_EXPANDED_TOOL_PACKAGES);
}

export function touchNativeExpandedToolSource(sourceIds: string[], sourceId: string): string[] {
    const next = sourceIds.filter(id => id !== sourceId);
    next.push(sourceId);
    return next.slice(-MAX_NATIVE_EXPANDED_TOOL_PACKAGES);
}

export function persistNativeExpandedToolSourceIds(sessionId: string, sourceIds: string[]): void {
    const sessions = loadChatSessions();
    const index = sessions.findIndex(session => session.id === sessionId);
    if (index < 0) return;
    const next = [...sessions];
    next[index] = { ...next[index], nativeExpandedToolSourceIds: sourceIds };
    saveChatSessions(next);
}

function parseNativeToolSchema(displayName: string, schemaSource: unknown): Record<string, unknown> {
    const parsed = typeof schemaSource === "string"
        ? JSON.parse(schemaSource || "{}") as unknown
        : schemaSource;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new ChatEngineError(`动作「${displayName}」的参数 schema 必须是 JSON object。`);
    }
    const schema = parsed as Record<string, unknown>;
    return schema.type ? schema : { type: "object", ...schema };
}

function formatNativeUsageGuide(usageGuide?: string): string {
    if (!usageGuide) return "";
    const withoutHeader = usageGuide.replace(/^以下是你获取指令的返回结果：\s*/u, "").trim();
    const exampleStart = withoutHeader.search(/\n(?:正确)?示例：/u);
    const core = exampleStart >= 0 ? withoutHeader.slice(0, exampleStart).trim() : withoutHeader;
    return core
        .replace(/获取指令/g, "动作说明")
        .replace(/执行动作指令/g, "调用当前动作");
}

function formatNativeToolDescription(displayName: string, description: string, usageGuide?: string): string {
    const nativeUsageGuide = formatNativeUsageGuide(usageGuide);
    return [
        `动作：${displayName}`,
        description,
        nativeUsageGuide ? `使用规则：\n${nativeUsageGuide}` : "",
    ].filter(Boolean).join("\n\n");
}

function expandNativeToolText(text: string, options?: NativeChatToolBuildOptions): string {
    if (!text.includes("{{")) return text;
    const engine = new MacroEngine(options?.characterName || "", options?.userName || "用户");
    return postProcessTrim(engine.expand(text));
}

function wrapNativeGroupToolParameters(parameters: Record<string, unknown>, actorNames: string[], includeArgs: boolean): Record<string, unknown> {
    const actorField: Record<string, unknown> = {
        type: "string",
        description: actorNames.length > 0
            ? `执行该动作的群成员名，必须是以下之一：${actorNames.join("、")}`
            : "执行该动作的群成员名",
    };
    if (actorNames.length > 0) actorField.enum = actorNames;
    if (!includeArgs) {
        return {
            type: "object",
            additionalProperties: false,
            properties: { actorName: actorField },
            required: ["actorName"],
        };
    }
    return {
        type: "object",
        additionalProperties: false,
        properties: {
            actorName: actorField,
            args: parameters,
        },
        required: ["actorName", "args"],
    };
}

export function buildNativeChatTools(enabledTools: EnabledTool[], expandedSourceIds: string[] = [], options?: NativeChatToolBuildOptions): NativeChatToolBundle {
    const definitions: LlmToolDefinition[] = [];
    const nameMap = new Map<string, string>();
    const displayNameMap = new Map<string, string>();
    const loaderMap = new Map<string, { sourceKey: string; label: string }>();
    const realToolSourceMap = new Map<string, string>();
    const usedNames = new Set<string>();
    const expanded = new Set(expandedSourceIds);

    const registerLoader = (tool: EnabledTool) => {
        const sourceKey = nativeToolSourceKey(tool);
        const displayName = expandNativeToolText(tool.name, options);
        const displayDescription = expandNativeToolText(tool.description, options);
        const nativeName = makeNativeToolName(`load_${sourceKey}_${displayName}_tools`, usedNames);
        definitions.push({
            name: nativeName,
            description: [`展开「${displayName}」动作说明。`, displayDescription].filter(Boolean).join(""),
            parameters: options?.actorNames
                ? wrapNativeGroupToolParameters({ type: "object", additionalProperties: false, properties: {} }, options.actorNames, false)
                : {
                type: "object",
                additionalProperties: false,
                properties: {},
            },
        });
        nameMap.set(nativeName, `展开「${tool.name}」动作说明`);
        displayNameMap.set(nativeName, `展开「${displayName}」动作说明`);
        loaderMap.set(nativeName, { sourceKey, label: displayName });
    };

    const registerTool = (displayName: string, description: string, schemaSource: unknown, sourceKey: string, usageGuide?: string) => {
        const expandedDisplayName = expandNativeToolText(displayName, options);
        const expandedDescription = expandNativeToolText(description, options);
        const expandedUsageGuide = usageGuide ? expandNativeToolText(usageGuide, options) : usageGuide;
        const nativeName = makeNativeToolName(expandedDisplayName, usedNames);
        definitions.push({
            name: nativeName,
            description: formatNativeToolDescription(expandedDisplayName, expandedDescription, expandedUsageGuide),
            parameters: options?.actorNames
                ? wrapNativeGroupToolParameters(parseNativeToolSchema(displayName, schemaSource || "{}"), options.actorNames, true)
                : parseNativeToolSchema(displayName, schemaSource || "{}"),
        });
        nameMap.set(nativeName, displayName);
        displayNameMap.set(nativeName, expandedDisplayName);
        realToolSourceMap.set(nativeName, sourceKey);
    };

    for (const tool of enabledTools) {
        if (isNativeSingleTool(tool)) {
            const sourceKey = nativeToolSourceKey(tool);
            registerTool(tool.name, tool.description, tool.parameterSchema || "{}", sourceKey, tool.usageGuide);
        } else {
            registerLoader(tool);
        }
    }

    for (const tool of enabledTools) {
        const sourceKey = nativeToolSourceKey(tool);
        if (isNativeSingleTool(tool) || !expanded.has(sourceKey)) continue;

        if (tool.source === "rest_package") {
            for (const restTool of tool.restTools || []) {
                registerTool(restTool.name, restTool.description || tool.description, restTool.parameterSchema || "{}", sourceKey);
            }
            continue;
        }

        if (tool.source === "composite_package") {
            for (const compositeTool of tool.compositeTools || []) {
                registerTool(compositeTool.name, compositeTool.description || tool.description, compositeTool.parameterSchema || "{}", sourceKey);
            }
            continue;
        }

        if (tool.source === "mcp_server") {
            for (const mcpTool of tool.mcpTools || []) {
                registerTool(mcpTool.name, mcpTool.description || tool.description, mcpTool.inputSchema || {}, sourceKey);
            }
            continue;
        }

        if (tool.source === "custom_app_package") {
            for (const customAppTool of tool.customAppTools || []) {
                registerTool(
                    customAppTool.name,
                    customAppTool.description || `来自「${customAppTool.appName}」的自定义 APP 工具`,
                    JSON.stringify(customAppTool.parameterSchema || { type: "object", properties: {} }),
                    sourceKey,
                    customAppTool.usageGuide,
                );
            }
            continue;
        }

        if (tool.source === "internal") {
            const capability = getInternalCapability(tool.sourceId);
            const subTools = capability ? getInternalCapabilitySubToolDefinitions(capability) : [];
            if (subTools.length > 0) {
                for (const subTool of subTools) {
                    registerTool(subTool.name, subTool.description, subTool.parameterSchema, sourceKey);
                }
            }
        }
    }

    return { definitions, nameMap, displayNameMap, loaderMap, realToolSourceMap };
}

export function formatNativeChatToolResult(result: ToolResult): string {
    return [
        `<action_result name="${result.name}" success="${result.success ? "true" : "false"}">`,
        result.success ? result.data || result.userNotice || "执行成功。" : result.error || result.userNotice || "执行失败。",
        "</action_result>",
        "工具结果已经返回给你，不要重复你之前已经说过的内容，不要再次执行相同的动作。",
    ].join("\n");
}

export function formatNativeLoaderToolResult(label: string): string {
    return `已展开「${label}」动作说明。`;
}

export function nativeChatToolCallToTextCall(call: LlmToolCall, bundle: NativeChatToolBundle): ToolCall {
    return {
        name: bundle.nameMap.get(call.name) || call.name,
        args: call.args,
    };
}

/**
 * Executes a single AI generation turn for a chat session.
 * Supports multi-round tool calling loop.
 */
/**
 * Shared prompt builder — used by both generateChatCompletion and previewPromptPayload.
 * Single source of truth for chat prompt assembly.
 */
export async function buildChatPromptMessages(
    session: ChatSession,
    history: ChatMessage[],
    options?: ChatPromptBuildOptions,
): Promise<{
    llmMessages: LLMMessage[];
    character: Character;
    config: ApiConfig;
    preset: PresetConfig | null;
    regexes: RegexConfig[];
    userIdentity: ReturnType<typeof resolveUserIdentity>;
    toolsEnabled: boolean;
    coverRequest?: CoverRequest;
    /** 耗时打点用的规模账单与本地分段耗时；仅诊断用，缺失不影响任何调用方 */
    perf?: {
        segments: { timeline: number; shortTerm: number; memory: number; assemble: number };
        localMs: number;
        roomName: string;
        roomCount: number;
        pickedCount: number;
        promptMessageCount: number;
        presetName?: string;
        presetChars?: number;
        worldBooks: { name: string; chars: number }[];
        chars: { total: number; preset: number; worldBook: number; memory: number; historyAndRecent: number };
    };
}> {
    // ── 耗时打点（只读诊断，全段 try/catch 兜底，不影响生成）──
    const perfT0 = typeof performance !== "undefined" ? performance.now() : 0;
    const perfMark = () => (typeof performance !== "undefined" ? performance.now() : 0);
    const perfSegments = { timeline: 0, shortTerm: 0, memory: 0, assemble: 0 };

    // 设置页可能在聊天室仍挂载时更新会话对象。每次组装提示词都重新读取落库状态，
    // 避免拉黑/解除拉黑刚切换后仍使用进入聊天室时的旧 session 快照。
    session = loadChatSessions().find(item => item.id === session.id) ?? session;
    const chars = loadCharacters();
    const character = chars.find(c => c.id === session.contactId);
    if (!character) throw new ChatEngineError(`Character not found: ${session.contactId}`);

    const resolvedAppId = options?.appId ?? "chat";
    const bindings = loadBindingConfig();
    const activeSlot = resolveBinding(bindings, character.id, resolvedAppId);

    if (!activeSlot.apiConfigId) {
        throw new ChatEngineError(`No API Configuration bound for ${character.name}. Please go to Settings -> Chat to assign one.`);
    }

    const apiConfigs = loadApiConfigs();
    const config = apiConfigs.find(c => c.id === activeSlot.apiConfigId);
    if (!config) throw new ChatEngineError(`API Configuration not found for ${character.name}.`);

    const presets = loadPresets();
    let preset = activeSlot.presetId ? presets.find(p => p.id === activeSlot.presetId) || null : null;
    if (!preset) preset = presets.find(p => p.builtIn) ?? null;
    const promptProfile = options?.promptProfile;
    if (preset && promptProfile) {
        preset = applyCustomPromptProfileToPreset(preset, promptProfile);
    }
    const chineseThinking = resolveChineseThinkingPrompt(session, loadChatAppSettings());
    const chineseThinkingEnabled = chineseThinking.enabled
        && resolvedAppId === "chat" && !options?.appTags?.includes("offline") && !promptProfile;
    preset = withChineseThinkingPrompt(preset, chineseThinkingEnabled);

    const allWorldBooks = loadWorldBooks();
    const extraWorldBookIds = options?.extraWorldBookIds ?? [];
    const worldBookIds = [...new Set([...(activeSlot.worldBookIds || []), ...extraWorldBookIds])];
    const worldBooks = promptProfile?.enableWorldBooks === false
        ? []
        : worldBookIds.map(id => allWorldBooks.find(w => w.id === id)).filter(Boolean) as typeof allWorldBooks;

    const allRegexes = loadRegexes();
    const regexes = promptProfile?.enableRegexes === false
        ? []
        : (activeSlot.regexIds || []).map(id => allRegexes.find(r => r.id === id)).filter(Boolean) as typeof allRegexes;

    const userIdentity = resolvedAppId === "chat"
        ? resolveChatAccountUserIdentity(session.chatAccountId, character.id, resolvedAppId)
        : resolveUserIdentity(character.id, resolvedAppId);
    const attachedImages = config.enableImageRecognition === true ? options?.attachedImages : undefined;
    const historyForPrompt: ChatMessage[] = attachedImages?.length
        ? [
            ...history,
            ...attachedImages.map((imageUrl, index): ChatMessage => ({
                id: `video-frame-${Date.now()}-${index}`,
                sessionId: session.id,
                role: "user",
                content: "",
                status: "sent",
                createdAt: new Date().toISOString(),
                mediaType: "image",
                mediaUrl: imageUrl,
                mediaData: { label: "视频通话当前画面" },
            })),
        ]
        : history;

    const now = new Date();
    const promptTimeContext = buildCharacterTimeContext(character.timeZone, now);
    const promptTimestampOptions = getPromptTimestampOptionsForTimeContext(promptTimeContext);
    const memConfig = loadMemoryConfig();
    const isOfflineMode = options?.appTags?.includes("offline") === true;
    const effectiveAppTags = mergeAppTags(options?.appTags, promptProfile?.appTags, resolvedAppId);
    const toolsAllowed = options?.toolsAllowed !== false && !isOfflineMode;
    const enabledTools = toolsAllowed ? getEnabledTools(resolvedAppId) : [];
    const toolsEnabled = enabledTools.length > 0
        && (options?.forceEnableTools === true || presetIncludesToolsMacro(preset, resolvedAppId, effectiveAppTags));
    const usesNativeActions = Boolean(toolsEnabled && nativeToolProtocolForConfig(config));
    const perfTimelineStart = perfMark();
    const timeline = await loadNativeTimelineAsync(character.id, {
        appId: resolvedAppId as import("./settings-types").ContentAppId,
        userName: userIdentity?.name,
        excludeOfflineSessionId: options?.excludeOfflineSessionId,
        excludeChatSessionId: isOfflineMode ? undefined : session.id,
        promptTimestampOptions,
    });
    perfSegments.timeline = perfMark() - perfTimelineStart;
    const perfShortTermStart = perfMark();
    const { recentBlocks, truncatedHistory, wbActivationContext, unifiedRecentItems } = prepareShortTermContext(character.id, resolvedAppId, {
        timeline,
        history: historyForPrompt,
        includeDirectChatEntries: isOfflineMode,
        includeNativeToolHistory: usesNativeActions,
        excludeOfflineSessionId: options?.excludeOfflineSessionId,
        chatAccountId: session.chatAccountId || null,
        excludeChatSessionId: isOfflineMode ? undefined : session.id,
        userName: userIdentity?.name,
        promptTimestampOptions,
    });
    perfSegments.shortTerm = perfMark() - perfShortTermStart;
    // 切片让出主线程：时间线装载与短期上下文准备在 10000 条消息的老房间里是重活，
    // 中间让一帧，按钮点击与渲染才有机会排进事件循环（点「停止」点不动的直接原因）。
    await new Promise<void>(resolve => setTimeout(resolve, 0));
    const promptHistory = applyVisionImagePromptLimit(
        truncatedHistory.map(msg => ({
            ...msg,
            // 正文里内嵌的裸 base64 图片一律剥离成占位符：它绕过了识图张数上限与压缩，
            // 会被当成纯文本分词，单张就能把上下文顶爆。
            content: stripInlineImageDataUrlsFromText(msg.content),
        })),
        resolveVisionImagePromptLimit(session),
    );

    if (config.enableImageRecognition) {
        for (const msg of promptHistory) {
            await prepareVisionPromptImageMessage(msg);
        }
    }

    // 上一次别处（设置页测向量 / 另一个房间）可能留下未消费的向量网络耗时，
    // 不先清零会被这一次 consume 误扣，把没开向量的房间也算出虚假的网络段。
    consumeEmbeddingNetworkMs();
    const perfMemoryStart = perfMark();
    const [memResults, coreResults, musicLocal, musicCloud] = await Promise.all([
        retrieveMemoriesForPrompt(character.id, wbActivationContext, memConfig).catch(() => null),
        retrieveCoreMemoriesForPrompt(character.id, memConfig).catch(() => null),
        buildMusicLocalMacro(),
        buildMusicCloudMacro(),
    ]);
    // 记忆段里可能包含一次向量请求的网络往返（开向量召回时）。它不该算进
    // 「手机准备」——那段时间主线程是空闲的。剥离出来单独展示，本地耗时分项相加才对得上。
    const memoryNetMs = consumeEmbeddingNetworkMs();
    perfSegments.memory = Math.max(0, perfMark() - perfMemoryStart - memoryNetMs);

    const longTermMemories = memResults ? formatLongTermMemories(memResults) : "";
    const coreMemories = coreResults ? formatCoreMemories(coreResults) : "";
    const scheduleSummary = buildCalendarScheduleMarker("character", character.id, getWeekStartIso(now));
    const currentSchedule = getCurrentCalendarScheduleForPrompt("character", character.id, now);
    const musicOnlineHint = isNeteaseConfigured() ? "- 你可以推荐任何歌曲，系统会在线搜索并播放。不局限于用户本地音乐库。\n" : "\n";
    const pluginPrompt = await runChatPluginTransform("prompt.system", {
        sessionId: session.id,
        isGroup: !!session.isGroup,
        characterId: character.id,
        hint: buildChatPluginPromptFragments(session.id),
    });
    const pluginPromptHint = pluginPrompt.hint?.trim() ? `\n\n### 扩展插件\n${pluginPrompt.hint.trim()}\n` : "";
    const customAppRichMediaDirectives = formatCustomAppChatDirectivesForPrompt() + buildScreenEffectPromptHint() + pluginPromptHint;
    const toolsPrompt = toolsEnabled && !usesNativeActions ? formatToolsForPrompt(enabledTools) : "";
    const chatBilingualInstruction = !session.isGroup
        ? buildChatBilingualInstruction(session.bilingualTranslationEnabled !== false, "single", session.bilingualTranslationPrompt)
        : "";
    // 状态区宏：按会话配置解析（native=原文/off=空/custom=契约）；群聊条目不含宏，不受影响
    const statusRegionCfg = getStatusRegionConfig(session.id);
    const offlineBilingualInstruction = !session.isGroup
        ? buildOfflineBilingualInstruction(
            session.bilingualTranslationEnabled !== false,
            "single",
            session.offlineBilingualTranslationPrompt,
        )
        : "";

    const perfAssembleStart = perfMark();
    const llmMessages = assemblePromptPayload({
        character,
        history: promptHistory,
        preset,
        worldBooks,
        regexes,
        userIdentity,
        appId: resolvedAppId,
        appTags: effectiveAppTags,
        initialStateValues: getLatestCharacterStateValues(character.id),
        followUpCount: options?.followUpCount,
        followUpDelay: options?.followUpDelay,
        timedWakeElapsedMinutes: options?.timedWakeElapsedMinutes,
        timedWakeIntent: options?.timedWakeIntent,
        periodCareContext: options?.periodCareContext,
        scheduleSummary,
        currentSchedule,
        coreMemories,
        longTermMemories,
        worldBookActivationContext: options?.worldBookActivationContext || wbActivationContext,
        activateAllWorldBooks: options?.activateAllWorldBooks,
        recentBlocks,
        unifiedRecentItems,
        customStickerNames: getCustomStickerNames(character.id),
        customStickerExample: getCustomStickerExample(character.id),
        musicLocal,
        musicCloud,
        musicOnlineHint,
        timeContext: promptTimeContext,
        promptTimestampOptions,
        enableVision: config.enableImageRecognition,
        timeAware: loadChatAppSettings().timeAware,
        tools: toolsPrompt,
        customAppRichMediaDirectives,
        chatBilingualInstruction,
        statusRegionSection: resolveStatusRegionSection(statusRegionCfg),
        statusRegionExampleLine: resolveStatusRegionExampleLine(statusRegionCfg),
        statusRegionComposition: resolveStatusRegionComposition(statusRegionCfg),
        statusRegionFullExample: resolveStatusRegionFullExample(statusRegionCfg),
        offlineBilingualInstruction,
        offlineSummaryTag: preset?.story_summary_tag?.trim() || "summary",
        nativeToolHistory: usesNativeActions,
    });
    perfSegments.assemble = perfMark() - perfAssembleStart;
    if (chineseThinkingEnabled) {
        llmMessages.push({ role: "system", content: buildChineseThinkingPrompt(
            userIdentity?.name || "你", preset?.online_thinking_tag?.trim() || "thinking", [character.name],
            chineseThinking.length,
        ) });
    }
    const avatarChangeIntent = !session.isGroup
        ? findUserAvatarChangeIntent(historyForPrompt, session.id, character.id)
        : null;
    // 当前状态用一条直白提示兜底；具体拉黑/解除事件已写入私聊短期记忆。
    if (!session.isGroup && session.isBlacklisted) {
        llmMessages.push({
            role: "system",
            content: `当前会话状态：${character.name}已被${userIdentity?.name || "用户"}拉黑，${character.name}知道自己发出的消息会被拒收。`,
        });
    }
    if (!session.isGroup && !isOfflineMode && resolvedAppId === "chat") {
        const meetingInviteConfig = resolveMeetingInviteCardConfig(loadChatAppSettings());
        llmMessages.push({
            role: "system",
            content: [
                meetingInviteConfig.contract.trim() || "你可以根据当前对话语境，自主决定是否邀请用户线下见面。不要机械邀请，也不要频繁使用。",
                "只有当你确实想见面时，才把契约要求的字段完整输出，并用 [邀请见面] 与 [/邀请见面] 包住整个字段区块。",
                "字段内容会被界面按用户自定义 HTML 渲染成邀请卡片；包裹标签和字段不会显示成普通聊天文字。不要解释标签，每轮最多输出一张邀请卡片。",
            ].join("\n"),
        });
        llmMessages.push({
            role: "system",
            content: [
                `私聊备注信息：用户给你的备注是“${session.alias?.trim() || character.name}”；你给用户的备注是“${session.characterRemarkForUser?.trim() || "尚未设置"}”。`,
                "用户询问备注时，请按当前信息自然回答。用户要求你更改你给TA的备注时，请结合人设与最近聊天决定新备注，并在自然回复末尾另起一行输出控制标记：[给用户备注:新备注]。",
                "新备注不超过20个字；控制标记不会展示给用户。不要用这个标记改动用户给你的备注。",
            ].join("\n"),
        });
    }
    if (avatarChangeIntent) {
        llmMessages.push({
            role: "system",
            content: [
                "用户在本轮发送了图片，并表达或暗示希望你把它换成自己的头像。",
                "请结合你的人设与关系自主决定是否更换，不要机械接受。",
                "如果愿意采用，必须在本次自然回复的末尾输出且只输出一次控制标记：[接受头像推荐]。",
                "如果不愿采用，必须在回复末尾输出：[拒绝头像推荐]。",
                "控制标记不会展示给用户；不要解释标记，也不要把它写进代码块。",
            ].join("\n"),
        });
    }
    const coverRequest = options?.allowMomentsCoverChange && !session.isGroup && !session.isBlacklisted
        && !isOfflineMode && resolvedAppId === "chat" && !promptProfile && !options.followUpCount
        ? findCoverRequest(history, session.id) : undefined;
    if (coverRequest) llmMessages.push({ role: "system", content: coverRequestPrompt(coverRequest) });
    if (promptProfile?.output === "plain_text") {
        llmMessages.push({
            role: "system",
            content: "本次自定义 APP AI 任务只输出纯文本结果。不要输出聊天富媒体指令、状态面板、内心想法、XML 包裹或 Markdown 代码块。",
        });
    } else if (promptProfile?.output === "json") {
        llmMessages.push({
            role: "system",
            content: "本次自定义 APP AI 任务只输出严格 JSON。不要输出 Markdown 代码块、解释文字或聊天富媒体指令。",
        });
    }
    if (!isOfflineMode && effectiveAppTags?.includes("video")) {
        llmMessages.push({ role: "system", content: videoCallActionInstruction(session.videoCallActions === true) });
    }
    appendEmptyGenerateGuardMessage(llmMessages, config, historyForPrompt);

    // 规模账单：只做一次字符累加（字符串长度读取，零解析成本），供耗时诊断用。
    // 这里刻意不 estimateTokens——那要走正则，会把这趟诊断变成新的开销。
    // 开启识图时 message.content 是 LLMContentPart[] 而不是字符串，
    // 直接取 .length 会得到「分片个数」这种毫无意义的数，严格 TS 下还会报类型错。
    // 这里只把字符串部分计入，图片分片不计字符数（它本来也不是文本开销）。
    const perfCountChars = (content: unknown): number => typeof content === "string" ? content.length : 0;
    const perfTotalChars = llmMessages.reduce((sum, message) => sum + perfCountChars(message.content), 0);
    // 逐本统计世界书：用户据此判断哪本占得太多、要不要摘掉
    const perfWorldBooks = worldBooks.map(book => ({
        name: book.name || "未命名世界书",
        chars: (book.entries ?? []).reduce((inner, entry) => inner + perfCountChars(entry.content ?? ""), 0),
    }));
    const perfWorldBookChars = perfWorldBooks.reduce((sum, book) => sum + book.chars, 0);
    const perfMemoryChars = perfCountChars(longTermMemories) + perfCountChars(coreMemories);
    const perfHistoryChars = promptHistory.reduce((sum, message) => sum + perfCountChars(message.content ?? ""), 0);
    const perfRecentChars = recentBlocks.reduce((sum, block) => sum + perfCountChars(block.content ?? ""), 0);
    // 预设字数必须用「本轮实际注入的世界书字数」做减数，不能用绑定书总字数：
    // 绑定 5 本共 55.5k 而实际只注入几百字时，用总字数相减会得到负数、被压成 0，
    // 面板显示「预设 0 tok」纯属算术假象（不是预设没生效）。
    const perfInjectedWorldBookChars = llmMessages.reduce((sum, message) => {
        const marker = message._debugMeta?.marker ?? "";
        return marker.startsWith("worldInfo") || marker.startsWith("WB:") || marker.startsWith("sharedWorldInfo")
            ? sum + perfCountChars(message.content ?? "")
            : sum;
    }, 0);
    const perfPresetChars = Math.max(0, perfTotalChars - perfInjectedWorldBookChars - perfMemoryChars - perfHistoryChars - perfRecentChars);

    return {
        llmMessages,
        character,
        config,
        preset,
        regexes,
        userIdentity,
        toolsEnabled,
        coverRequest,
        perf: {
            segments: { ...perfSegments },
            memoryNetMs,
            localMs: perfMark() - perfT0,
            roomName: session.isGroup
                ? `群聊·${session.groupName || "群聊"}(${(session.participantIds?.length ?? 0) + 1}人)`
                : `单聊·${session.alias?.trim() || character.name}`,
            // roomCount 是房间存量（仅参考），pickedCount / promptMessageCount 才是这次真正发出去的。
            // 热窗口下 history 只有最近若干条，必须读会话真实总条数，否则面板永远显示 300。
            roomCount: getSessionTotalMessageCount(session.id),
            pickedCount: promptHistory.length,
            promptMessageCount: llmMessages.length,
            presetName: preset?.name || (preset?.builtIn ? "内置预设" : undefined),
            presetChars: perfPresetChars,
            // 逐本世界书 + 各自字符数：用户据此决定留哪本、删哪本
            worldBooks: perfWorldBooks,
            // 本轮实际注入的世界书字数（与 worldBooks 的全书字数区分开，面板两个数都显示）
            worldBookInjectedChars: perfInjectedWorldBookChars,
            chars: {
                total: perfTotalChars,
                preset: perfPresetChars,
                // 这里用「实际注入量」而不是绑定书总字数：后者会让分项之和远超总计
                // （4 本共 50.8k 显示在 60.5k 总额里），据此删书会删错。
                worldBook: perfInjectedWorldBookChars,
                memory: perfMemoryChars,
                historyAndRecent: perfHistoryChars + perfRecentChars,
            },
        },
    };
}

export type ChatCompletionCallbacks = {
    onTextPart?: (text: string, senderInfo?: {
        characterId: string;
        characterName: string;
        responseRoundId?: string;
        editableResponseText?: string;
    }, options?: {
        responseBatchId?: string;
        rawResponseText?: string;
    }) => void | Promise<void>;
    /** 流式生成增量回调（仅在开启流式生成时触发）：每到达一段原文增量就调用一次，
     *  由 UI 层累积后做预览净化显示。delta 为原始增量（可能含未闭合的富媒体/工具标签）。 */
    onStreamDelta?: (delta: string) => void | Promise<void>;
    onToolNotice?: (notice: string) => void;
    onToolResult?: (content: string, options?: { toolExecutionId?: string }) => void;
    /** 每轮 LLM 调用解析出思维链（reasoning）时触发，先于该轮 onTextPart */
    onReasoning?: (text: string) => void;
    onToolAssistantTurn?: (content: string, options?: {
        responseBatchId?: string;
        responseRoundId?: string;
        senderCharacterId?: string;
        senderName?: string;
    }) => void;
    onToolExecution?: (results: ToolResult[], historyContent?: string, options?: { toolExecutionId?: string }) => void;
    onNativeToolAssistantTurn?: (turn: {
        content: string;
        rawContent: string;
        reasoning?: string;
        openRouterReasoningDetails?: unknown[];
        toolCalls: LlmToolCall[];
    }) => void | Promise<void>;
    onNativeToolResult?: (entry: {
        toolCallId: string;
        name: string;
        content: string;
        toolExecutionId?: string;
    }) => void;
};

export type OfflineChatCompletionResult = ParsedOfflineResponse & {
    model: string;
    presetName: string;
    /** 模型思维链（reasoning）内容，供线下记录展示 */
    reasoning?: string;
};

export async function generateOfflineChatCompletion(
    session: ChatSession,
    history: ChatMessage[],
    options?: { signal?: AbortSignal; onStreamDelta?: (delta: string) => void },
): Promise<OfflineChatCompletionResult> {
    const { llmMessages, character, config, preset, regexes, userIdentity } = await buildChatPromptMessages(
        session,
        history,
        {
            appTags: ["chat", "offline"],
            excludeOfflineSessionId: session.id,
        },
    );
    const summaryTag = preset?.story_summary_tag?.trim() || "summary";
    const thinkingTag = preset?.thinking_tag?.trim() || "thinking";
    const offlineTagEnabled = preset?.offline_thinking_enabled === true;
    let reasoning = "";
    const meta = { characterName: character.name, userName: userIdentity?.name };
    const requestOptions = {
        appTags: ["chat", "offline"],
        debugSessionId: session.id,
        signal: options?.signal,
        onReasoning: (t: string) => { reasoning = t; },
    };
    let rawOutput: string;
    if (isSessionStreamingEnabled(session, false) && options?.onStreamDelta) {
        // 线下流式：正文边生成边通过 onStreamDelta 交给 UI 做实时预览；
        // 摘要补提仍走整段请求（输出短，无需流式）。
        const streamResult = await sendLLMStreamRequest(config, preset, llmMessages, regexes, meta, {
            appId: "chat",
            appTags: ["chat", "offline"],
            debugSessionId: session.id,
            signal: options?.signal,
        }, {
            onDelta: (text) => options.onStreamDelta?.(text),
            onReasoningDelta: (t) => { reasoning += t; },
        });
        rawOutput = streamResult.content;
    } else {
        // 底层走流式保活：iOS Safari 对迟迟收不到任何响应数据的非流式请求约 60 秒强制断开
        // （表现就是 TypeError: Load failed）。这里只改传输方式，界面仍是收齐后整段显示。
        rawOutput = await sendLLMRequestPreferStream(config, preset, llmMessages, regexes, meta, requestOptions);
    }
    // 剔除预设配置的文本片段（<思考结束> 等残留标签），不进入记录/提示词
    rawOutput = stripPresetTexts(rawOutput, preset);
    let parsed = parseOfflineResponse(rawOutput, summaryTag);
    // 思维链：预设开启「线下标签解析」时从正文提取 <thinking> 标签；关闭时走模型原生 reasoning（官方默认行为）
    if (offlineTagEnabled) {
        const tagThinking = extractThinkingTag(rawOutput, thinkingTag);
        if (tagThinking) reasoning = tagThinking;
        // 模型漏写 <content> 时 parseOfflineResponse 兜底把全文当正文，thinking 块会残留其中：
        // 这里统一剥掉，避免思考过程既进思维链又出现在正文（默认标签 thinking 兼容 thought）
        let cleanedContent = parsed.content;
        for (const tag of (thinkingTag === "thinking" ? ["thinking", "thought", "think"] : [thinkingTag])) {
            cleanedContent = stripOnlineThinkingTag(cleanedContent, tag);
        }
        parsed = { ...parsed, content: cleanedContent };
    }

    // 摘要缺失时自动补提：只带最后一轮上下文（系统提示 + 最后一条用户消息 + 本次输出），
    // 要求模型补一段摘要，避免「静默结束」导致该轮线下记录没有摘要、进不了短期记忆事件流。
    // 不重发完整 llmMessages：长对话下 token/延迟成本高，且摘要本来就只针对本轮关键事件。
    // 会话里关了「摘要自动补提」就不再多发这一次请求：漏了就漏了，只调一次 API
    const MAX_SUMMARY_RETRY = session.offlineSummaryRetry === false ? 0 : 2;
    const lastUserMessage = [...llmMessages].reverse().find(m => m.role === "user");
    for (let attempt = 0; attempt < MAX_SUMMARY_RETRY; attempt += 1) {
        if (parsed.summary.trim()) break;
        if (!parsed.content.trim() && !rawOutput.trim()) break; // 连正文都没有，补提没有意义
        const retryMessages: LLMMessage[] = [
            ...(llmMessages[0]?.role === "system" ? [llmMessages[0]] : []),
            ...(lastUserMessage ? [lastUserMessage] : []),
            { role: "assistant", content: rawOutput },
            {
                role: "user",
                content: `刚才的回复里没有输出 <${summaryTag}> 摘要。请只针对上面这段对话的关键事件补一段第三人称摘要，严格按以下格式输出，不要输出任何其他内容：\n<${summaryTag}>一句话摘要</${summaryTag}>`,
            },
        ];
        throwIfAborted(options?.signal);
        // 补提请求不带 onReasoning：避免用补提请求的思维链覆盖主请求已累积的完整思维链
        const retryRaw = stripPresetTexts(await sendLLMRequest(config, preset, retryMessages, regexes, meta, { ...requestOptions, onReasoning: undefined }), preset);
        const retried = parseOfflineResponse(retryRaw, summaryTag);
        if (retried.summary.trim()) {
            parsed = { ...parsed, summary: retried.summary.trim() };
            break;
        }
    }

    return {
        ...parsed,
        // 标签解析开启时补 thinking/thinkingTag（供离线记录展示）；关闭时保持 undefined，思维链走 reasoning（模型原生）
        ...(offlineTagEnabled ? {
            thinking: extractThinkingTag(rawOutput, thinkingTag) || undefined,
            thinkingTag,
        } : {}),
        model: config.defaultModel,
        presetName: preset?.name || "默认预设",
        reasoning: reasoning || undefined,
    };
}

async function generateNativeChatCompletion(
    params: {
        session: ChatSession;
        llmMessages: LLMMessage[];
        character: Character;
        config: ApiConfig;
        preset: PresetConfig | null;
        regexes: RegexConfig[];
        userIdentity: ReturnType<typeof resolveUserIdentity>;
        options?: ChatPromptBuildOptions & { signal?: AbortSignal };
        callbacks?: ChatCompletionCallbacks;
        bailoutRef: ReplyBailoutRef;
        coverRequest?: CoverRequest;
    },
): Promise<ChatCompletionResult> {
    const { session, llmMessages, character, config, preset, regexes, userIdentity, options, callbacks, bailoutRef, coverRequest } = params;
    const enabledTools = getEnabledTools(options?.appId ?? "chat");
    const requestAppTags = mergeAppTags(options?.appTags, options?.promptProfile?.appTags, options?.appId ?? "chat");
    const persistedSession = loadChatSessions().find(item => item.id === session.id);
    let expandedSourceIds = normalizeNativeExpandedToolSourceIds(
        persistedSession?.nativeExpandedToolSourceIds || session.nativeExpandedToolSourceIds,
        enabledTools,
    );
    const nativeToolBuildOptions = {
        characterName: character.name,
        userName: userIdentity?.name ?? "用户",
    };
    let nativeBundle = buildNativeChatTools(enabledTools, expandedSourceIds, nativeToolBuildOptions);
    const requestMessages: LlmRequestMessage[] = toLlmRequestMessages(llmMessages);
    const parts: ChatCompletionPart[] = [];
    let coverChange: ChatCompletionResult["coverChange"];
    const meta = { characterName: character.name, userName: userIdentity?.name };
    const actionContext = { characterId: session.contactId, sessionId: session.id, sourceEngine: "chat" as const, signal: options?.signal };
    const expandableSourceKeys = new Set(enabledTools.filter(tool => !isNativeSingleTool(tool)).map(nativeToolSourceKey));

    const maxToolRounds = getMaxToolRounds();
    const onlineThinkingEnabled = preset?.online_thinking_enabled === true;
    const onlineThinkingTag = preset?.online_thinking_tag?.trim() || "thinking";
    for (let round = 0; round < maxToolRounds; round += 1) {
        let result: LLMToolRequestResult;
        try {
            if (isSessionStreamingEnabled(session, true)) {
                let streamReasoning = "";
                result = await sendLLMToolStreamRequest(
                    config,
                    preset,
                    requestMessages,
                    nativeBundle.definitions,
                    regexes,
                    meta,
                    {
                        appId: options?.appId ?? "chat",
                        appTags: requestAppTags,
                        followUpCount: options?.followUpCount,
                        debugSessionId: session.id,
                        signal: options?.signal,
                    },
                    {
                        onDelta: (text) => callbacks?.onStreamDelta?.(text),
                        // 流式下 onReasoningDelta 收到的是单段增量：本地累积后再喂 onReasoning，
                        // 保证下游拿到的是完整思维链（与整段请求的 onReasoning 语义一致）。
                        // 预设开启「线上标签解析」时不透传原生思维链（改由下方标签提取）
                        onReasoningDelta: onlineThinkingEnabled ? undefined : (text) => { streamReasoning += text; callbacks?.onReasoning?.(streamReasoning); },
                    },
                );
            } else {
                result = await sendLLMToolRequest(
                    config,
                    preset,
                    requestMessages,
                    nativeBundle.definitions,
                    regexes,
                    meta,
                    {
                        appId: options?.appId ?? "chat",
                        appTags: requestAppTags,
                        followUpCount: options?.followUpCount,
                        debugSessionId: session.id,
                        signal: options?.signal,
                    },
                );
            }
        } catch (err) {
            const errMsg = `⚠️ 回复生成失败: ${err instanceof Error ? err.message : String(err)}`;
            if (parts.length > 0) {
                throwIfAborted(options?.signal);
                callbacks?.onToolNotice?.(errMsg);
                parts.push({ text: "", toolNotice: errMsg });
                break;
            }
            throw err;
        }
        throwIfAborted(options?.signal);

        // 线上思维链标签解析：开启时从正文提取 <tag> 思维链（覆盖原生），并剥离标签后再做后续解析
        let displayContent = result.content;
        if (onlineThinkingEnabled) {
            const tagThinking = extractThinkingTag(displayContent, onlineThinkingTag);
            if (tagThinking) callbacks?.onReasoning?.(tagThinking);
            displayContent = stripOnlineThinkingTag(displayContent, onlineThinkingTag);
        }
        // 剔除预设配置的文本片段（<思考结束> 等残留标签）
        displayContent = stripPresetTexts(displayContent, preset);

        const { cleanText: afterActionStrip, actions } = parseActionTags(displayContent);
        if (actions.length > 0) {
            throwIfAborted(options?.signal);
            dispatchActions(actions, actionContext).catch(err => console.warn("[ChatEngine] Action dispatch failed:", err));
        }
        const visibleText = stripCoverActions(afterActionStrip);
        const assistantForToolContext = stripStateAndInnerForPrompt(stripCoverActions(displayContent));

        if (result.toolCalls.length === 0) {
            throwIfAborted(options?.signal);
            // 无工具调用的最终轮：把解析到的思维链先交给回调（先于 onTextPart，与非原生路径一致）
            // 标签解析开启时已在上方用标签思维链覆盖，此处不再重复喂原生
            if (result.reasoning && !onlineThinkingEnabled) callbacks?.onReasoning?.(result.reasoning);
            coverChange = resolveCoverChange(coverRequest, afterActionStrip);
            await callbacks?.onTextPart?.(visibleText);
            parts.push({ text: visibleText });
            if (bailoutRef.shortcutHandles.length > 0) bailoutRef.shortcutCompleted = true;
            break;
        }

        throwIfAborted(options?.signal);
        await callbacks?.onNativeToolAssistantTurn?.({
            content: visibleText,
            rawContent: stripCoverActions(displayContent),
            reasoning: onlineThinkingEnabled ? (extractThinkingTag(result.content, onlineThinkingTag) || undefined) : result.reasoning,
            openRouterReasoningDetails: onlineThinkingEnabled ? undefined : result.openRouterReasoningDetails,
            toolCalls: result.toolCalls,
        });
        if (visibleText) {
            parts.push({ text: visibleText });
        }

        const loaderCalls = result.toolCalls
            .map(call => ({ call, loader: nativeBundle.loaderMap.get(call.name) }))
            .filter((item): item is { call: LlmToolCall; loader: { sourceKey: string; label: string } } => Boolean(item.loader));
        const realNativeCalls = result.toolCalls.filter(call => !nativeBundle.loaderMap.has(call.name));
        const textCalls = realNativeCalls.map((call) => nativeChatToolCallToTextCall(call, nativeBundle));
        const displayedActionNames = [
            ...loaderCalls.map(item => `展开「${item.loader.label}」动作说明`),
            ...realNativeCalls.map(call => nativeBundle.displayNameMap.get(call.name) || nativeBundle.nameMap.get(call.name) || call.name),
        ];
        const actorName = character.name;
        callbacks?.onToolNotice?.(`${actorName}正在${displayedActionNames.join("、")}...`);

        let realResults: Awaited<ReturnType<typeof executeToolCalls>> = [];
        try {
            if (textCalls.length > 0) {
                const onlyNativeCall = result.toolCalls.length === 1 && textCalls.length === 1
                    ? result.toolCalls[0]
                    : undefined;
                realResults = await executeToolCalls(textCalls, {
                    appId: options?.appId ?? "chat",
                    sessionId: session.id,
                    characterId: session.contactId,
                    sourceEngine: "chat",
                    signal: options?.signal,
                    onShortcutCommandCreated: onlyNativeCall ? async command => {
                        const resultMarker = `__FLOAT_SHORTCUT_RESULT_${command.id}__`;
                        const wantsImage = command.resultMode === "image";
                        const imageMarker = wantsImage && config.enableImageRecognition
                            ? `__FLOAT_SHORTCUT_IMAGE_${command.id}__`
                            : undefined;
                        const snapshotMessages: LlmRequestMessage[] = [
                            ...requestMessages,
                            {
                                role: "assistant",
                                content: assistantForToolContext,
                                reasoning: result.reasoning,
                                openRouterReasoningDetails: result.openRouterReasoningDetails,
                                toolCalls: result.toolCalls,
                            },
                            {
                                role: "tool",
                                name: onlyNativeCall.name,
                                toolCallId: onlyNativeCall.id,
                                content: resultMarker,
                            },
                            ...(imageMarker
                                ? [{ role: "user" as const, content: imageMarker }]
                                : wantsImage ? [{ role: "user" as const, content: SHORTCUT_VISION_OFF_NOTE }] : []),
                        ];
                        return registerShortcutContinuation(bailoutRef, {
                            command,
                            style: "native",
                            resultMarker,
                            imageMarker,
                            request: buildProviderRequest(config, preset, snapshotMessages),
                            session,
                            character,
                            userName: userIdentity?.name,
                            regexes,
                            appId: options?.appId,
                            appTags: requestAppTags,
                        });
                    } : undefined,
                });
            }
            throwIfAborted(options?.signal);
        } catch (err) {
            throwIfAborted(options?.signal);
            const errMsg = `⚠️ 动作执行失败: ${err instanceof Error ? err.message : String(err)}`;
            callbacks?.onToolNotice?.(errMsg);
            parts.push({ text: "", toolNotice: errMsg });
            break;
        }

        const outcomes: Array<{
            nativeCall: LlmToolCall;
            result: ToolResult;
            formattedContent: string;
            realResult?: ToolResult;
        }> = [];
        let realResultIndex = 0;
        let expandedChanged = false;

        for (const nativeCall of result.toolCalls) {
            const loader = nativeBundle.loaderMap.get(nativeCall.name);
            if (loader) {
                expandedSourceIds = touchNativeExpandedToolSource(expandedSourceIds, loader.sourceKey);
                expandedChanged = true;
                const content = formatNativeLoaderToolResult(loader.label);
                outcomes.push({
                    nativeCall,
                    result: {
                        name: loader.label,
                        success: true,
                        data: content,
                        userNotice: content,
                        continueConversation: true,
                    },
                    formattedContent: content,
                });
                continue;
            }

            const realResult = realResults[realResultIndex] || {
                name: nativeBundle.nameMap.get(nativeCall.name) || nativeCall.name,
                success: false,
                error: "动作结果缺失。",
                userNotice: `✗ ${nativeBundle.nameMap.get(nativeCall.name) || nativeCall.name}: 动作结果缺失。`,
            };
            realResultIndex += 1;
            const sourceKey = nativeBundle.realToolSourceMap.get(nativeCall.name);
            if (sourceKey && expandableSourceKeys.has(sourceKey)) {
                expandedSourceIds = touchNativeExpandedToolSource(expandedSourceIds, sourceKey);
                expandedChanged = true;
            }
            outcomes.push({
                nativeCall,
                result: realResult,
                realResult,
                formattedContent: formatNativeChatToolResult(realResult),
            });
        }

        if (expandedChanged) {
            expandedSourceIds = normalizeNativeExpandedToolSourceIds(expandedSourceIds, enabledTools);
            persistNativeExpandedToolSourceIds(session.id, expandedSourceIds);
            nativeBundle = buildNativeChatTools(enabledTools, expandedSourceIds, nativeToolBuildOptions);
        }

        const notices = outcomes.map(item => (
            item.result.userNotice || (item.result.success ? `✓ ${item.result.name} 执行成功` : `✗ ${item.result.name}: ${item.result.error}`)
        )).filter(Boolean).join("；");
        throwIfAborted(options?.signal);
        if (notices) callbacks?.onToolNotice?.(notices);

        throwIfAborted(options?.signal);
        requestMessages.push({
            role: "assistant",
            content: assistantForToolContext,
            reasoning: result.reasoning,
            openRouterReasoningDetails: result.openRouterReasoningDetails,
            toolCalls: result.toolCalls,
        });
        const toolExecutionId = createToolExecutionId();
        for (const outcome of outcomes) {
            throwIfAborted(options?.signal);
            const nativeCall = outcome.nativeCall;
            callbacks?.onNativeToolResult?.({
                toolCallId: nativeCall.id,
                name: nativeCall.name,
                content: outcome.formattedContent,
                toolExecutionId,
            });
            requestMessages.push({
                role: "tool",
                name: nativeCall.name,
                toolCallId: nativeCall.id,
                content: outcome.formattedContent,
            });
        }

        const resultsForHistory = realResults.filter(r => r.persistToHistory !== false);
        const toolResultContent = resultsForHistory.length > 0 ? formatToolResults(resultsForHistory) : "";
        throwIfAborted(options?.signal);
        if (realResults.length > 0) {
            callbacks?.onToolExecution?.(realResults, toolResultContent || undefined, { toolExecutionId });
        }

        for (const r of realResults) {
            for (const att of r.mediaAttachments || []) {
                throwIfAborted(options?.signal);
                if (config.enableImageRecognition && att.type === "image" && att.url) {
                    const ref = att.url;
                    try {
                        const dataUrl = await resolveCompressedImageDataUrl(ref);
                        if (dataUrl) {
                            if (dataUrl.startsWith("data:image/")) {
                                requestMessages.push({
                                    role: "user",
                                    content: [
                                        { type: "text", text: "系统记录：这是你刚才生成的图片。" },
                                        { type: "image_url", image_url: { url: dataUrl, detail: "low" } },
                                    ],
                                });
                            }
                        }
                    } catch { /* skip if resolution fails */ }
                }
            }
        }

        if (outcomes.filter(item => item.result.continueConversation !== false).length === 0) {
            break;
        }
    }

    return { parts, coverChange };
}

type ReplyBailoutRef = {
    current: { settle: () => void } | null;
    closed: boolean;
    superseded: boolean;
    shortcutHandles: ShortcutContinuationHandle[];
    shortcutCompleted: boolean;
    shortcutCancelled: boolean;
    /** 摘掉前台挂的一次性空壳 visibilitychange 监听（红线 11） */
    cancelPending?: () => void;
};

async function registerShortcutContinuation(
    bailoutRef: ReplyBailoutRef,
    input: {
        command: { id: string; actionName: string; resultMode: "none" | "text" | "image" };
        style: ShortcutContinuationStyle;
        resultMarker: string;
        imageMarker?: string;
        request: ReturnType<typeof buildProviderRequest>;
        session: ChatSession;
        character: Character;
        userName?: string;
        regexes: RegexConfig[];
        appId?: string;
        appTags?: string[];
    },
): Promise<boolean> {
    const handle = await armShortcutContinuation({
        commandId: input.command.id,
        actionName: input.command.actionName,
        resultMode: input.command.resultMode,
        resultMarker: input.resultMarker,
        imageMarker: input.imageMarker,
        style: input.style,
        request: input.request,
        sessionId: input.session.id,
        characterName: input.character.name,
        userName: input.userName,
        regexes: input.regexes,
        appId: input.appId,
        appTags: input.appTags,
    });
    if (!handle) return false;

    bailoutRef.superseded = true;
    bailoutRef.current?.settle();
    bailoutRef.current = null;
    bailoutRef.shortcutHandles.push(handle);
    return true;
}

export async function generateChatCompletion(
    session: ChatSession,
    history: ChatMessage[],
    options?: ChatPromptBuildOptions & { signal?: AbortSignal },
    callbacks?: ChatCompletionCallbacks,
): Promise<ChatCompletionResult> {
    // 发送兜底（离线推送）：生成期间在服务端挂一张带心跳租约的保险单，
    // 本地完成即撤销；App 被杀则心跳停跳，服务端接管生成并推送。
    const bailoutRef: ReplyBailoutRef = {
        current: null,
        closed: false,
        superseded: false,
        shortcutHandles: [],
        shortcutCompleted: false,
        shortcutCancelled: false,
    };
    try {
        return await generateChatCompletionCore(session, history, options, callbacks, bailoutRef);
    } catch (err) {
        if (options?.signal?.aborted) bailoutRef.shortcutCancelled = true;
        // 失败/中断那次同样要留记录：卡死之后用户点停止，正是最需要诊断的场景。
        // 取完立刻置空：recordOnce 已经记过的那次会先清空它，这里读到 null 就不再重复记，
        // 保证「一次生成严格只留一条记录」。
        const snapshot = lastCorePerf;
        lastCorePerf = null;
        if (snapshot) {
            try {
                recordPerfTrace({
                    // 用同一个 id 原地更新那条 pending 记录，不新增第二条
                    id: snapshot.traceId,
                    channel: "chat",
                    pending: false,
                    at: snapshot.at,
                    source: session.isGroup ? "群聊" : `单聊·${session.alias?.trim() || session.contactId}`,
                    roomCount: snapshot.roomCount,
                    segments: snapshot.perf?.segments ?? { timeline: 0, shortTerm: 0, memory: 0, assemble: 0 },
                    localMs: snapshot.perf?.localMs ?? 0,
                    apiMs: null,
                    aborted: true,
                    roomName: snapshot.perf?.roomName,
                    pickedCount: snapshot.perf?.pickedCount,
                    promptMessageCount: snapshot.perf?.promptMessageCount,
                    presetName: snapshot.perf?.presetName,
                    presetChars: snapshot.perf?.presetChars,
                    worldBooks: snapshot.perf?.worldBooks,
                    chars: snapshot.perf?.chars,
                });
            } catch { /* 打点失败不影响主流程 */ }
        }
        throw err;
    } finally {
        bailoutRef.closed = true;
        // 红线 11：前台正常完成时立刻摘掉一次性空壳监听，闭包当场释放。
        bailoutRef.cancelPending?.();
        bailoutRef.cancelPending = undefined;
        bailoutRef.current?.settle();
        for (const handle of bailoutRef.shortcutHandles) {
            if (bailoutRef.shortcutCompleted || bailoutRef.shortcutCancelled) handle.settle();
            else handle.release();
        }
    }
}

/** 上一次 buildChatPromptMessages 的 perf 快照，供外层 catch 补记失败那次 */
let lastCorePerf: {
    perf: {
        segments: { timeline: number; shortTerm: number; memory: number; assemble: number };
        localMs: number;
        roomName: string;
        roomCount: number;
        pickedCount: number;
        promptMessageCount: number;
        presetName?: string;
        presetChars?: number;
        worldBooks: { name: string; chars: number }[];
        chars: { total: number; preset: number; worldBook: number; memory: number; historyAndRecent: number };
    } | undefined;
    at: number;
    roomCount: number;
    /** 与 recordOnce 用同一个 id：外层 catch 原地更新那条 pending 记录，不新增 */
    traceId: string;
} | null = null;

async function generateChatCompletionCore(
    session: ChatSession,
    history: ChatMessage[],
    options: (ChatPromptBuildOptions & { signal?: AbortSignal }) | undefined,
    callbacks: ChatCompletionCallbacks | undefined,
    bailoutRef: ReplyBailoutRef,
): Promise<ChatCompletionResult> {
    const built = await buildChatPromptMessages(session, history, options);
    // 暂存本次的 perf，供外层 catch 在报错/中断时补记一条（否则失败那次完全没有记录，
    // 而「卡死之后用户点了停止」恰恰是最需要诊断的场景）。
    const perfTraceId = createPerfTraceId("chat");
    lastCorePerf = { perf: built.perf, at: Date.now(), roomCount: built.perf?.roomCount ?? history.length, traceId: perfTraceId };
    const { llmMessages, character, config, preset, regexes, userIdentity, toolsEnabled, coverRequest } = built;
    // API 网络段起点：必须取在本地组装「之后」，否则会把组装耗时也算进 API 等待里，
    // 让「本地卡」与「服务器慢」混成一个数字，打点就失去了分辨力。
    const perfApiStart = typeof performance !== "undefined" ? performance.now() : 0;
    const perf = built.perf;
    // 本地组装一完成、请求还没发出，就先把这条记录同步落盘（pending: true）。
    // 若随后进程被 iOS 杀掉，重开小手机点开耗时诊断能看到「请求中（若停在此态说明期间闪退）」，
    // 那条记录带着完整的本地四段耗时与规模账单——这正是闪退时最需要的案发现场。
    try {
        recordPerfTrace({
            id: perfTraceId,
            channel: "chat",
            pending: true,
            at: Date.now(),
            source: session.isGroup ? "群聊" : `单聊·${character.name}`,
            roomCount: perf?.roomCount ?? history.length,
            segments: perf?.segments ?? { timeline: 0, shortTerm: 0, memory: 0, assemble: 0 },
            memoryNetMs: perf?.memoryNetMs,
            localMs: perf?.localMs ?? 0,
            apiMs: null,
            aborted: false,
            roomName: perf?.roomName,
            pickedCount: perf?.pickedCount,
            promptMessageCount: perf?.promptMessageCount,
            presetName: perf?.presetName,
            presetChars: perf?.presetChars,
            worldBooks: perf?.worldBooks,
            chars: perf?.chars,
        });
    } catch { /* 打点失败不影响生成 */ }
    // 一次生成只记一条完整记录：本地四段 + API 耗时 + 规模账单合并在一起，
    // 避免拆成两条把 20 条额度占满、也要避免看不到完整的「案发现场」。
    // 防重入：文本分支的首轮请求后（round === 0）与工具循环收官各调一次，
    // 原实现会记两条重复记录，20 个槽位实际只能装 10 次生成。
    let recorded = false;
    const recordOnce = (aborted: boolean, apiMs: number | null) => {
        if (recorded) return;
        recorded = true;
        // 先清快照：记过一次后，外层 catch 就不该再拿同一份数据补记第二条。
        lastCorePerf = null;
        try {
            recordPerfTrace({
                id: perfTraceId,
                channel: "chat",
                pending: false,
                at: Date.now(),
                source: session.isGroup ? "群聊" : `单聊·${character.name}`,
                roomCount: perf?.roomCount ?? history.length,
                segments: perf?.segments ?? { timeline: 0, shortTerm: 0, memory: 0, assemble: 0 },
                memoryNetMs: perf?.memoryNetMs,
                localMs: perf?.localMs ?? 0,
                apiMs,
                aborted,
                roomName: perf?.roomName,
                pickedCount: perf?.pickedCount,
                promptMessageCount: perf?.promptMessageCount,
                presetName: perf?.presetName,
                presetChars: perf?.presetChars,
                worldBooks: perf?.worldBooks,
                chars: perf?.chars,
            });
        } catch { /* 打点失败不影响生成 */ }
    };
    const requestAppTags = mergeAppTags(options?.appTags, options?.promptProfile?.appTags, options?.appId ?? "chat");

    // 追问有自己的排期时兜底（followup:key），这里只为普通回复生成挂单。
    // 不 await：挂单失败或慢都不拖累本地生成；生成先结束则通过 closed 标记补撤销。
    if (!session.isGroup && (options?.appId ?? "chat") === "chat" && !(requestAppTags ?? []).includes("followup")) {
        // 云端兜底可能在另一台机器上生成并经真实微信发送。把本轮最后一条
        // 用户输入/系统指令作为因果锚点带过去，避免回复拉回本地后因手机与
        // 云服务器存在亚秒级时钟偏差，被按 createdAt 重排到触发消息前面。
        // 从尾部倒序 for + break：原实现 [...history].reverse().find() 会先整份拷贝
        // 13817 条数组再翻转，只为了取最后一条符合条件的消息。
        let replyAfterMessage: ChatMessage | undefined;
        for (let i = history.length - 1; i >= 0; i -= 1) {
            const message = history[i];
            if (message.sessionId === session.id
                && (message.role === "user" || message.mediaType === "system_instruction")
                && message.id
                && message.createdAt) {
                replyAfterMessage = message;
                break;
            }
        }
        // 消息数组必须同步定格：下面的工具循环会往 llmMessages 里 splice 中间轮次，
        // 等动态 import 的微任务跑到时数组早就不是这一轮的原样了。组装请求本身
        // 留在微任务里，别把这条热路径上的回复往后拖。
        // 顺带注入快捷动作目录——服务端接管生成时执行不了本地工具循环，但
        // 标记式【快捷动作：名称】push-generate 是认的，不注入角色就只会说"我没有工具"。
        //
        // 这里刻意不挂「结果续跑」快照：普通回复兜底是每条消息都要挂一次的，
        // 续跑快照会把上传体积翻倍（两份完整提示词），提示词大时会撞上服务端
        // 900KB 上限（app/api/push/jobs/route.ts），一撞就是整条兜底挂不上、
        // 静默丢掉离线回复——为了第二轮续跑赔掉第一轮，不划算。冷场重连与定时
        // 唤醒是低频任务，那两条照常挂续跑。
        const localPrompt = coverRequest && coverRequestPrompt(coverRequest);
        // 红线 11：前台零克隆、零 buildProviderRequest。这里只做两件轻活——
        // 浅拷贝一份消息数组引用（filter 只复制引用，不深拷贝消息对象）、
        // 注入快捷动作目录（push 一两条 system 消息）。
        // 真正的 toLlmRequestMessages + buildProviderRequest 全部推迟到切后台那一刻。
        const bailoutMessages = llmMessages.filter(message => message.content !== localPrompt);
        // 这条路径不挂续跑（见上），所以也不能向角色承诺第二轮
        maybeAppendShortcutCapability(bailoutMessages, { continuationAvailable: false });

        const buildAndArmBailout = () => {
            void import("./push-bailout-client").then(async mod => {
                if (bailoutRef.closed || bailoutRef.superseded) return;
                const handle = await mod.armReplyBailout({
                    sessionId: session.id,
                    characterName: character.name,
                    userName: userIdentity?.name,
                    regexes,
                    request: buildProviderRequest(config, preset, toLlmRequestMessages(bailoutMessages)),
                    replyAfter: replyAfterMessage
                        ? { localMessageId: replyAfterMessage.id, createdAt: replyAfterMessage.createdAt }
                        : undefined,
                    signal: options?.signal,
                });
                if (!handle) return;
                if (bailoutRef.closed || bailoutRef.superseded) handle.settle();
                else bailoutRef.current = handle;
            }).catch(() => undefined);
        };

        // 一次性空壳 visibilitychange 监听：进入生成就挂上，前台什么都不做；
        // 只有页面真的切到后台那一瞬间才组装请求并上传，完成后由外层 finally 里的
        // cancelPending 立刻摘掉监听，闭包当场释放。绝不 setInterval 巡检、绝不死等固定秒数。
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
            // 进到这段时页面本来就在后台（后台唤醒后执行）：没有「切后台」这个时机可等，
            // 直接走一次性挂单。iOS 对后台页面的定时器会节流甚至冻结，再等反而永远发不出去。
            buildAndArmBailout();
        } else if (typeof document !== "undefined") {
            const onHide = () => {
                if (document.visibilityState !== "hidden") return;
                cleanupBailoutListener();
                buildAndArmBailout();
            };
            const cleanupBailoutListener = () => {
                document.removeEventListener("visibilitychange", onHide);
                if (bailoutRef.cancelPending === cleanupBailoutListener) {
                    bailoutRef.cancelPending = undefined;
                }
            };
            document.addEventListener("visibilitychange", onHide);
            bailoutRef.cancelPending = cleanupBailoutListener;
        }
    }

    if (toolsEnabled && nativeToolProtocolForConfig(config) && getEnabledTools(options?.appId ?? "chat").length > 0) {
        // 原生工具走独立分支并从这里就 return，不会经过下面的 recordOnce。
        // 这里补一次，保证「开不开原生工具」都每次生成都留下一条记录。
        let nativeResult: ChatCompletionResult | null = null;
        try {
            nativeResult = await generateNativeChatCompletion({
                session,
                llmMessages,
                character,
                config,
                preset,
                regexes,
                userIdentity,
                options,
                callbacks,
                bailoutRef,
                coverRequest,
            });
            return nativeResult;
        } finally {
            recordOnce(nativeResult == null, typeof performance !== "undefined" ? performance.now() - perfApiStart : null);
        }
    }

    // ── Tool calling loop with real-time callbacks ──
    const parts: ChatCompletionPart[] = [];
    let coverChange: ChatCompletionResult["coverChange"];
    const meta = { characterName: character.name, userName: userIdentity?.name };
    const actionContext = { characterId: session.contactId, sessionId: session.id, sourceEngine: "chat" as const, signal: options?.signal };

    const maxToolRounds = getMaxToolRounds();
    const onlineThinking = {
        enabled: preset?.online_thinking_enabled === true,
        tag: preset?.online_thinking_tag?.trim() || "thinking",
        reasoning: undefined as string | undefined,
    };
    for (let round = 0; round < maxToolRounds; round++) {
        let filteredOutput: string;
        try {
            if (isSessionStreamingEnabled(session, true)) {
                // 流式分支：与 sendLLMRequest 走同一套请求构造/日志/正则，仅把「整段等待」换成
                // SSE 增量，并通过 onStreamDelta 把原文增量实时交给 UI 层做预览显示。
                let streamReasoning = "";
                const streamResult = await sendLLMStreamRequest(config, preset, llmMessages, regexes, meta, {
                    appId: options?.appId ?? "chat",
                    appTags: requestAppTags,
                    followUpCount: options?.followUpCount,
                    debugSessionId: session.id,
                    signal: options?.signal,
                }, {
                    onDelta: (text) => callbacks?.onStreamDelta?.(text),
                    // 流式下 onReasoningDelta 是单段增量：累积后再喂 onReasoning（保持整段请求语义）
                    // 预设开启「线上标签解析」时不透传原生思维链（改由下方标签提取）
                    onReasoningDelta: onlineThinking.enabled ? undefined : (text) => { streamReasoning += text; callbacks?.onReasoning?.(streamReasoning); },
                });
                filteredOutput = streamResult.content;
            } else {
                // 同上：非流式分支改走流式保活，避免长生成被 iOS 60 秒断连。
                filteredOutput = await sendLLMRequestPreferStream(config, preset, llmMessages, regexes, meta, {
                    appId: options?.appId ?? "chat",
                    appTags: requestAppTags,
                    followUpCount: options?.followUpCount,
                    debugSessionId: session.id,
                    signal: options?.signal,
                    // 预设开启「线上标签解析」时不透传原生思维链（改由下方标签提取）
                    onReasoning: onlineThinking.enabled ? undefined : callbacks?.onReasoning,
                });
            }
            // 首轮请求拿到回复即为「API 网络段」的真实耗时；只在首轮合并记一条，
            // 后续工具轮次是同一轮生成的延续，不重复记录。
            if (round === 0) {
                recordOnce(false, typeof performance !== "undefined" ? performance.now() - perfApiStart : null);
            }
        } catch (err) {
            const errMsg = `⚠️ 回复生成失败: ${err instanceof Error ? err.message : String(err)}`;
            if (parts.length > 0) {
                throwIfAborted(options?.signal);
                callbacks?.onToolNotice?.(errMsg);
                parts.push({ text: "", toolNotice: errMsg });
                break;
            }
            throw err;
        }
        throwIfAborted(options?.signal);

        // 线上思维链标签解析：开启时每轮从正文提取 <tag> 思维链（覆盖原生），并剥离标签后再做后续解析
        if (onlineThinking.enabled) {
            const tagThinking = extractThinkingTag(filteredOutput, onlineThinking.tag);
            if (tagThinking) {
                onlineThinking.reasoning = tagThinking;
                callbacks?.onReasoning?.(tagThinking);
            }
            filteredOutput = stripOnlineThinkingTag(filteredOutput, onlineThinking.tag);
        }
        // 剔除预设配置的文本片段（<思考结束> 等残留标签），不进入消息/提示词
        filteredOutput = stripPresetTexts(filteredOutput, preset);

        // Parse actions (朋友圈 etc) — strip from display text but keep tool tags
        const { cleanText: afterActionStrip, actions } = parseActionTags(filteredOutput);
        if (actions.length > 0) {
            throwIfAborted(options?.signal);
            dispatchActions(actions, actionContext).catch(err => console.warn("[ChatEngine] Action dispatch failed:", err));
        }

        // Check for [获取指令:xxx] and [执行动作:xxx({...})]
        const toolFetches = toolsEnabled ? parseToolFetches(afterActionStrip) : [];
        const { toolCalls } = toolsEnabled ? parseToolCalls(afterActionStrip) : { toolCalls: [] };
        const visibleText = stripCoverActions(afterActionStrip);
        const assistantForToolContext = stripStateAndInnerForPrompt(stripCoverActions(filteredOutput));

        // No tool activity — final round
        if (toolFetches.length === 0 && toolCalls.length === 0) {
            throwIfAborted(options?.signal);
            coverChange = resolveCoverChange(coverRequest, afterActionStrip);
            await callbacks?.onTextPart?.(visibleText);
            parts.push({ text: visibleText });
            if (bailoutRef.shortcutHandles.length > 0) bailoutRef.shortcutCompleted = true;
            break;
        }

        // Store ordinary prose as normal assistant messages. The directive itself is a
        // separate hidden tool_call record in the same response batch.
        throwIfAborted(options?.signal);
        const responseBatchId = createResponseBatchId();
        const toolDirectiveText = extractTextToolDirectiveText(afterActionStrip);
        await callbacks?.onTextPart?.(visibleText, undefined, {
            responseBatchId,
            rawResponseText: visibleText,
        });
        if (toolDirectiveText) {
            callbacks?.onToolAssistantTurn?.(toolDirectiveText, { responseBatchId });
        }
        parts.push({ text: stripCoverActions(filteredOutput) });

        // Helper: find insert index for injecting after history
        const findInsertIdx = () => {
            for (let i = llmMessages.length - 1; i >= 0; i--) {
                if (llmMessages[i]._debugMeta?._fromHistory) return i + 1;
            }
            return llmMessages.length;
        };

        // Handle [获取指令:xxx] — local parameter schema lookup
        if (toolFetches.length > 0) {
            for (const fetch of toolFetches) {
                throwIfAborted(options?.signal);
                const actorName = fetch.actor || character.name;
                const toolNotice = `${actorName}正在获取「${fetch.name}」指令...`;
                callbacks?.onToolNotice?.(toolNotice);

                const tool = findEnabledToolForSchema(fetch.name, options?.appId ?? "chat", {
                    characterName: character.name,
                    userName: userIdentity?.name ?? "用户",
                });
                const schemaContent = tool
                    ? formatToolSchema(tool, {
                        characterName: character.name,
                        userName: userIdentity?.name ?? "用户",
                    })
                    : `以下是你获取指令的返回结果：\n动作类别「${fetch.name}」未找到，请检查名称。`;

                // Persist to history + inject into messages
                throwIfAborted(options?.signal);
                callbacks?.onToolResult?.(schemaContent);
                const idx = findInsertIdx();
                llmMessages.splice(idx, 0,
                    { role: "assistant", content: assistantForToolContext, _debugMeta: { _fromHistory: true } },
                    { role: "user", content: schemaContent, _debugMeta: { _fromHistory: true } },
                );
            }
            continue; // Next round — LLM will now call the tool with params
        }

        // Handle [执行动作:xxx({...})] — execute calls
        if (toolCalls.length > 0) {
            const actorName = toolCalls[0]?.actor || character.name;
            const toolNotice = `${actorName}正在${toolCalls.map(t => t.name).join("、")}...`;
            callbacks?.onToolNotice?.(toolNotice);

            let results: Awaited<ReturnType<typeof executeToolCalls>>;
            try {
                const onlyToolCall = toolCalls.length === 1 ? toolCalls[0] : undefined;
                results = await executeToolCalls(toolCalls, {
                    appId: options?.appId ?? "chat",
                    sessionId: session.id,
                    characterId: session.contactId,
                    sourceEngine: "chat",
                    signal: options?.signal,
                    onShortcutCommandCreated: onlyToolCall ? async command => {
                        const resultMarker = `__FLOAT_SHORTCUT_RESULT_${command.id}__`;
                        const wantsImage = command.resultMode === "image";
                        const imageMarker = wantsImage && config.enableImageRecognition
                            ? `__FLOAT_SHORTCUT_IMAGE_${command.id}__`
                            : undefined;
                        const snapshotMessages = [...llmMessages];
                        const insertions: LLMMessage[] = [
                            { role: "assistant", content: assistantForToolContext, _debugMeta: { _fromHistory: true } },
                            { role: "user", content: resultMarker, _debugMeta: { _fromHistory: true } },
                            ...(imageMarker
                                ? [{ role: "user" as const, content: imageMarker, _debugMeta: { _fromHistory: true } }]
                                : wantsImage ? [{ role: "user" as const, content: SHORTCUT_VISION_OFF_NOTE, _debugMeta: { _fromHistory: true } }] : []),
                        ];
                        snapshotMessages.splice(findInsertIdx(), 0, ...insertions);
                        return registerShortcutContinuation(bailoutRef, {
                            command,
                            style: "text",
                            resultMarker,
                            imageMarker,
                            request: buildProviderRequest(config, preset, toLlmRequestMessages(snapshotMessages)),
                            session,
                            character,
                            userName: userIdentity?.name,
                            regexes,
                            appId: options?.appId,
                            appTags: requestAppTags,
                        });
                    } : undefined,
                });
                throwIfAborted(options?.signal);
                const resultNotices = results.map(r => r.userNotice || (r.success ? `✓ ${r.name} 执行成功` : `✗ ${r.name}: ${r.error}`)).join("；");
                callbacks?.onToolNotice?.(resultNotices);
            } catch (err) {
                throwIfAborted(options?.signal);
                const errMsg = `⚠️ 动作执行失败: ${err instanceof Error ? err.message : String(err)}`;
                callbacks?.onToolNotice?.(errMsg);
                parts.push({ text: "", toolNotice: errMsg });
                break;
            }

            const resultsForHistory = results.filter(r => r.persistToHistory !== false);
            const resultsForContinuation = results.filter(r => r.continueConversation !== false);
            const toolResultContent = resultsForHistory.length > 0 ? formatToolResults(resultsForHistory) : "";
            throwIfAborted(options?.signal);
            const toolExecutionId = createToolExecutionId();
            callbacks?.onToolExecution?.(results, toolResultContent || undefined, { toolExecutionId });

            if (toolResultContent && resultsForContinuation.length > 0) {
                throwIfAborted(options?.signal);
                callbacks?.onToolResult?.(toolResultContent, { toolExecutionId });
                const idx = findInsertIdx();
                const insertions: LLMMessage[] = [
                    { role: "assistant", content: assistantForToolContext, _debugMeta: { _fromHistory: true } },
                    { role: "user", content: toolResultContent, _debugMeta: { _fromHistory: true } },
                ];
                if (config.enableImageRecognition) {
                    for (const r of results) {
                        for (const att of r.mediaAttachments || []) {
                            throwIfAborted(options?.signal);
                            if (att.type !== "image" || !att.url) continue;
                            try {
                                const dataUrl = await resolveCompressedImageDataUrl(att.url);
                                if (!dataUrl) continue;
                                if (dataUrl.startsWith("data:image/")) {
                                    insertions.push({
                                        role: "user",
                                        content: [
                                            { type: "text", text: "系统记录：这是你刚才生成的图片。" },
                                            { type: "image_url", image_url: { url: dataUrl, detail: "low" } },
                                        ],
                                    });
                                }
                            } catch { /* skip */ }
                        }
                    }
                }
                llmMessages.splice(idx, 0, ...insertions);
            }

            if (resultsForContinuation.length === 0) {
                break;
            }

            // Last round — one final call
            if (round === maxToolRounds - 1) {
                try {
                    let finalOutput: string;
                    if (isSessionStreamingEnabled(session, true)) {
                        let streamReasoning = "";
                        const streamFinal = await sendLLMStreamRequest(config, preset, llmMessages, regexes, meta, {
                            appId: options?.appId ?? "chat",
                            appTags: requestAppTags,
                            followUpCount: options?.followUpCount,
                            debugSessionId: session.id,
                            signal: options?.signal,
                        }, {
                            onDelta: (text) => callbacks?.onStreamDelta?.(text),
                            // 流式下 onReasoningDelta 是单段增量：累积后再喂 onReasoning（保持整段请求语义）。
                            // 预设开启「线上标签解析」时不透传原生思维链（改由下方标签提取）
                            onReasoningDelta: onlineThinking.enabled ? undefined : (text) => { streamReasoning += text; callbacks?.onReasoning?.(streamReasoning); },
                        });
                        finalOutput = streamFinal.content;
                    } else {
                        // 同上：最后一轮同样改走流式保活。
                        finalOutput = await sendLLMRequestPreferStream(config, preset, llmMessages, regexes, meta, {
                            appId: options?.appId ?? "chat",
                            appTags: requestAppTags,
                            followUpCount: options?.followUpCount,
                            debugSessionId: session.id,
                            signal: options?.signal,
                            onReasoning: onlineThinking.enabled ? undefined : callbacks?.onReasoning,
                        });
                    }
                    throwIfAborted(options?.signal);
                    // 线上思维链标签解析：开启时从正文提取 <tag> 思维链并剥离标签
                    if (onlineThinking.enabled) {
                        const tagThinking = extractThinkingTag(finalOutput, onlineThinking.tag);
                        if (tagThinking) callbacks?.onReasoning?.(tagThinking);
                        finalOutput = stripOnlineThinkingTag(finalOutput, onlineThinking.tag);
                    }
                    // 剔除预设配置的文本片段（<思考结束> 等残留标签）
                    finalOutput = stripPresetTexts(finalOutput, preset);
                    coverChange = resolveCoverChange(coverRequest, finalOutput);
                    const visibleText = stripCoverActions(finalOutput);
                    await callbacks?.onTextPart?.(visibleText);
                    parts.push({ text: visibleText });
                    if (bailoutRef.shortcutHandles.length > 0) bailoutRef.shortcutCompleted = true;
                } catch (err) {
                    throwIfAborted(options?.signal);
                    const errMsg = `⚠️ 回复生成失败: ${err instanceof Error ? err.message : String(err)}`;
                    callbacks?.onToolNotice?.(errMsg);
                    parts.push({ text: "", toolNotice: errMsg });
                }
            }
        }
    }

    // 普通文本分支的收官打点。原生工具分支在自己的 finally 里已经记过，
    // 走不到这里；异常路径由外层 catch 补记。三处互斥，一次生成只留一条。
    recordOnce(false, typeof performance !== "undefined" ? performance.now() - perfApiStart : null);

    // Memory: increment event counter + check if summarization needed (non-blocking)
    // 延迟 6 秒再触发：总结要读整条原生时间线，刚生成完的那一刻正是气泡渲染与
    // 流式收尾的窗口，同步开跑会把主线程再压满一次。
    (async () => {
        try {
            incrementEventCounter(character.id); // user message
            incrementEventCounter(character.id); // AI reply
            await new Promise<void>(resolve => setTimeout(resolve, 6_000));
            await maybeRunSummarization(character.id, character.name);
        } catch (err) {
            console.warn("[ChatEngine] Memory counter/summarization failed:", err);
        }
    })();

    return { parts, coverChange };
}

/**
 * Preview-only: assembles the full prompt payload without sending an API request.
 * Reuses the same binding resolution logic as generateChatCompletion.
 */
export async function previewPromptPayload(
    session: ChatSession,
    history: ChatMessage[],
    options?: ChatPromptBuildOptions & { followUpAuto?: boolean }
): Promise<{ messages: LLMMessage[]; characterName: string; model: string; presetName: string }> {
    // Auto-resolve follow-up count/delay from current schedule
    if (options?.followUpAuto) {
        const sched = loadFollowUpSchedule(session.id);
        options = {
            ...options,
            followUpCount: (sched?.count ?? 0) + 1,
            followUpDelay: sched?.delaySec ?? 60,
        };
    }

    // Inject follow-up silence markers so preview matches actual API call
    let effectiveHistory = history;
    if (options?.followUpCount && options.followUpCount > 0) {
        const lastUserMsg = [...history].reverse().find(m => m.role === "user");
        const lastUserTime = lastUserMsg ? new Date(lastUserMsg.createdAt).getTime() : Date.now();
        const annotated: ChatMessage[] = [];
        let currentRound = 0;
        for (const msg of history) {
            if (msg.role === "assistant" && msg.followUpIndex && msg.followUpIndex > currentRound) {
                currentRound = msg.followUpIndex;
                const markerTime = new Date(msg.createdAt).getTime();
                const silenceSec = Math.round((markerTime - lastUserTime) / 1000);
                annotated.push({
                    id: `_marker_${currentRound}_${Date.now()}`,
                    sessionId: session.id,
                    role: "user",
                    content: `[对方没有回复你的消息，距上次回复已过约${silenceSec}秒]`,
                    status: "sent",
                    createdAt: msg.createdAt,
                });
            }
            annotated.push(msg);
        }
        const nowMs = Date.now();
        const finalSilenceSec = Math.round((nowMs - lastUserTime) / 1000);
        annotated.push({
            id: `_silence_${nowMs}`,
            sessionId: session.id,
            role: "system",
            content: `[对方没有回复你的消息，距上次回复已过约${finalSilenceSec}秒]`,
            status: "sent",
            createdAt: new Date().toISOString(),
        });
        effectiveHistory = annotated;
    }

    // Use the SAME shared builder as generateChatCompletion
    const { llmMessages, character, config, preset } = await buildChatPromptMessages(session, effectiveHistory, options);

    const apiMessages = previewMessagesForApi(config, preset, llmMessages);

    return {
        messages: apiMessages,
        characterName: character.name,
        model: config.defaultModel,
        presetName: preset?.name ?? "(无预设)",
    };
}

export async function previewPromptRequestSnapshot(
    session: ChatSession,
    history: ChatMessage[],
    options?: ChatPromptBuildOptions & { followUpAuto?: boolean },
): Promise<DebugPromptSnapshot> {
    if (options?.followUpAuto) {
        const sched = loadFollowUpSchedule(session.id);
        options = {
            ...options,
            followUpCount: (sched?.count ?? 0) + 1,
            followUpDelay: sched?.delaySec ?? 60,
        };
    }

    let effectiveHistory = history;
    if (options?.followUpCount && options.followUpCount > 0) {
        const lastUserMsg = [...history].reverse().find(m => m.role === "user");
        const lastUserTime = lastUserMsg ? new Date(lastUserMsg.createdAt).getTime() : Date.now();
        const annotated: ChatMessage[] = [];
        let currentRound = 0;
        for (const msg of history) {
            if (msg.role === "assistant" && msg.followUpIndex && msg.followUpIndex > currentRound) {
                currentRound = msg.followUpIndex;
                const markerTime = new Date(msg.createdAt).getTime();
                const silenceSec = Math.round((markerTime - lastUserTime) / 1000);
                annotated.push({
                    id: `_marker_${currentRound}_${Date.now()}`,
                    sessionId: session.id,
                    role: "user",
                    content: `[对方没有回复你的消息，距上次回复已过约${silenceSec}秒]`,
                    status: "sent",
                    createdAt: msg.createdAt,
                });
            }
            annotated.push(msg);
        }
        const nowMs = Date.now();
        const finalSilenceSec = Math.round((nowMs - lastUserTime) / 1000);
        annotated.push({
            id: `_silence_${nowMs}`,
            sessionId: session.id,
            role: "system",
            content: `[对方没有回复你的消息，距上次回复已过约${finalSilenceSec}秒]`,
            status: "sent",
            createdAt: new Date().toISOString(),
        });
        effectiveHistory = annotated;
    }

    const { llmMessages, character, config, preset, userIdentity, toolsEnabled } = await buildChatPromptMessages(session, effectiveHistory, options);
    const requestMessages = toLlmRequestMessages(llmMessages);
    const enabledTools = toolsEnabled ? getEnabledTools(options?.appId ?? "chat") : [];
    const meta = { characterName: character.name, userName: userIdentity?.name };

    if (nativeToolProtocolForConfig(config) && enabledTools.length > 0) {
        const persistedSession = loadChatSessions().find(item => item.id === session.id);
        const expandedSourceIds = normalizeNativeExpandedToolSourceIds(
            persistedSession?.nativeExpandedToolSourceIds || session.nativeExpandedToolSourceIds,
            enabledTools,
        );
        const nativeBundle = buildNativeChatTools(enabledTools, expandedSourceIds, {
            characterName: character.name,
            userName: userIdentity?.name ?? "用户",
        });
        const request = buildProviderRequest(config, preset, requestMessages, { tools: nativeBundle.definitions });
        return publishDebugPromptSnapshot({
            request,
            config,
            preset,
            meta,
            options: {
                appId: options?.appId ?? "chat",
                appTags: options?.appTags,
                debugSessionId: session.id,
            },
            requestKind: "native-tools",
            tools: nativeBundle.definitions,
            // 用户主动点开「预览提示词」：必须强制深拷贝，否则未开启提示词查看器时
            // messages 会被留空，预览界面一片空白。
            force: true,
        });
    }

    const request = buildProviderRequest(config, preset, requestMessages);
    return publishDebugPromptSnapshot({
        request,
        config,
        preset,
        meta,
        options: {
            appId: options?.appId ?? "chat",
            appTags: options?.appTags,
            debugSessionId: session.id,
        },
        requestKind: "completion",
        // 同上：主动预览必须强制深拷贝
        force: true,
    });
}
