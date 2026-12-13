import type { ImageGenerationSettings, NovelAiPreset } from "./settings-types";
import { loadBindingConfig, loadImageGenerationSettings, loadUserIdentities, resolveBinding, DEFAULT_NOVELAI_PRESET } from "./settings-storage";
import { applyImageGenerationBinding } from "./image-generation-binding";
import { loadChatScope } from "./chat-scope-storage";
import type { UserIdentity } from "@/components/settings/user-identity";
import JSZip from "jszip";
import { getChatImageFromIndexedDB } from "./chat-asset-storage";
import { storeMediaBlob } from "./media-cache-storage";
import { throwIfAborted } from "./abort-utils";
import { kvGet, kvSet, registerKvMigration } from "./kv-db";
import { sha256TextHex } from "./sha256-stream";
import { faceCropPixels, type FaceCrop } from "./face-crop";
import { descriptionNeedsUserReference } from "./image-reference-selection";
import { cleanImageBase64, extractGeneratedImage, readImageStreamResult, IMAGE_STREAM_DIRECT_TIMEOUTS, type ImageStreamTimeoutOptions } from "./image-generation-response";
import {
  NOVELAI_COMMON_MODELS,
  NOVELAI_DEFAULT_RESOLUTION,
  getNovelAiResolution,
  normalizeNovelAiModel,
  normalizeNovelAiNoiseSchedule,
  normalizeNovelAiSampler,
  normalizeNovelAiScale,
  normalizeNovelAiSteps,
} from "./novelai-image-config";

export type ImageGenerationResult = {
  mediaRef: string;
  dataUrl: string;
  blob: Blob;
  mimeType: string;
  prompt: string;
  usedReferenceImage: boolean;
  revisedPrompt?: string;
};

type ImageGenerationApiResponse = {
  b64: string;
  mimeType?: string;
  revisedPrompt?: string;
};

const PENDING_IMAGE_RESULTS_KEY = "ai_phone_pending_image_results_v1";
registerKvMigration(PENDING_IMAGE_RESULTS_KEY);
type PendingImageResult = { url: string; revisedPrompt?: string };
const pendingImageResults = new Map<string, PendingImageResult>();

async function imageResultKey(params: { settings: ImageGenerationSettings; prompt: string; referenceImageDataUrl: string | null }): Promise<string> {
  // Only the digest is persisted; credentials and reference pictures are never stored here.
  const { settings, prompt, referenceImageDataUrl } = params;
  const input = JSON.stringify([settings.baseUrl, settings.apiKey, settings.model, settings.size, settings.quality, prompt, referenceImageDataUrl]);
  if (!globalThis.crypto?.subtle) return sha256TextHex(input);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

function pendingResult(key: string): PendingImageResult | undefined {
  if (pendingImageResults.has(key)) return pendingImageResults.get(key);
  try {
    const saved = JSON.parse(kvGet(PENDING_IMAGE_RESULTS_KEY) || "{}") as Record<string, PendingImageResult>;
    return saved[key];
  } catch { return undefined; }
}

function savePendingResult(key: string, result?: PendingImageResult): void {
  if (result) pendingImageResults.set(key, result);
  else pendingImageResults.delete(key);
  try {
    const saved = JSON.parse(kvGet(PENDING_IMAGE_RESULTS_KEY) || "{}") as Record<string, PendingImageResult>;
    if (result) saved[key] = result;
    else delete saved[key];
    kvSet(PENDING_IMAGE_RESULTS_KEY, JSON.stringify(saved));
  } catch { /* Keep the in-memory copy if local persistence is unavailable. */ }
}

async function recoverImageResult(key: string, result: PendingImageResult, signal?: AbortSignal): Promise<ImageGenerationApiResponse> {
  savePendingResult(key, result);
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(onAbort, 60_000);
  try {
    throwIfAborted(signal);
    const downloaded = await fetchImageUrlAsBase64(result.url, controller.signal);
    savePendingResult(key);
    return { ...downloaded, revisedPrompt: result.revisedPrompt };
  } catch (error) {
    throwIfAborted(signal);
    // 下载已生成的图再次失败：地址几乎必然已过期，必须立即作废这条 pending。
    // 否则同一个提示词（如设置页固定文案的「测试生图」）无论切直连还是代发，
    // 都会在 generateImageDirect / generateImageViaServer 里被
    // `if (pending) return recoverImageResult(...)` 短路拦截，根本不发请求，
    // 表现为「切什么模式都失败、API 后台零记录、却提示已生成」的死锁。
    savePendingResult(key);
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`图片已生成，但下载失败：${detail}。已清除本地保存的过期地址，重试将重新生图。`);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

const IMAGE_MODEL_HINTS = [
  "image",
  "img",
  "dall",
  "flux",
  "stable",
  "sd",
  "midjourney",
  "mj",
  "ideogram",
  "imagen",
  "qwen-image",
  "kolors",
  "wan",
];

function mergePrompt(description: string, extraPrompt: string): string {
  const main = description.trim();
  const extra = extraPrompt.trim();
  return extra ? `${main}\n\n${extra}` : main;
}

function base64ToBlob(b64: string, mimeType: string): Blob {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mimeType });
}

function dataUrlMimeType(dataUrl: string): string {
  const match = /^data:([^;]+);base64,/.exec(dataUrl);
  return match?.[1]?.toLowerCase() || "";
}

function dataUrlToBlob(dataUrl: string): { blob: Blob; mimeType: string } | null {
  const match = /^data:([^;]+);base64,([\s\S]+)$/.exec(dataUrl);
  if (!match) return null;
  return { blob: base64ToBlob(match[2], match[1] || "image/png"), mimeType: match[1] || "image/png" };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
}

function loadDataUrlImage(dataUrl: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error("参考图解码失败"));
    image.src = dataUrl;
  });
}

async function normalizeReferenceImageForEdit(
  dataUrl: string,
  crop?: FaceCrop,
): Promise<string> {
  if (!crop && dataUrlMimeType(dataUrl) === "image/png") return dataUrl;
  if (typeof document === "undefined") return dataUrl;

  try {
    const image = await loadDataUrlImage(dataUrl);
    const width = image.naturalWidth || image.width;
    const height = image.naturalHeight || image.height;
    if (!width || !height) return dataUrl;

    const canvas = document.createElement("canvas");
    const region = crop ? faceCropPixels(crop, width, height) : { x: 0, y: 0, width, height };
    canvas.width = region.width;
    canvas.height = region.height;
    const context = canvas.getContext("2d");
    if (!context) return dataUrl;
    if (crop) {
      context.drawImage(image, region.x, region.y, region.width, region.height, 0, 0, region.width, region.height);
    } else {
      context.drawImage(image, 0, 0, width, height);
    }
    // 导出 JPEG 而不是无损 PNG：单张参考图 PNG 是 1~3MB base64，服务端中转模式下
    // 要经「浏览器 → Netlify → 生图 API」两次接力上传，光上传就吃掉十几秒。
    // JPEG 0.9 同视觉质量下体积降到百 KB 级，参考图只用于认脸/认场景，画质足够。
    const out = canvas.toDataURL("image/jpeg", 0.9);
    // 释放 WebKit Canvas 的 GPU 内存：多参考图轮次不清零会把显存顶到 Jetsam 红线
    canvas.width = 0;
    canvas.height = 0;
    return out;
  } catch {
    return dataUrl;
  }
}

async function combineReferenceImagesForEdit(
  references: Array<{ dataUrl: string; label: string }>,
  requireAll = false,
): Promise<string | null> {
  if (references.length === 0) return null;
  if (references.length > 12) throw new Error("本张画面的参考图超过12张，请减少出镜角色或选择纯文字生图。");
  if (references.length === 1) return references[0].dataUrl;
  try {
    const items = await Promise.all(references.map(async reference => ({
      ...reference,
      image: await loadDataUrlImage(reference.dataUrl),
    })));
    const columns = Math.min(2, items.length);
    const rows = Math.ceil(items.length / columns);
    const cell = 512;
    const labelHeight = 46;
    const gap = 12;
    const canvas = document.createElement("canvas");
    canvas.width = columns * cell + (columns + 1) * gap;
    canvas.height = rows * (cell + labelHeight) + (rows + 1) * gap;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("无法创建参考图画布");
    context.fillStyle = "#f5f5f5";
    context.fillRect(0, 0, canvas.width, canvas.height);
    items.forEach((item, index) => {
      const column = index % columns;
      const row = Math.floor(index / columns);
      const x = gap + column * cell;
      const y = gap + row * (cell + labelHeight);
      context.fillStyle = "#ffffff";
      context.fillRect(x, y, cell, cell + labelHeight);
      const width = item.image.naturalWidth || item.image.width;
      const height = item.image.naturalHeight || item.image.height;
      const scale = Math.min(cell / width, cell / height);
      const drawWidth = width * scale;
      const drawHeight = height * scale;
      context.drawImage(item.image, x + (cell - drawWidth) / 2, y + (cell - drawHeight) / 2, drawWidth, drawHeight);
      context.fillStyle = "#111111";
      context.font = "600 24px sans-serif";
      context.textAlign = "center";
      context.textBaseline = "middle";
      context.fillText(item.label, x + cell / 2, y + cell + labelHeight / 2, cell - 24);
    });
    // 多图合成板导出 JPEG 而不是无损 PNG：2 列 × N 行的 512px 画布导出 PNG 是
    // 2~3MB base64，服务端中转模式下要经历「浏览器→Netlify→生图 API」两次接力上传，
    // 光上传就吃掉 15~25 秒，慢生图（面对面强制 1024x1536 + 多参考图）必被超时掐断。
    // JPEG 0.88 同画质下体积降到百 KB 级，上传耗时降到 1 秒内，视觉效果无差别。
    const dataUrl = canvas.toDataURL("image/jpeg", 0.88);
    // 释放 WebKit Canvas GPU 内存
    canvas.width = 0;
    canvas.height = 0;
    return dataUrl;
  } catch {
    if (requireAll) throw new Error("参考图读取或合成失败，请检查各角色图片，或选择纯文字生图。");
    return references[0].dataUrl;
  }
}

function resolveGenerationUserIdentityId(characterId?: string, appId?: string): string | null {
  const scopedIdentityId = appId && ["chat", "moments", "group_chat"].includes(appId)
    ? loadChatScope().userIdentityId
    : null;
  if (scopedIdentityId) return scopedIdentityId;
  const identities = loadUserIdentities();
  if (identities.length === 0) return null;
  const boundId = resolveBinding(loadBindingConfig(), characterId, appId).userIdentityId;
  return boundId && identities.some(identity => identity.id === boundId) ? boundId : identities[0].id;
}

function imageExtension(mimeType: string): string {
  const subtype = mimeType.split("/")[1] || "png";
  return subtype.replace("jpeg", "jpg");
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/images\/(?:generations|edits)$/i, "")
    .replace(/\/images$/i, "");
}

function buildImageUrl(baseUrl: string, mode: "generations" | "edits"): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/images\/(?:generations|edits)$/i.test(trimmed)) {
    return trimmed.replace(/\/images\/(?:generations|edits)$/i, `/images/${mode}`);
  }
  if (/\/images$/i.test(trimmed)) return `${trimmed}/${mode}`;
  return `${normalizeBaseUrl(trimmed)}/images/${mode}`;
}

function buildModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (/\/models$/i.test(trimmed)) return trimmed;
  return `${normalizeBaseUrl(trimmed)}/models`;
}

function extractModels(data: unknown): string[] {
  const results: string[] = [];
  const push = (value: unknown) => {
    if (typeof value !== "string") return;
    const normalized = value.replace(/^models\//, "").trim();
    if (normalized) results.push(normalized);
  };

  if (Array.isArray(data)) {
    data.forEach(item => {
      if (typeof item === "string") push(item);
      else if (item && typeof item === "object") {
        const row = item as Record<string, unknown>;
        push(row.id ?? row.name ?? row.model);
      }
    });
  } else if (data && typeof data === "object") {
    const row = data as Record<string, unknown>;
    for (const key of ["data", "models", "items"]) {
      const value = row[key];
      if (Array.isArray(value)) results.push(...extractModels(value));
    }
    push(row.id ?? row.name ?? row.model);
  }

  return Array.from(new Set(results));
}

async function fetchImageUrlAsBase64(url: string, signal?: AbortSignal): Promise<{ b64: string; mimeType: string }> {
  async function readImage(response: Response) {
    if (!response.ok) throw new Error(`图片下载 HTTP ${response.status}`);
    const blob = await response.blob();
    if (!blob.size) throw new Error("图片内容为空");
    if (!blob.type.startsWith("image/") && blob.type !== "application/octet-stream") {
      throw new Error("图片地址没有返回图片内容");
    }
    const image = blob.type.startsWith("image/") ? blob : blob.slice(0, blob.size, "image/png");
    const cleaned = cleanImageBase64(await blobToDataUrl(image));
    return { b64: cleaned.b64, mimeType: cleaned.mimeType || image.type };
  }

  throwIfAborted(signal);
  const direct = new AbortController();
  const abortDirect = () => direct.abort();
  const directTimer = setTimeout(abortDirect, 12_000);
  signal?.addEventListener("abort", abortDirect, { once: true });
  try {
    return await readImage(await fetch(url, { signal: direct.signal }));
  } catch {
    throwIfAborted(signal);
  } finally {
    clearTimeout(directTimer);
    signal?.removeEventListener("abort", abortDirect);
  }

  // A CDN can return headers and still fail when the browser reads the body.
  // This route only downloads the existing URL and never receives API credentials.
  const response = await fetch("/api/image-generation/download", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ url }), signal,
  });
  if (!response.ok) {
    const detail = await response.json().catch(() => null);
    throw new Error(typeof detail?.error === "string" ? detail.error : `图片下载 HTTP ${response.status}`);
  }
  return readImage(response);
}

async function parseImageGenerationResponse(
  res: Response,
  controller: AbortController,
  resultKey: string,
  signal?: AbortSignal,
  streamTimeouts?: ImageStreamTimeoutOptions,
): Promise<ImageGenerationApiResponse> {
  throwIfAborted(controller.signal);
  const contentType = (res.headers.get("content-type") || "").toLowerCase();

  if (res.ok && contentType.startsWith("image/")) {
    const blob = await res.blob();
    throwIfAborted(controller.signal);
    if (!blob.size) throw new Error("接口返回的图片内容为空");
    return cleanImageBase64(await blobToDataUrl(blob));
  }

  if (!res.ok && !contentType.includes("json")) {
    const text = await res.text().catch(() => "");
    throw new Error(`生图 API 错误 ${res.status}: ${text.slice(0, 160)}`);
  }
  const data = contentType.includes("text/plain")
    ? await readImageStreamResult(res, controller, streamTimeouts)
    : await res.json().catch(error => {
      if (error instanceof TypeError) throw error;
      throw new Error(`生图接口未返回可读取的图片结果（HTTP ${res.status}）`);
    });
  throwIfAborted(controller.signal);
  const extracted = extractGeneratedImage(data);
  if (extracted?.kind === "url" && (data?.generationCompleted === true || (res.ok && !data?.error))) {
    // Keep the URL before touching the CDN, and give downloading its own timeout.
    return recoverImageResult(resultKey, extracted, signal);
  }
  if (!res.ok || data?.error || data?.httpStatus >= 400) {
    const detail = typeof data?.error === "string" ? data.error : data?.error?.message;
    const message = typeof detail === "string" ? detail : `生图 API 错误 ${data?.httpStatus ?? res.status}`;
    throw new Error(message);
  }
  if (extracted?.kind !== "b64") {
    throw new Error(`生图 API 返回中没有找到图片字段：${JSON.stringify(Object.keys(data || {})).slice(0, 200)}`);
  }
  return { b64: extracted.b64, mimeType: extracted.mimeType || "image/png", revisedPrompt: extracted.revisedPrompt };
}

export function filterLikelyImageModels(models: string[]): string[] {
  const filtered = models.filter(model => {
    const lower = model.toLowerCase();
    return IMAGE_MODEL_HINTS.some(hint => lower.includes(hint));
  });
  return filtered.length > 0 ? filtered : models;
}

export async function fetchImageGenerationModels(settings: Pick<ImageGenerationSettings, "apiKey" | "baseUrl" | "requestMode">): Promise<string[]> {
  if (settings.requestMode === "direct") {
    try {
      const res = await fetch(buildModelsUrl(settings.baseUrl), {
        method: "GET",
        headers: { Authorization: `Bearer ${settings.apiKey}` },
      });
      const text = await res.text();
      if (!res.ok) {
        throw new Error(`模型列表 API 错误 ${res.status}: ${text.slice(0, 400)}`);
      }
      return extractModels(JSON.parse(text));
    } catch (error) {
      if (error instanceof TypeError) {
        throw new Error("浏览器直连失败：该 API 可能未允许跨域请求。");
      }
      throw error;
    }
  }

  const res = await fetch("/api/image-generation/models", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKey: settings.apiKey,
      baseUrl: settings.baseUrl,
    }),
  });
  const data = await res.json().catch(() => ({})) as { models?: string[]; error?: string };
  if (!res.ok || data.error) {
    throw new Error(data.error || `模型列表请求失败 ${res.status}`);
  }
  return Array.isArray(data.models) ? data.models : [];
}

// 通用生图代理(Cloudflare Worker)。配置后,「服务端中转」模式改为:
// 浏览器 → 本代理(带CORS、等待无时长限制) → 用户自己的生图API,
// 不再经过 Netlify 函数(其流式响应有 60s 硬上限,慢生图必死且中转站照样计费)。
// 留空 = 关闭,沿用 Netlify 心跳流式路由。自部署请配置自己的代理地址。
export const IMAGE_GEN_PROXY_URL = (process.env.NEXT_PUBLIC_IMAGE_GEN_PROXY_URL || "").trim().replace(/\/+$/, "");

async function generateImageDirect(params: {
  settings: ImageGenerationSettings;
  prompt: string;
  referenceImageDataUrl: string | null;
  signal?: AbortSignal;
  /** 走通用代理:请求发往代理地址,真实上游放进 x-upstream-base-url 头 */
  proxyBaseUrl?: string;
}): Promise<ImageGenerationApiResponse> {
  const { settings, prompt, referenceImageDataUrl, signal, proxyBaseUrl } = params;
  throwIfAborted(signal);
  const resultKey = await imageResultKey(params);
  const pending = pendingResult(resultKey);
  if (pending) return recoverImageResult(resultKey, pending, signal);
  const hasReference = Boolean(referenceImageDataUrl);
  const url = buildImageUrl(proxyBaseUrl || settings.baseUrl, hasReference ? "edits" : "generations");
  const headers: Record<string, string> = { Authorization: `Bearer ${settings.apiKey}` };
  if (proxyBaseUrl) headers["x-upstream-base-url"] = normalizeBaseUrl(settings.baseUrl);
  let body: BodyInit;

  if (hasReference) {
    const converted = dataUrlToBlob(referenceImageDataUrl || "");
    if (!converted) throw new Error("参考图格式无效");
    const form = new FormData();
    form.set("model", settings.model);
    form.set("prompt", prompt);
    if (settings.size && settings.size !== "auto") form.set("size", settings.size);
    if (settings.quality && settings.quality !== "auto") form.set("quality", settings.quality);
    form.append("image", converted.blob, `reference.${imageExtension(converted.mimeType)}`);
    body = form;
  } else {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify({
      model: settings.model,
      prompt,
      ...(settings.size && settings.size !== "auto" ? { size: settings.size } : {}),
      ...(settings.quality && settings.quality !== "auto" ? { quality: settings.quality } : {}),
    });
  }

  // 总超时 360s,外部 signal 联动;防止上游悬挂导致界面永久转圈。
  // 部分中转的按次生图（如 gpt-image 系）单张实测 3~5 分钟,180s 会在完成前掐断(钱照扣图丢失)。
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), 360_000);
  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    // 直连上游是「攒完整张图才吐一次」，静默期就是生成耗时：用放宽的 180s idle / 360s 总时限，
    // 否则 25s idle 会在图生成完之前 abort（WebKit 上还会被误报成「响应不完整」）。
    return await parseImageGenerationResponse(res, controller, resultKey, signal, IMAGE_STREAM_DIRECT_TIMEOUTS);
  } catch (error) {
    throwIfAborted(signal);
    if (controller.signal.aborted && !pendingResult(resultKey)) {
      throw new Error("生图结果传输超时。上游可能已经生成图片，请先查看 API 后台，避免重复计费。");
    }
    if (error instanceof TypeError) {
      throw new Error(proxyBaseUrl
        ? "生图代理连接或响应读取失败；上游可能已经生成图片，请先检查 API 后台，避免重复计费。"
        : "生图请求连接或响应读取失败，可能受到跨域或网络限制；上游可能已经生成图片，请先检查 API 后台，避免重复计费。");
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

// 「代理中转」模式:配置了通用代理(CF Worker)就只走它——用户选择什么模式就走什么链路,
// 不做隐藏回落(不再兜底到 Netlify 函数,那会消耗站点额度且有 60s 上限)。
// 常量未配置时保留旧的 Netlify 心跳流式路由(自部署无 Worker 的场景)。
// 生成 POST 无法判断是否已经计费，因此禁止跨链路自动重发。

async function generateImageViaServerOrProxy(params: {
  settings: ImageGenerationSettings;
  prompt: string;
  referenceImageDataUrl: string | null;
  signal?: AbortSignal;
}): Promise<ImageGenerationApiResponse> {
  if (IMAGE_GEN_PROXY_URL) {
    return generateImageDirect({ ...params, proxyBaseUrl: IMAGE_GEN_PROXY_URL });
  }
  return generateImageViaServer(params);
}

async function generateImageViaServer(params: {
  settings: ImageGenerationSettings;
  prompt: string;
  referenceImageDataUrl: string | null;
  signal?: AbortSignal;
}): Promise<ImageGenerationApiResponse> {
  const { settings, prompt, referenceImageDataUrl, signal } = params;
  throwIfAborted(signal);
  const resultKey = await imageResultKey(params);
  const pending = pendingResult(resultKey);
  if (pending) return recoverImageResult(resultKey, pending, signal);
  // 防"无限卡住":函数被平台中途击杀时流可能既不关闭也不报错。
  // 总超时 180s + 断流检测(心跳每 3s 一个字节,超过 25s 没有任何字节视为断流)。
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), 180_000);
  try {
    // x-stream-heartbeat:服务端以心跳流响应,真正的结果附在流末尾的 @@RESULT@@ 标记后。
    // 避免托管平台对缓冲响应的 10~26s 超时把慢生图(30~120s)掐成 504。
    const res = await fetch("/api/image-generation", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-stream-heartbeat": "1", "x-image-result-url": "1" },
      signal: controller.signal,
      body: JSON.stringify({
        apiKey: settings.apiKey,
        baseUrl: settings.baseUrl,
        model: settings.model,
        prompt,
        size: settings.size,
        quality: settings.quality,
        referenceImageDataUrl: referenceImageDataUrl || undefined,
      }),
    });
    throwIfAborted(signal);

    return await parseImageGenerationResponse(res, controller, resultKey, signal);
  } catch (error) {
    throwIfAborted(signal);
    if (controller.signal.aborted && !pendingResult(resultKey)) {
      throw new Error("生图结果传输超时。上游可能已经生成图片，请先查看 API 后台，避免重复计费。");
    }
    if (error instanceof TypeError) {
      throw new Error("生图结果连接中断。上游可能已经生成图片，请先查看 API 后台，避免重复计费。", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

async function generateNovelAiDirect(params: {
  apiKey: string;
  customUrl?: string;
  preset: NovelAiPreset;
  prompt: string;
  signal?: AbortSignal;
}): Promise<ImageGenerationApiResponse> {
  const { apiKey, customUrl, preset, prompt, signal } = params;
  throwIfAborted(signal);

  const { width, height } = getNovelAiResolution(preset.resolution);

  const url = customUrl?.trim() || "https://image.novelai.net/ai/generate-image";
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  const body = JSON.stringify({
    input: prompt,
    model: normalizeNovelAiModel(preset.model),
    action: "generate",
    parameters: {
      width,
      height,
      scale: normalizeNovelAiScale(preset.scale),
      sampler: normalizeNovelAiSampler(preset.sampler),
      steps: normalizeNovelAiSteps(preset.steps),
      n_samples: 1,
      ucPreset: 0,
      qualityToggle: preset.qualityToggle !== false,
      sm: preset.smea === true,
      sm_dyn: preset.smeaDyn === true,
      dynamic_thresholding: false,
      controlnet_strength: 1,
      legacy: false,
      add_original_image: false,
      uncond_scale: 1,
      cfg_rescale: 0,
      noise_schedule: normalizeNovelAiNoiseSchedule(preset.noiseSchedule),
      negative_prompt: preset.negativePrompt || "",
    },
  });

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), 180_000);

  try {
    const res = await fetch(url, { method: "POST", headers, body, signal: controller.signal });
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      throw new Error(`NovelAI 接口报错 ${res.status}: ${errText.slice(0, 200)}`);
    }

    const arrayBuf = await res.arrayBuffer();
    const uint8 = new Uint8Array(arrayBuf);
    const isZip = (uint8[0] === 0x50 && uint8[1] === 0x4b && uint8[2] === 0x03 && uint8[3] === 0x04)
      || (res.headers.get("content-type") || "").toLowerCase().includes("zip");

    if (isZip) {
      const zip = await JSZip.loadAsync(arrayBuf);
      const files = Object.keys(zip.files);
      const pngFile = files.find(f => f.endsWith(".png")) || files[0];
      if (!pngFile) throw new Error("NovelAI 返回的压缩包内未找到图片");
      const b64 = await zip.files[pngFile].async("base64");
      return { b64, mimeType: "image/png" };
    }

    let binary = "";
    for (let i = 0; i < uint8.length; i++) {
      binary += String.fromCharCode(uint8[i]);
    }
    return { b64: btoa(binary), mimeType: res.headers.get("content-type") || "image/png" };
  } catch (error) {
    if (controller.signal.aborted && !signal?.aborted) {
      throw new Error("NovelAI 结果传输超时。上游可能已经生成图片，请先查看 API 后台，避免重复计费。");
    }
    if (error instanceof TypeError) {
      throw new Error("NovelAI 浏览器直连未收到结果。上游可能已经生成图片，请先查看 API 后台。后续可使用「服务端转发」避开浏览器跨域限制。");
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

async function generateNovelAiViaServer(params: {
  apiKey: string;
  customUrl?: string;
  preset: NovelAiPreset;
  prompt: string;
  signal?: AbortSignal;
}): Promise<ImageGenerationApiResponse> {
  const { apiKey, customUrl, preset, prompt, signal } = params;
  throwIfAborted(signal);

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onOuterAbort, { once: true });
  const totalTimer = setTimeout(() => controller.abort(), 180_000);

  try {
    const resolution = getNovelAiResolution(preset.resolution);
    const res = await fetch("/api/image-generation", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-stream-heartbeat": "1" },
      signal: controller.signal,
      body: JSON.stringify({
        provider: "novelai",
        apiKey,
        baseUrl: customUrl?.trim() || undefined,
        model: normalizeNovelAiModel(preset.model),
        prompt,
        size: resolution.value,
        negativePrompt: preset.negativePrompt || "",
        steps: normalizeNovelAiSteps(preset.steps),
        scale: normalizeNovelAiScale(preset.scale),
        sampler: normalizeNovelAiSampler(preset.sampler),
        noiseSchedule: normalizeNovelAiNoiseSchedule(preset.noiseSchedule),
        qualityToggle: preset.qualityToggle,
        smea: preset.smea,
        smeaDyn: preset.smeaDyn,
      }),
    });
    throwIfAborted(signal);

    const contentType = (res.headers.get("content-type") || "").toLowerCase();
    const streamed = contentType.includes("text/plain");
    const data = streamed ? await readImageStreamResult(res, controller) : await res.json().catch(() => ({}));
    throwIfAborted(controller.signal);
    const extracted = extractGeneratedImage(data);
    if (!res.ok || data?.error || data?.httpStatus >= 400 || extracted?.kind !== "b64") {
      throw new Error(typeof data?.error === "string" ? data.error : `NovelAI 请求失败 ${data?.httpStatus ?? res.status}`);
    }
    return extracted;
  } catch (error) {
    throwIfAborted(signal);
    if (controller.signal.aborted || error instanceof TypeError) {
      throw new Error("NovelAI 图片结果传输中断。上游可能已经生成图片，请先查看 API 后台，避免重复计费。", { cause: error });
    }
    throw error;
  } finally {
    clearTimeout(totalTimer);
    if (signal) signal.removeEventListener("abort", onOuterAbort);
  }
}

export async function fetchNovelAiModels(apiKey: string): Promise<string[]> {
  const token = apiKey.trim();
  if (!token) throw new Error("请先填写 NovelAI API Token。");

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15_000);
  try {
    const res = await fetch("https://image.novelai.net/user/data", {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      signal: controller.signal,
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => "");
      if (res.status === 401 || res.status === 403) {
        throw new Error("NovelAI API Token 无效或已失效，请重新获取后再试。");
      }
      throw new Error(`NovelAI Token 验证失败 ${res.status}${detail ? `: ${detail.slice(0, 160)}` : ""}`);
    }
    return [...NOVELAI_COMMON_MODELS];
  } catch (error) {
    if (controller.signal.aborted) {
      throw new Error("NovelAI Token 验证超时，请检查网络后重试。");
    }
    if (error instanceof TypeError) {
      throw new Error("无法连接 NovelAI，请检查网络后重试。");
    }
    if (error instanceof Error) throw error;
    throw new Error("NovelAI Token 验证失败，请检查网络后重试。");
  } finally {
    clearTimeout(timeout);
  }
}

export type ImageReferenceSelection = { character: boolean; user: boolean; identity?: UserIdentity | null };

export function resolveConfiguredImageGenerationSettings(characterId?: string, appId?: string): ImageGenerationSettings {
  return applyImageGenerationBinding(loadImageGenerationSettings(), resolveBinding(loadBindingConfig(), characterId, appId).imageConfigId);
}

export async function generateImageFromConfiguredApi(params: {
  description: string;
  characterId?: string;
  /** 内容所属 APP；用于按“角色 > APP > 全局”解析生图方案。 */
  appId?: string;
  useReferenceImage?: boolean;
  /** 强制是否加入角色当前绑定用户的参考图；未传时根据合照/用户照片语义自动判断。 */
  includeUserReferenceImage?: boolean;
  referenceSelection?: ImageReferenceSelection;
  explicitReferenceImage?: string;
  explicitReferenceImages?: readonly { dataUrl: string; label: string }[];
  portraitOutput?: boolean;
  landscapeOutput?: boolean;
  /** Caller owns blob persistence (e.g. facing assets). */
  persistResult?: boolean;
  settings?: ImageGenerationSettings;
  signal?: AbortSignal;
}): Promise<ImageGenerationResult | null> {
  const settings = params.settings ?? resolveConfiguredImageGenerationSettings(params.characterId, params.appId);
  const selection = params.referenceSelection;
  if (!settings.enabled) return null;

  const description = params.description.trim();
  if (!description) return null;

  // NovelAI 模式
  if (settings.provider === "novelai") {
    if (params.explicitReferenceImage || params.explicitReferenceImages?.length || (selection && (selection.character || selection.user))) {
      throw new Error("当前 NovelAI 生图方式无法使用参考图，请改选文字生图。");
    }
    const naiApiKey = settings.novelai?.apiKey?.trim();
    if (!naiApiKey) return null;

    const presets = settings.novelai?.presets && settings.novelai.presets.length > 0
      ? settings.novelai.presets
      : [DEFAULT_NOVELAI_PRESET];
    const selectedPreset = presets.find(p => p.id === settings.novelai?.activePresetId) || presets[0];
    const { width, height } = getNovelAiResolution(selectedPreset.resolution);
    const activePreset = params.portraitOutput && width >= height
      ? { ...selectedPreset, resolution: width > height ? `${height}x${width}` : NOVELAI_DEFAULT_RESOLUTION }
      : selectedPreset;

    // 本轮画面描述必须排在最前面。NovelAI 对提示词顺序较敏感；此前把预设、
    // 人物外观和锚点放在描述前面，长提示词下会让聊天/朋友圈的当前场景失去权重。
    const positiveParts: string[] = [description];
    const novelAiCharacterReference = params.characterId && !selection
      ? settings.characterReferences?.[params.characterId]
      : undefined;
    const characterFeaturePrompt = novelAiCharacterReference?.novelAiFeaturePromptEnabled !== false
      ? novelAiCharacterReference?.featurePrompt?.trim()
      : "";
    if (characterFeaturePrompt) positiveParts.push(characterFeaturePrompt);
    const anchorPrompt = (novelAiCharacterReference?.anchors || [])
      .filter(anchor => anchor.enabled !== false && anchor.description.trim())
      .map(anchor => `${anchor.name}: ${anchor.description.trim()}`)
      .join(", ");
    if (anchorPrompt) positiveParts.push(anchorPrompt);
    if (activePreset.positivePrompt?.trim()) positiveParts.push(activePreset.positivePrompt.trim());
    const fullPrompt = positiveParts.join(", ");

    const novelAiRequestMode = settings.novelai?.requestMode || settings.requestMode;
    const novelAiCustomUrl = settings.novelai?.customUrlEnabled
      ? settings.novelai.customUrl?.trim()
      : undefined;
    if (settings.novelai?.customUrlEnabled && !novelAiCustomUrl) {
      throw new Error("请填写 NovelAI 自定义 URL。");
    }
    const data = novelAiRequestMode === "direct"
      ? await generateNovelAiDirect({ apiKey: naiApiKey, customUrl: novelAiCustomUrl, preset: activePreset, prompt: fullPrompt, signal: params.signal })
      : await generateNovelAiViaServer({ apiKey: naiApiKey, customUrl: novelAiCustomUrl, preset: activePreset, prompt: fullPrompt, signal: params.signal });

    throwIfAborted(params.signal);
    const mimeType = data.mimeType || "image/png";
    const blob = base64ToBlob(data.b64, mimeType);
    throwIfAborted(params.signal);
    const mediaRef = params.persistResult === false ? "" : await storeMediaBlob(blob, mimeType, "image");
    throwIfAborted(params.signal);
    return {
      mediaRef,
      dataUrl: `data:${mimeType};base64,${data.b64}`,
      blob,
      mimeType,
      prompt: fullPrompt,
      usedReferenceImage: false,
      revisedPrompt: data.revisedPrompt,
    };
  }

  // OpenAI 兼容模式：使用当前激活预设（旧配置由存储层迁移后仍保持兼容）
  const openaiPreset = settings.openaiPresets?.find(preset => preset.id === settings.activeOpenAiPresetId)
    || settings.openaiPresets?.[0];
  const selectedSettings = openaiPreset ? { ...settings, ...openaiPreset } : settings;
  const dimensions = /^(\d+)x(\d+)$/.exec(selectedSettings.size);
  let openaiSettings = selectedSettings;
  if (params.portraitOutput && (!dimensions || Number(dimensions[1]) >= Number(dimensions[2]))) {
    openaiSettings = { ...selectedSettings, size: "1024x1536" };
  } else if (params.landscapeOutput && (!dimensions || Number(dimensions[1]) <= Number(dimensions[2]))) {
    openaiSettings = { ...selectedSettings, size: "1536x1024" };
  }
  if (!openaiSettings.apiKey.trim() || !openaiSettings.baseUrl.trim() || !openaiSettings.model.trim()) return null;

  const reference = params.characterId ? settings.characterReferences?.[params.characterId] : undefined;
  // 「非自拍不使用参考图」开关已从生图设置页删除：参考图启用后始终参与生成
  const shouldUseReference = Boolean(
    (selection?.character ?? params.useReferenceImage)
    && reference?.assetId
    && reference.enabled !== false,
  );
  const referenceInputs: Array<{ dataUrl: string; label: string }> = [];
  if (params.explicitReferenceImage) {
    referenceInputs.push({ dataUrl: await normalizeReferenceImageForEdit(params.explicitReferenceImage), label: "本次选用的参考图" });
  }
  for (const reference of params.explicitReferenceImages ?? []) {
    referenceInputs.push({ ...reference, dataUrl: await normalizeReferenceImageForEdit(reference.dataUrl) });
  }
  if (shouldUseReference && reference?.assetId) {
    const raw = await getChatImageFromIndexedDB(reference.assetId);
    if (raw) referenceInputs.push({
      dataUrl: await normalizeReferenceImageForEdit(raw, reference.faceCrop),
      label: "角色参考",
    });
  }
  if (selection?.character && referenceInputs.length === 0) throw new Error("角色参考图未设置、未启用或无法读取。");
  const activeAnchors = selection ? [] : (reference?.anchors || []).filter(anchor => anchor.enabled !== false);
  for (const anchor of activeAnchors) {
    if (!anchor.assetId) continue;
    const raw = await getChatImageFromIndexedDB(anchor.assetId);
    if (raw) referenceInputs.push({ dataUrl: raw, label: `锚点：${anchor.name || "特征"}` });
  }
  const identityId = selection ? selection.identity?.id : resolveGenerationUserIdentityId(params.characterId, params.appId);
  const userIdentity = selection ? selection.identity : identityId ? loadUserIdentities().find(identity => identity.id === identityId) : undefined;
  const userReference = identityId ? settings.userReferences?.[identityId] : undefined;
  const includeUserReference = selection?.user ?? params.includeUserReferenceImage ?? descriptionNeedsUserReference(description, userIdentity?.name);
  const beforeUser = referenceInputs.length;
  if (includeUserReference && userReference?.assetId && userReference.enabled !== false) {
    const raw = await getChatImageFromIndexedDB(userReference.assetId);
    if (raw) referenceInputs.push({
      dataUrl: await normalizeReferenceImageForEdit(raw, userReference.faceCrop),
      label: `用户参考：${userIdentity?.name || "用户"}`,
    });
  }
  throwIfAborted(params.signal);
  if (selection?.user && referenceInputs.length === beforeUser) throw new Error("当前用户参考图未设置、未启用或无法读取。");
  const referenceImageDataUrl = await combineReferenceImagesForEdit(referenceInputs, Boolean(selection || params.explicitReferenceImages?.length));
  throwIfAborted(params.signal);
  const characterPrompt = !selection || selection.character ? reference?.featurePrompt?.trim() || "" : "";
  const anchorsPrompt = activeAnchors
    .filter(anchor => anchor.description.trim())
    .map(anchor => `${anchor.name || "特征"}：${anchor.description.trim()}`)
    .join("；");
  const userPrompt = includeUserReference && userIdentity
    ? `【用户身份参考】${userIdentity.name}${userIdentity.gender && userIdentity.gender !== "保密" ? `，${userIdentity.gender}` : ""}。合照中必须保持用户与角色是两个不同人物，不得混脸。`
    : "";
  const prompt = mergePrompt(
    [
      description,
      characterPrompt ? `【角色固定外观】${characterPrompt}` : "",
      anchorsPrompt ? `【角色特定锚点】${anchorsPrompt}` : "",
      userPrompt,
      referenceInputs.length ? `【参考身份顺序】${referenceInputs.map((item,index)=>`${index+1}. ${item.label}`).join("；")}` : "",
      referenceInputs.length > 1 ? `【参考图说明】上传的是分格参考板，共 ${referenceInputs.length} 格；请按每格下方标签分别还原人物或物件，不要把不同格的身份混合。` : "",
    ].filter(Boolean).join("\n\n"),
    openaiSettings.extraPrompt,
  );

  const data = openaiSettings.requestMode === "direct"
    ? await generateImageDirect({ settings: openaiSettings, prompt, referenceImageDataUrl, signal: params.signal })
    : await generateImageViaServerOrProxy({ settings: openaiSettings, prompt, referenceImageDataUrl, signal: params.signal });

  throwIfAborted(params.signal);
  const mimeType = data.mimeType || "image/png";
  const blob = base64ToBlob(data.b64, mimeType);
  throwIfAborted(params.signal);
  const mediaRef = params.persistResult === false ? "" : await storeMediaBlob(blob, mimeType, "image");
  throwIfAborted(params.signal);
  return {
    mediaRef,
    dataUrl: `data:${mimeType};base64,${data.b64}`,
    blob,
    mimeType,
    prompt,
    usedReferenceImage: Boolean(referenceImageDataUrl),
    revisedPrompt: data.revisedPrompt,
  };
}

export function generatedImageFilename(description: string, mimeType = "image/png"): string {
  const safe = description
    .replace(/\s+/g, "-")
    .replace(/[^\u4e00-\u9fa5A-Za-z0-9_-]+/g, "")
    .slice(0, 28) || "generated-image";
  return `${safe}.${imageExtension(mimeType)}`;
}

export function hasCharacterReferenceImage(characterId?: string): boolean {
  if (!characterId) return false;
  const settings = loadImageGenerationSettings();
  const ref = settings.characterReferences?.[characterId];
  return Boolean(ref?.assetId);
}

export function hasUserReferenceImage(characterId?: string, appId = "chat"): boolean {
  const identityId = resolveGenerationUserIdentityId(characterId, appId);
  if (!identityId) return false;
  const ref = loadImageGenerationSettings().userReferences?.[identityId];
  return Boolean(ref?.assetId && ref.enabled !== false);
}
