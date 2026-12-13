export type ExtractedImage =
  | { kind: "b64"; b64: string; mimeType?: string; revisedPrompt?: string }
  | { kind: "url"; url: string; revisedPrompt?: string };

export function cleanImageBase64(value: string): { b64: string; mimeType?: string } {
  const match = /^data:(image\/[^;]+);base64,([\s\S]+)$/i.exec(value.trim());
  return match ? { mimeType: match[1], b64: match[2].replace(/\s/g, "") } : { b64: value.trim() };
}

function imageString(value: string, allowBareBase64: boolean): ExtractedImage | null {
  const text = value.trim();
  if (/^https?:\/\//i.test(text)) return { kind: "url", url: text };
  const image = cleanImageBase64(text);
  if ((!allowBareBase64 && !image.mimeType) || !image.b64) return null;
  const b64 = image.b64.replace(/\s/g, "");
  if (b64.length % 4 === 1 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null;
  return { kind: "b64", ...image, b64 };
}

/** Read image fields shared by direct API responses and relay envelopes. */
export function extractGeneratedImage(value: unknown, depth = 0): ExtractedImage | null {
  if (!value || depth > 8) return null;
  if (typeof value === "string") return imageString(value, false);
  if (Array.isArray(value)) {
    for (const item of value) {
      const image = typeof item === "string" ? imageString(item, true) : extractGeneratedImage(item, depth + 1);
      if (image) return image;
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const revisedPrompt = record.revised_prompt ?? record.revisedPrompt;
  const mimeType = typeof record.mimeType === "string" && record.mimeType.startsWith("image/") ? record.mimeType : undefined;

  for (const key of ["b64_json", "base64", "b64", "image", "url", "image_url", "imageUrl", "data", "images", "output", "result", "content"]) {
    const item = record[key];
    const image = typeof item === "string"
      ? imageString(item, ["b64_json", "base64", "b64", "image", "result"].includes(key))
      : extractGeneratedImage(item, depth + 1);
    if (!image) continue;
    const description = image.revisedPrompt ?? (typeof revisedPrompt === "string" ? revisedPrompt : undefined);
    return image.kind === "b64"
      ? { ...image, revisedPrompt: description, mimeType: image.mimeType ?? mimeType }
      : { ...image, revisedPrompt: description };
  }

  return null;
}

export type ImageStreamPayload = Record<string, unknown> & { httpStatus?: number; error?: string };

const RESULT_MARKER = "@@RESULT@@";

export type ImageStreamTimeoutOptions = {
  /** 无数据可读多久后中止（毫秒）。 */
  idleTimeoutMs?: number;
  /** 整次读取的总时限（毫秒）。 */
  totalTimeoutMs?: number;
};

/** 服务端转发：服务端每 3s 写一个空格字节当心跳，静默 25s 即说明平台已把函数杀掉。 */
export const IMAGE_STREAM_SERVER_TIMEOUTS: Required<ImageStreamTimeoutOptions> = { idleTimeoutMs: 25_000, totalTimeoutMs: 125_000 };
/**
 * 直连：上游是「攒完整张图才吐一次」，静默期本身就是生成耗时（实测 40～60s，慢的可到 3 分钟）。
 * 沿用服务端的 25s idle 会在图生成完之前中止；且 WebKit 上 abort 后 reader.read() 可能返回
 * done:true，最终被误报成「响应不完整」。这里放宽到 180s idle / 360s 总时限。
 */
export const IMAGE_STREAM_DIRECT_TIMEOUTS: Required<ImageStreamTimeoutOptions> = { idleTimeoutMs: 180_000, totalTimeoutMs: 360_000 };

/** The complete result is usable as soon as it arrives, even if the connection never closes cleanly. */
export async function readImageStreamResult(
  response: Response,
  controller: AbortController,
  options: ImageStreamTimeoutOptions = {},
): Promise<ImageStreamPayload> {
  const parse = (buffer: string): ImageStreamPayload => {
    const text = buffer.trimStart();
    const value = JSON.parse(text.startsWith(RESULT_MARKER) ? text.slice(RESULT_MARKER.length) : text);
    if (!value || typeof value !== "object") throw new Error("响应不是图片结果");
    return value as ImageStreamPayload;
  };
  if (!response.body) return parse(await response.text());

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  // 平台强杀（Netlify 60s 硬上限）后，WebKit 的 reader.read() 可能既不 resolve
  // 也不 reject，只有 25s idle 重置会被心跳无限推迟，界面永久转圈。
  // 这里加一条不受心跳影响的总 deadline，到点主动 abort 让调用方的 catch 收尾。
  // 125s：服务端上游超时是 115s（Netlify 心跳流式可维持 120s+），这里多留 10s 收尾余量。
  // 不要改回 62s——那会早于服务端返回，把「面对面」这类慢生图（1024x1536 + 多参考图）
  // 在结果到达前掐断。25s idle 检测仍然生效：平台真被强杀、心跳停了，25s 内必退出。
  const idleTimeoutMs = options.idleTimeoutMs ?? IMAGE_STREAM_SERVER_TIMEOUTS.idleTimeoutMs;
  const totalTimeoutMs = options.totalTimeoutMs ?? IMAGE_STREAM_SERVER_TIMEOUTS.totalTimeoutMs;
  const totalDeadline = Date.now() + totalTimeoutMs;
  // 总 deadline 只在循环外建一个定时器：到点直接 abort，reader.read() 会随之 reject。
  // 循环内改用「读之前先看时间」的廉价判断，避免每个 chunk 都新建 Promise 与定时器、
  // 把未触发的闭包整条挂在 race 链上。
  const deadlineTimer = setTimeout(() => controller.abort(), totalTimeoutMs);
  try {
    for (;;) {
      if (Date.now() > totalDeadline) {
        throw new Error("图片结果传输总时长超限，已中止等待。");
      }
      idleTimer = setTimeout(() => controller.abort(), idleTimeoutMs);
      const { done, value } = await reader.read();
      clearTimeout(idleTimer);
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      buffer += buffer ? text : text.trimStart(); // Ignore heartbeat bytes before the result.
      if (text.trimEnd().endsWith("}") || text.trimEnd().endsWith("]")) {
        try { return parse(buffer); } catch { /* The current chunk may end inside the JSON. */ }
      }
    }
    const tail = (buffer + decoder.decode()).trim();
    if (tail) {
      // 尾部可能跟着心跳空白字节：先 trim 再试一次，别把「有结果但末尾多几个空格」判成失败。
      try { return parse(tail); } catch { /* 落到下面的分类报错 */ }
    }
    if (controller.signal.aborted) {
      // 区分「我们自己等超时」与「上游回了脏数据」：前者上游多半仍在生成，
      // 报「不完整」会让人误以为是网络断了，从而盲目重试、重复扣费。
      throw new Error(`等待生图响应超时（${Math.round(totalTimeoutMs / 1000)}s）。上游可能仍在生成，请先查看 API 后台记录，勿盲目重试以免重复扣费。`);
    }
    throw new Error("图片结果传输中断，未收到完整响应。上游可能已经生成图片，请先查看 API 后台。");
  } finally {
    clearTimeout(idleTimer);
    clearTimeout(deadlineTimer);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
