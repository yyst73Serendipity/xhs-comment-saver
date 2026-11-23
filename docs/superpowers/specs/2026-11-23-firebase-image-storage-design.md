# 评论图片持久化与 Firebase Storage 同步设计

## 目标

收藏评论时由扩展后台立即下载图片文件，将图片二进制安全保存在本机，并通过 Firebase Storage 私有路径跨设备同步。小红书临时 CDN 地址失效后，管理页仍能显示已经成功保存的图片。

本功能只保证实施后新收藏的图片。现有记录中的失效临时 URL 不迁移、不自动修复。

## 现状与根因

内容脚本当前把评论图片的 `img.src` 直接写入评论记录，管理页随后继续使用该 URL 请求图片。小红书评论图片地址带有时间和签名路径，过期后返回 `403`，因此目前保存的是临时地址，不是图片文件。

现有评论、分类和总结通过 `chrome.storage.local` 保存版本化工作区，并由同步引擎写入 Firestore。图片二进制不适合进入该状态对象，也不能写入 Firestore 评论文档。

## 方案选择

采用“IndexedDB 本地缓存 + Firebase Storage 私有对象 + 现有同步队列”的两阶段方案：

1. 收藏时先在 Service Worker 中下载图片并写入 IndexedDB。
2. 评论记录保存稳定媒体描述，不再把新图片记录为小红书临时 URL。
3. 登录用户同步时先上传媒体对象，再提交引用它的 Firestore 评论。
4. 其他设备通过后台携带 Firebase 身份下载私有对象，并写入本机 IndexedDB 缓存。

不采用收藏时直接上传，因为网络失败或 MV3 Service Worker 被回收会丢失临时图片；不采用 Base64 写入 Firestore，因为会快速触及单文档大小限制。

## 媒体数据模型

新图片使用以下描述对象：

```js
{
  hash: "图片二进制的 SHA-256 十六进制摘要",
  contentType: "image/webp",
  size: 123456
}
```

评论新增 `imageFailureCount` 整数字段，记录收藏当时未能下载的图片数量。`images` 字段兼容两种元素：

- 旧数据：HTTP 或 HTTPS 字符串 URL。
- 新数据：经过边界校验的媒体描述对象。

评论稳定标识继续使用现有 `commentId`、文本与帖子信息，不因媒体描述格式变化而改变，避免重复记录。

Storage 对象路径在上传和下载时根据账号与评论记录计算，不在 Firestore 中保存 UID：

```text
users/{uid}/comment-images/{commentId}/{hash}
```

本机 IndexedDB 以内容哈希为主键保存 Blob 和元数据。评论只有引用到哈希时才能读取该文件；账号和访客空间的可见性继续由评论工作区隔离。

## 收藏数据流

1. 内容脚本提取评论文字、作者、帖子信息和当前图片临时 URL。
2. 后台在执行业务 `saveComment` 或 `saveCommentGroup` 前处理图片。
3. 每张图片通过后台 `fetch` 立即下载，并执行以下系统边界校验：
   - 响应必须成功。
   - `Content-Type` 必须以 `image/` 开头。
   - 单张图片不得超过 10 MiB。
   - 单条评论成功下载的图片总量不得超过 50 MiB。
4. 后台计算 SHA-256，把 Blob 和元数据写入 IndexedDB，再以媒体描述替换临时 URL。
5. 单张图片失败不会阻止评论保存；成功图片继续保存，失败数量写入 `imageFailureCount`。
6. 业务存储层只接收已经验证的媒体描述或兼容旧 URL，不接收二进制数据。

新图片下载需要在 Manifest 中加入小红书图片 CDN 的精确主机权限，包括当前使用的 HTTP 与 HTTPS `*.xhscdn.com` 地址，不扩大到所有网站的永久权限。

## 上传与跨设备读取

Firebase Web Storage SDK 的浏览器构建依赖 `XMLHttpRequest`，不能直接运行在 Manifest V3 Service Worker。媒体云端操作使用独立的 Storage REST 客户端，通过现有 Firebase Auth 当前用户取得 ID Token，并使用后台 `fetch` 执行上传、下载和删除。

同步一条包含新图片的评论时：

1. 同步引擎从 IndexedDB 读取每个媒体描述对应的 Blob。
2. 按内容哈希路径上传到 Firebase Storage；对象已存在时视为成功。
3. 所有图片上传成功后，才提交 Firestore 评论记录和幂等操作回执。
4. 上传失败时保留评论操作和本机 Blob，沿用现有同步状态、闹钟和指数退避重试。

其他设备读取图片时：

1. 管理页向后台请求指定评论和媒体哈希。
2. 后台优先读取 IndexedDB。
3. 本机没有缓存时，后台携带当前用户 ID Token 下载私有 Storage 对象并写入 IndexedDB。
4. 后台把 `ArrayBuffer`、`contentType` 返回管理页；管理页创建 Blob URL 显示图片，并在重新渲染或页面卸载时释放 URL。

Firebase Storage 客户端上传会由服务端自动生成下载令牌。扩展不读取、保存或展示该令牌，不生成带令牌的公开链接，也不把认证信息写入评论数据或 DOM；所有扩展内访问都携带当前用户 ID Token。

访客模式同样先下载并缓存图片。用户以后确认迁移到 Google 账号时，同步引擎使用当前 UID 上传访客评论引用的 Blob，再提交评论记录。

## 失败提示

收藏当时无法下载的图片属于永久失败，因为临时地址可能随后失效。卡片显示：

```text
1 张图片保存失败
```

规则如下：

- 提示始终位于“查看原帖”之后。
- 评论没有原帖链接时，提示位于分类按钮之后。
- 关联评论使用相同的提示语和位置规则。
- 字体为蓝色，`font-weight: 400`，不使用红色或粗体。
- 只有 `imageFailureCount > 0` 时显示。

Storage 上传失败属于可重试同步故障，不增加 `imageFailureCount`。跨设备下载临时失败时，卡片在同一位置显示“图片暂时无法加载”，刷新或下次打开时重新尝试。

## 删除与清理

删除评论、清空分类或清空全部数据时遵循以下顺序：

1. 先把 Firestore 评论墓碑和操作回执提交成功。
2. 根据墓碑保留的媒体描述生成 Storage 删除任务。
3. 删除 `users/{uid}/comment-images/{commentId}/{hash}` 对象。
4. 对象不存在视为删除成功，保证操作幂等。
5. 删除失败的任务写入工作区持久化清理队列，由同步闹钟继续重试。
6. 其他设备拉取到墓碑时也补充相同清理任务，避免发起删除的设备离线后留下孤儿对象。
7. 云端删除完成后，只有在没有其他可见评论引用相同哈希时，才删除 IndexedDB 本机 Blob。

清理任务只保存评论 ID 和媒体哈希，不保存图片二进制。

## Firebase Storage 安全

新增 `storage.rules`，只允许配置中的唯一所有者访问：

```text
users/{uid}/comment-images/{commentId}/{hash}
```

规则要求：

- 请求必须已经登录。
- `request.auth.uid` 必须等于路径 UID 和构建配置中的 `ownerUid`。
- 只允许读取、创建和删除；内容哈希对象不可覆盖。
- 创建对象必须是 `image/*`。
- 单个对象最大 10 MiB。
- 其他所有 Storage 路径默认拒绝。

构建脚本像 Firestore Rules 一样把所有者占位符替换为已校验 UID。部署脚本将 Storage Rules 与 Firestore Rules、Hosting 一起部署；首次只部署 Hosting 的流程保持不变。

Firebase Emulator 配置增加 Storage Emulator，并新增规则集成测试覆盖所有者访问、未登录和其他用户拒绝、类型边界、大小边界、覆盖禁止与删除权限。

## 组件与文件职责

- `background/media-store.js`：封装 IndexedDB Blob 的写入、读取、引用检查和删除。
- `background/image-persistence.js`：下载临时图片、边界校验、计算摘要并生成媒体描述。
- `sync/storage-client.js`：使用 Firebase ID Token 和 `fetch` 上传、下载、检查及删除私有 Storage 对象。
- `background/background.js`：在业务保存前执行图片持久化，并提供管理页读取图片的消息入口。
- `storage/account-state.js`、`storage/model.js`、`storage/sync-limits.js`：校验媒体描述、失败数量和持久化清理队列。
- `sync/sync-engine.js`：上传优先于评论提交，处理跨设备下载和墓碑后的清理重试。
- `manager/manager.js`、`manager/manager.css`：异步加载 Blob 图片，释放 Blob URL，并显示蓝色常规字重失败提示。
- `storage.rules`、`firebase.json`、`scripts/build.js`、`scripts/deploy.js`：Storage 规则、模拟器、构建和部署。

不引入新的 npm 依赖，复用现有 Firebase Auth，IndexedDB 和网络请求均使用浏览器原生能力。

## 错误与日志

- 图片源下载失败：记录不包含完整 URL 的中文警告，并累计 `imageFailureCount`。
- IndexedDB 写入失败：该图片计为保存失败，评论正文继续保存。
- 上传或删除失败：保留待处理状态，关键操作记录中文日志，沿用同步错误与退避机制。
- 缺少 `storageBucket`：同步状态显示明确中文配置错误，评论及本机图片仍保留。
- 非法 MIME、超出大小、哈希或描述字段无效：在系统边界拒绝该图片，不污染业务状态。
- 日志不输出 Firebase ID Token、完整临时 CDN 签名 URL 或图片二进制。

## 测试范围

测试必须覆盖：

- 图片下载成功、HTTP 失败、非图片响应、单张和总量超限。
- SHA-256 去重及 IndexedDB 读写、缺失和清理。
- 新媒体描述与旧 URL 的兼容校验、同步合并和迁移。
- 保存评论时部分图片失败但正文和成功图片继续保存。
- 图片上传完成后才提交 Firestore；上传失败保留队列并重试。
- 访客图片在确认迁移后上传到当前 UID。
- 跨设备缓存未命中时从 Storage 下载。
- 评论删除、分类清空和全部清空后的 Storage 幂等清理。
- 卡片失败提示的位置、文案、蓝色和正常字重。
- Storage Rules 的所有者、类型、大小、不可覆盖和删除边界。
- 构建产物包含规则和新增后台模块；部署参数包含 Storage Rules。
- 完整单元测试、Firestore 与 Storage Emulator 集成测试、生产构建。

## 非目标

- 不恢复现有已经失效的图片 URL。
- 不自动重新访问旧原帖补抓图片。
- 不处理评论语音文件持久化。
- 不提供公开图片链接。
- 不引入 Cloud Functions、定时服务器任务或第三方图片代理。
- 不修改与图片持久化无关的管理页视觉和业务逻辑。
