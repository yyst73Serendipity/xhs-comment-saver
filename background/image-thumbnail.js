/**
 * 生成可放入 Firestore 评论记录的小尺寸 WebP 缩略图。
 */
const MAX_THUMBNAIL_LENGTH = 16384;

/** 只接受有限大小的 Base64 字符串，图片格式固定为 WebP。 */
export function isThumbnail(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_THUMBNAIL_LENGTH
    && value.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(value);
}

/** 逐步缩小图片，无法压至预算内时只保留本机原图。 */
export async function createThumbnail(blob) {
  const bitmap = await createImageBitmap(blob);
  try {
    for (const maxSide of [320, 224, 160, 112, 80]) {
      const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
      const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)),
        Math.max(1, Math.round(bitmap.height * scale)));
      canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      const result = await canvas.convertToBlob({ type: 'image/webp', quality: 0.68 });
      if (result.type !== 'image/webp' || result.size > MAX_THUMBNAIL_LENGTH * 3 / 4) continue;
      const bytes = new Uint8Array(await result.arrayBuffer());
      const encoded = btoa(String.fromCharCode(...bytes));
      if (isThumbnail(encoded)) return encoded;
    }
    return null;
  } finally {
    bitmap.close();
  }
}

/** 把校验后的缩略图恢复为浏览器可显示的图片对象。 */
export function thumbnailBlob(value) {
  if (!isThumbnail(value)) return null;
  return new Blob([Uint8Array.from(atob(value), character => character.charCodeAt(0))], { type: 'image/webp' });
}
