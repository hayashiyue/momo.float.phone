"use client";

import { useState, useEffect, type UIEvent } from "react";
import { loadStickerPacksForCharacters, resolvePackStickerMap, type StickerPack } from "@/lib/custom-sticker-storage";
import { BUILTIN_SCREEN_EFFECTS, loadBuiltinScreenEffectSettings } from "@/lib/chat-screen-effects";

// ── Emoji categories ─────────────────────────────

const EMOJI_CATEGORIES: { name: string; emojis: string[] }[] = [
    {
        name: "常用",
        emojis: [
            "😀", "😂", "🤣", "😊", "😍", "🥰", "😘", "😜", "🤔", "😏",
            "😅", "😭", "😤", "🥺", "😳", "🤗", "😴", "🤮", "👍", "👎",
            "👏", "🙏", "💪", "❤️", "💔", "🔥", "✨", "🎉", "😎", "🤡",
        ],
    },
    {
        name: "表情",
        emojis: [
            "😀", "😃", "😄", "😁", "😆", "😅", "🤣", "😂", "🙂", "😉",
            "😊", "😇", "🥰", "😍", "🤩", "😘", "😗", "😚", "😋", "😛",
            "😜", "🤪", "😝", "🤑", "🤗", "🤭", "🤫", "🤔", "🤐", "🤨",
            "😐", "😑", "😶", "😏", "😒", "🙄", "😬", "🤥", "😌", "😔",
            "😪", "🤤", "😴", "😷", "🤒", "🤕", "🤢", "🤮", "🥵", "🥶",
            "🥴", "😵", "🤯", "🤠", "🥳", "😎", "🤓", "🧐", "😟", "😕",
        ],
    },
    {
        name: "手势",
        emojis: [
            "👋", "🤚", "✋", "🖖", "👌", "🤌", "🤏", "✌️", "🤞", "🫰",
            "🤟", "🤘", "🤙", "👈", "👉", "👆", "👇", "☝️", "👍", "👎",
            "✊", "👊", "🤛", "🤜", "👏", "🙌", "👐", "🤲", "🤝", "🙏",
            "💪", "🫶", "🫂", "💅", "🖐️", "🫴", "🫳",
        ],
    },
    {
        name: "爱心",
        emojis: [
            "❤️", "🧡", "💛", "💚", "💙", "💜", "🖤", "🤍", "🤎", "💕",
            "💞", "💓", "💗", "💖", "💘", "💝", "💔", "❤️‍🔥", "💋", "🫀",
        ],
    },
    {
        name: "动物",
        emojis: [
            "🐶", "🐱", "🐭", "🐹", "🐰", "🦊", "🐻", "🐼", "🐨", "🐯",
            "🦁", "🐮", "🐷", "🐸", "🐵", "🐔", "🐧", "🐦", "🦄", "🐝",
            "🦋", "🐌", "🐛", "🐞", "🐙", "🐠", "🐬", "🐳", "🦈", "🐊",
        ],
    },
    {
        name: "食物",
        emojis: [
            "🍎", "🍐", "🍊", "🍋", "🍌", "🍉", "🍇", "🍓", "🫐", "🍑",
            "🍒", "🥝", "🍅", "🥑", "🍕", "🍔", "🍟", "🌭", "🍿", "🧁",
            "🍩", "🍪", "🎂", "🍰", "🍫", "🍬", "☕", "🍵", "🧋", "🍺",
        ],
    },
];

// ── Props ─────────────────────────────

interface EmojiPanelProps {
    onSelect: (emoji: string) => void;
    /** 点击「特效」栏的特效表情：以该文本为消息内容直接发送并播放全屏特效 */
    onEffectSend?: (text: string) => void;
}

export function EmojiPanel({ onSelect, onEffectSend }: EmojiPanelProps) {
    const [emojiCategory, setEmojiCategory] = useState(0);
    // 特效栏只显示启用中的内置特效；面板挂载时读取一次即可
    const [enabledEffects] = useState(() => {
        if (!onEffectSend) return [];
        const settings = loadBuiltinScreenEffectSettings();
        return BUILTIN_SCREEN_EFFECTS.filter(effect => settings[effect.type].enabled);
    });
    const effectCategoryIndex = EMOJI_CATEGORIES.length;
    const showEffectTab = enabledEffects.length > 0;

    return (
        <div className="h-[220px] flex flex-col">
            <div className="flex gap-0.5 px-2 py-1 overflow-x-auto shrink-0 hide-scrollbar">
                {showEffectTab && (
                    <button
                        onClick={() => setEmojiCategory(effectCategoryIndex)}
                        className="emoji-category-pill"
                        {...(emojiCategory === effectCategoryIndex ? { "data-active": "" } : {})}
                    >特效</button>
                )}
                {EMOJI_CATEGORIES.map((cat, i) => (
                    <button
                        key={i}
                        onClick={() => setEmojiCategory(i)}
                        className="emoji-category-pill"
                        {...(emojiCategory === i ? { "data-active": "" } : {})}
                    >{cat.name}</button>
                ))}
            </div>
            {emojiCategory === effectCategoryIndex && showEffectTab ? (
                <div className="flex-1 overflow-auto px-2 py-1 grid grid-cols-4 gap-1.5 content-start hide-scrollbar">
                    {enabledEffects.map(effect => (
                        <button
                            key={effect.type}
                            onClick={() => onEffectSend?.(effect.icon)}
                            className="emoji-effect-tile"
                            title={effect.name}
                        >
                            <span className="emoji-effect-tile-icon">{effect.icon}</span>
                            <span className="emoji-effect-tile-name">{effect.name}</span>
                        </button>
                    ))}
                </div>
            ) : (
                <div className="flex-1 overflow-auto px-2 py-1 grid grid-cols-8 gap-0.5 content-start hide-scrollbar">
                    {EMOJI_CATEGORIES[emojiCategory].emojis.map((emoji, i) => (
                        <button
                            key={i}
                            onClick={() => onSelect(emoji)}
                            className="border-none bg-transparent ts-18 cursor-pointer p-0.5 rounded-lg flex items-center justify-center aspect-square"
                        >{emoji}</button>
                    ))}
                </div>
            )}
        </div>
    );
}

// ── Sticker Panel ─────────────────────────────

interface StickerPanelProps {
    onSend: (name: string, stickerUrl?: string) => void;
    characterId?: string;
    characterIds?: string[];
}

/** 表情包网格每次展示的张数：私改.md 第 18 条，按可见窗口分批，滚到底再追加。 */
const STICKER_VISIBLE_STEP = 35;

export function StickerPanel({ onSend, characterId, characterIds }: StickerPanelProps) {
    const [stickerPacks, setStickerPacks] = useState<StickerPack[]>([]);
    const [activePackId, setActivePackId] = useState<string | null>(null);
    // 两层结构：packId → stickerId → dataUrl。只保留当前激活图集那一层，
    // 切换图集时整体替换，避免切过的每个图集 Base64 永久累加在内存里。
    const [packUrlMap, setPackUrlMap] = useState<Record<string, Record<string, string>>>({});
    const [visibleStickerLimit, setVisibleStickerLimit] = useState(STICKER_VISIBLE_STEP);

    useEffect(() => {
        const ids = characterIds && characterIds.length > 0 ? characterIds : characterId ? [characterId] : [];
        if (ids.length === 0) {
            setStickerPacks([]);
            setActivePackId(null);
            setPackUrlMap({});
            return;
        }
        const packs = loadStickerPacksForCharacters(ids).filter(pack => pack.stickers.length > 0);
        setStickerPacks(packs);
        setActivePackId(prev => (prev && packs.some(pack => pack.id === prev) ? prev : packs[0]?.id ?? null));
    }, [characterId, characterIds]);

    // 必须先于下面两个 useEffect 声明：它们都直接引用 activePack，
    // 声明放在后面会触发 TDZ（Block-scoped variable used before its declaration）。
    const activePack = stickerPacks.find(pack => pack.id === activePackId) ?? stickerPacks[0] ?? null;

    // 私改.md 第 18 条：只加载当前激活图集，不一次性把全部图集的 base64 塞进内存。
    // 图集多、表情多的时候，一次性 Promise.all 全部图集足以把 iOS 堆顶穿
    // （切出聊天室点插件就闪退的来源之一）。
    useEffect(() => {
        if (!activePack) {
            setPackUrlMap({});
            return;
        }
        let cancelled = false;
        let retryTimer: ReturnType<typeof setTimeout> | null = null;
        const load = (attempt: number) => {
            resolvePackStickerMap(activePack)
                .then(map => {
                    if (cancelled) return;
                    if (Object.keys(map).length === 0 && attempt < 2) {
                        // 读到空表多半是 IDB 水合/连接重建未完成：延迟重试一次。
                        retryTimer = setTimeout(() => load(attempt + 1), 400);
                        return;
                    }
                    // 整体替换而不是合并：只保留当前激活图集，切走后旧图集的 Base64 立即释放
                    setPackUrlMap({ [activePack.id]: map });
                })
                .catch(() => {
                    if (cancelled) return;
                    // 失败不清空已有图集：清成 {} 会让整本表情一起消失（要么全出、要么全没），
                    // 保留上一次成功的结果，并延迟重试一次。
                    if (attempt < 2) {
                        retryTimer = setTimeout(() => load(attempt + 1), 400);
                        return;
                    }
                    setPackUrlMap(prev => (prev[activePack.id] ? prev : {}));
                });
        };
        load(0);
        return () => {
            cancelled = true;
            if (retryTimer) clearTimeout(retryTimer);
        };
    }, [activePack]);

    // 切换图集时把可见窗口收回第一批，避免上一图集滚出来的大窗口带过来
    useEffect(() => {
        setVisibleStickerLimit(STICKER_VISIBLE_STEP);
    }, [activePackId]);

    // 距底 160px 内自动追加一批。必须判上限：iOS 触底回弹会连续触发 scroll，
    // 不拦的话每次回弹都 +35 触发一次多余 setState。
    const handleStickerScroll = (event: UIEvent<HTMLDivElement>) => {
        if (!activePack || visibleStickerLimit >= activePack.stickers.length) return;
        const el = event.currentTarget;
        if (el.scrollTop + el.clientHeight >= el.scrollHeight - 160) {
            setVisibleStickerLimit(current => current + STICKER_VISIBLE_STEP);
        }
    };


    return (
        <div className="h-[220px] flex flex-col">
            {stickerPacks.length > 0 && (
                <div className="flex gap-0.5 px-2 py-1 overflow-x-auto shrink-0 hide-scrollbar">
                    {stickerPacks.map(pack => (
                        <button
                            key={pack.id}
                            onClick={() => setActivePackId(pack.id)}
                            className="emoji-category-pill"
                            {...(activePack?.id === pack.id ? { "data-active": "" } : {})}
                        >
                            {pack.name}
                        </button>
                    ))}
                </div>
            )}
            <div
                className="flex-1 overflow-auto p-2 grid grid-cols-5 gap-1 content-start hide-scrollbar"
                onScroll={handleStickerScroll}
            >
                {!activePack && (
                    <div className="col-span-5 flex items-center justify-center text-[var(--c-text-muted)] ts-12 py-8">
                        暂无表情包，请在角色设置里上传或绑定。
                    </div>
                )}
                {activePack?.stickers.slice(0, visibleStickerLimit).map(sticker => {
                    const url = packUrlMap[activePack.id]?.[sticker.id];
                    return (
                        <button
                            key={`${activePack.id}:${sticker.id}`}
                            onClick={() => onSend(sticker.name, url)}
                            title={sticker.name}
                            className="border-none bg-transparent cursor-pointer p-1 rounded-lg flex flex-col items-center justify-start gap-0.5 min-h-[62px] min-w-0 overflow-hidden"
                        >
                            <div className="w-9 h-9 flex items-center justify-center shrink-0">
                                {url ? (
                                    <img src={url} alt={sticker.name} referrerPolicy="no-referrer" loading="lazy" className="w-9 h-9 object-contain" decoding="async" />
                                ) : (
                                    <span className="ts-9 text-[var(--c-text)] max-w-full truncate">{sticker.name}</span>
                                )}
                            </div>
                            <span className="ts-9 leading-tight text-[var(--c-text)] opacity-75 w-full text-center truncate">
                                {sticker.name}
                            </span>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}
