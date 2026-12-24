// shared/output-dir.js — 导出与备份输出目录：目录句柄的存取、权限与文件读写
//
// 用户在设置页经 showDirectoryPicker() 选一个文件夹并授权；句柄存 IndexedDB（chrome.storage
// 只能存 JSON，存不了 FileSystemDirectoryHandle）。扩展的所有页面同源，所以设置页保存的句柄
// 离屏文档（自动备份落盘）可以直接读取，两边读到的是同一个目录。
//
// 分工约定（docs/08 §10）：
// - 选择与首次授权只能发生在设置页的点击手势里（showDirectoryPicker / requestPermission）；
// - 自动备份的离屏文档没有用户手势，只能 queryPermission，权限丢失时返回明确错误，
//   由设置页「授权」恢复；
// - Service Worker 不碰目录句柄（没有可用的权限方法），只消费离屏文档的写入结果。

const DB_NAME = "douyin-saver-files";
const DB_VERSION = 1;
const STORE_NAME = "handles";
const HANDLE_KEY = "outputDir";

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("INDEXED_DB_UNAVAILABLE"));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error("INDEXED_DB_OPEN_FAILED"));
    req.onblocked = () => reject(new Error("INDEXED_DB_BLOCKED"));
  });
}

// 一次事务的薄封装：连接即用即关，避免长期占着库阻塞升级/删除
async function withStore(mode, op) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, mode);
      const req = op(tx.objectStore(STORE_NAME));
      let result;
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error || new Error("INDEXED_DB_TX_FAILED"));
      tx.onabort = () => reject(tx.error || new Error("INDEXED_DB_TX_ABORTED"));
      if (req) req.onsuccess = () => { result = req.result; };
    });
  } finally {
    db.close();
  }
}

// 读取已保存的输出目录句柄：未选择返回 null；数据库打不开时抛错（调用方决定降级还是报错）
export async function loadOutputDirHandle() {
  // 无浏览器环境的调度回归（node）没有 indexedDB：按未选择处理
  if (typeof indexedDB === "undefined") return null;
  const value = await withStore("readonly", (store) => store.get(HANDLE_KEY));
  return value || null;
}

export async function saveOutputDirHandle(handle) {
  await withStore("readwrite", (store) => store.put(handle, HANDLE_KEY));
}

export async function clearOutputDirHandle() {
  await withStore("readwrite", (store) => store.delete(HANDLE_KEY));
}

// 权限查询不会弹窗；返回 "granted" | "prompt" | "denied"
export async function queryDirPermission(handle) {
  if (!handle || typeof handle.queryPermission !== "function") return "denied";
  try {
    return await handle.queryPermission({ mode: "readwrite" });
  } catch {
    return "prompt";
  }
}

// 权限申请会弹浏览器授权窗，必须在用户手势内调用（只能由设置页调用，离屏文档不可用）
export async function requestDirPermission(handle) {
  if (!handle || typeof handle.requestPermission !== "function") return "denied";
  try {
    return await handle.requestPermission({ mode: "readwrite" });
  } catch {
    return "denied";
  }
}

// 设置页展示用的目录信息：未选择时 configured=false 表示默认的浏览器「下载」目录
export async function getOutputDirInfo() {
  const handle = await loadOutputDirHandle();
  if (!handle) return { configured: false, name: "", permission: "" };
  return {
    configured: true,
    name: handle.name || "已选目录",
    permission: await queryDirPermission(handle),
  };
}

// 把分块内容写入目录下的文件：createWritable 先写临时交换文件，close() 时替换目标——
// 同名文件被覆盖（不会产生「 (n)」副本）；中途失败 abort 不留下半截文件。
// parts 可以是文本片段，也可以是 Uint8Array/Blob（自动备份传 gzip 压缩后的字节）
export async function writePartsToDir(dirHandle, name, parts, mime = "application/json") {
  const fileHandle = await dirHandle.getFileHandle(name, { create: true });
  const writable = await fileHandle.createWritable();
  try {
    for (const part of parts) {
      if (part === undefined || part === null || part === "") continue;
      await writable.write(part);
    }
    await writable.close();
  } catch (err) {
    try {
      await writable.abort();
    } catch {
      /* 已关闭或未建立 */
    }
    throw err;
  }
}

const escapeRegExp = (text) => String(text).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// 在自定义目录里按域清理旧备份：每域只留最近 keep 个日期，每天只留一份（与下载目录的
// 保留份数同口径）。文件名规则：<prefix><domain>-<YYYY-MM-DD>.json.gz；兼容旧版未压缩
// .json 与带「 (n)」的旧副本（按修改时间留最新）。删不掉的条目忽略，只是多占磁盘
export async function pruneDirBackups(dirHandle, prefix, domains, keep) {
  const names = [];
  for await (const [name, entry] of dirHandle.entries()) {
    if (entry.kind === "file") names.push(name);
  }
  for (const domain of domains) {
    const re = new RegExp(
      `^${escapeRegExp(prefix)}${escapeRegExp(domain)}-(\\d{4}-\\d{2}-\\d{2})(?: \\(\\d+\\))?\\.json(?:\\.gz| \\(\\d+\\)\\.gz)?$`,
    );
    const byDay = new Map(); // 日期键 → [{ name, lastModified }]
    for (const name of names) {
      const match = re.exec(name);
      if (!match) continue;
      let lastModified = 0;
      try {
        lastModified = (await (await dirHandle.getFileHandle(name)).getFile()).lastModified;
      } catch {
        continue;
      }
      const day = match[1];
      if (!byDay.has(day)) byDay.set(day, []);
      byDay.get(day).push({ name, lastModified });
    }
    const days = [...byDay.keys()].sort().reverse(); // YYYY-MM-DD 字典序即日期序，新的在前
    for (let i = 0; i < days.length; i++) {
      const files = byDay.get(days[i]).sort((a, b) => b.lastModified - a.lastModified);
      const remove = i >= keep ? files : files.slice(1);
      for (const item of remove) await dirHandle.removeEntry(item.name).catch(() => {});
    }
  }
}