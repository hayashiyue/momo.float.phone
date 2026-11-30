// ── 工坊可调偏好（叶子模块，避免循环依赖）─────────────
// 单页读取字符数：答疑文档翻页、本机内容/创作指南翻页、仓库文件单次读取共用。
// 走 kv-db + registerKvMigration，并在 data-management/modules.ts 的 settings
// 主模块登记键名——否则「缓存与未分类数据」的 includeAll 清理会把它扫走，
// 用户手动调过的值会被悄悄重置回默认。

import { kvGet, kvRemove, kvSet, registerKvMigration } from "./kv-db";

/** kv 优先、localStorage 兜底（兼容尚未迁移的旧值） */
function readPref(key: string): string | null {
    try {
        const raw = kvGet(key);
        if (raw !== null && raw !== undefined) return raw;
    } catch {
        // ignore
    }
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writePref(key: string, value: string | null): void {
    try {
        if (value === null) {
            kvRemove(key);
            try { localStorage.removeItem(key); } catch { /* ignore */ }
        } else {
            kvSet(key, value);
            try { localStorage.setItem(key, value); } catch { /* ignore */ }
        }
    } catch {
        // ignore
    }
}

const QA_PAGE_CHARS_KEY = "ai_phone_qa_page_chars";
const QA_MAX_OUTPUT_TOKENS_KEY = "ai_phone_qa_max_output_tokens";
const QA_MAX_ROUNDS_KEY = "ai_phone_qa_max_rounds";
registerKvMigration(QA_PAGE_CHARS_KEY);
registerKvMigration(QA_MAX_OUTPUT_TOKENS_KEY);
registerKvMigration(QA_MAX_ROUNDS_KEY);

export const QA_DEFAULT_PAGE_CHARS = 90_000;
export const QA_PAGE_CHARS_MIN = 2_000;
export const QA_PAGE_CHARS_MAX = 100_000;

export function getQaPageChars(): number {
    try {
        const raw = Number(readPref(QA_PAGE_CHARS_KEY));
        if (Number.isFinite(raw) && raw >= QA_PAGE_CHARS_MIN && raw <= QA_PAGE_CHARS_MAX) return Math.floor(raw);
    } catch {
        // ignore
    }
    return QA_DEFAULT_PAGE_CHARS;
}

/** 设置单页读取字符数（null = 恢复默认） */
export function setQaPageChars(chars: number | null): void {
    try {
        if (chars == null) writePref(QA_PAGE_CHARS_KEY, null);
        else {
            const clamped = Math.min(QA_PAGE_CHARS_MAX, Math.max(QA_PAGE_CHARS_MIN, Math.floor(chars)));
            writePref(QA_PAGE_CHARS_KEY, String(clamped));
        }
    } catch {
        // ignore
    }
}

// 单次最大输出 token（物理护栏）：设置后工坊每次请求带 max_tokens，超长输出被服务端
// 安全截断而不是把连接拖崩；引擎会把该预算写进系统提示，并在截断后自动续接。
// 默认 16000；存 "0" 表示用户显式选择不传该参数（兼容不支持 max_tokens 的模型/中转）。
// localStorage 键 ai_phone_qa_max_output_tokens 覆盖（调参/测试用）。
export const QA_DEFAULT_MAX_OUTPUT_TOKENS = 16_000;
export const QA_MAX_OUTPUT_TOKENS_MIN = 256;
export const QA_MAX_OUTPUT_TOKENS_MAX = 1_000_000;

export function getQaMaxOutputTokens(): number | null {
    try {
        const stored = readPref(QA_MAX_OUTPUT_TOKENS_KEY);
        if (stored === "0") return null; // 显式不传
        const raw = Number(stored);
        if (Number.isFinite(raw) && raw >= QA_MAX_OUTPUT_TOKENS_MIN && raw <= QA_MAX_OUTPUT_TOKENS_MAX) return Math.floor(raw);
    } catch {
        // ignore
    }
    return QA_DEFAULT_MAX_OUTPUT_TOKENS;
}

/** 设置单次最大输出 token：null = 恢复默认；0 = 显式不传该参数 */
export function setQaMaxOutputTokens(tokens: number | null): void {
    try {
        if (tokens == null) writePref(QA_MAX_OUTPUT_TOKENS_KEY, null);
        else if (tokens === 0) writePref(QA_MAX_OUTPUT_TOKENS_KEY, "0");
        else {
            const clamped = Math.min(QA_MAX_OUTPUT_TOKENS_MAX, Math.max(QA_MAX_OUTPUT_TOKENS_MIN, Math.floor(tokens)));
            writePref(QA_MAX_OUTPUT_TOKENS_KEY, String(clamped));
        }
    } catch {
        // ignore
    }
}

// 单轮工具调用上限：一次提问里 agent 最多连续执行多少轮工具，用完提示「回复继续」。
// localStorage 键 ai_phone_qa_max_rounds 覆盖（调参/测试用）。
export const QA_DEFAULT_MAX_ROUNDS = 20;
export const QA_MAX_ROUNDS_MIN = 1;
export const QA_MAX_ROUNDS_MAX = 50;

export function getQaMaxRounds(): number {
    try {
        const raw = Number(readPref(QA_MAX_ROUNDS_KEY));
        if (Number.isFinite(raw) && raw >= QA_MAX_ROUNDS_MIN && raw <= QA_MAX_ROUNDS_MAX) return Math.floor(raw);
    } catch {
        // ignore
    }
    return QA_DEFAULT_MAX_ROUNDS;
}

/** 设置单轮工具调用上限（null = 恢复默认） */
export function setQaMaxRounds(rounds: number | null): void {
    try {
        if (rounds == null) writePref(QA_MAX_ROUNDS_KEY, null);
        else {
            const clamped = Math.min(QA_MAX_ROUNDS_MAX, Math.max(QA_MAX_ROUNDS_MIN, Math.floor(rounds)));
            writePref(QA_MAX_ROUNDS_KEY, String(clamped));
        }
    } catch {
        // ignore
    }
}
