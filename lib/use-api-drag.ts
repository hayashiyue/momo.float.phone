// lib/use-api-drag.ts
// API 卡片长按拖拽归组：长按 260ms 激活拖拽幽灵浮层，松手时若落在
// 带 [data-api-drop-group] 的文件夹区域上，则把该 API 移入该文件夹。
// 纯指针事件实现，不依赖外部 DnD 库；拖拽期间只改 transform，保 60fps。

import { useCallback, useEffect, useRef, useState } from "react";

const LONG_PRESS_MS = 260;

export type ApiDragState = {
    configId: string;
    pointerId: number;
    /** 浮层左上角坐标（视口） */
    x: number;
    y: number;
    label: string;
    /** 指针当前下方的文件夹 id；null = 不在任何放置区上 */
    targetGroupId: string | null;
} | null;

export type UseApiDragOptions = {
    /** 拖拽落点变化：groupId = undefined 表示拖到「未分组」区域 */
    onDrop: (configId: string, groupId: string | undefined) => void;
};

function findDropGroupId(target: EventTarget | null): string | undefined | null {
    if (!(target instanceof Element)) return null;
    const zone = target.closest("[data-api-drop-group]");
    if (!zone) return null;
    const id = zone.getAttribute("data-api-drop-group");
    return id === "" ? undefined : id;
}

/** 指针坐标 → 最近的放置区元素（幽灵浮层 pointer-events:none，不会遮挡命中） */
function resolveDropZone(x: number, y: number): HTMLElement | null {
    if (typeof document === "undefined") return null;
    const element = document.elementFromPoint(x, y) as HTMLElement | null;
    return element?.closest("[data-api-drop-group]") as HTMLElement | null;
}

function clearDropHighlights(): void {
    if (typeof document === "undefined") return;
    document.querySelectorAll<HTMLElement>("[data-api-drop-group].is-drop-target")
        .forEach(element => element.classList.remove("is-drop-target"));
}

export function useApiDrag({ onDrop }: UseApiDragOptions) {
    const [drag, setDrag] = useState<ApiDragState>(null);
    const longPressTimer = useRef<number | null>(null);
    const startPoint = useRef<{ x: number; y: number } | null>(null);
    const activeId = useRef<string | null>(null);
    const onDropRef = useRef(onDrop);
    onDropRef.current = onDrop;

    const clearTimer = useCallback(() => {
        if (longPressTimer.current !== null) {
            window.clearTimeout(longPressTimer.current);
            longPressTimer.current = null;
        }
    }, []);

    const onPointerDown = useCallback((configId: string, label: string) => (event: React.PointerEvent) => {
        if (event.button !== 0 && event.pointerType === "mouse") return;
        activeId.current = configId;
        startPoint.current = { x: event.clientX, y: event.clientY };
        clearTimer();
        longPressTimer.current = window.setTimeout(() => {
            longPressTimer.current = null;
            const point = startPoint.current;
            if (!point) return;
            setDrag({
                configId,
                pointerId: event.pointerId,
                x: point.x,
                y: point.y,
                label,
                targetGroupId: null,
            });
            document.body.classList.add("api-drag-active");
        }, LONG_PRESS_MS);
    }, [clearTimer]);

    const onPointerMove = useCallback((event: React.PointerEvent) => {
        if (activeId.current === null) return;
        const start = startPoint.current;
        // 未激活前移动超过阈值即取消长按（视为普通滚动）
        if (!drag && start) {
            const dx = event.clientX - start.x;
            const dy = event.clientY - start.y;
            if (dx * dx + dy * dy > 100) {
                clearTimer();
                activeId.current = null;
                startPoint.current = null;
                document.body.classList.remove("api-drag-active");
                clearDropHighlights();
                return;
            }
        }
        if (!drag) return;
        // 拖拽经过时实时高亮当前指针下方的文件夹行（合并包原版的 .is-drop-target），
        // 否则用户完全看不出正在拖、会进哪个文件夹。
        const zone = resolveDropZone(event.clientX, event.clientY);
        document.querySelectorAll<HTMLElement>("[data-api-drop-group]").forEach(element => {
            element.classList.toggle("is-drop-target", element === zone);
        });
        const targetGroupId = zone ? (zone.getAttribute("data-api-drop-group") ?? "") : null;
        setDrag(prev => (prev ? { ...prev, x: event.clientX, y: event.clientY, targetGroupId } : prev));
    }, [clearTimer, drag]);

    const onPointerUp = useCallback((event: React.PointerEvent) => {
        if (!drag) {
            clearTimer();
            activeId.current = null;
            startPoint.current = null;
            return;
        }
        // 必须用 elementFromPoint 而不是 event.target：
        // iOS 触屏有隐式 pointer capture，松手时 target 永远是原卡片本身，
        // 用 target.closest() 判定会永远落空，表现为「手机上怎么拖都进不去文件夹」。
        // 幽灵浮层已设 pointer-events:none，不会遮挡命中。
        const hit = typeof document !== "undefined"
            ? document.elementFromPoint(event.clientX, event.clientY)
            : null;
        const groupId = findDropGroupId(hit);
        const id = activeId.current;
        clearTimer();
        activeId.current = null;
        startPoint.current = null;
        setDrag(null);
        clearDropHighlights();
        document.body.classList.remove("api-drag-active");
        if (id && groupId !== null) onDropRef.current(id, groupId);
    }, [clearTimer, drag]);

    useEffect(() => clearTimer, [clearTimer]);

    return { drag, onPointerDown, onPointerMove, onPointerUp };
}