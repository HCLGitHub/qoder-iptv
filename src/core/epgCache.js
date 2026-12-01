// XMLTV 全量指南缓存：优先 IndexedDB，退到 localStorage。
// 大指南直接按对象存进 localStorage 会顶满 5MB 配额，读的时候还要一次解析整个
// 对象图；这里改成「分块 JSON 字符串」再进 IDB：写入/读取只搬运字符串，结构化
// 克隆不再遍历节目对象。DIYP 的按天小缓存仍留在 localStorage（见 storage.js）。
import { getEpgCache, setEpgCache } from './storage.js';

const DB_NAME = 'iptv-epg';
const DB_VER = 1;
const STORE = 'guides';
const CHUNK = 500;
const LEGACY_PREFIX = 'iptv:epg:';
const LEGACY_DIYP_PREFIX = 'iptv:epg:diyp:';

let dbPromise = null;
let disabled = false;
let migrated = false;

function openDb() {
  if (disabled || typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (!dbPromise) {
    dbPromise = new Promise((resolve) => {
      let req;
      try {
        req = indexedDB.open(DB_NAME, DB_VER);
      } catch (e) {
        resolve(null);
        return;
      }
      req.onupgradeneeded = () => {
        try {
          req.result.createObjectStore(STORE, { keyPath: 'key' });
        } catch (e) {}
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    }).then((db) => {
      // 打不开（隐私模式/配额）就整体退回 localStorage，别每次查询都重试
      if (!db) disabled = true;
      else if (!migrated) {
        migrated = true;
        dropLegacyGuideCache();
      }
      return db;
    });
  }
  return dbPromise;
}

export function packGuide(raw) {
  const out = { channels: [], programmes: [] };
  const channels = (raw && raw.channels) || [];
  for (let i = 0; i < channels.length; i += CHUNK) {
    out.channels.push(JSON.stringify(channels.slice(i, i + CHUNK)));
  }
  const programmes = (raw && raw.programmes) || [];
  for (let i = 0; i < programmes.length; i += CHUNK) {
    out.programmes.push(JSON.stringify(programmes.slice(i, i + CHUNK)));
  }
  return out;
}

export function unpackGuide(rec) {
  const channels = [];
  for (const block of rec.channels || []) {
    for (const item of JSON.parse(block)) channels.push(item);
  }
  const programmes = [];
  for (const block of rec.programmes || []) {
    for (const item of JSON.parse(block)) programmes.push(item);
  }
  return { channels, programmes };
}

async function readRecord(db, key) {
  return new Promise((resolve, reject) => {
    let tx;
    try {
      tx = db.transaction(STORE, 'readonly');
    } catch (e) {
      reject(e);
      return;
    }
    const req = tx.objectStore(STORE).get(key);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

async function writeRecord(db, rec) {
  return new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(STORE, 'readwrite');
    } catch (e) {
      resolve(false);
      return;
    }
    tx.oncomplete = () => resolve(true);
    tx.onerror = () => resolve(false);
    tx.onabort = () => resolve(false);
    try {
      tx.objectStore(STORE).put(rec);
    } catch (e) {
      resolve(false);
    }
  });
}

/**
 * 读指南缓存，返回 { data:{channels,programmes}, expire } 或 null；
 * 有 IDB 时返回 Promise，没有时同步返回 localStorage 结果。
 * 与 storage.getEpgCache 同形，调用方不区分底层。
 */
export function getGuideCache(key) {
  // 没有 IDB 时保持同步语义：调用方拿到值后再发网络请求，时序与旧版一致
  if (disabled || typeof indexedDB === 'undefined') return getEpgCache(key);
  return openDb().then((db) => {
    if (!db) return getEpgCache(key);
    return readRecord(db, key).then(
      (rec) => (rec ? { data: unpackGuide(rec), expire: rec.expire } : null),
      () => getEpgCache(key)
    );
  });
}

// 写缓存：不等结果（调用方不阻塞），失败时退回 localStorage。
export function putGuideCache(key, data, ttlMs) {
  // 没有 IDB 时保持同步写入，调用方拿到 load() 结果时缓存已就位
  if (disabled || typeof indexedDB === 'undefined') {
    setEpgCache(key, data, ttlMs);
    return Promise.resolve();
  }
  const expire = Date.now() + ttlMs;
  return openDb().then(async (db) => {
    if (!db) {
      setEpgCache(key, data, ttlMs);
      return;
    }
    const packed = packGuide(data);
    const ok = await writeRecord(db, { key, expire, ...packed });
    if (!ok) setEpgCache(key, data, ttlMs);
  }).catch(() => {
    setEpgCache(key, data, ttlMs);
  });
}

// 升级后清掉旧版存在 localStorage 里的 XMLTV 指南（DIYP 按天缓存保留）
export async function dropLegacyGuideCache() {
  const db = await openDb();
  if (!db) return;
  try {
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith(LEGACY_PREFIX) && !k.startsWith(LEGACY_DIYP_PREFIX)) {
        localStorage.removeItem(k);
      }
    }
  } catch (e) {}
}

// 供测试或「清除缓存」使用
export async function clearGuideCache() {
  const db = await openDb();
  if (!db) return;
  await new Promise((resolve) => {
    let tx;
    try {
      tx = db.transaction(STORE, 'readwrite');
    } catch (e) {
      resolve();
      return;
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => resolve();
    tx.onabort = () => resolve();
    try {
      tx.objectStore(STORE).clear();
    } catch (e) {
      resolve();
    }
  });
}
