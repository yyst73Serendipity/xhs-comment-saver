# 「全部」分类评论卡片裁切修复 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 禁止评论列表直属卡片被 Flex 压缩，确保「全部」分类下大量评论仍完整显示并由列表容器滚动。

**Architecture:** 保留现有纵向 Flex 列表和 `overflow-y: auto` 滚动结构，只给直属的普通评论卡片与评论组卡片设置 `flex: 0 0 auto`。使用现有 Node.js 静态契约测试锁定两个选择器及其非收缩规则，不修改评论过滤、分组或存储逻辑。

**Tech Stack:** Chrome Manifest V3、HTML/CSS、原生 JavaScript、Node.js `node:test`

## Global Constraints

- 不修改评论过滤、排序、分组或存储逻辑。
- 不改变卡片间距、颜色、圆角、阴影或响应式布局。
- 不新增第三方依赖。
- 新增测试必须位于项目根目录的 `tests/` 目录，并先验证失败再写生产代码。
- 注释使用中文，保持简洁；本修复无需新增抽象或兼容逻辑。
- README 必须同步说明大量评论时卡片完整展示和列表滚动行为。
- 完成后检查 diff，并以中文 `类型: 简述` 格式创建单一职责提交。

---

### Task 1: 阻止评论卡片在滚动列表中收缩

**Files:**
- Modify: `tests/manager-ui.test.js`
- Modify: `manager/manager.css:819-839`
- Modify: `README.md:22-33`

**Interfaces:**
- Consumes: `.comment-list` 作为纵向 Flex 容器，直属子元素为 `.comment-card` 或 `.comment-group-card`。
- Produces: `.comment-list > .comment-card, .comment-list > .comment-group-card { flex: 0 0 auto; }` 布局契约；不新增 JavaScript 接口。

- [ ] **Step 1: 写入失败的布局回归测试**

在 `tests/manager-ui.test.js` 的“作者缺失时不渲染空胶囊”测试后增加：

```js
test('评论列表卡片保持内容高度并通过容器滚动', () => {
  const cardFlexRule = managerCss.match(
    /\.comment-list\s*>\s*\.comment-card,\s*\.comment-list\s*>\s*\.comment-group-card\s*\{([\s\S]*?)\}/
  )?.[1] || '';

  assert.notEqual(cardFlexRule, '', '评论列表直属卡片必须定义独立布局规则');
  assert.match(cardFlexRule, /flex:\s*0\s+0\s+auto/);
});
```

- [ ] **Step 2: 运行目标测试并确认按预期失败**

Run:

```bash
node --test --test-name-pattern='评论列表卡片保持内容高度并通过容器滚动' tests/manager-ui.test.js
```

Expected: `FAIL`，失败信息包含 `评论列表直属卡片必须定义独立布局规则`；失败原因必须是当前 CSS 缺少直属卡片非收缩规则，而不是正则语法或文件读取错误。

- [ ] **Step 3: 添加最小 CSS 修复**

在 `manager/manager.css` 的 `.comment-list` 规则之后、`/* ===== 评论卡片 ===== */` 之前增加：

```css
/* 列表溢出时保持卡片完整高度，由列表容器负责滚动。 */
.comment-list > .comment-card,
.comment-list > .comment-group-card {
  flex: 0 0 auto;
}
```

- [ ] **Step 4: 同步 README 功能说明**

在 `README.md` 的“管理页”功能列表中，紧跟“评论支持按分类筛选、关键词搜索……”一项增加：

```markdown
- 评论数量超过可视区域时，卡片保持完整高度并在列表内滚动，长文本和元信息不会被裁切
```

- [ ] **Step 5: 运行目标测试并确认通过**

Run:

```bash
node --test --test-name-pattern='评论列表卡片保持内容高度并通过容器滚动' tests/manager-ui.test.js
```

Expected: 目标测试 `PASS`，其他测试因名称过滤显示为 `SKIP`，进程退出码为 `0`。

- [ ] **Step 6: 运行完整单元测试**

Run:

```bash
npm test
```

Expected: 所有 `tests/*.test.js` 测试通过，失败数为 `0`。

- [ ] **Step 7: 运行生产构建验证**

Run:

```bash
npm run build
```

Expected: 构建命令退出码为 `0`，生成或更新 `dist/extension`，且构建输出不包含错误。

- [ ] **Step 8: 人工验证扩展管理页**

1. 在 `chrome://extensions` 重新加载 `dist/extension`。
2. 重新打开管理页，选择「全部」。
3. 确认长文本卡片完整显示正文、作者、分类、时间和删除入口，评论列表可独立向下滚动。
4. 选择「AI/Agent/技术」，确认单独分类的卡片布局没有变化。
5. 展开和收起“关联评论”，确认卡片高度随内容变化且圆角、边框没有破损。

Expected: 「全部」与单独分类均无卡片裁切，滚动、关联评论和主题视觉正常。由于自动化工具无法读取 `chrome-extension://` 页面，这一步以用户侧 Chrome 的可见结果为准。

- [ ] **Step 9: 检查最终变更**

Run:

```bash
git diff --check
git diff -- manager/manager.css tests/manager-ui.test.js README.md
git status --short
```

Expected: `git diff --check` 无输出；diff 仅包含测试、最小 CSS 规则和 README 功能说明；状态中不包含意外文件。`dist/` 已被 `.gitignore` 忽略，不应进入提交。

- [ ] **Step 10: 提交修复**

Run:

```bash
git add manager/manager.css tests/manager-ui.test.js README.md
git commit -m '修复: 全部分类评论卡片被压缩'
```

Expected: 创建一个只包含本次修复、测试和 README 同步的提交。
