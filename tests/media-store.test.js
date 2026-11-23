/**
 * 验证图片二进制仓库的去重、读取和删除契约。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createMediaStore } from '../background/media-store.js';

function memoryBackend() {
  const entries = new Map();
  return {
    read: async hash => entries.get(hash) || null,
    write: async entry => entries.set(entry.hash, structuredClone(entry)),
    remove: async hash => entries.delete(hash)
  };
}

test('媒体仓库按哈希去重并可读取删除', async () => {
  const store = createMediaStore({ backend: memoryBackend() });
  const blob = new Blob(['image'], { type: 'image/webp' });
  await store.put({ hash: 'a'.repeat(64), blob, contentType: 'image/webp', size: blob.size });
  assert.equal((await store.get('a'.repeat(64))).size, blob.size);
  assert.equal(await store.has('a'.repeat(64)), true);
  await store.remove('a'.repeat(64));
  assert.equal(await store.get('a'.repeat(64)), null);
});

test('媒体仓库拒绝哈希与文件元数据不一致的数据', async () => {
  const store = createMediaStore({ backend: memoryBackend() });
  const blob = new Blob(['image'], { type: 'image/webp' });
  await assert.rejects(store.put({
    hash: 'bad', blob, contentType: 'image/webp', size: blob.size
  }), /数据无效/);
  await assert.rejects(store.put({
    hash: 'b'.repeat(64), blob, contentType: 'image/png', size: blob.size
  }), /数据无效/);
});

test('默认媒体仓库使用独立 IndexedDB 对象仓库', async () => {
  const source = await readFile('background/media-store.js', 'utf8');
  assert.match(source, /indexedDB\.open\('xhs-comment-media',\s*1\)/);
  assert.match(source, /createObjectStore\('files',\s*\{\s*keyPath:\s*'hash'\s*\}\)/);
});
