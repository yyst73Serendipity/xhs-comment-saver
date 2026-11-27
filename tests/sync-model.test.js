/**
 * 验证评论云同步的纯数据模型、旧数据迁移与冲突边界。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import * as model from '../storage/model.js';
import { createState } from '../storage/account-state.js';

const record = (data, extra = {}) => ({ data, revision: 1, deleted: false, conflicts: [], ...extra });

test('旧评论优先使用规范化 commentId 并合并重复记录', async () => {
  const space = await model.migrateLegacy([
    { id: 'old-a', commentId: ' ABC123 ', text: '同一条', category: '好物', savedAt: 2 },
    { id: 'old-b', commentId: 'abc123', text: '同一条', category: '好物', savedAt: 1 }
  ], ['未分类', '好物'], {});

  assert.deepEqual(Object.keys(space.remote.comments), ['comment-abc123']);
  assert.equal(space.remote.comments['comment-abc123'].data.legacyId, 'old-a');
});

test('缺少 commentId 时使用确定性的 SHA-256 标识', async () => {
  const source = { postUrl: 'https://www.xiaohongshu.com/explore/1?xsec_token=one', author: ' 甲 ', text: ' 内容 ' };
  const alternate = { postUrl: 'https://www.xiaohongshu.com/explore/1?xsec_token=two', author: '甲', text: '内容' };

  const first = await model.commentIdentity(source);
  assert.equal(first, await model.commentIdentity(alternate));
  assert.match(first, /^fallback-[a-f0-9]{64}$/);
});

test('fallback 标识保留 note_id 并忽略追踪参数', async () => {
  const base = { author: '甲', text: '相同正文' };
  const first = await model.commentIdentity({
    ...base,
    postUrl: 'https://www.xiaohongshu.com/explore/card?note_id=abc&xsec_token=one&source=web'
  });
  const samePost = await model.commentIdentity({
    ...base,
    postUrl: 'https://www.xiaohongshu.com/explore/card?xsec_token=two&note_id=abc'
  });
  const otherPost = await model.commentIdentity({
    ...base,
    postUrl: 'https://www.xiaohongshu.com/explore/card?note_id=def&xsec_token=one'
  });

  assert.equal(first, samePost);
  assert.notEqual(first, otherPost);
});

test('平台 commentId 会转义路径分隔符', async () => {
  const identity = await model.commentIdentity({ commentId: '../Other/Comment' });

  assert.equal(identity, 'comment-..%2fother%2fcomment');
  assert.equal(identity.includes('/'), false);
});

test('过长 commentId 在身份阶段按 UTF-8 边界拒绝', async () => {
  await assert.rejects(
    () => model.commentIdentity({ commentId: 'a'.repeat(600) }),
    /评论标识过长/
  );
  await assert.rejects(
    () => model.commentIdentity({ commentId: '汉'.repeat(200) }),
    /评论标识过长/
  );
});

test('迁移逐条隔离过长 commentId 且有效评论仍可合并到账号', async () => {
  const guest = await model.migrateLegacy([
    { commentId: 'valid', text: '有效评论' },
    { commentId: 'a'.repeat(600), text: '过长 ASCII 标识' },
    { commentId: '汉'.repeat(200), text: '过长中文标识' }
  ], ['未分类'], {});

  assert.deepEqual(Object.keys(guest.remote.comments), ['comment-valid']);
  assert.equal(guest.migrationIssues.length, 2);
  assert.equal(guest.migrationIssues.every(issue => /评论标识过长/.test(issue.reason)), true);
  const merged = model.mergeGuest(guest, model.emptyWorkspace());
  assert.equal(merged.pending.filter(item => item.collection === 'comments').length, 1);
  assert.equal(model.visibleRecords(merged).comments['comment-valid'].data.text, '有效评论');
});

test('评论身份依次使用 commentId、旧 key、内容组合与旧 id 兜底', async () => {
  const withCommentId = await model.commentIdentity({ commentId: '123', key: 'legacy-key', text: '正文', author: '甲' });
  const withKey = await model.commentIdentity({ key: 'legacy-key', text: '正文', author: '甲' });
  const withComposite = await model.commentIdentity({ postUrl: 'https://www.xiaohongshu.com/explore/1', text: '正文' });
  const withMedia = await model.commentIdentity({ postUrl: 'https://www.xiaohongshu.com/explore/1', images: ['https://img/1'] });
  const withLegacyId = await model.commentIdentity({ id: 'old-local-id' });

  assert.equal(withCommentId, 'comment-123');
  assert.match(withKey, /^key-[a-f0-9]{64}$/);
  assert.match(withComposite, /^fallback-[a-f0-9]{64}$/);
  assert.notEqual(withComposite, withMedia);
  assert.match(withLegacyId, /^legacy-[a-f0-9]{64}$/);
});

test('无法唯一识别的新评论会被拒绝且旧迁移会记录问题', async () => {
  await assert.rejects(() => model.commentIdentity({ author: '只有作者' }), /缺少可用于去重的稳定标识/);
  await assert.rejects(() => model.commentIdentity({ postUrl: 'https://www.xiaohongshu.com/explore/1' }), /缺少可用于去重的稳定标识/);

  const space = await model.migrateLegacy([
    { author: '只有作者' },
    { postUrl: 'https://www.xiaohongshu.com/explore/1' },
    { author: '同一作者', text: '同一正文' },
    { author: '同一作者', text: '同一正文' },
    { id: 'old-a' },
    { id: 'old-b' }
  ], ['未分类'], {});
  assert.equal(Object.keys(space.remote.comments).length, 2);
  assert.equal(space.migrationIssues.length, 4);
  assert.match(space.migrationIssues[0].reason, /缺少可用于去重的稳定标识/);
});

test('文本 fallback 必须绑定帖子 URL 且不受延迟媒体变化影响', async () => {
  const base = { postUrl: 'https://www.xiaohongshu.com/explore/one', author: '甲', text: '正文' };
  const withoutMedia = await model.commentIdentity(base);
  const withMedia = await model.commentIdentity({ ...base, images: ['https://img/later'], audio: { url: 'https://audio/later' } });
  const otherPost = await model.commentIdentity({ ...base, postUrl: 'https://www.xiaohongshu.com/explore/two' });

  assert.equal(withoutMedia, withMedia);
  assert.notEqual(withoutMedia, otherPost);
  await assert.rejects(() => model.commentIdentity({ author: '甲', text: '正文' }), /缺少可用于去重的稳定标识/);
});

test('纯媒体 fallback 必须绑定帖子 URL 并包含媒体身份', async () => {
  const image = await model.commentIdentity({ postUrl: 'https://www.xiaohongshu.com/explore/one', images: ['https://img/one'] });
  const audio = await model.commentIdentity({ postUrl: 'https://www.xiaohongshu.com/explore/one', audio: { url: 'https://audio/one' } });

  assert.notEqual(image, audio);
  await assert.rejects(() => model.commentIdentity({ images: ['https://img/one'] }), /缺少可用于去重的稳定标识/);
});

test('重复 fallback 标识只迁移最新评论', async () => {
  const comments = [
    { postUrl: 'https://www.xiaohongshu.com/explore/1', author: '甲', text: '内容', savedAt: 1 },
    { postUrl: 'https://www.xiaohongshu.com/explore/1#reply', author: '甲', text: '内容', savedAt: 3, note: '新笔记' }
  ];
  const space = await model.migrateLegacy(comments, ['未分类'], {});

  assert.equal(Object.keys(space.remote.comments).length, 1);
  assert.equal(Object.values(space.remote.comments)[0].data.note, '新笔记');
});

test('重复评论按字段合并并保留冲突笔记', async () => {
  const space = await model.migrateLegacy([
    {
      id: 'older', commentId: 'merge', text: '旧正文', note: '旧笔记', images: ['https://img/old'],
      audio: 'https://audio/old', category: '好物', key: 'old-key', savedAt: 1
    },
    {
      id: 'newer', commentId: 'merge', text: '新正文', note: '新笔记', images: [],
      audio: '', category: '', key: '', savedAt: 2
    }
  ], ['未分类', '好物'], {});
  const value = space.remote.comments['comment-merge'];

  assert.equal(value.data.text, '新正文');
  assert.equal(value.data.note, '新笔记');
  assert.deepEqual(value.data.images, ['https://img/old']);
  assert.equal(value.data.audio, 'https://audio/old');
  assert.equal(value.data.categoryId, 'good-things');
  assert.equal(value.data.key, 'old-key');
  assert.equal(value.conflicts[0].field, 'note');
  assert.equal(value.conflicts[0].local, '旧笔记');
});

test('多个同时间的不同旧笔记都不会在迁移中静默丢失', async () => {
  const space = await model.migrateLegacy([
    { commentId: 'notes', text: '正文', note: '版本一', savedAt: 1 },
    { commentId: 'notes', text: '正文', note: '版本二', savedAt: 1 },
    { commentId: 'notes', text: '正文', note: '版本三', savedAt: 1 }
  ], ['未分类'], {});
  const value = space.remote.comments['comment-notes'];

  assert.equal(value.data.note, '版本三');
  assert.deepEqual(value.conflicts.map(item => item.local).sort(), ['版本一', '版本二']);
});

test('重复迁移以较新的显式清空笔记为主并保留旧笔记冲突', async () => {
  const space = await model.migrateLegacy([
    { commentId: 'clear-newer', text: '正文', note: '旧笔记', savedAt: 1 },
    { commentId: 'clear-newer', text: '正文', note: '', savedAt: 2 }
  ], ['未分类'], {});
  const value = space.remote.comments['comment-clear-newer'];

  assert.equal(value.data.note, '');
  assert.deepEqual(value.conflicts.map(item => item.local), ['旧笔记']);
});

test('重复迁移以较新的非空笔记为主并保留旧清空冲突', async () => {
  const space = await model.migrateLegacy([
    { commentId: 'clear-older', text: '正文', note: '', savedAt: 1 },
    { commentId: 'clear-older', text: '正文', note: '新笔记', savedAt: 2 }
  ], ['未分类'], {});
  const value = space.remote.comments['comment-clear-older'];

  assert.equal(value.data.note, '新笔记');
  assert.equal(value.conflicts.length, 1);
  assert.equal(value.conflicts[0].local, '');
});

test('较新重复评论缺少 note 时继承较旧的显式笔记且不制造冲突', async () => {
  const space = await model.migrateLegacy([
    { commentId: 'missing-newer', text: '旧正文', note: '旧笔记', savedAt: 1 },
    { commentId: 'missing-newer', text: '新正文', savedAt: 2 }
  ], ['未分类'], {});
  const value = space.remote.comments['comment-missing-newer'];

  assert.equal(value.data.note, '旧笔记');
  assert.deepEqual(value.conflicts, []);
});

test('默认分类 ID 固定且自定义分类使用 UUID', async () => {
  const space = await model.migrateLegacy([], ['未分类', '好物', '避雷', '搞笑', '学习'], {});

  assert.equal(space.remote.categories.uncategorized.data.name, '未分类');
  assert.equal(space.remote.categories['good-things'].data.name, '好物');
  assert.equal(space.remote.categories.warnings.data.name, '避雷');
  assert.equal(space.remote.categories.funny.data.name, '搞笑');
  const customId = Object.keys(space.remote.categories).find(id => space.remote.categories[id].data.name === '学习');
  assert.match(customId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
});

test('特殊分类名称不会污染原型且评论、顺序和总结投影均正确', async () => {
  const summaries = Object.create(null);
  summaries.__proto__ = { content: '原型总结' };
  summaries.constructor = { content: '构造器总结' };
  summaries.prototype = { content: '属性总结' };
  const space = await model.migrateLegacy([
    { commentId: 'proto', text: '一', category: '__proto__' },
    { commentId: 'constructor', text: '二', category: 'constructor' },
    { commentId: 'prototype', text: '三', category: 'prototype' }
  ], ['未分类', '__proto__', 'constructor', 'prototype'], summaries);
  const projection = model.project(space);

  assert.equal(Object.getPrototypeOf(projection.summaries), null);
  assert.deepEqual(new Set(projection.comments.map(item => item.category)), new Set(['__proto__', 'constructor', 'prototype']));
  assert.deepEqual(projection.categories, ['未分类', '__proto__', 'constructor', 'prototype']);
  assert.equal(projection.summaries.__proto__.content, '原型总结');
  assert.equal(projection.summaries.constructor.content, '构造器总结');
  assert.equal(projection.summaries.prototype.content, '属性总结');
  assert.equal(space.remote.settings.main.data.categoryOrder.length, 4);
  assert.equal({}.content, undefined);
});

test('分类重命名不改评论关系且总结按 categoryId 跟随', async () => {
  let space = await model.migrateLegacy(
    [{ id: 'a', commentId: '1', text: '内容', category: '好物' }],
    ['未分类', '好物'],
    { 好物: { content: '总结', updatedAt: 9 } }
  );
  const categoryId = 'good-things';
  const commentId = 'comment-1';
  space = model.enqueueOperation(space, 'categories', categoryId, { name: '值得买' }, { id: 'rename' });

  assert.equal(model.visibleRecords(space).comments[commentId].data.categoryId, categoryId);
  assert.equal(model.visibleRecords(space).summaries[categoryId].data.content, '总结');
  assert.equal(model.project(space).comments[0].category, '值得买');
  assert.equal(model.project(space).summaries['值得买'].content, '总结');
});

test('迁移保留评论组、媒体与旧记录元数据', async () => {
  const space = await model.migrateLegacy([{
    id: 'legacy', commentId: '7', key: 'old-key', text: '正文', author: '作者', postTitle: '标题',
    postUrl: 'https://www.xiaohongshu.com/explore/7', images: ['https://img/1'], audio: 'https://audio/1',
    groupId: 'group', groupIndex: 2, savedAt: 8
  }], ['未分类'], {});

  assert.deepEqual(space.remote.comments['comment-7'].data.images, ['https://img/1']);
  assert.equal(space.remote.comments['comment-7'].data.audio, 'https://audio/1');
  assert.equal(space.remote.comments['comment-7'].data.groupId, 'group');
  assert.equal(space.remote.comments['comment-7'].data.groupIndex, 2);
  assert.equal(space.remote.comments['comment-7'].data.key, 'old-key');
  assert.equal(space.remote.comments['comment-7'].data.legacyKey, 'old-key');
  assert.equal(model.project(space).comments[0].key, 'old-key');
});

test('无效评论被忽略且不存在的分类归入未分类', async () => {
  const space = await model.migrateLegacy([
    null,
    {},
    { commentId: 'valid', text: '可用', category: '已删除分类' }
  ], ['未分类'], {});

  assert.deepEqual(Object.keys(space.remote.comments), ['comment-valid']);
  assert.equal(space.remote.comments['comment-valid'].data.categoryId, 'uncategorized');
});

test('超长旧记录被逐项隔离且迁移问题可预览', async () => {
  const sourceComments = [
    { commentId: 'valid', text: '正常评论', category: '未分类' },
    { commentId: 'too-long', text: '字'.repeat(100_001), category: '未分类' }
  ];
  const sourceSummaries = {
    未分类: { content: '字'.repeat(100_001) },
    好物: { content: '正常总结' }
  };
  const originalText = sourceComments[1].text;
  const space = await model.migrateLegacy(sourceComments, ['未分类', '好物'], sourceSummaries);

  assert.deepEqual(Object.keys(space.remote.comments), ['comment-valid']);
  assert.equal(space.remote.summaries['good-things'].data.content, '正常总结');
  assert.equal(space.migrationIssues.length, 2);
  assert.match(space.migrationIssues[0].reason, /不能超过 100000 个字符/);
  assert.equal(sourceComments[1].text, originalText);

  const preview = model.migrationPreview(space, model.emptyWorkspace());
  assert.equal(preview.rejected, 2);
  assert.deepEqual(preview.issues, space.migrationIssues);
});

test('不同字段并发修改按字段合并', () => {
  const remote = record({ note: '旧值', categoryId: 'warnings', text: '正文' }, { revision: 2 });
  const operation = {
    id: 'op', collection: 'comments', recordId: 'c', baseRevision: 1,
    patch: { note: '本地笔记' }, baseData: { note: '旧值', categoryId: 'uncategorized', text: '正文' }
  };

  const merged = model.mergeOperation(remote, operation);
  assert.equal(merged.data.note, '本地笔记');
  assert.equal(merged.data.categoryId, 'warnings');
});

test('并发私人笔记保留本地版本作为冲突', () => {
  const operation = {
    id: 'op', collection: 'comments', recordId: 'c', baseRevision: 1,
    patch: { note: '本地' }, baseData: { note: '旧值' }
  };
  const merged = model.mergeOperation(record({ note: '另一台设备' }, { revision: 2 }), operation);

  assert.equal(merged.data.note, '另一台设备');
  assert.equal(merged.conflicts[0].field, 'note');
  assert.equal(merged.conflicts[0].local, '本地');
});

test('并发 AI 总结保留本地版本作为冲突', () => {
  const operation = {
    id: 'summary-op', collection: 'summaries', recordId: 'good-things', baseRevision: 1,
    patch: { content: '本地总结' }, baseData: { content: '旧总结' }
  };
  const merged = model.mergeOperation(record({ content: '云端总结' }, { revision: 2 }), operation);

  assert.equal(merged.data.content, '云端总结');
  assert.equal(merged.conflicts[0].field, 'content');
  assert.equal(merged.conflicts[0].local, '本地总结');
});

test('并发清空笔记和总结会保留空字符串冲突版本', () => {
  const comment = model.mergeOperation(record({ note: '设备 B' }, { revision: 2 }), {
    id: 'clear-note', collection: 'comments', recordId: 'c', baseRevision: 1,
    patch: { note: '' }, baseData: { note: '旧值' }
  });
  const summary = model.mergeOperation(record({ content: '设备 B 总结' }, { revision: 2 }), {
    id: 'clear-summary', collection: 'summaries', recordId: 'good-things', baseRevision: 1,
    patch: { content: '' }, baseData: { content: '旧总结' }
  });

  assert.equal(comment.data.note, '设备 B');
  assert.equal(comment.conflicts[0].local, '');
  assert.equal(summary.data.content, '设备 B 总结');
  assert.equal(summary.conflicts[0].local, '');
});

test('访客清空总结会进入迁移预览并作为冲突版本上传', async () => {
  const guest = await model.migrateLegacy([], ['未分类', '好物'], { 好物: { content: '' } });
  const account = await model.migrateLegacy([], ['未分类', '好物'], { 好物: { content: '账号总结' } });

  assert.equal(model.migrationPreview(guest, account).summaryConflicts, 1);
  const merged = model.mergeGuest(guest, account);
  const operation = merged.pending.find(item => item.collection === 'summaries');
  const cloud = model.mergeOperation(account.remote.summaries['good-things'], operation);
  assert.equal(cloud.data.content, '账号总结');
  assert.equal(cloud.conflicts[0].local, '');
});

test('访客总结补齐账号缺失元数据且保留账号已有值', async () => {
  const guest = await model.migrateLegacy([], ['未分类', '好物'], {
    好物: { content: '相同总结', updatedAt: 20, generatedBy: 'ai', model: 'guest-model', provider: 'guest-provider' }
  });
  const account = await model.migrateLegacy([], ['未分类', '好物'], {
    好物: { content: '相同总结', updatedAt: 0, generatedBy: '', provider: 'account-provider' }
  });

  const merged = model.mergeGuest(guest, account);
  const operation = merged.pending.find(item => item.collection === 'summaries');
  const visible = model.visibleRecords(merged).summaries['good-things'];

  assert.equal(operation.patch.content, undefined);
  assert.equal(operation.patch.updatedAt, 20);
  assert.equal(operation.patch.generatedBy, 'ai');
  assert.equal(operation.patch.model, 'guest-model');
  assert.equal(operation.patch.provider, undefined);
  assert.equal(visible.data.provider, 'account-provider');
  assert.equal(visible.data.updatedAt, 20);
});

test('缺失 note 不产生清空冲突而明确空字符串会产生', async () => {
  const account = await model.migrateLegacy([
    { commentId: 'optional-note', text: '正文', note: '账号笔记' }
  ], ['未分类'], {});
  const missing = await model.migrateLegacy([
    { commentId: 'optional-note', text: '正文' }
  ], ['未分类'], {});
  const clearing = await model.migrateLegacy([
    { commentId: 'optional-note', text: '正文', note: '' }
  ], ['未分类'], {});

  assert.equal(Object.hasOwn(missing.remote.comments['comment-optional-note'].data, 'note'), false);
  assert.equal(model.project(missing).comments[0].note, '');
  assert.equal(model.migrationPreview(missing, account).noteConflicts, 0);
  assert.equal(model.mergeGuest(missing, account).pending.some(item => item.collection === 'comments'), false);

  assert.equal(Object.hasOwn(clearing.remote.comments['comment-optional-note'].data, 'note'), true);
  assert.equal(model.migrationPreview(clearing, account).noteConflicts, 1);
  const operation = model.mergeGuest(clearing, account).pending.find(item => item.collection === 'comments');
  assert.equal(model.mergeOperation(account.remote.comments['comment-optional-note'], operation).conflicts[0].local, '');
});

test('缺失 summary content 不产生清空冲突而明确空字符串会产生', async () => {
  const account = await model.migrateLegacy([], ['未分类', '好物'], { 好物: { content: '账号总结' } });
  const missing = await model.migrateLegacy([], ['未分类', '好物'], { 好物: { updatedAt: 1 } });
  const clearing = await model.migrateLegacy([], ['未分类', '好物'], { 好物: { content: '' } });

  assert.equal(Object.hasOwn(missing.remote.summaries['good-things'].data, 'content'), false);
  assert.equal(model.project(missing).summaries['好物'].content, '');
  assert.equal(model.migrationPreview(missing, account).summaryConflicts, 0);
  const metadataOperation = model.mergeGuest(missing, account).pending.find(item => item.collection === 'summaries');
  assert.equal(Object.hasOwn(metadataOperation.patch, 'content'), false);
  assert.equal(metadataOperation.patch.updatedAt, 1);

  assert.equal(Object.hasOwn(clearing.remote.summaries['good-things'].data, 'content'), true);
  assert.equal(model.migrationPreview(clearing, account).summaryConflicts, 1);
});

test('冲突文本截断到十万字符且最多保留五个版本', () => {
  let remote = model.mergeOperation(record({ note: '云端' }, { revision: 2 }), {
    id: 'oversized', collection: 'comments', recordId: 'c', baseRevision: 1,
    patch: { note: `0${'a'.repeat(100_010)}` }, baseData: { note: '旧值' }
  });
  assert.equal(remote.conflicts[0].local.length, 100_000);

  for (let index = 0; index < 7; index++) {
    remote = model.mergeOperation(remote, {
      id: `op-${index}`, collection: 'comments', recordId: 'c', baseRevision: 1,
      patch: { note: `${index}冲突` }, baseData: { note: '旧值' }
    });
  }

  assert.equal(remote.conflicts.length, 5);
  assert.equal(remote.conflicts.at(-1).local, '6冲突');
});

test('操作入口拒绝超过十万字符的笔记和总结', () => {
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', 'c', { note: '字'.repeat(100_001) }),
    /笔记不能超过 100000 个字符/
  );
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'summaries', 'c', { content: '字'.repeat(100_001) }),
    /总结不能超过 100000 个字符/
  );
});

test('操作入口拒绝可能越过 Firestore 文档路径的记录 ID', () => {
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', '../other', { note: '内容' }),
    /记录 ID 无效/
  );
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', '汉'.repeat(200), { note: '内容' }),
    /记录 ID 过长/
  );
});

test('操作补丁拒绝危险和未知字段且不会污染记录原型', () => {
  const dangerous = JSON.parse('{"__proto__":{"polluted":true}}');
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', 'comment-safe', dangerous),
    /评论字段 __proto__ 不允许同步/
  );
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', 'comment-safe', { constructor: '危险' }),
    /评论字段 constructor 不允许同步/
  );
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', 'comment-safe', { prototype: '危险' }),
    /评论字段 prototype 不允许同步/
  );
  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'summaries', 'good-things', { unknown: 'value' }),
    /总结字段 unknown 不允许同步/
  );
  assert.throws(
    () => model.mergeOperation(record({ note: '原值' }), {
      id: 'unsafe', collection: 'comments', recordId: 'comment-safe', baseRevision: 1,
      patch: dangerous, baseData: {}
    }),
    /评论字段 __proto__ 不允许同步/
  );
  assert.equal({}.polluted, undefined);
});

test('允许字段写入为安全 own property 且数据对象无原型', () => {
  const workspace = model.enqueueOperation(model.emptyWorkspace(), 'comments', 'comment-safe', {
    text: '正文', note: '', images: ['https://img/one']
  });
  const visible = model.visibleRecords(workspace).comments['comment-safe'];
  const merged = model.mergeOperation(undefined, workspace.pending[0]);

  assert.equal(Object.getPrototypeOf(visible.data), null);
  assert.equal(Object.getPrototypeOf(merged.data), null);
  assert.equal(Object.hasOwn(merged.data, 'note'), true);
});

test('过期编辑不能恢复墓碑，显式重新收藏可以恢复', () => {
  const tombstone = record({}, { revision: 4, deleted: true });
  const edit = { id: 'edit', collection: 'comments', recordId: 'c', baseRevision: 2, patch: { note: '离线编辑' }, baseData: {} };
  const restore = { id: 'restore', collection: 'comments', recordId: 'c', baseRevision: 4, patch: { text: '恢复' }, baseData: {}, restore: true };

  assert.equal(model.mergeOperation(tombstone, edit).deleted, true);
  assert.equal(model.mergeOperation(tombstone, restore).deleted, false);
  assert.equal(model.mergeOperation(tombstone, restore).data.text, '恢复');
});

test('确认上传操作后保留后来排队的编辑', () => {
  let space = model.emptyWorkspace();
  space = model.enqueueOperation(space, 'comments', 'comment-1', { text: '第一版' }, { id: 'first' });
  space = model.enqueueOperation(space, 'comments', 'comment-1', { note: '第二版' }, { id: 'second' });
  space = model.acknowledge(space, 'first', record({ text: '第一版' }));

  assert.deepEqual(space.pending.map(item => item.id), ['second']);
  assert.equal(model.visibleRecords(space).comments['comment-1'].data.note, '第二版');
});

test('迁移预览统计评论、分类、总结、重复项与笔记冲突', async () => {
  const guest = await model.migrateLegacy([
    { commentId: '1', text: '一', note: '本地', category: '学习' },
    { commentId: '2', text: '二', category: '学习' }
  ], ['未分类', '学习'], { 学习: { content: '本地总结' } });
  const account = await model.migrateLegacy([
    { commentId: '1', text: '一', note: '云端', category: '学习' }
  ], ['未分类', '学习'], { 学习: { content: '云端总结' } });

  assert.deepEqual(model.migrationPreview(guest, account), {
    comments: 2,
    categories: 1,
    summaries: 1,
    duplicates: 1,
    additions: 1,
    noteConflicts: 1,
    summaryConflicts: 1,
    rejected: 0,
    issues: []
  });
});

test('访客合并把新增数据与冲突内容放入账号操作队列', async () => {
  const guest = await model.migrateLegacy([
    { commentId: '1', text: '一', note: '本地', category: '学习' },
    { commentId: '2', text: '二', category: '学习' }
  ], ['未分类', '学习'], { 学习: { content: '本地总结' } });
  const account = await model.migrateLegacy([
    { commentId: '1', text: '一', note: '云端', category: '学习' }
  ], ['未分类', '学习'], { 学习: { content: '云端总结' } });

  const result = model.mergeGuest(guest, account);
  const commentOps = result.pending.filter(item => item.collection === 'comments');
  assert.equal(commentOps.some(item => item.recordId === 'comment-2'), true);
  const noteOp = commentOps.find(item => item.recordId === 'comment-1');
  assert.equal(model.mergeOperation(account.remote.comments['comment-1'], noteOp).conflicts[0].local, '本地');
  const summaryOp = result.pending.find(item => item.collection === 'summaries');
  assert.equal(model.mergeOperation(account.remote.summaries[summaryOp.recordId], summaryOp).conflicts[0].local, '本地总结');
});

test('访客重复评论补齐账号空字段但不覆盖账号非空字段', async () => {
  const guest = await model.migrateLegacy([{
    commentId: 'shared', text: '访客正文', author: '访客作者', postTitle: '帖子标题',
    postUrl: 'https://www.xiaohongshu.com/explore/shared', images: ['https://img/guest'],
    audio: 'https://audio/guest', groupId: 'guest-group', groupIndex: 0, key: 'guest-key',
    category: '好物', note: '访客笔记'
  }], ['未分类', '好物'], {});
  const account = await model.migrateLegacy([{
    commentId: 'shared', text: '账号正文', author: '账号作者', images: [], audio: '',
    category: '未分类', note: '账号笔记'
  }], ['未分类', '好物'], {});
  account.remote.comments['comment-shared'].data.categoryId = '';

  const merged = model.mergeGuest(guest, account);
  const operation = merged.pending.find(item => item.collection === 'comments');
  const visible = model.visibleRecords(merged).comments['comment-shared'];
  const cloud = model.mergeOperation(account.remote.comments['comment-shared'], operation);

  assert.equal(operation.patch.text, undefined);
  assert.equal(operation.patch.author, undefined);
  assert.equal(visible.data.text, '账号正文');
  assert.equal(visible.data.author, '账号作者');
  assert.equal(visible.data.postTitle, '帖子标题');
  assert.equal(visible.data.postUrl, 'https://www.xiaohongshu.com/explore/shared');
  assert.deepEqual(visible.data.images, ['https://img/guest']);
  assert.equal(visible.data.audio, 'https://audio/guest');
  assert.equal(visible.data.groupId, 'guest-group');
  assert.equal(visible.data.groupIndex, 0);
  assert.equal(visible.data.key, 'guest-key');
  assert.equal(visible.data.categoryId, 'good-things');
  assert.equal(cloud.conflicts.some(item => item.field === 'note' && item.local === '访客笔记'), true);
});

test('缺失 savedAt 不写入零值且访客正时间可补齐账号', async () => {
  const account = await model.migrateLegacy([
    { commentId: 'saved-time', text: '正文' }
  ], ['未分类'], {});
  const guest = await model.migrateLegacy([
    { commentId: 'saved-time', text: '正文', savedAt: 123 }
  ], ['未分类'], {});

  assert.equal(Object.hasOwn(account.remote.comments['comment-saved-time'].data, 'savedAt'), false);
  assert.equal(model.project(account).comments[0].savedAt, undefined);
  account.remote.comments['comment-saved-time'].data.savedAt = 0;
  const merged = model.mergeGuest(guest, account);
  const operation = merged.pending.find(item => item.collection === 'comments');
  assert.equal(operation.patch.savedAt, 123);
  assert.equal(model.visibleRecords(merged).comments['comment-saved-time'].data.savedAt, 123);
});

test('分类合并优先稳定 ID 且不会把账号重命名改回旧名称', async () => {
  const guest = await model.migrateLegacy([
    { commentId: 'category', text: '正文', category: '好物' }
  ], ['未分类', '好物'], {});
  const account = await model.migrateLegacy([], ['未分类', '好物'], {});
  account.remote.categories['good-things'].data.name = '值得买';

  const merged = model.mergeGuest(guest, account);
  const categoryOperation = merged.pending.find(item => item.collection === 'categories' && item.recordId === 'good-things');
  const commentOperation = merged.pending.find(item => item.collection === 'comments');

  assert.equal(categoryOperation, undefined);
  assert.equal(commentOperation.patch.categoryId, 'good-things');
  assert.equal(model.visibleRecords(merged).categories['good-things'].data.name, '值得买');
});

test('迁移预览按稳定分类 ID 识别已重命名默认分类的总结冲突', async () => {
  const guest = await model.migrateLegacy([], ['未分类', '好物'], {
    好物: { content: '访客总结' }
  });
  const account = await model.migrateLegacy([], ['未分类', '好物'], {
    好物: { content: '账号总结' }
  });
  account.remote.categories['good-things'].data.name = '值得买';

  assert.equal(model.migrationPreview(guest, account).summaryConflicts, 1);
  const merged = model.mergeGuest(guest, account);
  const operation = merged.pending.find(item => item.collection === 'summaries');
  assert.equal(operation.recordId, 'good-things');
  assert.equal(model.mergeOperation(account.remote.summaries['good-things'], operation).conflicts.length, 1);
});

test('重复旧笔记从预览到访客迁移确认后仍保留冲突', async () => {
  const guest = await model.migrateLegacy([
    { commentId: 'legacy-notes', text: '正文', note: '旧笔记', savedAt: 1 },
    { commentId: 'legacy-notes', text: '正文', note: '新笔记', savedAt: 2 }
  ], ['未分类'], {});
  const account = model.emptyWorkspace();

  assert.equal(model.migrationPreview(guest, account).noteConflicts, 1);
  let merged = model.mergeGuest(guest, account);
  const operation = merged.pending.find(item => item.collection === 'comments' && item.recordId === 'comment-legacy-notes');
  assert.equal(model.visibleRecords(merged).comments['comment-legacy-notes'].conflicts[0].local, '旧笔记');

  const cloudRecord = model.mergeOperation(undefined, operation);
  merged = model.acknowledge(merged, operation.id, cloudRecord);
  assert.equal(model.visibleRecords(merged).comments['comment-legacy-notes'].conflicts[0].local, '旧笔记');
});

test('导入操作携带的冲突仍受数量与文本边界限制', () => {
  const conflicts = Array.from({ length: 7 }, (_, index) => ({
    id: `legacy-${index}`,
    field: 'note',
    local: `${index}旧笔记`
  }));
  const workspace = model.enqueueOperation(
    model.emptyWorkspace(),
    'comments',
    'comment-imported',
    { text: '正文', note: '当前笔记' },
    { conflicts }
  );

  const operation = workspace.pending[0];
  const record = model.mergeOperation(undefined, operation);
  assert.equal(record.conflicts.length, 5);
  assert.equal(record.conflicts.at(-1).local, '6旧笔记');
});

test('访客大批量迁移只克隆一次完整工作区并线性追加操作', async () => {
  const comments = Array.from({ length: 2_000 }, (_, index) => ({
    commentId: String(index + 1),
    text: `评论 ${index + 1}`
  }));
  const guest = await model.migrateLegacy(comments, ['未分类'], {});
  const account = model.emptyWorkspace();
  const originalStructuredClone = globalThis.structuredClone;
  let workspaceCloneCount = 0;
  globalThis.structuredClone = value => {
    if (value?.remote && Array.isArray(value.pending) && value.cursors) workspaceCloneCount += 1;
    return originalStructuredClone(value);
  };
  const startedAt = performance.now();
  let merged;
  try {
    merged = model.mergeGuest(guest, account);
  } finally {
    globalThis.structuredClone = originalStructuredClone;
  }

  assert.equal(workspaceCloneCount, 1);
  assert.equal(merged.pending.filter(item => item.collection === 'comments').length, 2_000);
  assert.equal(Object.keys(account.remote.comments).length, 0);
  assert.equal(performance.now() - startedAt < 5_000, true);
});

test('访客与账号记录单独合法但合并冲突后超预算时拒绝整次迁移', async () => {
  const account = await model.migrateLegacy([{
    commentId: 'combined-budget',
    text: 't'.repeat(100_000),
    note: 'n'.repeat(100_000),
    author: 'a'.repeat(8_000),
    postTitle: 'p'.repeat(32_000),
    key: 'k'.repeat(16_000),
    images: Array.from({ length: 100 }, (_, index) => `https://img.example/${index}/${'x'.repeat(2_500)}`)
  }], ['未分类'], {});
  const guest = await model.migrateLegacy([
    { commentId: 'combined-budget', note: '字'.repeat(100_000) }
  ], ['未分类'], {});
  const before = JSON.stringify(account);

  assert.throws(() => model.mergeGuest(guest, account), /记录过大/);
  assert.equal(JSON.stringify(account), before);
});

test('完整记录预算同时计算数据、多个冲突和记录包装字段', () => {
  const largeData = {
    commentId: 'conflict-budget',
    text: 't'.repeat(100_000),
    note: 'n'.repeat(100_000),
    author: 'a'.repeat(8_000),
    postTitle: 'p'.repeat(32_000),
    key: 'k'.repeat(16_000),
    images: Array.from({ length: 100 }, (_, index) => `https://img.example/${index}/${'x'.repeat(2_500)}`)
  };
  const conflicts = Array.from({ length: 3 }, (_, index) => ({
    id: `conflict-${index}`,
    field: 'note',
    local: `${index}${'c'.repeat(99_999)}`
  }));

  assert.throws(
    () => model.enqueueOperation(model.emptyWorkspace(), 'comments', 'comment-conflict-budget', largeData, { conflicts }),
    /记录过大/
  );
});

test('重复迁移追加冲突后超预算会隔离该项并保留已有及后续评论', async () => {
  const first = {
    commentId: 'duplicate-budget',
    text: 't'.repeat(100_000),
    note: 'n'.repeat(100_000),
    author: 'a'.repeat(8_000),
    postTitle: 'p'.repeat(32_000),
    key: 'k'.repeat(16_000),
    images: Array.from({ length: 100 }, (_, index) => `https://img.example/${index}/${'x'.repeat(1_600)}`),
    savedAt: 1
  };
  const duplicate = { commentId: 'duplicate-budget', note: '字'.repeat(100_000), savedAt: 2 };
  const later = { commentId: 'later-valid', text: '后续有效评论' };

  assert.equal((await model.migrateLegacy([first], ['未分类'], {})).migrationIssues.length, 0);
  assert.equal((await model.migrateLegacy([duplicate], ['未分类'], {})).migrationIssues.length, 0);

  const workspace = await model.migrateLegacy([first, duplicate, later], ['未分类'], {});
  assert.equal(workspace.migrationIssues.length, 1);
  assert.match(workspace.migrationIssues[0].reason, /记录过大/);
  const visible = model.visibleRecords(workspace);
  assert.equal(visible.comments['comment-duplicate-budget'].data.note, first.note);
  assert.equal(visible.comments['comment-duplicate-budget'].data.savedAt, 1);
  assert.equal(visible.comments['comment-later-valid'].data.text, '后续有效评论');

  const state = await createState([first, duplicate, later], ['未分类'], {});
  assert.equal(state.guest.migrationIssues.length, 1);
  assert.doesNotThrow(() => model.visibleRecords(state.guest));
  assert.equal(model.visibleRecords(state.guest).comments['comment-later-valid'].data.text, '后续有效评论');
});

test('另一个设备重传原图索引时保留同哈希的云端缩略图', () => {
  const image = { hash: 'a'.repeat(64), contentType: 'image/webp', size: 3 };
  const current = { data: { images: [{ ...image, thumbnail: 'YWJj' }] }, revision: 1, conflicts: [] };
  const merged = model.mergeOperation(current, { collection: 'comments', patch: { images: [image] } });
  assert.equal(merged.data.images[0].thumbnail, 'YWJj');
});

test('评论达到记录预算时保留正文和本机原图索引', () => {
  const thumb = 'YWJj'.repeat(4096);
  const images = Array.from({ length: 10 }, (_, index) => ({
    hash: String(index).repeat(64), contentType: 'image/webp', size: 3, thumbnail: thumb
  }));
  const text = '中'.repeat(100000);
  const current = record({ text, note: text });
  const merged = model.mergeOperation(current, { collection: 'comments', patch: { images } });
  assert.equal(merged.data.text, text);
  assert.equal(merged.data.images[0].hash, images[0].hash);
  assert.equal(merged.data.images.some(item => item.thumbnail), false);
});

test('空工作区包含持久化媒体清理队列', () => {
  const workspace = model.emptyWorkspace();
  assert.deepEqual(workspace.pendingMediaDeletes, []);
});

test('旧图片 URL 与新媒体描述在投影中同时保留', async () => {
  const workspace = await model.migrateLegacy([{
    commentId: 'mixed-media', text: '混合格式', category: '未分类',
    images: [
      'https://img.example/legacy.webp',
      { hash: 'b'.repeat(64), contentType: 'image/webp', size: 2048 }
    ],
    imageFailureCount: 1
  }], ['未分类'], {});
  const comment = model.project(workspace).comments[0];
  assert.equal(comment.images.length, 2);
  assert.equal(comment.images[1].hash, 'b'.repeat(64));
  assert.equal(comment.imageFailureCount, 1);
});

test('纯图片评论使用新媒体哈希生成稳定身份', async () => {
  const source = {
    postUrl: 'https://www.xiaohongshu.com/explore/media-only',
    images: [{ hash: 'c'.repeat(64), contentType: 'image/png', size: 3 }]
  };
  const first = await model.commentIdentity(source);
  const second = await model.commentIdentity(structuredClone(source));
  assert.equal(first, second);
  assert.match(first, /^fallback-[a-f0-9]{64}$/);
});
