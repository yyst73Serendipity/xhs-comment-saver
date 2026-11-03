/**
 * 验证后台失效时的数据恢复备份仍可被管理页安全导入。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  activateAccount,
  createState,
  currentWorkspace,
  mutate
} from '../storage/account-state.js';
import { project } from '../storage/model.js';
import { createRecoveryBackup } from '../manager/recovery-export.js';

const EXPORTED_AT = '2026-11-03T15:00:00.000Z';

/** 验证下载后的 JSON 可以通过正式导入入口恢复核心业务数据。 */
async function importSerializedBackup(backup) {
  const targetState = await createState([], ['未分类'], {});
  const serializedBackup = JSON.parse(JSON.stringify(backup));
  await mutate(targetState, { action: 'importData', data: serializedBackup });
  return project(currentWorkspace(targetState));
}

test('新版状态导出当前工作区并保留原始状态兜底', async () => {
  const state = await createState([
    {
      commentId: 'comment-1',
      text: '需要恢复的评论',
      note: '私人笔记',
      category: '产品灵感',
      savedAt: 100
    }
  ], ['未分类', '产品灵感'], {
    产品灵感: { content: '分类总结', updatedAt: 200 }
  });

  const backup = createRecoveryBackup({ xhs_comment_state_v2: state }, EXPORTED_AT);

  assert.equal(backup.version, 1);
  assert.equal(backup.exportedAt, EXPORTED_AT);
  assert.deepEqual(backup.categories, ['未分类', '产品灵感']);
  assert.equal(backup.comments.length, 1);
  assert.equal(backup.comments[0].text, '需要恢复的评论');
  assert.equal(backup.comments[0].note, '私人笔记');
  assert.equal(Object.hasOwn(backup.comments[0], 'categoryId'), false);
  assert.equal(Object.hasOwn(backup.comments[0], 'noteConflicts'), false);
  assert.equal(backup.summaries['产品灵感'].content, '分类总结');
  assert.equal(Object.hasOwn(backup.summaries['产品灵感'], 'contentConflicts'), false);
  assert.equal(backup._recovery.source, 'current');
  assert.deepEqual(
    JSON.parse(JSON.stringify(backup._recovery.xhs_comment_state_v2)),
    JSON.parse(JSON.stringify(state))
  );

  const restored = await importSerializedBackup(backup);
  assert.deepEqual(restored.categories, backup.categories);
  assert.equal(restored.comments[0].text, '需要恢复的评论');
  assert.equal(restored.comments[0].note, '私人笔记');
  assert.equal(restored.comments[0].category, '产品灵感');
  assert.equal(restored.summaries['产品灵感'].content, '分类总结');
});

test('旧版字符串总结会规范化并可通过正式导入入口恢复', async () => {
  const backup = createRecoveryBackup({
    xhs_categories: ['未分类', '学习'],
    xhs_comments: [{ commentId: 'legacy-1', text: '旧评论', category: '学习' }],
    xhs_summaries: { 学习: '旧版字符串总结' }
  }, EXPORTED_AT);

  assert.deepEqual(backup.categories, ['未分类', '学习']);
  assert.equal(backup.comments[0].text, '旧评论');
  assert.deepEqual(backup.summaries['学习'], { content: '旧版字符串总结' });
  assert.equal(backup._recovery.source, 'legacy');
  assert.deepEqual(backup._recovery.legacyKeys, {
    xhs_comments: [{ commentId: 'legacy-1', text: '旧评论', category: '学习' }],
    xhs_categories: ['未分类', '学习'],
    xhs_summaries: { 学习: '旧版字符串总结' }
  });

  const restored = await importSerializedBackup(backup);
  assert.equal(restored.comments[0].text, '旧评论');
  assert.equal(restored.comments[0].category, '学习');
  assert.equal(restored.summaries['学习'].content, '旧版字符串总结');
});

test('新版状态损坏时回退到仍完好的旧版存储键', async () => {
  const damagedState = {
    version: 2,
    activeAccountUid: null,
    guest: { damaged: true },
    accounts: {}
  };
  const backup = createRecoveryBackup({
    xhs_comment_state_v2: damagedState,
    xhs_categories: ['未分类', '学习'],
    xhs_comments: [{ commentId: 'legacy-1', text: '旧版兜底评论', category: '学习' }],
    xhs_summaries: { 学习: { content: '旧版兜底总结' } }
  }, EXPORTED_AT);

  assert.equal(backup._recovery.source, 'legacy');
  assert.match(backup._recovery.warning, /新版状态损坏.*旧版兼容数据/);
  assert.deepEqual(backup._recovery.xhs_comment_state_v2, damagedState);
  assert.equal(backup.comments[0].text, '旧版兜底评论');
  const restored = await importSerializedBackup(backup);
  assert.equal(restored.comments[0].category, '学习');
  assert.equal(restored.summaries['学习'].content, '旧版兜底总结');
});

test('当前账号为空时优先恢复非空访客工作区', async () => {
  const state = await createState([
    { commentId: 'guest-1', text: '访客评论', category: '未分类' }
  ], ['未分类'], {});
  activateAccount(state, { uid: 'empty-account' });

  const backup = createRecoveryBackup({ xhs_comment_state_v2: state }, EXPORTED_AT);

  assert.equal(backup._recovery.source, 'guest');
  assert.equal(backup.comments[0].text, '访客评论');
});

test('当前账号和访客均为空时恢复首个非空账号工作区', async () => {
  const state = await createState([], ['未分类'], {});
  activateAccount(state, { uid: 'saved-account' });
  await mutate(state, {
    action: 'saveComment',
    data: { commentId: 'account-1', text: '账号评论', category: '未分类' }
  });
  activateAccount(state, { uid: 'empty-account' });

  const backup = createRecoveryBackup({ xhs_comment_state_v2: state }, EXPORTED_AT);

  assert.equal(backup._recovery.source, 'account');
  assert.equal(backup._recovery.accountUid, 'saved-account');
  assert.equal(backup.comments[0].text, '账号评论');
});

test('没有任何评论时拒绝生成空备份', () => {
  assert.throws(
    () => createRecoveryBackup({
      xhs_categories: ['未分类'],
      xhs_comments: [],
      xhs_summaries: {}
    }, EXPORTED_AT),
    /没有找到可恢复的评论/
  );
});

test('恢复页面只读取业务白名单并由用户主动下载', async () => {
  const [html, script] = await Promise.all([
    readFile('manager/recovery.html', 'utf8').catch(() => ''),
    readFile('manager/recovery.js', 'utf8').catch(() => '')
  ]);

  assert.match(html, /id="recovery-statistics"/);
  assert.match(html, /id="download-recovery"/);
  assert.match(html, /src="recovery\.js"/);
  assert.doesNotMatch(html, /https?:\/\//);
  assert.doesNotMatch(html, /<form\b/);
  for (const key of [
    'xhs_comment_state_v2', 'xhs_comments', 'xhs_categories', 'xhs_summaries'
  ]) assert.match(script, new RegExp(`['"]${key}['"]`));
  assert.doesNotMatch(script, /xhs_api_config/);
  assert.match(script, /chrome\.storage\.local\.get\(RECOVERY_STORAGE_KEYS\)/);
  assert.match(script, /createRecoveryBackup\(snapshot\)/);
  assert.match(script, /downloadButton\.addEventListener\('click'/);
  assert.match(script, /_recovery\.warning/);
});
