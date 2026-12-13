// lib/perf-trace.ts
// 生成链路耗时打点：只存最近 20 次，纯内存，不落盘。
//
// 用途：iOS PWA 没有控制台，「卡了多少秒」以前只能靠秒表估。这里把一次生成
// 切成「本地准备」与「API 网络」两段，本地段再细分为 时间线 / 短记 / 记忆 / 组装，
// 哪一段慢一眼可见：
//   本地段慢 = 手机主线程被占满（按钮点不动、可能闪退）
//   网络段慢 = 中转站或模型在思考，与手机无关
//
// 硬约束：全程 try/catch 包裹，绝不向调用方抛异常——打点是诊断工具，
// 不能因为它自己出错影响主流程。

export type PerfTraceSegmentKey = "timeline" | "shortTerm" | "memory" | "assemble";

export type PerfTraceChannel = "chat" | "qa";

export type PerfTrace = {
    /** 唯一 id：生成开始先落一条 pending，结束时用同一个 id 原地更新 */
    id: string;
    /** 分桶：聊天室与工坊各占 20 条，互不挤占 */
    channel: PerfTraceChannel;
    /** true = 已开始但还没结束（若重开后仍是 true，说明那次生成中途闪退了） */
    pending?: boolean;
    /** 记录时刻（毫秒时间戳） */
    at: number;
    /** 来源：单聊 / 群聊 / 工坊 / 后台总结等，直接展示给用户看 */
    source: string;
    /** 房间**存量**消息总数。只是参考底数，与模型这次实际看到的条数无关 */
    roomCount: number;
    /** 本地准备各段耗时（毫秒） */
    segments: Record<PerfTraceSegmentKey, number>;
    /** 记忆段里「等向量 API」的网络耗时（毫秒，已从 segments.memory 中扣除） */
    memoryNetMs?: number;
    /** 本地准备总耗时 = 各段之和（毫秒） */
    localMs: number;
    /** 请求发出到响应返回的总耗时（毫秒）；未发出时为 null */
    apiMs: number | null;
    /** 是否异常收尾（报错 / 用户停止） */
    aborted: boolean;
    /** 房间名（群聊 / 角色名），用于区分是哪一次生成 */
    roomName?: string;
    /** 这次实际送进 Prompt 的聊天消息条数（短期记忆截断后的窗口大小） */
    pickedCount?: number;
    /** 这次发出去的 LLM 消息总段数（= llmMessages.length，含 system 与历史） */
    promptMessageCount?: number;
    /** 当前预设名（用户自己起的，可能很长，展示时不截断） */
    presetName?: string;
    /** 预设占用字符数 */
    presetChars?: number;
    /** 命中的世界书，逐本记录名称与字符数——用户要据此判断留哪本、删哪本 */
    worldBooks?: { name: string; chars: number }[];
    /** 本轮实际注入的世界书字数（与上面「全书字数」区分：后者含未触发的条目） */
    worldBookInjectedChars?: number;
    /** 规模账单（字符数，中文约 1 字符 ≈ 1 token） */
    chars?: {
        total: number;
        preset: number;
        worldBook: number;
        memory: number;
        historyAndRecent: number;
    };
};

const MAX_TRACES_PER_CHANNEL = 20;
// 持久化：闪退后重开小手机，之前那几次记录必须还在。
// 用 localStorage 而不是 kv-db：写要同步完成——异步落盘的话，进程被杀之前
// 那次写可能根本没执行，等于没做。单次写入约 15KB，发生在生成开始与结束两个
// 低频时点，不是高频路径。
const STORAGE_KEY = "ai_phone_perf_traces_v1";

const _buckets: Record<PerfTraceChannel, PerfTrace[]> = { chat: [], qa: [] };
const _listeners = new Set<() => void>();
let _loadedFromStorage = false;

function notify(): void {
    _listeners.forEach(fn => {
        try { fn(); } catch { /* 单个订阅者出错不影响其它人 */ }
    });
}

function safeMs(value: unknown): number {
    const n = typeof value === "number" && Number.isFinite(value) ? value : 0;
    return Math.max(0, Math.round(n));
}

/** 从 localStorage 恢复一次；坏数据直接丢弃，绝不因为存档损坏拖垮打点器 */
function ensureLoaded(): void {
    if (_loadedFromStorage) return;
    _loadedFromStorage = true;
    try {
        if (typeof window === "undefined") return;
        const raw = window.localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object") return;
        const record = parsed as Record<string, unknown>;
        for (const channel of ["chat", "qa"] as const) {
            const list = record[channel];
            if (!Array.isArray(list)) continue;
            const valid = list.filter((item): item is PerfTrace => (
                Boolean(item) && typeof item === "object"
                && typeof (item as PerfTrace).id === "string"
                && typeof (item as PerfTrace).at === "number"
            ));
            _buckets[channel] = valid.slice(-MAX_TRACES_PER_CHANNEL);
        }
    } catch {
        /* 存档损坏：当作没有记录，不影响本次运行 */
    }
}

function persist(): void {
    try {
        if (typeof window === "undefined") return;
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(_buckets));
    } catch {
        /* 配额满或隐私模式：打点落不了盘，但不影响主流程 */
    }
}

/**
 * 记一条打点，或按 id 原地更新已有那条。
 *
 * 用法（防闪退丢记录）：生成开始时先 recordPerfTrace 一条 pending: true，
 * 结束时用同一个 id 再调一次把 apiMs / pending 补上。中途进程被杀，
 * 那条 pending 记录已经同步落盘，重开后能看到「开始了但没结束」。
 *
 * 任何异常都静默吞掉，绝不影响主流程。
 */
export function recordPerfTrace(entry: PerfTrace): void {
    try {
        if (!entry || typeof entry !== "object") return;
        if (typeof entry.id !== "string" || !entry.id) return;
        ensureLoaded();
        const channel: PerfTraceChannel = entry.channel === "qa" ? "qa" : "chat";
        const segments: Record<PerfTraceSegmentKey, number> = {
            timeline: safeMs(entry.segments?.timeline),
            shortTerm: safeMs(entry.segments?.shortTerm),
            memory: safeMs(entry.segments?.memory),
            assemble: safeMs(entry.segments?.assemble),
        };
        // 总耗时以各段之和为准：调用方传错也不会出现「总比各段之和小」的矛盾数字
        const localMs = segments.timeline + segments.shortTerm + segments.memory + segments.assemble;
        const normalized: PerfTrace = {
            id: entry.id,
            channel,
            pending: entry.pending === true,
            at: typeof entry.at === "number" && Number.isFinite(entry.at) ? entry.at : Date.now(),
            source: String(entry.source || "未知"),
            roomCount: safeMs(entry.roomCount),
            segments,
            memoryNetMs: typeof entry.memoryNetMs === "number" ? safeMs(entry.memoryNetMs) : undefined,
            localMs,
            apiMs: typeof entry.apiMs === "number" && Number.isFinite(entry.apiMs) ? safeMs(entry.apiMs) : null,
            aborted: entry.aborted === true,
            roomName: typeof entry.roomName === "string" ? entry.roomName : undefined,
            pickedCount: typeof entry.pickedCount === "number" ? safeMs(entry.pickedCount) : undefined,
            promptMessageCount: typeof entry.promptMessageCount === "number" ? safeMs(entry.promptMessageCount) : undefined,
            presetName: typeof entry.presetName === "string" ? entry.presetName : undefined,
            presetChars: typeof entry.presetChars === "number" ? safeMs(entry.presetChars) : undefined,
            worldBooks: Array.isArray(entry.worldBooks)
                ? entry.worldBooks
                    .filter((book): book is { name: string; chars: number } => Boolean(book) && typeof book.name === "string")
                    .map(book => ({ name: book.name, chars: safeMs(book.chars) }))
                : undefined,
            worldBookInjectedChars: typeof entry.worldBookInjectedChars === "number"
                ? safeMs(entry.worldBookInjectedChars)
                : undefined,
            chars: entry.chars ? {
                total: safeMs(entry.chars.total),
                preset: safeMs(entry.chars.preset),
                worldBook: safeMs(entry.chars.worldBook),
                memory: safeMs(entry.chars.memory),
                historyAndRecent: safeMs(entry.chars.historyAndRecent),
            } : undefined,
        };
        const bucket = _buckets[channel];
        const existingIndex = bucket.findIndex(item => item.id === normalized.id);
        if (existingIndex >= 0) bucket[existingIndex] = normalized;
        else bucket.push(normalized);
        while (bucket.length > MAX_TRACES_PER_CHANNEL) bucket.shift();
        persist();
        notify();
    } catch {
        /* 打点失败不影响主流程 */
    }
}

/** 生成开始时调用：拿一个唯一 id，后续结束/报错都用它原地更新 */
export function createPerfTraceId(channel: PerfTraceChannel): string {
    return `${channel}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
}

/** 某个桶最近若干条，最新在前 */
export function getPerfTraces(channel: PerfTraceChannel = "chat", limit = MAX_TRACES_PER_CHANNEL): PerfTrace[] {
    try {
        ensureLoaded();
        return _buckets[channel].slice(-Math.max(1, limit)).reverse();
    } catch {
        return [];
    }
}

/** 清空某个桶（不传则清全部） */
export function clearPerfTraces(channel?: PerfTraceChannel): void {
    try {
        ensureLoaded();
        if (channel) _buckets[channel].length = 0;
        else { _buckets.chat.length = 0; _buckets.qa.length = 0; }
        persist();
        notify();
    } catch {
        /* ignore */
    }
}

export function subscribePerfTraces(fn: () => void): () => void {
    _listeners.add(fn);
    return () => {
        _listeners.delete(fn);
    };
}

/** 单个本地分段达到这个值就标红：>=500ms 已足以让 iOS 上的点击排不进事件循环 */
export const PERF_TRACE_SLOW_SEGMENT_MS = 500;
/** 本地总耗时达到这个值整条标红 */
export const PERF_TRACE_SLOW_TOTAL_MS = 500;

function fmtClock(at: number): string {
    try {
        const d = new Date(at);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    } catch {
        return "--";
    }
}

export function formatPerfMs(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

/** 字符数 → 估算 token 数（中文约 1 字 ≈ 0.8 tok，取整到整数，够判断取舍） */
function charsToTok(chars: number): number {
    if (!Number.isFinite(chars) || chars <= 0) return 0;
    return Math.round(chars * 0.8);
}

/** token 数的显示：千位以下直接给数字，以上给一位小数的 k */
function fmtTok(tokens: number): string {
    if (!Number.isFinite(tokens) || tokens <= 0) return "0";
    return tokens < 1000 ? `${Math.round(tokens)}` : `${(tokens / 1000).toFixed(1)}k`;
}

/**
 * 名字不做截断：预设与世界书的名称都是用户自己起的，长短都必须看全，
 * 否则「到底是哪一本占了大头」就判断不出来。界面上预设名走 <pre> 的
 * pre-wrap 自然折行、世界书明细走 flex 分栏（token 列定宽 + 书名列
 * overflow-wrap: anywhere），两者都不会截断或加省略号。
 */

/**
 * 单条诊断拆成可分别渲染的几段，供界面把折叠插到对应位置：
 * 耗时概览 / 预设行 / 世界书行 / 尾部两项。
 * 复制文本由 buildPerfTraceCopyLines 拼装，**不含**预设名与世界书明细。
 */
export type PerfTraceSection = {
    /** 房间、条数、四段耗时、等待模型 */
    header: string[];
    /** 预设那一行（只有 token，不含名字）；没有预设时为 null */
    presetLine: string | null;
    presetName: string | null;
    /** 世界书那一行（token + 本数） */
    worldBookLine: string | null;
    /** 逐本世界书明细。拆成结构而不是拼死的字符串——界面要用 flex 左右分栏渲染，
        书名折行时才能保持悬挂缩进，不会折回第 0 列跟下一条撞在一起。 */
    worldBookDetail: { tok: string; name: string }[];
    /** 记忆、聊天记录 */
    footer: string[];
};

function buildPerfTraceSection(trace: PerfTrace): PerfTraceSection {
    const seg = trace.segments;
    const mark = (v: number) => `${v}ms${v >= PERF_TRACE_SLOW_SEGMENT_MS ? "*" : ""}`;
    const localMark = trace.localMs >= PERF_TRACE_SLOW_TOTAL_MS ? "*" : "";
    const header: string[] = [];
    const footer: string[] = [];

    if (trace.pickedCount != null) {
        const segs = trace.promptMessageCount != null ? `（${trace.promptMessageCount} 段）` : "";
        header.push(`带入对话：${trace.pickedCount} 条${segs}`);
    }
    if (trace.roomCount > 0) header.push(`房间共：${trace.roomCount} 条`);
    header.push(`手机准备：${trace.localMs}ms${localMark}`);
    header.push(`  扫描其它应用 ${mark(seg.timeline)}`);
    header.push(`  取聊天记录 ${mark(seg.shortTerm)}`);
    // 向量召回的等待时间单独标注：它属于「等服务器」而不是「手机被占」，
    // 混在本地耗时里会让人误判成手机卡顿。
    header.push(trace.memoryNetMs && trace.memoryNetMs > 0
        ? `  查记忆 ${mark(seg.memory)}（另等向量 API ${formatPerfMs(trace.memoryNetMs)}）`
        : `  查记忆 ${mark(seg.memory)}`);
    header.push(`  拼提示词 ${mark(seg.assemble)}`);
    header.push(`等待模型：${trace.pending ? "请求中（若停在此态说明期间闪退）" : trace.apiMs == null ? "未返回" : formatPerfMs(trace.apiMs)}${trace.aborted ? "（异常收尾）" : ""}`);

    let presetLine: string | null = null;
    let presetName: string | null = null;
    let worldBookLine: string | null = null;
    const worldBookDetail: { tok: string; name: string }[] = [];

    const c = trace.chars;
    if (c) {
        header.push(`提示词：${fmtTok(charsToTok(c.total))} tok`);
        // 数字写在行首：换行只发生在行尾，放开头就永远不会被拆成两截
        if (trace.presetName) {
            presetLine = `  预设 ${fmtTok(charsToTok(trace.presetChars ?? c.preset))} tok`;
            presetName = trace.presetName;
        } else if (c.preset > 0) {
            presetLine = `  预设 ${fmtTok(charsToTok(c.preset))} tok`;
        }
        if (trace.worldBooks && trace.worldBooks.length > 0) {
            // 两个数并列：前者是本轮真正注入的（能指导取舍），后者是绑定书总字数（参考）。
            // 只显示总字数会让人以为「世界书吃了 50k」，其实大半条目没触发。
            const injected = trace.worldBookInjectedChars;
            const totalBookChars = trace.worldBooks.reduce((sum, book) => sum + book.chars, 0);
            worldBookLine = injected != null
                ? `  世界书 ${fmtTok(charsToTok(injected))} tok（注入）· ${trace.worldBooks.length} 本 · 全书 ${fmtTok(charsToTok(totalBookChars))} tok`
                : `  世界书 ${fmtTok(charsToTok(c.worldBook))} tok · ${trace.worldBooks.length} 本`;
            for (const book of trace.worldBooks) {
                worldBookDetail.push({ tok: fmtTok(charsToTok(book.chars)), name: book.name });
            }
        } else if (c.worldBook > 0) {
            worldBookLine = `  世界书 ${fmtTok(charsToTok(c.worldBook))} tok`;
        }
        footer.push(`  记忆 ${fmtTok(charsToTok(c.memory))} tok`);
        // 工坊没有独立的聊天记录段：它的上下文里混着对话、工具结果与附件，
        // 标成「聊天记录」会让人误以为只算对话气泡。
        footer.push(trace.channel === "qa"
            ? `  对话与工具上下文 ${fmtTok(charsToTok(c.historyAndRecent))} tok`
            : `  聊天记录 ${fmtTok(charsToTok(c.historyAndRecent))} tok`);
    }

    return { header, presetLine, presetName, worldBookLine, worldBookDetail, footer };
}

/** 供界面分段渲染（在预设 / 世界书行下方各插一个折叠） */
export function getPerfTraceSection(trace: PerfTrace): PerfTraceSection {
    try {
        return buildPerfTraceSection(trace);
    } catch {
        return { header: [], presetLine: null, presetName: null, worldBookLine: null, worldBookDetail: [], footer: [] };
    }
}

/**
 * 单条概览诊断（复制用）：房间、条数、四段耗时、API、各部分 token 合计。
 * **不含**预设名与逐本世界书明细——名字太长，复制出来没必要，
 * 那两部分在界面上单独折叠展开查看。
 */
export function formatSinglePerfTraceForCopy(trace: PerfTrace, index?: number): string {
    try {
        const prefix = index == null ? "#" : `#${index + 1} `;
        const section = buildPerfTraceSection(trace);
        const lines = [
            `${prefix}${trace.roomName || trace.source} · ${fmtClock(trace.at)}`,
            ...section.header,
        ];
        if (section.presetLine) lines.push(section.presetLine);
        if (section.worldBookLine) lines.push(section.worldBookLine);
        lines.push(...section.footer);
        return lines.join("\n");
    } catch {
        return "[耗时打点] 本条格式化失败";
    }
}

/**
 * 格式化为可直接粘贴给 AI 的纯文本。
 * 每条一段完整诊断，含来源、房间名、总条数 → 选入条数、本地各段与 API 网络耗时、规模账单。
 */
export function formatPerfTracesForCopy(channel: PerfTraceChannel = "chat", limit = MAX_TRACES_PER_CHANNEL): string {
    try {
        const list = getPerfTraces(channel, limit);
        if (list.length === 0) return "[耗时打点] 暂无记录";
        const label = channel === "qa" ? "工坊" : "聊天室";
        const header = `[耗时打点·${label}] 最近 ${list.length} 次 | 本地=手机准备耗时（慢就会点不动/闪退），API=等服务器返回 | 本地段 >=${PERF_TRACE_SLOW_SEGMENT_MS}ms 标 *`;
        const blocks = list.map((t, i) => formatSinglePerfTraceForCopy(t, i));
        return [header, ...blocks].join("\n\n");
    } catch {
        return "[耗时打点] 格式化失败";
    }
}
