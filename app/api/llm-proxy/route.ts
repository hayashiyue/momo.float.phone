// app/api/llm-proxy/route.ts
// LLM 服务端转发：供浏览器 CORS 被挡（Load failed）的渠道使用。
//
// 背景：小手机是浏览器/PWA，请求受同源策略限制；Chatbox、RikkaHub 这类原生 App
// 走系统网络栈，不受 CORS 约束，所以「App 能连、小手机连不上」的差异全在这里。
// 由服务端代发即可绕开，代价是 API Key 会经过本站函数、且受平台函数时长限制，
// 因此只在单个 API 配置里显式开启（serverProxy），默认仍走直连。
//
// 这是一个通用转发端点：目标地址、请求头、请求体都由调用方给出，原样转发。

import { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

type ProxyBody = {
    url?: unknown;
    method?: unknown;
    headers?: unknown;
    body?: unknown;
};

const ALLOWED_METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: NextRequest) {
    let payload: ProxyBody;
    try {
        payload = await request.json() as ProxyBody;
    } catch {
        return new Response(JSON.stringify({ error: "请求体不是合法 JSON" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
        });
    }

    const targetUrl = typeof payload.url === "string" ? payload.url.trim() : "";
    if (!targetUrl) {
        return new Response(JSON.stringify({ error: "缺少目标地址 url" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
        });
    }

    let parsed: URL;
    try {
        parsed = new URL(targetUrl);
    } catch {
        return new Response(JSON.stringify({ error: "目标地址不合法" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
        });
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return new Response(JSON.stringify({ error: "只支持 http/https 目标" }), {
            status: 400,
            headers: { "Content-Type": "application/json" },
        });
    }

    const forwardHeaders: Record<string, string> = {};
    if (isPlainObject(payload.headers)) {
        for (const [key, value] of Object.entries(payload.headers)) {
            if (typeof value === "string") forwardHeaders[key] = value;
        }
    }
    // 由本函数自行协商压缩与长度，避免透传上游不认的头
    delete forwardHeaders["host"];
    delete forwardHeaders["content-length"];
    delete forwardHeaders["accept-encoding"];
    delete forwardHeaders["connection"];

    // 拉取模型列表、测试连接都是 GET，写死 POST 会让这些请求在服务端转发下继续失败。
    const method = typeof payload.method === "string" && ALLOWED_METHODS.has(payload.method.toUpperCase())
        ? payload.method.toUpperCase()
        : "POST";
    const bodyText = typeof payload.body === "string" ? payload.body : "";
    const hasBody = method !== "GET" && method !== "HEAD" && bodyText.length > 0;

    try {
        const upstream = await fetch(parsed.toString(), {
            method,
            headers: forwardHeaders,
            body: hasBody ? bodyText : undefined,
        });

        // 原样流式回传：SSE 增量必须边到边推，攒完再发会让长生成在客户端看起来像卡死。
        const responseHeaders = new Headers();
        const contentType = upstream.headers.get("content-type");
        if (contentType) responseHeaders.set("Content-Type", contentType);
        responseHeaders.set("Cache-Control", "no-store");
        return new Response(upstream.body, {
            status: upstream.status,
            headers: responseHeaders,
        });
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        return new Response(JSON.stringify({ error: `转发失败: ${detail}` }), {
            status: 502,
            headers: { "Content-Type": "application/json" },
        });
    }
}
