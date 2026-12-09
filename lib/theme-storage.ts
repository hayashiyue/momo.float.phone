import { DEFAULT_THEME_PROFILE, normalizeThemeProfile, type ThemeAssetType, type ThemeProfile } from "@/lib/theme-types";
import { kvGet, kvSet, kvRemove, registerKvMigration } from "./kv-db";
import { openIndexedDbAtLeast } from "./idb-open";
import { themePresetUsesAsset } from "./theme-preset-storage";

export const THEME_PROFILE_STORAGE_KEY = "ai_phone_theme_profile_v1";
registerKvMigration(THEME_PROFILE_STORAGE_KEY);

const THEME_DB_NAME = "ai_phone_theme_db_v1";
const THEME_DB_VERSION = 2;
const THEME_ASSET_STORE = "assets";
const IMAGE_MAX_DIMENSION = 2200;
const IMAGE_TARGET_SIZE_BYTES = 2 * 1024 * 1024;
/**
 * 动图（GIF）不经 canvas 重编码，会原样落库，因此单独限制体积。
 * dataUrl 存储比原文件再大约 1/3，超过这个阈值应让用户换图而不是静默拍平成静帧。
 */
export const ANIMATED_ASSET_MAX_BYTES = 3 * 1024 * 1024;

/** 动图体积超限：调用方应提示用户换一张更小的图。 */
export class AnimatedAssetTooLargeError extends Error {
  constructor() {
    super("动图体积超出限制");
    this.name = "AnimatedAssetTooLargeError";
  }
}

/** 该 blob 是否是必须保留原始编码的动图格式。 */
export function isAnimatedImageBlob(blob: Blob): boolean {
  return (blob.type || "").toLowerCase() === "image/gif";
}

/** 上传前预检：返回给用户看的错误文案，通过则返回 null。 */
export function checkAnimatedAssetSize(blob: Blob): string | null {
  if (!isAnimatedImageBlob(blob)) return null;
  if (blob.size <= ANIMATED_ASSET_MAX_BYTES) return null;
  const limitMb = Math.round(ANIMATED_ASSET_MAX_BYTES / (1024 * 1024));
  return `GIF 需小于 ${limitMb}MB（当前 ${(blob.size / (1024 * 1024)).toFixed(1)}MB），请换一张`;
}

/** 把上传异常翻译成给用户看的文案。 */
export function describeAssetSaveError(error: unknown, fallback = "上传失败，请重试"): string {
  if (error instanceof AnimatedAssetTooLargeError) {
    const limitMb = Math.round(ANIMATED_ASSET_MAX_BYTES / (1024 * 1024));
    return `GIF 需小于 ${limitMb}MB，请换一张`;
  }
  return fallback;
}

export type ThemeAssetRecord = {
  id: string;
  type: ThemeAssetType;
  mimeType: string;
  dataUrl: string;
  updatedAt: string;
};

function hasBrowserApi(): boolean {
  return typeof window !== "undefined" && typeof indexedDB !== "undefined";
}

function hasLocalStorage(): boolean {
  return typeof window !== "undefined" && typeof window.localStorage !== "undefined";
}

function runRequest<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function runTransactionDone(transaction: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
    transaction.onabort = () => reject(transaction.error);
  });
}

// 模块级单例连接。原实现每次读/写都 openThemeDb() 新开连接，而 getThemeAssetMap
// 又是 Promise.all(ids.map(readAssetRecord))——开屏瞬间十几个独立 IDB 连接握手，
// 闪退重开时 iOS 的 IDB 守护进程还在清理上个进程的事务锁，任意一次握手挂起
// 就会让开屏箭头永远灰着。改成单例 + 断连自愈，握手次数从 N 降到 1。
let _themeDbPromise: Promise<IDBDatabase | null> | null = null;

function resetThemeDbConnection(): void {
  _themeDbPromise = null;
}

/** 拿到可用连接；连接被 WebKit 静默关闭时置空重连一次 */
async function withThemeDb<T>(action: (db: IDBDatabase) => Promise<T>): Promise<T | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const db = await openThemeDb();
    if (!db) return null;
    try {
      return await action(db);
    } catch {
      // 连接失效：置空并重连一次。第二次仍失败就放弃，交由调用方走兜底。
      resetThemeDbConnection();
      if (attempt === 1) return null;
    }
  }
  return null;
}

async function openThemeDb(): Promise<IDBDatabase | null> {
  if (!hasBrowserApi()) {
    return null;
  }
  if (_themeDbPromise) return _themeDbPromise;

  // Open at >= THEME_DB_VERSION: a backup restore may have bumped the stored
  // version higher, and opening at a fixed lower version would throw a VersionError.
  _themeDbPromise = openIndexedDbAtLeast(THEME_DB_NAME, THEME_DB_VERSION, (database) => {
    if (!database.objectStoreNames.contains(THEME_ASSET_STORE)) {
      database.createObjectStore(THEME_ASSET_STORE, { keyPath: "id" });
    }
  }).then((database) => {
    database.onversionchange = () => database.close();
    database.onclose = () => resetThemeDbConnection();
    return database;
  }).catch(() => {
    resetThemeDbConnection();
    return null;
  });
  return _themeDbPromise;
}

/** 释放 WebKit Canvas 的 GPU 内存：不清零会把显存顶到 iOS Jetsam 红线 */
function releaseCanvas(canvas: HTMLCanvasElement): void {
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch { /* ignore */ }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.readAsDataURL(blob);
  });
}

function dataUrlToMimeType(dataUrl: string): string {
  const match = /^data:([^;]+);base64,/.exec(dataUrl);
  return match ? match[1] : "application/octet-stream";
}

function loadImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const image = new Image();
    image.onload = () => {
      URL.revokeObjectURL(url);
      resolve(image);
    };
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Failed to decode image"));
    };
    image.src = url;
  });
}

function canvasToBlob(canvas: HTMLCanvasElement, mimeType: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (!blob) {
          reject(new Error("Failed to encode image"));
          return;
        }
        resolve(blob);
      },
      mimeType,
      quality
    );
  });
}

async function normalizeRasterBlob(blob: Blob): Promise<Blob> {
  const image = await loadImageFromBlob(blob);
  const largestSide = Math.max(image.naturalWidth, image.naturalHeight);
  const scale = largestSide > IMAGE_MAX_DIMENSION ? IMAGE_MAX_DIMENSION / largestSide : 1;
  const width = Math.max(1, Math.round(image.naturalWidth * scale));
  const height = Math.max(1, Math.round(image.naturalHeight * scale));

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d");

  if (!context) {
    return blob;
  }

  context.drawImage(image, 0, 0, width, height);

  const sourceMime = blob.type.toLowerCase();
  if (sourceMime === "image/jpeg" || sourceMime === "image/jpg") {
    let quality = 0.9;
    let encoded = await canvasToBlob(canvas, "image/jpeg", quality);
    while (encoded.size > IMAGE_TARGET_SIZE_BYTES && quality > 0.5) {
      quality = Number((quality - 0.1).toFixed(2));
      encoded = await canvasToBlob(canvas, "image/jpeg", quality);
    }
    releaseCanvas(canvas);
    return encoded;
  }

  if (sourceMime === "image/webp") {
    let quality = 0.9;
    let encoded = await canvasToBlob(canvas, "image/webp", quality);
    while (encoded.size > IMAGE_TARGET_SIZE_BYTES && quality > 0.5) {
      quality = Number((quality - 0.1).toFixed(2));
      encoded = await canvasToBlob(canvas, "image/webp", quality);
    }
    return encoded;
  }

  return canvasToBlob(canvas, "image/png");
}

async function normalizeIncomingBlob(blob: Blob): Promise<Blob> {
  const mime = blob.type.toLowerCase();
  if (mime === "image/svg+xml") {
    return blob;
  }
  if (mime === "image/gif") {
    // GIF 必须原样保留：canvas 只能取到第一帧，重编码等于把动图拍平成静态图。
    // 代价是无法压缩，所以改为体积超限时报错，交给调用方提示用户。
    if (blob.size > ANIMATED_ASSET_MAX_BYTES) {
      throw new AnimatedAssetTooLargeError();
    }
    return blob;
  }
  if (!mime.startsWith("image/")) {
    return blob;
  }
  return normalizeRasterBlob(blob);
}

function createThemeAssetId(type: ThemeAssetType): string {
  const uuid = typeof crypto !== "undefined" && "randomUUID" in crypto ? crypto.randomUUID() : `${Date.now()}_${Math.random()}`;
  return `${type}_${uuid}`;
}

async function saveAssetRecord(record: ThemeAssetRecord): Promise<void> {
  const failed = await withThemeDb(async (database) => {
    const transaction = database.transaction(THEME_ASSET_STORE, "readwrite");
    const done = runTransactionDone(transaction);
    transaction.objectStore(THEME_ASSET_STORE).put(record);
    await done;
    return false;
  });
  if (failed === null) throw new Error("无法打开本地图片存储");
}

/** 单事务批量读：私改.md 第 13 条。原实现每个 id 单独开一次事务，
 *  开屏十几个图标 + 壁纸 + 字体就是十几次 IPC 往返。 */
async function readAssetRecordsBatch(ids: string[]): Promise<ThemeAssetRecord[]> {
  if (ids.length === 0) return [];
  const rows = await withThemeDb(async (database) => {
    const transaction = database.transaction(THEME_ASSET_STORE, "readonly");
    // 先挂 done 再发起 get：避免请求已完成而事务回调未挂导致的竞态
    const done = runTransactionDone(transaction);
    const results = await Promise.all(
      ids.map((id) => runRequest(transaction.objectStore(THEME_ASSET_STORE).get(id)))
    );
    await done;
    return results as (ThemeAssetRecord | undefined)[];
  });
  return (rows ?? []).filter((row): row is ThemeAssetRecord => Boolean(row));
}

async function readAssetRecord(id: string): Promise<ThemeAssetRecord | null> {
  const rows = await readAssetRecordsBatch([id]);
  return rows[0] ?? null;
}

export async function getThemeAssetDataUrl(id: string): Promise<string | null> {
  const record = await readAssetRecord(id);
  return record?.dataUrl ?? null;
}

export async function getThemeAssetMap(ids: string[]): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  const storedIds = uniqueIds.filter((id) => !/^(?:https?:|data:|blob:)/i.test(id));
  uniqueIds.forEach((id) => {
    if (/^(?:https?:|data:|blob:)/i.test(id)) map[id] = id;
  });
  const rows = await readAssetRecordsBatch(storedIds);
  rows.forEach((row) => {
    if (!row) {
      return;
    }
    map[row.id] = row.dataUrl;
  });
  return map;
}

/**
 * 列出指定类型的素材 id。
 *
 * 必须用 `getAllKeys()` 只读主键：素材表没有 type 索引，任何按 type 过滤的
 * 写法（getAll / 游标 / toArray）都会把每条记录的 dataUrl 整串反序列化过来——
 * 三四十张 GIF 就是上百 MB，当场顶穿 iOS 内存。
 * 主键格式是 `${type}_${uuid}`，前缀即类型。
 */
export async function listThemeAssetIdsByType(type: ThemeAssetType): Promise<string[]> {
  const keys = await withThemeDb(async (database) => {
    const transaction = database.transaction(THEME_ASSET_STORE, "readonly");
    const done = runTransactionDone(transaction);
    const result = await runRequest(transaction.objectStore(THEME_ASSET_STORE).getAllKeys());
    await done;
    return result as IDBValidKey[];
  });
  if (!keys) return [];
  const prefix = `${type}_`;
  return keys.filter((key): key is string => typeof key === "string" && key.startsWith(prefix));
}

export async function readThemeAssetRecords(ids: string[]): Promise<ThemeAssetRecord[]> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  return readAssetRecordsBatch(uniqueIds);
}

export async function writeThemeAssetRecords(records: ThemeAssetRecord[]): Promise<void> {
  const uniqueRecords = new Map<string, ThemeAssetRecord>();
  records.forEach((record) => {
    if (!record.id || !record.dataUrl) {
      return;
    }
    uniqueRecords.set(record.id, {
      ...record,
      updatedAt: record.updatedAt || new Date().toISOString()
    });
  });

  if (uniqueRecords.size === 0) return;
  await withThemeDb(async (database) => {
    const transaction = database.transaction(THEME_ASSET_STORE, "readwrite");
    const done = runTransactionDone(transaction);
    for (const record of uniqueRecords.values()) {
      transaction.objectStore(THEME_ASSET_STORE).put(record);
    }
    await done;
  });
}

export async function deleteThemeAsset(id: string): Promise<void> {
  if (await (await import("./favorites-storage")).favoriteUsesMedia(id)) return;
  // 本地主题预设只保存资源引用；只要仍有预设使用该资源，就不能物理删除，
  // 否则用户切回预设时会出现壁纸、图标或字体丢失。
  if (themePresetUsesAsset(id)) {
    return;
  }
  await withThemeDb(async (database) => {
    const transaction = database.transaction(THEME_ASSET_STORE, "readwrite");
    const done = runTransactionDone(transaction);
    transaction.objectStore(THEME_ASSET_STORE).delete(id);
    await done;
  });
}

export async function saveThemeAssetFromBlob(
  blob: Blob,
  type: ThemeAssetType,
  providedId?: string
): Promise<string> {
  // Facing portraits may be APNG or animated WebP. Keep every frame and its alpha channel.
  const normalized = type === "facing_media" ? blob : await normalizeIncomingBlob(blob);
  const dataUrl = await blobToDataUrl(normalized);
  const mimeType = normalized.type || dataUrlToMimeType(dataUrl);
  const id = providedId ?? createThemeAssetId(type);
  const record: ThemeAssetRecord = {
    id,
    type,
    mimeType,
    dataUrl,
    updatedAt: new Date().toISOString()
  };
  await saveAssetRecord(record);
  return id;
}

export function readThemeProfile(): ThemeProfile {
  if (!hasLocalStorage()) {
    return { ...DEFAULT_THEME_PROFILE };
  }

  const raw = kvGet(THEME_PROFILE_STORAGE_KEY);
  if (!raw) {
    return { ...DEFAULT_THEME_PROFILE };
  }

  try {
    return normalizeThemeProfile(JSON.parse(raw) as unknown);
  } catch {
    kvRemove(THEME_PROFILE_STORAGE_KEY);
    return { ...DEFAULT_THEME_PROFILE };
  }
}

export function writeThemeProfile(profile: ThemeProfile): ThemeProfile {
  const normalized = normalizeThemeProfile({
    ...profile,
    updatedAt: new Date().toISOString()
  });

  if (hasLocalStorage()) {
    kvSet(THEME_PROFILE_STORAGE_KEY, JSON.stringify(normalized));
  }

  return normalized;
}

export function collectThemeAssetIds(profile: ThemeProfile): string[] {
  const iconIds = Object.values(profile.iconSkins).filter((value): value is string => Boolean(value));
  const iconSchemeIds = profile.iconSchemes.flatMap((scheme) =>
    Object.values(scheme.iconSkins).filter((value): value is string => Boolean(value))
  );
  return [
    profile.wallpaperAssetId ?? "",
    profile.fontAssetId ?? "",
    profile.dockSkinAssetId ?? "",
    ...profile.wallpaperLibrary,
    ...iconIds,
    ...iconSchemeIds,
  ].filter(Boolean);
}
