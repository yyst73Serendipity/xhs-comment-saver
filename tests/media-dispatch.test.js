/**
 * 验证后台收藏预处理和私有图片缓存入口。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { activateAccount, createState, mutate } from '../storage/account-state.js';
import { createMediaDispatcher, prepareMediaMessage } from '../background/media-dispatch.js';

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

test('缓存入口只下载当前账号可见评论引用的图片', async () => {
  const descriptor = { hash: 'd'.repeat(64), contentType: 'image/webp', size: 3 };
  const state = await createState([], ['未分类'], {});
  activateAccount(state, { uid: 'owner' });
  await mutate(state, {
    action: 'saveComment',
    data: { commentId: 'media', text: '正文', images: [descriptor] }
  });
  const events = [];
  const dispatch = createMediaDispatcher({
    store: { read: async () => structuredClone(state) },
    mediaStore: {
      has: async () => false,
      put: async entry => events.push(`put:${entry.hash}`)
    },
    storage: {
      download: async (uid, id, image) => {
        events.push(`download:${uid}:${id}:${image.hash}`);
        return new Blob(['abc'], { type: 'image/webp' });
      }
    }
  });
  await dispatch({ action: 'cacheCommentImage', id: 'comment-media', hash: descriptor.hash });
  assert.deepEqual(events, [
    `download:owner:comment-media:${descriptor.hash}`,
    `put:${descriptor.hash}`
  ]);
  await assert.rejects(dispatch({
    action: 'cacheCommentImage', id: 'comment-media', hash: 'e'.repeat(64)
  }), /图片不存在/);
});
