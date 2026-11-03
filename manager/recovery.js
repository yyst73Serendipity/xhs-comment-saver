/**
 * 数据恢复页控制器，只读取业务存储白名单并在用户点击后下载备份。
 */
import { createRecoveryBackup } from './recovery-export.js';

const RECOVERY_STORAGE_KEYS = [
  'xhs_comment_state_v2',
  'xhs_comments',
  'xhs_categories',
  'xhs_summaries'
];

const statistics = document.getElementById('recovery-statistics');
const downloadButton = document.getElementById('download-recovery');
const status = document.getElementById('recovery-status');
let recoveryBackup = null;

/** 把备份保存为本机 JSON 文件。 */
function downloadBackup(backup) {
  const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = `xhs-comments-recovery-${new Date().toISOString().slice(0, 16).replace(':', '-')}.json`;
  anchor.click();
  URL.revokeObjectURL(url);
}

/** 读取本机扩展存储并显示可恢复的数据规模。 */
async function loadRecoveryData() {
  try {
    const snapshot = await chrome.storage.local.get(RECOVERY_STORAGE_KEYS);
    recoveryBackup = createRecoveryBackup(snapshot);
    const summaryCount = Object.keys(recoveryBackup.summaries).length;
    statistics.textContent = [
      `分类 ${recoveryBackup.categories.length} 个`,
      `评论 ${recoveryBackup.comments.length} 条`,
      `AI 总结 ${summaryCount} 份`
    ].join(' · ');
    status.textContent = recoveryBackup._recovery.warning
      ? `${recoveryBackup._recovery.warning} 请重点核对数量，确认无误后下载备份。`
      : '请核对数量，确认无误后下载备份。';
    downloadButton.disabled = false;
  } catch (error) {
    statistics.textContent = '无法生成恢复备份';
    status.textContent = error?.message || '读取本机数据失败';
    status.classList.add('error');
  }
}

downloadButton.addEventListener('click', () => {
  if (!recoveryBackup) return;
  downloadBackup(recoveryBackup);
  status.textContent = '备份已开始下载，请确认文件已经保存到本机。';
});

void loadRecoveryData();
