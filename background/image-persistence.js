/**
 * 在小红书临时图片地址失效前下载文件，并转换为稳定媒体描述。
 */
import { IMAGE_FILE_LIMITS } from '../storage/sync-limits.js';

async function sha256(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** 创建可测试的图片持久化服务。 */
export function createImagePersistence({ mediaStore, fetcher = fetch, digest = sha256, logger = console }) {
  if (!mediaStore) throw new Error('图片本地仓库尚未初始化');
  return {
    async persist(urls = []) {
      const images = [];
      let failureCount = 0;
      let total = 0;
      for (const source of urls.slice(0, 10)) {
        try {
          const response = await fetcher(source, { referrerPolicy: 'no-referrer', credentials: 'omit' });
          if (!response.ok) throw new Error('图片源请求失败');
          const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
          if (!/^image\/[a-z0-9.+-]+$/i.test(contentType)) throw new Error('图片类型无效');
          const blob = await response.blob();
          if (!blob.size || blob.size > IMAGE_FILE_LIMITS.bytesPerImage) throw new Error('图片大小无效');
          if (total + blob.size > IMAGE_FILE_LIMITS.bytesPerComment) throw new Error('评论图片总量超限');
          const hash = await digest(await blob.arrayBuffer());
          const descriptor = { hash, contentType, size: blob.size };
          await mediaStore.put({ ...descriptor, blob });
          if (!images.some(item => item.hash === hash)) images.push(descriptor);
          total += blob.size;
        } catch (error) {
          failureCount += 1;
          logger.warn?.('[评论收藏] 图片保存失败:', error?.message || '未知错误');
        }
      }
      failureCount += Math.max(0, urls.length - 10);
      return { images, failureCount };
    }
  };
}
