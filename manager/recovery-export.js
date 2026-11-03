/**
 * 把扩展本地存储转换为管理页可重新导入的数据恢复备份。
 */
import { currentWorkspace } from '../storage/account-state.js';
import { project } from '../storage/model.js';

const LEGACY_KEYS = ['xhs_comments', 'xhs_categories', 'xhs_summaries'];
const COMMENT_EXPORT_FIELDS = [
  'id', 'commentId', 'text', 'author', 'postUrl', 'postTitle', 'images', 'audio', 'groupId',
  'groupIndex', 'note', 'savedAt', 'key', 'legacyId', 'legacyKey', 'category'
];
const SUMMARY_EXPORT_FIELDS = ['content', 'updatedAt', 'generatedBy', 'model', 'provider'];

function legacyProjection(snapshot) {
  return {
    comments: Array.isArray(snapshot.xhs_comments) ? snapshot.xhs_comments : [],
    categories: Array.isArray(snapshot.xhs_categories) ? snapshot.xhs_categories : ['未分类'],
    summaries: snapshot.xhs_summaries && typeof snapshot.xhs_summaries === 'object'
      && !Array.isArray(snapshot.xhs_summaries)
      ? snapshot.xhs_summaries
      : {}
  };
}

/** 只保留正式导入器允许的评论字段。 */
function exportComment(comment) {
  return Object.fromEntries(COMMENT_EXPORT_FIELDS
    .filter(field => Object.hasOwn(comment, field))
    .map(field => [field, structuredClone(comment[field])]));
}

/** 把旧字符串总结和新版对象总结统一成可导入结构。 */
function exportSummary(summary) {
  if (typeof summary === 'string') return { content: summary };
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return null;
  return Object.fromEntries(SUMMARY_EXPORT_FIELDS
    .filter(field => Object.hasOwn(summary, field))
    .map(field => [field, structuredClone(summary[field])]));
}

/** 生成管理页正式导入入口可接受的数据投影。 */
function importableProjection(source) {
  return {
    categories: structuredClone(source.categories),
    comments: source.comments.map(exportComment),
    summaries: Object.fromEntries(Object.entries(source.summaries)
      .map(([category, summary]) => [category, exportSummary(summary)])
      .filter(([, summary]) => summary !== null))
  };
}

/** 安全投影单个工作区，损坏时交给后续候选工作区兜底。 */
function projectedWorkspace(workspace) {
  if (!workspace) return null;
  try {
    return project(workspace);
  } catch {
    return null;
  }
}

/** 按当前工作区、访客、其他账号的顺序寻找包含评论的新版工作区。 */
function selectStateProjection(state) {
  let current = null;
  try {
    current = projectedWorkspace(currentWorkspace(state));
  } catch {
    current = null;
  }
  if (current?.comments.length) return { projection: current, source: 'current' };

  const guest = projectedWorkspace(state?.guest);
  if (guest?.comments.length) return { projection: guest, source: 'guest' };

  for (const [accountUid, account] of Object.entries(state?.accounts || {})) {
    const accountProjection = projectedWorkspace(account?.workspace);
    if (accountProjection?.comments.length) {
      return { projection: accountProjection, source: 'account', accountUid };
    }
  }
  return null;
}

/** 生成数据恢复备份。 */
export function createRecoveryBackup(snapshot, exportedAt = new Date().toISOString()) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) {
    throw new Error('本地存储快照格式无效');
  }

  const state = snapshot.xhs_comment_state_v2;
  const selectedState = state ? selectStateProjection(state) : null;
  const legacy = legacyProjection(snapshot);
  const selected = selectedState || (legacy.comments.length
    ? {
        projection: legacy,
        source: 'legacy',
        ...(state ? { warning: '新版状态损坏或没有可恢复评论，已使用旧版兼容数据恢复。' } : {})
      }
    : null);
  if (!selected) throw new Error('没有找到可恢复的评论');

  const backup = importableProjection(selected.projection);
  const legacyKeys = Object.fromEntries(LEGACY_KEYS.map(key => [key, structuredClone(snapshot[key])]));

  return {
    version: 1,
    exportedAt,
    ...backup,
    _recovery: {
      version: 1,
      source: selected.source,
      ...(selected.accountUid ? { accountUid: selected.accountUid } : {}),
      ...(selected.warning ? { warning: selected.warning } : {}),
      xhs_comment_state_v2: state ? structuredClone(state) : null,
      legacyKeys
    }
  };
}
