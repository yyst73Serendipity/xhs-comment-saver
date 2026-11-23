/**
 * 验证评论图片只能由固定所有者按安全路径创建、读取和删除。
 */
import test, { after, before } from 'node:test';
import { readFile } from 'node:fs/promises';
import { initializeTestEnvironment, assertFails, assertSucceeds } from '@firebase/rules-unit-testing';

let testEnv;

before(async () => {
  testEnv = await initializeTestEnvironment({
    projectId: 'demo-xhs-comment-saver',
    storage: { rules: (await readFile('storage.rules', 'utf8')).replaceAll('__OWNER_UID__', 'owner') }
  });
});

after(async () => {
  await testEnv?.cleanup();
});

const pathFor = (name, hash = 'a'.repeat(64)) => `users/owner/comment-images/${name}/${hash}`;
const ownerRef = path => testEnv.authenticatedContext('owner').storage().ref(path);

test('所有者可以创建读取和删除有效图片', async () => {
  const ref = ownerRef(pathFor('valid'));
  await assertSucceeds(ref.put(new Uint8Array([1, 2, 3]), { contentType: 'image/webp' }));
  await assertSucceeds(ref.getMetadata());
  await assertSucceeds(ref.delete());
});

test('未登录和其他账号不能访问所有者图片', async () => {
  const path = pathFor('private');
  await assertFails(testEnv.unauthenticatedContext().storage().ref(path)
    .put(new Uint8Array([1]), { contentType: 'image/png' }));
  await assertFails(testEnv.authenticatedContext('other').storage().ref(path)
    .put(new Uint8Array([1]), { contentType: 'image/png' }));
  await assertFails(testEnv.authenticatedContext('other').storage().ref(path).getMetadata());
});

test('拒绝非法类型、超限文件和错误路径', async () => {
  await assertFails(ownerRef(pathFor('html')).put(new Uint8Array([1]), { contentType: 'text/html' }));
  await assertFails(ownerRef(pathFor('oversized')).put(
    new Uint8Array(10 * 1024 * 1024 + 1), { contentType: 'image/png' }
  ));
  await assertFails(ownerRef(`users/owner/other/comment/${'b'.repeat(64)}`)
    .put(new Uint8Array([1]), { contentType: 'image/png' }));
  await assertFails(ownerRef(pathFor('bad/hash')).put(new Uint8Array([1]), { contentType: 'image/png' }));
});

test('同一路径对象不可覆盖', async () => {
  const ref = ownerRef(pathFor('immutable', 'c'.repeat(64)));
  await assertSucceeds(ref.put(new Uint8Array([1]), { contentType: 'image/png' }));
  await assertFails(ref.put(new Uint8Array([2]), { contentType: 'image/png' }));
});
