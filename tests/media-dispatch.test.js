/**
 * 验证后台收藏预处理。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareMediaMessage } from '../background/media-dispatch.js';

test('后台保存前把临时 URL 转为媒体描述并保留失败数量', async () => {
  const persistence = {
    persist: async urls => ({
      images: [{ hash: 'a'.repeat(64), contentType: 'image/webp', size: 3 }],
      failureCount: urls.length - 1
    })
  };
  const result = await prepareMediaMessage({
    action: 'saveComment',
    data: { text: '正文', images: ['https://img/1', 'https://img/2'] }
  }, persistence);
  assert.equal(result.data.text, '正文');
  assert.equal(result.data.images[0].hash, 'a'.repeat(64));
  assert.equal(result.data.imageFailureCount, 1);
});

test('批量收藏逐条处理图片且不修改原消息', async () => {
  const source = { action: 'saveCommentGroup', data: { comments: [
    { text: '一', images: ['https://img/1'] }, { text: '二', images: [] }
  ] } };
  const result = await prepareMediaMessage(source, {
    persist: async urls => ({ images: [], failureCount: urls.length })
  });
  assert.equal(result.data.comments[0].imageFailureCount, 1);
  assert.equal(Object.hasOwn(source.data.comments[0], 'imageFailureCount'), false);
});

test('预处理保留已有媒体描述和失败数量', async () => {
  const descriptor = { hash: 'b'.repeat(64), contentType: 'image/png', size: 2 };
  const result = await prepareMediaMessage({
    action: 'saveComment', data: { images: [descriptor, 'https://img/new'], imageFailureCount: 2 }
  }, {
    persist: async () => ({
      images: [{ hash: 'c'.repeat(64), contentType: 'image/png', size: 3 }], failureCount: 1
    })
  });
  assert.deepEqual(result.data.images, [descriptor, {
    hash: 'c'.repeat(64), contentType: 'image/png', size: 3
  }]);
  assert.equal(result.data.imageFailureCount, 3);
});
