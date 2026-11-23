/**
 * 验证 Firebase Storage 私有 REST 客户端的身份、路径和幂等行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createStorageClient } from '../sync/storage-client.js';

test('Storage 客户端先检查对象再上传并携带 Firebase 身份', async () => {
  const requests = [];
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app',
    tokenProvider: async () => 'id-token',
    fetcher: async (url, options = {}) => {
      requests.push({ url, options });
      return requests.length === 1 ? new Response('', { status: 404 }) : new Response('{}', { status: 200 });
    }
  });
  await client.ensureUploaded('owner', 'comment-1', {
    hash: 'a'.repeat(64), contentType: 'image/webp', size: 3
  }, new Blob(['abc'], { type: 'image/webp' }));
  assert.equal(requests[0].options.headers.Authorization, 'Firebase id-token');
  assert.match(requests[1].url, /uploadType=media/);
  assert.equal(requests[1].options.method, 'POST');
});

test('Storage 删除把不存在视为成功', async () => {
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token',
    fetcher: async () => new Response('', { status: 404 })
  });
  await client.remove('owner', 'comment-1', {
    hash: 'b'.repeat(64), contentType: 'image/png', size: 2
  });
});

test('Storage 并发上传时对象已存在视为成功', async () => {
  let requestCount = 0;
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token',
    fetcher: async () => {
      requestCount += 1;
      if (requestCount === 1) return new Response('', { status: 404 });
      if (requestCount === 2) return new Response('', { status: 412 });
      return new Response('{}', { status: 200 });
    }
  });
  await client.ensureUploaded('owner', 'comment-1', {
    hash: 'd'.repeat(64), contentType: 'image/png', size: 2
  }, new Blob(['ok'], { type: 'image/png' }));
  assert.equal(requestCount, 3);
});

test('Storage 客户端拒绝非法路径和缺少令牌', async () => {
  const descriptor = { hash: 'c'.repeat(64), contentType: 'image/png', size: 2 };
  await assert.rejects(createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => ''
  }).download('owner', 'comment-1', descriptor), /登录状态/);
  await assert.rejects(createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token'
  }).download('../owner', 'comment-1', descriptor), /用户 ID/);
});

test('Storage 下载校验文件大小', async () => {
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token',
    fetcher: async () => new Response(new Blob(['bad'], { type: 'image/png' }), {
      headers: { 'Content-Type': 'image/png' }
    })
  });
  await assert.rejects(client.download('owner', 'comment-1', {
    hash: 'e'.repeat(64), contentType: 'image/png', size: 2
  }), /大小不一致/);
});
