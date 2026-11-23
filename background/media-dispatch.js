/**
 * 在评论进入业务存储前持久化临时图片，并处理私有云端缓存请求。
 */
import { currentWorkspace } from '../storage/account-state.js';
import { visibleRecords } from '../storage/model.js';

export const MEDIA_ACTIONS = new Set(['cacheCommentImage']);

/** 把收藏消息中的临时图片地址转换为持久媒体描述。 */
export async function prepareMediaMessage(message, persistence) {
  if (!['saveComment', 'saveCommentGroup'].includes(message?.action)) return message;
  const result = structuredClone(message);
  const comments = result.action === 'saveComment'
    ? [result.data]
    : result.data?.comments ?? result.comments;
  for (const comment of comments) {
    const current = Array.isArray(comment.images) ? comment.images : [];
    const sources = current.filter(value => typeof value === 'string');
    const descriptors = current.filter(value => value && typeof value === 'object' && !Array.isArray(value));
    const persisted = await persistence.persist(sources);
    comment.images = [...descriptors, ...persisted.images];
    comment.imageFailureCount = (Number.isSafeInteger(comment.imageFailureCount) ? comment.imageFailureCount : 0)
      + persisted.failureCount;
  }
  return result;
}

/** 创建只允许读取当前账号可见评论媒体的缓存分发器。 */
export function createMediaDispatcher({ store, mediaStore, storage }) {
  return async function dispatch(message) {
    if (!MEDIA_ACTIONS.has(message?.action)) throw new Error('未知图片操作');
    const state = await store.read();
    const uid = state?.activeAccountUid;
    if (!uid) throw new Error('请先登录 Google 账号后同步图片');
    const records = visibleRecords(currentWorkspace(state));
    const comment = records.comments[message.id];
    const descriptor = comment && !comment.deleted
      ? comment.data.images?.find(image => typeof image === 'object' && image.hash === message.hash)
      : null;
    if (!descriptor) throw new Error('评论图片不存在');
    if (await mediaStore.has(descriptor.hash)) return descriptor;
    if (!storage) throw new Error('Firebase Storage 尚未配置');
    const blob = await storage.download(uid, message.id, descriptor);
    await mediaStore.put({ ...descriptor, blob });
    return descriptor;
  };
}
