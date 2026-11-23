/**
 * 使用扩展同源 IndexedDB 保存评论图片二进制，避免写入业务状态对象。
 */
const STORE_NAME = 'files';
const HASH_PATTERN = /^[0-9a-f]{64}$/;

function requestValue(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error || new Error('图片本地存储失败'));
  });
}

function defaultBackend(indexedDB = globalThis.indexedDB) {
  let database;
  const openDatabase = () => {
    if (!indexedDB) throw new Error('当前环境不支持图片本地存储');
    if (database) return database;
    database = new Promise((resolve, reject) => {
      const request = indexedDB.open('xhs-comment-media', 1);
      request.onupgradeneeded = () => {
        if (!request.result.objectStoreNames.contains(STORE_NAME)) {
          request.result.createObjectStore('files', { keyPath: 'hash' });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error || new Error('图片数据库打开失败'));
    });
    return database;
  };
  const transact = async (mode, callback) => {
    const db = await openDatabase();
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

function requireHash(hash) {
  if (!HASH_PATTERN.test(hash)) throw new Error('图片哈希无效');
  return hash;
}

/** 创建可注入后端的媒体文件仓库。 */
export function createMediaStore({ backend, indexedDB } = {}) {
  const storage = backend || defaultBackend(indexedDB);
  return {
    async put(entry) {
      if (!entry || !HASH_PATTERN.test(entry.hash) || !(entry.blob instanceof Blob)
        || typeof entry.contentType !== 'string' || !/^image\/[a-z0-9.+-]+$/i.test(entry.contentType)
        || entry.blob.type !== entry.contentType || entry.size !== entry.blob.size || entry.size <= 0) {
        throw new Error('图片本地存储数据无效');
      }
      await storage.write(entry);
    },
    get: hash => storage.read(requireHash(hash)),
    async has(hash) {
      return !!await storage.read(requireHash(hash));
    },
    remove: hash => storage.remove(requireHash(hash))
  };
}

export const mediaStore = createMediaStore();
