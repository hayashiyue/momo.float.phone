// lib/simple-llm-stream.ts
// simpleLLMCall 的「优先流式」版本：请求内容与 simpleLLMCall 完全一致（共用 buildSimpleLLMRequest），
// 只是打开各家的流式开关，在本地把增量收齐后按原样返回。
//
// 为什么要流式：iOS Safari 对迟迟收不到任何响应数据的请求，大约 60 秒就判定超时断开。
// 非流式要等模型整段写完才返回，长生成在 iPhone 上会必挂；流式一开始就陆续有数据。
//
// 退回规则：什么都没收到就失败（接口或中转不支持 SSE、HTTP 报错、流里没有任何增量等），
// 退回 simpleLLMCall 再请求一次，报错信息和以前完全一样；
// 已经收到正文或思考内容后连接断开，或调用方主动中止，按失败返回，不再重试（避免同一次长生成计费两次）。

import type { ApiConfig } from "./settings-types";
import { pushApiLog } from "./api-log-store";
import {
    buildSimpleLLMRequest,
    describeEmptyLLMResponse,
    extractFinishReason,
    extractUsage,
    fetchWithServerProxy,
    isTruncationFinishReason,
    salvageNonStreamText,
    simpleLLMCall,
    stripHallucinatedTimestamps,
    stripReasoningMarkup,
    type SimpleLLMCallOptions,
    type SimpleLLMCallResult,
    type SimpleLLMMessage,
} from "./api-helpers";
import { parseProviderStreamDelta } from "./llm-provider-adapter";
import { createSseJsonParser } from "./sse-json";

/**
 * 允许退回非流式重发的 HTTP 状态：请求本身不被接受，说明接口不认 stream 参数，
 * 重发不会重复计费。429（限流）、5xx（上游已收到）、401/403 都不在此列——
 * 那些请求上游多半已经处理并可能已扣费，重发就是白白多花一次额度。
 */
const ALLOW_NON_STREAM_FALLBACK_STATUS = new Set([400, 404, 405, 415, 422]);

function splitSseEvents(buffer: string): { events: string[]; rest: string } {
    const parts = buffer.replace(/\r\n/g, "\n").split("\n\n");
    return { events: parts.slice(0, -1), rest: parts[parts.length - 1] || "" };
}

/** Anthropic 的结束原因在 message_delta 事件的 delta 里，extractFinishReason 只认顶层字段 */
function anthropicStopReason(chunk: Record<string, unknown>): string | undefined {
    if (chunk.type !== "message_delta") return undefined;
    const delta = chunk.delta as { stop_reason?: unknown } | undefined;
    return typeof delta?.stop_reason === "string" ? delta.stop_reason : undefined;
}

/**
 * null 只表示「请求根本没发出去」或「接口明确不认 stream 参数」——
 * 只有这两种情况调用方才允许退回非流式。所有「已经 200 / 已经连上」的失败
 * 都返回带 error 的结果，绝不返回 null。
 */
async function simpleLLMStreamCall(
    config: ApiConfig,
    messages: SimpleLLMMessage[],
    options?: SimpleLLMCallOptions,
): Promise<SimpleLLMCallResult | null> {
    const request = buildSimpleLLMRequest(config, messages, options, true);
    if (!request) return null;

    let content = "";
    let reasoning = "";
    let started = false;
    let finishReason: string | undefined;
    let usage: ReturnType<typeof extractUsage>;

    const handleChunk = (parsed: unknown) => {
        const delta = parseProviderStreamDelta(request.providerKind, parsed);
        if (delta.content) {
            content += delta.content;
            started = true;
        }
        if (delta.reasoning) {
            reasoning += delta.reasoning;
            started = true;
        }
        if (parsed && typeof parsed === "object") {
            const chunk = parsed as Record<string, unknown>;
            finishReason = extractFinishReason(chunk) ?? anthropicStopReason(chunk) ?? finishReason;
            usage = extractUsage(chunk) ?? usage;
        }
    };

    // 抢救用：流里一个增量都没有时，很多中转站其实是回了一整段普通 JSON，
    // 把这段原文留着，事后解析能拿回已经付费的内容。
    let rawBodyText = "";

    try {
        const res = await fetchWithServerProxy(request.url, {
            method: "POST",
            headers: request.headers,
            body: request.body,
            signal: options?.signal,
        }, config.serverProxy === true);
        if (!res.ok) {
            const errorText = await res.text().catch(() => "");
            // 只有「接口不认 stream 参数」才允许回退非流式重发（红线 35）。
            // 429 / 5xx / 401 等都是上游已经收到并可能已计费的请求，重发等于白扣额度。
            if (ALLOW_NON_STREAM_FALLBACK_STATUS.has(res.status)) return null;
            return { content: null, error: `请求失败: API 错误 ${res.status}: ${errorText}` };
        }
        // 200 但没有 body：上游已经处理完这次请求（额度已扣），不能重发
        if (!res.body) return { content: null, error: "API 返回 200 但响应体为空" };

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        const sseParser = createSseJsonParser();
        let buffer = "";
        while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            const decoded = decoder.decode(value, { stream: true });
            // 原文必须完整保留到「确实需要抢救」为止：中转站回整段 JSON 时，正文可能
            // 几十上百 KB，只留前 64KB 会截成非法 JSON，抢救直接失效。一旦解析出任何
            // 增量（started 为真）就立刻丢掉这份副本，不让它常驻内存。
            if (!started) rawBodyText += decoded;
            buffer += decoded;
            const split = splitSseEvents(buffer);
            buffer = split.rest;
            for (const eventText of split.events) {
                for (const parsed of sseParser.pushEvent(eventText)) handleChunk(parsed);
            }
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
            for (const parsed of sseParser.pushEvent(buffer)) handleChunk(parsed);
        }
        for (const parsed of sseParser.flush()) handleChunk(parsed);
    } catch (err) {
        // 什么都没收到就失败时，不能一律回退重发（红线 35）：
        // 断网 / Load failed / 超时 / 连接被重置，上游都可能已经收到并计费。
        // 只有「连接建立阶段就明确失败」这类不可能产生计费的错误才回退——
        // 这里统一按失败返回，让用户自己决定是否重试。
        const message = err instanceof Error ? err.message : String(err);
        console.warn("[simpleLLMStreamCall] stream error:", err);
        pushApiLog({
            characterName: options?.label,
            source: "background",
            model: config.defaultModel,
            messages: messages.map(m => ({ role: m.role, content: m.content })),
            rawResponse: `[请求失败] ${message}`,
        });
        return { content: null, error: `请求失败: ${message}` };
    }

    // 流正常结束但一个增量都没解析到 = 上游已经返回 200、额度已扣，绝不重发。
    // 但很多中转站不认 stream:true，是直接回一整段普通 JSON：先把原文解析一遍，
    // 能捞出正文就用，捞不出就报上游自己的错误，别把已付费的响应白白丢掉。
    if (!started) {
        const salvaged = salvageNonStreamText(rawBodyText);
        if (salvaged.content) {
            content = salvaged.content;
            reasoning = salvaged.reasoning || reasoning;
            started = true;
        } else {
            return { content: null, error: salvaged.error || "API 返回 200 但内容为空" };
        }
    }

    // 与 extractLLMContent 的收尾处理一致：正文为空时，OpenAI 兼容接口退而用思考内容
    let raw = content.trim();
    if (!raw && request.providerKind === "openai-compatible") raw = reasoning.trim();
    const finalContent = raw ? stripHallucinatedTimestamps(stripReasoningMarkup(raw)) : "";
    const wasTruncated = isTruncationFinishReason(finishReason);
    if (!finalContent) {
        const error = describeEmptyLLMResponse({}, finishReason, wasTruncated, config);
        pushApiLog({
            characterName: options?.label,
            source: "background",
            model: config.defaultModel,
            messages: messages.map(m => ({ role: m.role, content: m.content })),
            rawResponse: error,
            usage,
        });
        return { content: null, error, finishReason, wasTruncated };
    }

    pushApiLog({
        characterName: options?.label,
        source: "background",
        model: config.defaultModel,
        messages: messages.map(m => ({ role: m.role, content: m.content })),
        rawResponse: finalContent,
        usage,
    });
    return { content: finalContent, finishReason, wasTruncated };
}

/**
 * 和 simpleLLMCall 同签名、同返回；优先流式。
 *
 * 只有「接口明确不认 stream 参数」才回退非流式重发（红线 35 / 39）。
 * 断网、Load failed、超时、429、5xx、200 但零增量，上游都可能已经处理并计费，
 * 一律按失败返回，绝不自动重发。
 */
export async function simpleLLMCallPreferStream(
    config: ApiConfig,
    messages: SimpleLLMMessage[],
    options?: SimpleLLMCallOptions,
): Promise<SimpleLLMCallResult> {
    const streamed = await simpleLLMStreamCall(config, messages, options);
    if (streamed) return streamed;
    if (options?.signal?.aborted) return { content: null, error: "请求失败: 已中止" };
    return simpleLLMCall(config, messages, options);
}
