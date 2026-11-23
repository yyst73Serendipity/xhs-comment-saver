/**
 * 验证收藏时图片下载、边界校验和部分失败行为。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createImagePersistence } from '../background/image-persistence.js';

function fakeStore() {
  const saved = [];
  return { saved, put: async entry => saved.push(entry) };
}

const silentLogger = { warn() {} };

test('成功图片写入本地仓库并返回稳定描述', async () => {
  const store = fakeStore();
  const service = createImagePersistence({
    mediaStore: store,
    fetcher: async () => new Response(new Blob(['abc'], { type: 'image/webp' }), {
      status: 200, headers: { 'Content-Type': 'image/webp' }
    }),
    digest: async () => 'a'.repeat(64),
    logger: silentLogger
  });
  const result = await service.persist(['https://img.example/temporary']);
  assert.deepEqual(result.images, [{ hash: 'a'.repeat(64), contentType: 'image/webp', size: 3 }]);
  assert.equal(result.failureCount, 0);
  assert.equal(store.saved.length, 1);
});

test('单张失败不阻止其他图片和评论保存', async () => {
  let call = 0;
  const service = createImagePersistence({
    mediaStore: fakeStore(),
    fetcher: async () => ++call === 1
      ? new Response('forbidden', { status: 403 })
      : new Response(new Blob(['ok'], { type: 'image/png' }), { headers: { 'Content-Type': 'image/png' } }),
    digest: async () => 'b'.repeat(64),
    logger: silentLogger
  });
  const result = await service.persist(['https://img.example/expired', 'https://img.example/ok']);
  assert.equal(result.images.length, 1);
  assert.equal(result.failureCount, 1);
});

test('非图片和超限响应计为保存失败', async () => {
  for (const response of [
    new Response('html', { headers: { 'Content-Type': 'text/html' } }),
    new Response(new Uint8Array(10 * 1024 * 1024 + 1), { headers: { 'Content-Type': 'image/png' } })
  ]) {
    const result = await createImagePersistence({
      mediaStore: fakeStore(), fetcher: async () => response,
      digest: async () => 'c'.repeat(64), logger: silentLogger
    }).persist(['https://img.example/file']);
    assert.deepEqual(result, { images: [], failureCount: 1 });
  }
});

test('超过十张的来源直接计入失败数量', async () => {
  const service = createImagePersistence({
    mediaStore: fakeStore(),
    fetcher: async () => new Response(new Blob(['x'], { type: 'image/png' }), {
      headers: { 'Content-Type': 'image/png' }
    }),
    digest: async buffer => 'd'.repeat(63) + buffer.byteLength,
    logger: silentLogger
  });
  const result = await service.persist(Array.from({ length: 12 }, (_, index) => `https://img.example/${index}`));
  assert.equal(result.images.length, 1);
  assert.equal(result.failureCount, 2);
});
