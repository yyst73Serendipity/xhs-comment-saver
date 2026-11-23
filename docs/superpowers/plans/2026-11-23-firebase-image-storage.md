# 评论图片持久化与 Firebase Storage 同步 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 收藏评论时在后台下载并持久化图片文件，通过私有 Firebase Storage 跨设备同步，并在卡片中显示明确的图片保存失败提示。

**Architecture:** 新图片先由 Service Worker 下载到扩展同源 IndexedDB，再以内容哈希描述写入现有评论模型。同步引擎先通过 Firebase Storage REST API 上传媒体，再提交 Firestore 评论；管理页直接读取同源 IndexedDB，缓存未命中时请后台从私有 Storage 下载。评论墓碑提交后进入幂等媒体清理队列。

**Tech Stack:** Chrome Manifest V3、原生 IndexedDB、原生 Fetch、Firebase Auth、Firestore Lite、Firebase Storage REST API、Firebase Emulator、Node.js `node:test`

## Global Constraints

- 只保证实施后新收藏的图片；不迁移、不修复现有失效 URL。
- 评论正文始终保存；单张图片失败只累计 `imageFailureCount`，成功图片继续保存。
- 单张图片最大 10 MiB，单条评论成功图片总量最大 50 MiB，响应必须是 `image/*`。
- Storage 路径固定为 `users/{uid}/comment-images/{commentId}/{hash}`，对象不可覆盖。
- Storage 上传成功后才能提交引用它的 Firestore 评论；上传和删除失败必须保留状态并重试。
- 卡片失败提示放在“查看原帖”后；没有链接时放在分类按钮后；蓝色、`font-weight: 400`。
- 旧字符串 URL 与新媒体描述必须兼容；评论稳定标识不得因媒体格式改变。
- Firebase Storage 会为客户端上传自动生成下载令牌；扩展不得读取、保存、展示或记录该令牌，也不得生成带令牌的公开链接。
- 不把 ID Token、完整临时签名 URL 或图片二进制写入日志。
- 不新增 npm 依赖，不处理语音持久化，不引入 Cloud Functions。
- 新增代码文件顶部必须有中文多行注释；核心函数和关键边界必须有中文注释。
- 每项生产代码必须先有按预期失败的测试；每项任务独立提交，提交信息使用中文 `类型: 简述`。
- 每次功能变更后同步更新 README；最终运行完整单元测试、Firestore/Storage Emulator 集成测试和生产构建。

---

### Task 1: 扩展评论媒体数据模型

**Files:**
- Modify: `storage/sync-limits.js`
- Modify: `storage/account-state.js`
- Modify: `storage/model.js`
- Modify: `firestore.rules`
- Test: `tests/account-state.test.js`
- Test: `tests/sync-model.test.js`

**Interfaces:**
- Consumes: 旧图片字符串 URL。
- Produces: `isImageDescriptor(value)`；媒体描述 `{ hash, contentType, size }`；评论字段 `imageFailureCount`；工作区字段 `pendingMediaDeletes`。

- [ ] **Step 1: 写入失败的数据模型测试**

在 `tests/account-state.test.js` 增加以下独立场景：

```js
test('评论接受新图片描述并记录部分下载失败数量', async () => {
  const state = await createState();
  const saved = await mutate(state, {
    action: 'saveComment',
    data: {
      commentId: 'media-1', text: '带图片', category: '未分类',
      images: [{ hash: 'a'.repeat(64), contentType: 'image/webp', size: 1024 }],
      imageFailureCount: 2
    }
  });
  const comment = project(currentWorkspace(state)).comments.find(item => item.id === saved);
  assert.deepEqual(comment.images, [
    { hash: 'a'.repeat(64), contentType: 'image/webp', size: 1024 }
  ]);
  assert.equal(comment.imageFailureCount, 2);
});

test('评论拒绝非法图片描述和失败数量', async () => {
  for (const images of [
    [{ hash: 'bad', contentType: 'image/webp', size: 1 }],
    [{ hash: 'a'.repeat(64), contentType: 'text/html', size: 1 }],
    [{ hash: 'a'.repeat(64), contentType: 'image/png', size: 10 * 1024 * 1024 + 1 }]
  ]) {
    const state = await createState();
    await assert.rejects(mutate(state, {
      action: 'saveComment',
      data: { commentId: crypto.randomUUID(), text: '非法图片', images }
    }), /评论图片/);
  }
  const state = await createState();
  await assert.rejects(mutate(state, {
    action: 'saveComment',
    data: { commentId: 'bad-count', text: '非法数量', imageFailureCount: -1 }
  }), /失败数量/);
});
```

在 `tests/sync-model.test.js` 增加：

```js
test('空工作区包含持久化媒体清理队列', () => {
  const workspace = emptyWorkspace();
  assert.deepEqual(workspace.pendingMediaDeletes, []);
});

test('旧图片 URL 与新媒体描述在投影中同时保留', async () => {
  const workspace = await migrateLegacy([{
    commentId: 'mixed-media', text: '混合格式', category: '未分类',
    images: [
      'https://img.example/legacy.webp',
      { hash: 'b'.repeat(64), contentType: 'image/webp', size: 2048 }
    ],
    imageFailureCount: 1
  }], ['未分类'], {});
  const comment = project(workspace).comments[0];
  assert.equal(comment.images.length, 2);
  assert.equal(comment.images[1].hash, 'b'.repeat(64));
  assert.equal(comment.imageFailureCount, 1);
});
```

- [ ] **Step 2: 运行模型测试并确认失败**

Run:

```bash
node --test tests/account-state.test.js tests/sync-model.test.js
```

Expected: 新测试因图片对象被判为“评论图片格式无效”、缺少 `imageFailureCount` 或缺少 `pendingMediaDeletes` 而失败。

- [ ] **Step 3: 增加媒体边界和描述校验**

在 `storage/sync-limits.js` 导出：

```js
export const IMAGE_FILE_LIMITS = Object.freeze({
  bytesPerImage: 10 * 1024 * 1024,
  bytesPerComment: 50 * 1024 * 1024,
  hashLength: 64
});
```

在 `storage/account-state.js` 中把 `imageFailureCount` 加入 `COMMENT_FIELDS` 和数字边界，并用以下函数替换只接受 URL 的图片循环：

```js
/** 校验旧图片 URL 或新图片文件描述。 */
function requireCommentImage(value) {
  if (typeof value === 'string') {
    mediaUrl(value, '评论图片');
    return;
  }
  validateSafeFields(value, new Set(['hash', 'contentType', 'size']), '评论图片');
  if (!/^[0-9a-f]{64}$/.test(value.hash)) throw new Error('评论图片哈希无效');
  if (typeof value.contentType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(value.contentType)) {
    throw new Error('评论图片类型无效');
  }
  if (!Number.isSafeInteger(value.size) || value.size <= 0 || value.size > IMAGE_FILE_LIMITS.bytesPerImage) {
    throw new Error('评论图片大小无效');
  }
}
```

```js
if (Object.hasOwn(comment, 'imageFailureCount') && comment.imageFailureCount != null
  && (!Number.isSafeInteger(comment.imageFailureCount) || comment.imageFailureCount < 0)) {
  throw new Error('评论图片失败数量无效');
}
if (Object.hasOwn(comment, 'images') && comment.images != null) {
  if (!Array.isArray(comment.images)) throw new Error('评论图片格式无效');
  if (comment.images.length > SYNC_INPUT_LIMITS.imagesPerComment) {
    throw new Error(`评论图片不能超过 ${SYNC_INPUT_LIMITS.imagesPerComment} 张`);
  }
  for (const image of comment.images) requireCommentImage(image);
}
```

在 `storage/model.js` 的评论允许字段、迁移数据和 `emptyWorkspace()` 中加入：

```js
// 评论允许字段增加：
'imageFailureCount'

// legacyCommentData 返回值增加：
imageFailureCount: Number.isSafeInteger(source.imageFailureCount) && source.imageFailureCount >= 0
  ? source.imageFailureCount
  : 0,

// emptyWorkspace 返回值增加：
pendingMediaDeletes: [],
```

媒体身份同时接受旧 URL 和新对象哈希；只有缺少正文、原帖等稳定字段时才作为 fallback 身份，已有文本评论身份逻辑保持不变：

```js
const mediaIdentity = value => {
  if (typeof value === 'string') return normalizeText(value);
  return value && /^[0-9a-f]{64}$/.test(value.hash) ? `sha256:${value.hash}` : '';
};
```

- [ ] **Step 4: 更新 Firestore 评论字段规则**

在 `firestore.rules` 中增加并用于 `validComment`：

```text
function validImageDescriptor(value) {
  return value is map
    && value.keys().hasOnly(['hash', 'contentType', 'size'])
    && value.hash is string
    && value.hash.matches('[0-9a-f]{64}')
    && value.contentType is string
    && value.contentType.matches('image/[A-Za-z0-9.+-]+')
    && value.size is int
    && value.size > 0
    && value.size <= 10485760;
}

function validImageAt(values, index) {
  return values.size() <= index
    || (values[index] is string && validUrl(values[index]))
    || validImageDescriptor(values[index]);
}

function validImages(values) {
  return values is list
    && values.size() <= 100
    && validImageAt(values, 0)
    && validImageAt(values, 1)
    && validImageAt(values, 2)
    && validImageAt(values, 3)
    && validImageAt(values, 4)
    && validImageAt(values, 5)
    && validImageAt(values, 6)
    && validImageAt(values, 7)
    && validImageAt(values, 8)
    && validImageAt(values, 9);
}
```

Firestore Rules 无法循环 100 项；为避免规则文件展开 100 个条件，新媒体持久化同时把 `SYNC_INPUT_LIMITS.imagesPerComment` 从 `100` 收紧为 `10`，并同步修改现有 100/101 张边界测试为 10/11 张。`validComment` 使用 `validImages(data.images)`，允许字段加入 `imageFailureCount`，并校验其为非负整数。

- [ ] **Step 5: 运行模型测试并确认通过**

Run:

```bash
node --test tests/account-state.test.js tests/sync-model.test.js
```

Expected: 全部通过。

- [ ] **Step 6: 提交数据模型**

```bash
git add storage/sync-limits.js storage/account-state.js storage/model.js firestore.rules tests/account-state.test.js tests/sync-model.test.js tests/integration/firestore-rules.test.js
git commit -m '新增: 评论图片文件描述模型'
```

---

### Task 2: 建立 IndexedDB 图片文件仓库

**Files:**
- Create: `background/media-store.js`
- Create: `tests/media-store.test.js`

**Interfaces:**
- Produces: `createMediaStore({ indexedDB })`，包含 `put(entry)`、`get(hash)`、`remove(hash)`、`has(hash)`。
- Entry: `{ hash, blob, contentType, size }`。

- [ ] **Step 1: 写入失败的媒体仓库测试**

`tests/media-store.test.js` 使用文件内最小内存后端测试公开契约，并静态确认默认实现使用 IndexedDB：

```js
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

test('默认媒体仓库使用独立 IndexedDB 对象仓库', async () => {
  const source = await readFile('background/media-store.js', 'utf8');
  assert.match(source, /indexedDB\.open\('xhs-comment-media',\s*1\)/);
  assert.match(source, /createObjectStore\('files',\s*\{\s*keyPath:\s*'hash'\s*\}\)/);
});
```

- [ ] **Step 2: 运行测试并确认模块缺失**

```bash
node --test tests/media-store.test.js
```

Expected: 因 `background/media-store.js` 不存在而失败。

- [ ] **Step 3: 实现媒体仓库**

创建 `background/media-store.js`：

```js
/**
 * 使用扩展同源 IndexedDB 保存评论图片二进制，避免写入业务状态对象。
 */
const DATABASE_NAME = 'xhs-comment-media';
const DATABASE_VERSION = 1;
const STORE_NAME = 'files';

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('图片本地存储失败'));
  });
}

function defaultBackend(indexedDB = globalThis.indexedDB) {
  if (!indexedDB) throw new Error('当前环境不支持图片本地存储');
  const database = new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(STORE_NAME)) {
        request.result.createObjectStore(STORE_NAME, { keyPath: 'hash' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('图片数据库打开失败'));
  });
  const transact = async (mode, callback) => {
    const db = await database;
    const transaction = db.transaction(STORE_NAME, mode);
    const result = await callback(transaction.objectStore(STORE_NAME));
    await new Promise((resolve, reject) => {
      transaction.oncomplete = resolve;
      transaction.onerror = () => reject(transaction.error || new Error('图片数据库事务失败'));
      transaction.onabort = () => reject(transaction.error || new Error('图片数据库事务已取消'));
    });
    return result;
  };
  return {
    read: hash => transact('readonly', store => requestValue(store.get(hash))),
    write: entry => transact('readwrite', store => requestValue(store.put(entry))),
    remove: hash => transact('readwrite', store => requestValue(store.delete(hash)))
  };
}

/** 创建可注入后端的媒体文件仓库。 */
export function createMediaStore({ backend, indexedDB } = {}) {
  const storage = backend || defaultBackend(indexedDB);
  return {
    async put(entry) {
      if (!entry || !/^[0-9a-f]{64}$/.test(entry.hash) || !(entry.blob instanceof Blob)) {
        throw new Error('图片本地存储数据无效');
      }
      await storage.write(entry);
    },
    get: hash => storage.read(hash),
    async has(hash) { return !!await storage.read(hash); },
    remove: hash => storage.remove(hash)
  };
}

export const mediaStore = createMediaStore();
```

- [ ] **Step 4: 运行测试并提交**

```bash
node --test tests/media-store.test.js
git add background/media-store.js tests/media-store.test.js
git commit -m '新增: IndexedDB 评论图片仓库'
```

Expected: 测试通过并创建提交。

---

### Task 3: 收藏时下载并持久化图片

**Files:**
- Create: `background/image-persistence.js`
- Create: `tests/image-persistence.test.js`
- Modify: `manifest.json`

**Interfaces:**
- Consumes: 临时 URL 字符串数组。
- Produces: `createImagePersistence({ mediaStore, fetcher, digest }).persist(urls)` → `{ images, failureCount }`。

- [ ] **Step 1: 写入下载、部分失败和边界测试**

创建 `tests/image-persistence.test.js`，覆盖以下核心断言：

```js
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

test('成功图片写入本地仓库并返回稳定描述', async () => {
  const store = fakeStore();
  const service = createImagePersistence({
    mediaStore: store,
    fetcher: async () => new Response(new Blob(['abc'], { type: 'image/webp' }), {
      status: 200, headers: { 'Content-Type': 'image/webp' }
    }),
    digest: async () => 'a'.repeat(64)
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
    digest: async () => 'b'.repeat(64)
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
      digest: async () => 'c'.repeat(64)
    }).persist(['https://img.example/file']);
    assert.deepEqual(result, { images: [], failureCount: 1 });
  }
});
```

- [ ] **Step 2: 运行测试并确认模块缺失**

```bash
node --test tests/image-persistence.test.js
```

- [ ] **Step 3: 实现下载服务**

创建 `background/image-persistence.js`，核心实现为：

```js
/**
 * 在小红书临时图片地址失效前下载文件，并转换为稳定媒体描述。
 */
import { IMAGE_FILE_LIMITS } from '../storage/sync-limits.js';

async function sha256(buffer) {
  const digest = await crypto.subtle.digest('SHA-256', buffer);
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

/** 创建可测试的图片持久化服务。 */
export function createImagePersistence({ mediaStore, fetcher = fetch, digest = sha256, logger = console }) {
  if (!mediaStore) throw new Error('图片本地仓库尚未初始化');
  return {
    async persist(urls = []) {
      const images = [];
      let failureCount = 0;
      let total = 0;
      for (const source of urls.slice(0, 10)) {
        try {
          const response = await fetcher(source, { referrerPolicy: 'no-referrer', credentials: 'omit' });
          if (!response.ok) throw new Error('图片源请求失败');
          const contentType = (response.headers.get('Content-Type') || '').split(';', 1)[0].trim().toLowerCase();
          if (!/^image\/[a-z0-9.+-]+$/i.test(contentType)) throw new Error('图片类型无效');
          const blob = await response.blob();
          if (!blob.size || blob.size > IMAGE_FILE_LIMITS.bytesPerImage) throw new Error('图片大小无效');
          if (total + blob.size > IMAGE_FILE_LIMITS.bytesPerComment) throw new Error('评论图片总量超限');
          const hash = await digest(await blob.arrayBuffer());
          const descriptor = { hash, contentType, size: blob.size };
          await mediaStore.put({ ...descriptor, blob });
          if (!images.some(item => item.hash === hash)) images.push(descriptor);
          total += blob.size;
        } catch (error) {
          failureCount += 1;
          logger.warn?.('[评论收藏] 图片保存失败:', error?.message || 'unknown');
        }
      }
      failureCount += Math.max(0, urls.length - 10);
      return { images, failureCount };
    }
  };
}
```

- [ ] **Step 4: 添加精确图片主机权限**

在 `manifest.json` 的 `host_permissions` 增加：

```json
"http://*.xhscdn.com/*",
"https://*.xhscdn.com/*"
```

- [ ] **Step 5: 运行测试并提交**

```bash
node --test tests/image-persistence.test.js tests/auth-config.test.js
git add background/image-persistence.js tests/image-persistence.test.js manifest.json
git commit -m '新增: 后台下载评论图片文件'
```

---

### Task 4: 实现私有 Firebase Storage REST 客户端

**Files:**
- Create: `sync/storage-client.js`
- Create: `tests/storage-client.test.js`
- Modify: `auth/auth-guard.js`
- Modify: `auth/firebase-client.js`
- Test: `tests/auth-config.test.js`

**Interfaces:**
- Produces: `createStorageClient({ bucket, tokenProvider, fetcher })`。
- Methods: `ensureUploaded(uid, commentId, descriptor, blob)`、`download(uid, commentId, descriptor)`、`remove(uid, commentId, descriptor)`。

- [ ] **Step 1: 写入 REST 请求和安全边界测试**

测试必须验证：

```js
test('Storage 客户端先检查对象再上传并携带 Firebase 身份', async () => {
  const requests = [];
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app',
    tokenProvider: async () => 'id-token',
    fetcher: async (url, options = {}) => {
      requests.push({ url, options });
      return requests.length === 1 ? new Response('', { status: 404 }) : new Response('{}', { status: 200 });
    }
  });
  await client.ensureUploaded('owner', 'comment-1', {
    hash: 'a'.repeat(64), contentType: 'image/webp', size: 3
  }, new Blob(['abc'], { type: 'image/webp' }));
  assert.equal(requests[0].options.headers.Authorization, 'Firebase id-token');
  assert.match(requests[1].url, /uploadType=media/);
  assert.equal(requests[1].options.method, 'POST');
});

test('Storage 删除把不存在视为成功', async () => {
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token',
    fetcher: async () => new Response('', { status: 404 })
  });
  await client.remove('owner', 'comment-1', {
    hash: 'b'.repeat(64), contentType: 'image/png', size: 2
  });
});

test('Storage 并发上传时对象已存在视为成功', async () => {
  let requestCount = 0;
  const client = createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token',
    fetcher: async () => {
      requestCount += 1;
      if (requestCount === 1) return new Response('', { status: 404 });
      if (requestCount === 2) return new Response('', { status: 412 });
      return new Response('{}', { status: 200 });
    }
  });
  await client.ensureUploaded('owner', 'comment-1', {
    hash: 'd'.repeat(64), contentType: 'image/png', size: 2
  }, new Blob(['ok'], { type: 'image/png' }));
  assert.equal(requestCount, 3);
});

test('Storage 客户端拒绝非法路径和缺少令牌', async () => {
  const descriptor = { hash: 'c'.repeat(64), contentType: 'image/png', size: 2 };
  await assert.rejects(createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => ''
  }).download('owner', 'comment-1', descriptor), /登录状态/);
  await assert.rejects(createStorageClient({
    bucket: 'owner.firebasestorage.app', tokenProvider: async () => 'token'
  }).download('../owner', 'comment-1', descriptor), /用户 ID/);
});
```

- [ ] **Step 2: 运行测试并确认模块缺失**

```bash
node --test tests/storage-client.test.js tests/auth-config.test.js
```

- [ ] **Step 3: 实现 Storage REST 客户端**

`sync/storage-client.js` 使用以下确定性路径和请求方法：

```js
/**
 * 使用 Firebase ID Token 访问私有 Storage 对象，适配 Manifest V3 Service Worker。
 */
function segment(value, label, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) throw new Error(`${label}无效`);
  return value;
}

function objectPath(uid, commentId, descriptor) {
  const owner = segment(uid, '用户 ID', /^[A-Za-z0-9_-]{1,128}$/);
  const comment = segment(commentId, '评论 ID', /^(?!\.{1,2}$)[A-Za-z0-9_%~+,.=@()-]{1,512}$/);
  const hash = segment(descriptor?.hash, '图片哈希', /^[0-9a-f]{64}$/);
  return `users/${owner}/comment-images/${comment}/${hash}`;
}

export function createStorageClient({ bucket, tokenProvider, fetcher = fetch }) {
  if (typeof bucket !== 'string' || !bucket.trim()) throw new Error('Firebase Storage bucket 未配置');
  const base = `https://firebasestorage.googleapis.com/v0/b/${encodeURIComponent(bucket)}/o`;
  const request = async (url, options = {}) => {
    const token = await tokenProvider();
    if (!token) throw new Error('Firebase 登录状态已失效');
    return fetcher(url, {
      ...options,
      headers: { ...options.headers, Authorization: `Firebase ${token}` }
    });
  };
  return {
    async ensureUploaded(uid, commentId, descriptor, blob) {
      const path = objectPath(uid, commentId, descriptor);
      const metadataUrl = `${base}/${encodeURIComponent(path)}`;
      const existing = await request(metadataUrl);
      if (existing.ok) return;
      if (existing.status !== 404) throw new Error('图片云端状态检查失败');
      const uploaded = await request(`${base}?uploadType=media&name=${encodeURIComponent(path)}`, {
        method: 'POST', headers: { 'Content-Type': descriptor.contentType }, body: blob
      });
      if (uploaded.ok) return;
      // 多设备可能同时通过首次检查；上传冲突后复查，已存在即视为成功。
      const raced = await request(metadataUrl);
      if (!raced.ok) throw new Error('图片上传失败');
    },
    async download(uid, commentId, descriptor) {
      const response = await request(`${base}/${encodeURIComponent(objectPath(uid, commentId, descriptor))}?alt=media`);
      if (!response.ok) throw new Error('图片下载失败');
      const blob = await response.blob();
      if (blob.size !== descriptor.size) throw new Error('图片下载大小不一致');
      return blob;
    },
    async remove(uid, commentId, descriptor) {
      const response = await request(`${base}/${encodeURIComponent(objectPath(uid, commentId, descriptor))}`, {
        method: 'DELETE'
      });
      if (!response.ok && response.status !== 404) throw new Error('图片删除失败');
    }
  };
}
```

- [ ] **Step 4: 暴露 Storage 配置和令牌提供器**

在 `auth/auth-guard.js` 增加：

```js
export function isStorageConfigured(value) {
  return isOwnerConfigured(value)
    && typeof value.storageBucket === 'string'
    && /^[A-Za-z0-9._-]+$/.test(value.storageBucket);
}
```

`firebaseClient()` 继续只初始化一个 Firebase App，并在返回值中提供：

```js
getIdToken: async () => client.auth.currentUser?.getIdToken() || ''
```

- [ ] **Step 5: 运行测试并提交**

```bash
node --test tests/storage-client.test.js tests/auth-config.test.js
git add sync/storage-client.js tests/storage-client.test.js auth/auth-guard.js auth/firebase-client.js tests/auth-config.test.js
git commit -m '新增: Firebase Storage 私有客户端'
```

---

### Task 5: 把图片持久化接入后台收藏入口

**Files:**
- Create: `background/media-dispatch.js`
- Modify: `background/background.js`
- Modify: `background/local-dispatch.js`
- Test: `tests/media-dispatch.test.js`
- Test: `tests/account-state.test.js`

**Interfaces:**
- Produces: `prepareMediaMessage(message, persistence)`；媒体动作 `cacheCommentImage`。
- `cacheCommentImage` 输入 `{ id, hash }`，只允许读取当前可见评论实际引用的媒体。

- [ ] **Step 1: 写入部分失败仍保存正文的后台测试**

创建 `tests/media-dispatch.test.js` 验证：

```js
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
```

- [ ] **Step 2: 运行测试并确认模块缺失**

```bash
node --test tests/media-dispatch.test.js
```

- [ ] **Step 3: 实现后台消息预处理**

`background/media-dispatch.js` 提供：

```js
/**
 * 在评论进入业务存储前持久化临时图片，并处理私有云端缓存请求。
 */
export async function prepareMediaMessage(message, persistence) {
  if (!['saveComment', 'saveCommentGroup'].includes(message?.action)) return message;
  const result = structuredClone(message);
  const comments = result.action === 'saveComment'
    ? [result.data]
    : result.data?.comments ?? result.comments;
  for (const comment of comments) {
    const sources = Array.isArray(comment.images)
      ? comment.images.filter(value => typeof value === 'string')
      : [];
    const persisted = await persistence.persist(sources);
    comment.images = persisted.images;
    comment.imageFailureCount = persisted.failureCount;
  }
  return result;
}

export const MEDIA_ACTIONS = new Set(['cacheCommentImage']);
```

- [ ] **Step 4: 接入 Service Worker**

在 `background/background.js`：

- 创建共享 `mediaStore` 和 `imagePersistence`。
- `dispatchLocal()` 在调用 `dispatchLocalBase()` 前执行 `prepareMediaMessage()`。
- `cacheCommentImage` 先从当前工作区查找未删除评论并确认其 `images` 包含请求哈希；缓存缺失时由 Storage 客户端下载并写入 IndexedDB。
- 未登录或缺少 Storage 配置时返回中文错误。
- 图片上传和下载日志不包含原始 URL、Token 或二进制。

核心校验必须是：

```js
const records = visibleRecords(currentWorkspace(state));
const comment = records.comments[message.id];
const descriptor = comment && !comment.deleted
  ? comment.data.images?.find(image => typeof image === 'object' && image.hash === message.hash)
  : null;
if (!descriptor) throw new Error('评论图片不存在');
```

- [ ] **Step 5: 运行后台相关测试并提交**

```bash
node --test tests/media-dispatch.test.js tests/account-state.test.js tests/manager-cloud.test.js
git add background/media-dispatch.js background/background.js background/local-dispatch.js tests/media-dispatch.test.js tests/account-state.test.js
git commit -m '新增: 后台评论图片持久化入口'
```

---

### Task 6: 在同步引擎中先上传图片并可靠清理

**Files:**
- Modify: `sync/sync-engine.js`
- Modify: `sync/snapshot.js`
- Modify: `storage/model.js`
- Test: `tests/sync-engine.test.js`

**Interfaces:**
- `SyncEngine` 新增构造依赖 `mediaStore`、`storage`。
- Produces: `queueMediaDeletes(workspace, commentId, images)`；清理项 `{ commentId, descriptor }`。

- [ ] **Step 1: 写入同步顺序、重试和删除测试**

在 `tests/sync-engine.test.js` 增加：

```js
test('新评论先上传全部图片再提交 Firestore', async () => {
  const state = accountState();
  state.accounts.owner.workspace = enqueueOperation(
    state.accounts.owner.workspace, 'comments', 'comment-media', {
      text: '正文', images: [{ hash: 'a'.repeat(64), contentType: 'image/webp', size: 3 }]
    }, { id: 'op-media' }
  );
  const events = [];
  const engine = new SyncEngine({
    store: new MemoryStore(state), alarms: fakeAlarms(),
    cloud: {
      pull: async () => ({ records: [], cursor: null }),
      commit: async (_uid, operation) => {
        events.push(`commit:${operation.id}`);
        return { data: operation.patch, revision: 1, deleted: false, conflicts: [] };
      }
    },
    mediaStore: { get: async () => ({ blob: new Blob(['abc']) }) },
    storage: { ensureUploaded: async () => events.push('upload') }
  });
  await engine.sync();
  assert.deepEqual(events, ['upload', 'commit:op-media']);
});

test('图片上传失败保留评论操作并进入现有退避', async () => {
  const state = accountState();
  state.accounts.owner.workspace = enqueueOperation(
    state.accounts.owner.workspace, 'comments', 'comment-media', {
      images: [{ hash: 'b'.repeat(64), contentType: 'image/png', size: 2 }]
    }, { id: 'op-media-fail' }
  );
  const store = new MemoryStore(state);
  const engine = new SyncEngine({
    store, alarms: fakeAlarms(),
    cloud: { pull: async () => ({ records: [], cursor: null }), commit: async () => assert.fail() },
    mediaStore: { get: async () => ({ blob: new Blob(['ab']) }) },
    storage: { ensureUploaded: async () => { throw new Error('upload failed'); } }
  });
  await assert.rejects(engine.sync(), /云同步/);
  assert.equal(store.state.accounts.owner.workspace.pending.length, 1);
});

test('评论墓碑提交后删除 Storage 对象且 404 由客户端幂等处理', async () => {
  const state = accountState();
  const descriptor = { hash: 'c'.repeat(64), contentType: 'image/webp', size: 3 };
  state.accounts.owner.workspace.remote.comments.deleted = {
    data: { images: [descriptor] }, revision: 1, deleted: false, conflicts: []
  };
  state.accounts.owner.workspace = enqueueOperation(
    state.accounts.owner.workspace, 'comments', 'deleted', {}, { id: 'op-delete', deleted: true }
  );
  const events = [];
  const engine = new SyncEngine({
    store: new MemoryStore(state), alarms: fakeAlarms(),
    cloud: {
      pull: async () => ({ records: [], cursor: null }),
      commit: async () => {
        events.push('tombstone');
        return { data: { images: [descriptor] }, revision: 2, deleted: true, conflicts: [] };
      }
    },
    mediaStore: { get: async () => null, remove: async () => events.push('local-delete') },
    storage: { remove: async () => events.push('cloud-delete') }
  });
  await engine.sync();
  assert.deepEqual(events.slice(0, 2), ['tombstone', 'cloud-delete']);
});
```

- [ ] **Step 2: 运行测试并确认失败**

```bash
node --test tests/sync-engine.test.js
```

- [ ] **Step 3: 实现上传前置和清理队列**

在 `sync/sync-engine.js` 增加纯函数：

```js
const descriptors = images => (Array.isArray(images) ? images : [])
  .filter(image => image && typeof image === 'object' && /^[0-9a-f]{64}$/.test(image.hash));

export function queueMediaDeletes(workspace, commentId, images) {
  workspace.pendingMediaDeletes ||= [];
  for (const descriptor of descriptors(images)) {
    if (!workspace.pendingMediaDeletes.some(item =>
      item.commentId === commentId && item.descriptor.hash === descriptor.hash)) {
      workspace.pendingMediaDeletes.push({ commentId, descriptor: structuredClone(descriptor) });
    }
  }
}
```

扩展构造函数：

```js
constructor({ store, cloud, alarms, mediaStore, storage, logger = console, now = Date.now,
  onDataChanged = async () => {} }) {
  if (!store || !cloud || !alarms) throw new Error('同步服务尚未初始化');
  this.store = store;
  this.cloud = cloud;
  this.alarms = alarms;
  this.mediaStore = mediaStore;
  this.storage = storage;
  this.logger = logger;
  this.now = now;
  this.onDataChanged = onDataChanged;
  this.running = null;
  this.rerunRequested = false;
}
```

提交每个评论操作前：

```js
if (operation.collection === 'comments' && !operation.deleted) {
  for (const descriptor of descriptors(operation.patch.images)) {
    const cached = await this.mediaStore.get(descriptor.hash);
    if (!cached?.blob) throw new Error('待上传图片本机文件不存在');
    await this.storage.ensureUploaded(capturedUid, operation.recordId, descriptor, cached.blob);
  }
}
```

评论墓碑确认后，把 `record.data.images` 加入 `pendingMediaDeletes`。每轮业务提交后最多处理 100 个清理项；成功后从队列删除，并扫描访客与全部账号的可见评论，只有无引用时调用 `mediaStore.remove(hash)`。拉取到已删除评论时同样在应用页面数据的原子更新中排入清理任务。

- [ ] **Step 4: 接入后台同步实例**

`background/background.js` 创建 `StorageClient` 后，把同一个 `mediaStore` 和 `storage` 注入 `SyncEngine`。缺少 `storageBucket` 时：无媒体评论仍可同步；包含媒体描述的操作抛出“Firebase Storage 尚未配置”，保留本地队列。

- [ ] **Step 5: 运行同步测试并提交**

```bash
node --test tests/sync-engine.test.js tests/sync-model.test.js
git add sync/sync-engine.js sync/snapshot.js storage/model.js background/background.js tests/sync-engine.test.js
git commit -m '新增: 评论图片上传与删除重试'
```

---

### Task 7: 管理页加载持久图片并显示蓝色失败提示

**Files:**
- Modify: `manager/manager.js`
- Modify: `manager/manager.css`
- Modify: `manager/manager.html`
- Modify: `scripts/build.js`
- Test: `tests/manager-ui.test.js`

**Interfaces:**
- Consumes: 旧字符串 URL 或新媒体描述。
- Produces: `loadPersistentImage(commentId, descriptor, img, onFailure)`；`.comment-card-media-warning`。

- [ ] **Step 1: 写入 UI 契约失败测试**

在 `tests/manager-ui.test.js` 增加：

```js
test('图片保存失败提示位于查看原帖后且使用蓝色正常字重', () => {
  assert.match(managerScript, /link\.after\(mediaWarning\)/);
  assert.match(managerScript, /imageFailureCount/);
  assert.match(managerCss, /\.comment-card-media-warning\s*\{[\s\S]*color:\s*#[0-9a-fA-F]{6}/);
  assert.match(managerCss, /\.comment-card-media-warning\s*\{[\s\S]*font-weight:\s*400/);
});

test('新图片从 IndexedDB 读取且缓存未命中时请求后台下载', () => {
  assert.match(managerScript, /import\('\.\.\/background\/media-store\.js'\)/);
  assert.match(managerScript, /cacheCommentImage/);
  assert.match(managerScript, /URL\.createObjectURL/);
  assert.match(managerScript, /URL\.revokeObjectURL/);
});
```

- [ ] **Step 2: 运行测试并确认失败**

```bash
node --test tests/manager-ui.test.js
```

- [ ] **Step 3: 实现媒体加载与 URL 生命周期**

在 `manager/manager.js` 增加：

```js
const mediaObjectUrls = new Set();
const mediaStorePromise = import('../background/media-store.js').then(module => module.mediaStore);

function releaseMediaObjectUrls() {
  for (const url of mediaObjectUrls) URL.revokeObjectURL(url);
  mediaObjectUrls.clear();
}

async function loadPersistentImage(commentId, descriptor, image, onFailure) {
  try {
    const store = await mediaStorePromise;
    let cached = await store.get(descriptor.hash);
    if (!cached) {
      await sendAction('cacheCommentImage', { id: commentId, hash: descriptor.hash });
      cached = await store.get(descriptor.hash);
    }
    if (!cached?.blob) throw new Error('图片缓存不存在');
    const objectUrl = URL.createObjectURL(cached.blob);
    mediaObjectUrls.add(objectUrl);
    image.src = objectUrl;
  } catch {
    image.remove();
    onFailure();
  }
}

window.addEventListener('beforeunload', releaseMediaObjectUrls);
```

每次 `renderComments()` 清空列表前调用 `releaseMediaObjectUrls()`。旧字符串继续设置 `thumb.src = url`；媒体描述创建无 `src` 的 `<img>` 后调用 `loadPersistentImage()`。

- [ ] **Step 4: 实现失败提示位置和样式**

创建提示元素：

```js
function createMediaWarning(count, temporary = false) {
  if (!temporary && (!Number.isSafeInteger(count) || count <= 0)) return null;
  const warning = document.createElement('span');
  warning.className = 'comment-card-media-warning';
  warning.textContent = temporary ? '图片暂时无法加载' : `${count} 张图片保存失败`;
  return warning;
}
```

普通卡片先创建“查看原帖”链接，再执行：

```js
const mediaWarning = createMediaWarning(comment.imageFailureCount);
if (mediaWarning) {
  if (link) link.after(mediaWarning);
  else metaLeft.appendChild(mediaWarning);
}
```

关联评论操作栏使用同一函数；有原帖链接时同样 `link.after(mediaWarning)`，没有时放在分类按钮后。异步图片加载失败时只创建一个临时警告。

CSS：

```css
.comment-card-media-warning {
  color: #2563eb;
  font-size: 12.5px;
  font-weight: 400;
  white-space: nowrap;
}
```

- [ ] **Step 5: 将媒体仓库模块复制到构建产物**

在 `scripts/build.js` 的 `publicFiles` 加入：

```js
'background/media-store.js'
```

- [ ] **Step 6: 运行 UI 和构建测试并提交**

```bash
node --test tests/manager-ui.test.js tests/build-output.test.js
git add manager/manager.js manager/manager.css manager/manager.html scripts/build.js tests/manager-ui.test.js tests/build-output.test.js
git commit -m '新增: 管理页显示持久评论图片'
```

---

### Task 8: 加入 Firebase Storage Rules、模拟器和部署

**Files:**
- Create: `storage.rules`
- Create: `tests/integration/storage-rules.test.js`
- Modify: `firebase.json`
- Modify: `scripts/build.js`
- Modify: `scripts/deploy.js`
- Modify: `package.json`
- Test: `tests/build-output.test.js`
- Test: `tests/cloud-store.test.js`

**Interfaces:**
- Storage Rules 路径：`users/{uid}/comment-images/{commentId}/{hash}`。
- `firebaseCliArguments(projectId)` 输出包含 `storage`。

- [ ] **Step 1: 写入失败的规则和构建测试**

`tests/integration/storage-rules.test.js` 使用 `initializeTestEnvironment({ storage: { rules } })`，通过 `firebase/storage` 的 `uploadBytes`、`getBytes`、`deleteObject` 覆盖：

- owner 可创建、读取、删除 10 MiB 以内 `image/*`。
- 未登录和其他 UID 全部拒绝。
- `text/html`、超过 10 MiB、错误路径拒绝。
- 同一路径第二次上传拒绝覆盖。

更新构建测试断言：

```js
const storageRules = await readFile(`${outputDirectory}/storage.rules`, 'utf8');
assert.match(storageRules, /uid == 'owner_uid'/);
assert.doesNotMatch(storageRules, /__OWNER_UID__/);
assert.deepEqual(deployConfig.storage, { rules: 'storage.rules' });
```

更新部署参数测试预期：

```js
assert.deepEqual(firebaseCliArguments('xhs-owner-123'), [
  'deploy', '--project', 'xhs-owner-123', '--only', 'firestore:rules,storage,hosting'
]);
```

- [ ] **Step 2: 运行目标测试并确认失败**

```bash
node --test tests/build-output.test.js tests/cloud-store.test.js
```

- [ ] **Step 3: 创建 Storage Rules**

`storage.rules` 完整内容：

```text
/**
 * 只允许配置中的唯一所有者访问私有评论图片，并限制路径、类型和大小。
 */
rules_version = '2';
service firebase.storage {
  match /b/{bucket}/o {
    function owner(uid) {
      return request.auth != null
        && request.auth.uid == uid
        && uid == '__OWNER_UID__';
    }

    match /users/{uid}/comment-images/{commentId}/{hash} {
      allow read: if owner(uid);
      allow create: if owner(uid)
        && commentId.matches('[A-Za-z0-9_%~+,.=@()\\-]{1,512}')
        && hash.matches('[0-9a-f]{64}')
        && request.resource.size > 0
        && request.resource.size <= 10485760
        && request.resource.contentType.matches('image/[A-Za-z0-9.+-]+');
      allow delete: if owner(uid);
      allow update: if false;
    }

    match /{allPaths=**} {
      allow read, write: if false;
    }
  }
}
```

- [ ] **Step 4: 更新模拟器、构建和部署**

`firebase.json` 增加：

```json
"storage": { "rules": "storage.rules" }
```

以及：

```json
"storage": { "port": 9199 }
```

`scripts/build.js` 读取 `storage.rules`，未配置 owner 时生成拒绝全部访问的规则，替换 `__OWNER_UID__` 后写入 `dist/storage.rules`，并在构建版 `firebase.json` 写入 `storage.rules`。

`scripts/deploy.js`：

```js
return ['deploy', '--project', requireProjectId(projectId), '--only', 'firestore:rules,storage,hosting'];
```

部署前同时检查 `dist/storage.rules` 不含占位符并含当前 owner UID。

`package.json`：

```json
"test:integration": "firebase emulators:exec --project demo-xhs-comment-saver --only firestore,storage \"node --test tests/integration/*.test.js\""
```

- [ ] **Step 5: 运行规则与构建测试并提交**

```bash
node --test tests/build-output.test.js tests/cloud-store.test.js
npm run test:integration
git add storage.rules tests/integration/storage-rules.test.js firebase.json scripts/build.js scripts/deploy.js package.json tests/build-output.test.js tests/cloud-store.test.js
git commit -m '新增: Firebase Storage 安全规则与部署'
```

Expected: Node 测试与 Firestore/Storage Emulator 集成测试全部通过。

---

### Task 9: 更新文档并完成全量验证

**Files:**
- Modify: `README.md`
- Modify: `docs/firebase-setup.md`
- Modify: `config/firebase.example.json`（仅在说明需要澄清时修改，字段已存在则保持值不变）

**Interfaces:**
- 文档说明图片本机缓存、私有 Storage、失败提示、删除清理和部署步骤。

- [ ] **Step 1: 更新 README**

在功能介绍中明确：

```markdown
- 新收藏的评论图片会在临时链接失效前由后台下载到本机 IndexedDB；登录后上传到私有 Firebase Storage，其他设备按需下载并缓存
- 单张图片保存失败不影响评论正文；卡片会在“查看原帖”后以蓝色文字显示失败数量
- 删除评论后先同步 Firestore 墓碑，再幂等删除对应 Storage 对象；失败任务由同步闹钟重试
```

更新项目结构，加入：

```text
├── storage.rules                # 私有评论图片的所有者、类型和大小规则
├── background/
│   ├── image-persistence.js     # 下载临时图片、校验边界并生成内容哈希
│   ├── media-dispatch.js        # 收藏预处理和跨设备图片缓存入口
│   └── media-store.js           # IndexedDB 图片二进制仓库
├── sync/
│   └── storage-client.js        # Firebase Storage 私有 REST 客户端
```

- [ ] **Step 2: 更新 Firebase 配置指南**

`docs/firebase-setup.md` 增加以下完整步骤：

```markdown
1. 在 Firebase 控制台启用 Storage，并确认区域与项目要求一致。
2. 把控制台 Web 配置中的 `storageBucket` 原样写入 `config/firebase.local.json`。
3. 首次取得 `ownerUid` 后运行 `npm run deploy`，同时部署 Firestore Rules、Storage Rules 和 Hosting。
4. 扩展只使用 Firebase ID Token 访问 Storage；不要在控制台复制或分享自动生成的对象下载链接。
5. 本地规则验证使用 `npm run test:integration`，需要 Java，并会同时启动 Firestore 与 Storage Emulator。
```

- [ ] **Step 3: 运行全部自动验证**

```bash
npm test
npm run test:integration
npm run build
git diff --check
```

Expected:

- 所有 `tests/*.test.js` 通过。
- Firestore 与 Storage Emulator 规则测试通过。
- 构建生成 `dist/extension`、`dist/firestore.rules`、`dist/storage.rules`。
- `git diff --check` 无输出。

- [ ] **Step 4: 在 Chrome 中完成端到端验证**

1. 运行 `npm run deploy` 部署当前 owner 的 Firestore Rules、Storage Rules 和 Hosting。
2. 在 `chrome://extensions` 重新加载 `dist/extension`。
3. 收藏一条含两张有效图片的评论，确认卡片重新打开后仍显示图片。
4. 在另一 Chrome 用户资料登录同一 Google 账号，执行同步，确认图片从 Storage 下载并显示。
5. 使用开发者工具阻断一张图片源后收藏，确认正文保存、成功图片显示，且“查看原帖”后出现蓝色正常字重的“1 张图片保存失败”。
6. 删除评论并同步，确认 Firebase Storage 对象被删除；再次同步不报错。
7. 重新检查旧评论：旧 URL 仍按兼容路径展示，已经失效的图片不自动恢复。

- [ ] **Step 5: 检查最终变更并提交文档**

```bash
git status --short
git diff --stat
git diff --check
git add README.md docs/firebase-setup.md config/firebase.example.json
git commit -m '文档: 补充评论图片云端同步说明'
```

Expected: 工作区只包含计划内文件，文档提交完成。

- [ ] **Step 6: 最终代码审查与推送前核对**

```bash
git log --oneline --decorate -12
git status --short --branch
```

检查以下事项：

- 没有 ID Token、Firebase 本机配置、完整临时签名 URL 或图片二进制进入 Git。
- 没有读取、保存、展示或记录 Firebase 自动生成的下载令牌，也没有生成带令牌的公开下载 URL。
- 所有新文件名符合 kebab-case，测试均位于 `tests/`。
- 所有生产文件具有中文顶部注释，关键日志为中文。
- 工作区干净；当前分支只领先远程计划内提交。
