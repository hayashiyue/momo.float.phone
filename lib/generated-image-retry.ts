import { saveChatImageToIndexedDB } from "./chat-asset-storage";
import { syncChatGeneratedImagePromptText, updateChatMessage, type ChatMessage } from "./chat-storage";
import { generatedImageFilename, generateImageFromConfiguredApi } from "./image-generation-service";
import { updateMomentPost } from "./moments-storage";
import type { MomentPost } from "./moments-types";

function errorToMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function dispatchChatMessagesUpdated(sessionId: string, message: ChatMessage): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent("chat-messages-updated", {
        detail: { sessionId, message },
    }));
}

function dispatchMomentsUpdated(): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent("moments-updated"));
}

export function createPendingChatGeneratedImageData(
    mediaData: ChatMessage["mediaData"] | undefined,
    description?: string,
): ChatMessage["mediaData"] {
    const label = (description || mediaData?.label || "").trim();
    return {
        ...mediaData,
        label,
        imageGenerationStatus: "pending",
        imageGenerationError: undefined,
    };
}

export function isPendingChatGeneratedImageMessage(message: Pick<ChatMessage, "mediaType" | "mediaData">): boolean {
    return message.mediaType === "image" && message.mediaData?.imageGenerationStatus === "pending";
}

// 每张待生成图片自己的取消控制器。与「本轮 generationGuard.signal」是两个独立信号：
// 点聊天室停止会中断本轮全部生图，点气泡右上角小叉号只中断这一张。
const activeImageGenerations = new Map<string, AbortController>();

/**
 * 取消某一张待生成图片。
 * 不写 failed 状态、不弹红字报错：把状态清回 undefined 再广播，
 * 否则气泡会永久卡在「图片接收中」，或者留下一条用户没做过的失败记录。
 *
 * currentMediaData 必须由调用方传入原 mediaData：updateChatMessage 是整块替换
 * mediaData，只传两个 undefined 会把图片描述词 label 一起清掉，
 * 取消后再点重试就会报「缺少图片描述」。
 */
export function cancelChatGeneratedImage(
    messageId: string,
    currentMediaData?: ChatMessage["mediaData"],
): void {
    const controller = activeImageGenerations.get(messageId);
    if (controller) {
        activeImageGenerations.delete(messageId);
        try { controller.abort(); } catch { /* ignore */ }
    }
    const cleared = updateChatMessage(messageId, {
        mediaData: {
            ...currentMediaData,
            imageGenerationStatus: undefined,
            imageGenerationError: undefined,
        } as ChatMessage["mediaData"],
    });
    if (cleared) dispatchChatMessagesUpdated(cleared.sessionId, cleared);
}

export async function generateAndApplyChatGeneratedImage(
    message: ChatMessage,
    characterId?: string,
    options?: { signal?: AbortSignal; description?: string; useReferenceImage?: boolean; useUserReferenceImage?: boolean },
): Promise<ChatMessage> {
    const previousDescription = message.mediaData?.label?.trim() || "";
    const description = (options?.description ?? previousDescription).trim();
    if (!description) throw new Error("缺少图片描述，无法重新生成");

    const effectiveUseReference = options?.useReferenceImage !== undefined
        ? options.useReferenceImage
        : (message.mediaData?.useReferenceImage === true);
    const effectiveUseUserReference = options?.useUserReferenceImage !== undefined
        ? options.useUserReferenceImage
        : (message.mediaData?.useUserReferenceImage === true);

    if (
        (previousDescription && previousDescription !== description) ||
        (options?.useReferenceImage !== undefined && options.useReferenceImage !== (message.mediaData?.useReferenceImage === true))
    ) {
        syncChatGeneratedImagePromptText(message.id, previousDescription, description, options?.useReferenceImage);
    }

    // 重试路径：先落库为 pending 并广播，气泡立刻切到"生成中"态（首次生图本来就是 pending，无需重写）。
    // 之后无论成功/失败都会再写一次状态，不会卡在 pending。
    if (message.mediaData?.imageGenerationStatus !== "pending") {
        const marked = updateChatMessage(message.id, {
            mediaData: {
                ...message.mediaData,
                label: description,
                useReferenceImage: effectiveUseReference,
                useUserReferenceImage: effectiveUseUserReference,
                imageGenerationStatus: "pending",
                imageGenerationError: undefined,
            },
        });
        if (marked) dispatchChatMessagesUpdated(marked.sessionId, marked);
    }

    // 这张图自己的控制器：与本轮 signal 联动（本轮停止 → 这张也停），
    // 但反过来点小叉号只 abort 自己，不影响本轮其它图片。
    const localController = new AbortController();
    activeImageGenerations.set(message.id, localController);
    const outerSignal = options?.signal;
    const forwardOuterAbort = () => {
        try { localController.abort(); } catch { /* ignore */ }
    };
    if (outerSignal) {
        if (outerSignal.aborted) forwardOuterAbort();
        else outerSignal.addEventListener("abort", forwardOuterAbort, { once: true });
    }

    try {
        const generated = await generateImageFromConfiguredApi({
            description,
            characterId,
            appId: "chat",
            useReferenceImage: effectiveUseReference,
            includeUserReferenceImage: effectiveUseUserReference ? undefined : false,
            signal: localController.signal,
        });
        if (!generated) throw new Error("生图配置未启用或不完整");

        const fileName = generatedImageFilename(description, generated.mimeType);
        const previousData = message.mediaData ?? {};
        const nextData: ChatMessage["mediaData"] = {
            ...previousData,
            label: description,
            fileType: "image",
            fileName,
            useReferenceImage: effectiveUseReference,
            useUserReferenceImage: effectiveUseUserReference,
            imageGenerationMediaRef: generated.mediaRef,
            imageGenerationPrompt: generated.prompt,
            imageGenerationUsedReference: generated.usedReferenceImage,
            imageGenerationStatus: "generated",
            imageGenerationError: undefined,
        };
        // 优先落轻量引用：整张 base64 常驻 JS 堆会让会话每多一张生图就多几 MB，
        // 是内存基线被顶到 iOS Jetsam 红线的主要来源之一。空值兜底退回旧行为。
        const updated = updateChatMessage(message.id, {
            content: fileName,
            mediaType: "media_file",
            mediaUrl: generated.mediaRef || generated.dataUrl,
            mediaData: nextData,
        });
        if (!updated) throw new Error("原消息不存在，无法替换图片");
        dispatchChatMessagesUpdated(updated.sessionId, updated);
        return updated;
    } catch (error) {
        // 用户主动取消（点小叉号或本轮停止）不算失败：不写 failed、不弹红字，
        // 只把状态清回未生成态，气泡恢复成可重新生成的样子。
        if (localController.signal.aborted) {
            const cleared = updateChatMessage(message.id, {
                mediaData: {
                    ...message.mediaData,
                    label: description,
                    imageGenerationStatus: undefined,
                    imageGenerationError: undefined,
                },
            });
            if (cleared) dispatchChatMessagesUpdated(cleared.sessionId, cleared);
            return cleared ?? message;
        }
        const failed = updateChatMessage(message.id, {
            mediaData: {
                ...message.mediaData,
                label: description,
                useReferenceImage: effectiveUseReference,
                useUserReferenceImage: effectiveUseUserReference,
                imageGenerationStatus: "failed",
                imageGenerationError: errorToMessage(error),
            },
        });
        if (failed) dispatchChatMessagesUpdated(failed.sessionId, failed);
        throw error;
    } finally {
        activeImageGenerations.delete(message.id);
        outerSignal?.removeEventListener("abort", forwardOuterAbort);
    }
}

export async function retryChatGeneratedImage(
    message: ChatMessage,
    characterId?: string,
    nextDescription?: string,
    useReferenceImage?: boolean,
    useUserReferenceImage?: boolean,
): Promise<ChatMessage> {
    return generateAndApplyChatGeneratedImage(message, characterId, {
        description: nextDescription,
        useReferenceImage,
        useUserReferenceImage,
    });
}

export async function retryMomentGeneratedPhoto(
    post: MomentPost,
    nextDescription?: string,
    useReferenceImage?: boolean,
    useUserReferenceImage?: boolean,
): Promise<MomentPost> {
    const description = (nextDescription ?? post.photoDescription)?.trim();
    if (!description) throw new Error("缺少图片描述，无法重新生成");

    const effectiveUseReference = useReferenceImage !== undefined
        ? useReferenceImage
        : (post.photoUseReferenceImage === true);
    const effectiveUseUserReference = useUserReferenceImage !== undefined
        ? useUserReferenceImage
        : (post.photoUseUserReferenceImage === true);

    // 同聊天：重试先置 pending 并广播，卡片立刻显示"图片生成中…"；成功/失败都会再写状态。
    updateMomentPost(post.id, {
        photoDescription: description,
        photoUseReferenceImage: effectiveUseReference,
        photoUseUserReferenceImage: effectiveUseUserReference,
        photoGenerationStatus: "pending",
        photoGenerationError: undefined,
    });
    dispatchMomentsUpdated();

    try {
        const generated = await generateImageFromConfiguredApi({
            description,
            characterId: post.authorType === "character" ? post.authorId : undefined,
            appId: "moments",
            useReferenceImage: effectiveUseReference,
            includeUserReferenceImage: effectiveUseUserReference ? undefined : false,
        });
        if (!generated) throw new Error("生图配置未启用或不完整");

        const assetId = await saveChatImageToIndexedDB(generated.blob);
        const updated = updateMomentPost(post.id, {
            photoUrl: `asset://${assetId}`,
            photoDescription: description,
            photoUseReferenceImage: effectiveUseReference,
            photoUseUserReferenceImage: effectiveUseUserReference,
            photoGenerationStatus: "generated",
            photoGenerationPrompt: generated.prompt,
            photoGenerationError: undefined,
        });
        if (!updated) throw new Error("原朋友圈不存在，无法替换图片");
        dispatchMomentsUpdated();
        return updated;
    } catch (error) {
        updateMomentPost(post.id, {
            photoDescription: description,
            photoUseReferenceImage: effectiveUseReference,
            photoUseUserReferenceImage: effectiveUseUserReference,
            photoGenerationStatus: "failed",
            photoGenerationError: errorToMessage(error),
        });
        dispatchMomentsUpdated();
        throw error;
    }
}
