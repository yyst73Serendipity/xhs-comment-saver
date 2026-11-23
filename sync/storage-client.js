/**
 * 使用 Firebase ID Token 访问私有 Storage 对象，适配 Manifest V3 Service Worker。
 */
function segment(value, label, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`${label}无效`);
  return value;
}

function objectPath(uid, commentId, descriptor) {
  const owner = segment(uid, '用户 ID', /^[A-Za-z0-9_-]{1,128}$/);
  const comment = segment(commentId, '评论 ID', /^(?!\.{1,2}$)[A-Za-z0-9_%~+,.=@()-]{1,512}$/);
  const hash = segment(descriptor?.hash, '图片哈希', /^[0-9a-f]{64}$/);
  return `users/${owner}/comment-images/${comment}/${hash}`;
}

/** 创建使用私有固定路径的 Storage REST 客户端。 */
export function createStorageClient({ bucket, tokenProvider, fetcher = fetch }) {
  if (typeof bucket !== 'string' || !/^[A-Za-z0-9._-]+$/.test(bucket)) {
    throw new Error('Firebase Storage bucket 未配置');
  }
  if (typeof tokenProvider !== 'function') throw new Error('Firebase 登录令牌提供器未配置');
  const base = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket)}/o`;
  const request = async (url, options = {}) => {
    const token = await tokenProvider();
    if (!token) throw new Error('Firebase 登录状态已失效');
    return fetcher(url, {
      ...options,
      headers: { ...options.headers, Authorization: `Firebase ${token}` }
    });
  };
  return {
    async ensureUploaded(uid, commentId, descriptor, blob) {
      const path = objectPath(uid, commentId, descriptor);
      const metadataUrl = `${base}/${encodeURIComponent(path)}`;
      const existing = await request(metadataUrl);
      if (existing.ok) return;
      if (existing.status !== 404) throw new Error('图片云端状态检查失败');
      const uploaded = await request(`${base}?uploadType=media&name=${encodeURIComponent(path)}`, {
        method: 'POST', headers: { 'Content-Type': descriptor.contentType }, body: blob
      });
      if (uploaded.ok) return;
      // 多设备可能同时通过首次检查；上传冲突后复查，已存在即视为成功。
      const raced = await request(metadataUrl);
      if (!raced.ok) throw new Error('图片上传失败');
    },
    async download(uid, commentId, descriptor) {
      const path = objectPath(uid, commentId, descriptor);
      const response = await request(`${base}/${encodeURIComponent(path)}?alt=media`);
      if (!response.ok) throw new Error('图片下载失败');
      const blob = await response.blob();
      if (blob.size !== descriptor.size) throw new Error('图片下载大小不一致');
      return blob;
    },
    async remove(uid, commentId, descriptor) {
      const path = objectPath(uid, commentId, descriptor);
      const response = await request(`${base}/${encodeURIComponent(path)}`, { method: 'DELETE' });
      if (!response.ok && response.status !== 404) throw new Error('图片删除失败');
    }
  };
}
