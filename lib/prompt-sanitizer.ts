import { parseStateValues } from "./state-value-parser";

export function stripStateAndInnerForPrompt(text: string): string {
    if (!text) return "";
    // 入口短路：状态栏/内心/状态值标记都以 "[" 开头。无 "[" 时 parseStateValues 的
    // cleanText 等价于 text.trim()，两个标记 replace 均为空操作，
    // 因此这里只需保留原函数末尾的 trim 与多空行折叠，返回值逐字一致。
    if (!text.includes("[")) return text.replace(/\n{3,}/g, "\n\n").trim();
    const withoutState = parseStateValues(text).cleanText;
    return withoutState
        .replace(/\[状态栏\][\s\S]*?\[\/状态栏\]/g, "")
        .replace(/\[内心\][\s\S]*?\[\/内心\]/g, "")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}
