/**
 * 在评论进入业务存储前持久化临时图片。
 */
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
