// background/offscreen/backup-writer.js — 离屏文档：把备份文本变成文件
//
// 扩展的 Service Worker 做不了两件事，都由本文件承接：
//   1. 没有 URL.createObjectURL（2026-12-20 在 Edge 159 实测为 undefined）；
//   2. 它调用 chrome.downloads.download 时 filename 被忽略——文件名变成 Blob URL 的 UUID，
//      换 data: URL 也一样（同一实测，延迟、去子目录、改绑定方式均无效）。
// 所以走页面级下载：经专用端口收分块文本 → 拼 Blob → <a download> 触发下载，文件名由
// download 属性决定（与管理页的手动导出同一机制）→ 回传 blob: URL 供 Service Worker 在下载
// 历史里跟踪进度 → 落盘后通知释放。离屏文档内只有 runtime API 可用。
//
// 自动备份存 .json.gz：commit 带 gzip:true 时，先用原生 CompressionStream("gzip") 把分块
// 文本压成一份字节再落盘（默认下载与自定义目录两条路径相同），解压后与手动导出逐字节一致。
// 用原生流式 API 而不引压缩库，离屏文档也不需要 WASM/新权限。
//
// 用户在设置页选了自定义输出目录时（句柄存 IndexedDB，见 shared/output-dir.js），改为
// 直接把内容写进该目录（File System Access API），并按域清理旧备份；不再产生下载项。
// 离屏文档没有用户手势，只能查权限不能申请：权限丢失时回错误文案，由设置页「授权」恢复。
//
// 页面级下载的两个后果由对端（background/data/backup.js）处理：文件只能落在下载目录根部
//（download 属性不能带路径），同名不覆盖而是自动加「 (n)」后缀。
//
// 对端是 background/data/backup-writer.js；消息全部带作业 id，应答回带同一个 id。

import {
  loadOutputDirHandle,
  queryDirPermission,
  writePartsToDir,
  pruneDirBackups,
} from "../../shared/output-dir.js";

const PORT_NAME = "backup-writer";
// Service Worker 中途被回收时的兜底：超时未释放的 URL 自行撤销，不让 Blob 常驻内存
const RELEASE_AFTER_MS = 30 * 60 * 1000;

// 作业 id → { parts, url, timer, ownerPort }（按 port 归属隔离：旧端口断开只清理自己的作业）
const jobs = new Map();

function safePost(port, message) {
  try {
    port.postMessage(message);
  } catch {
    release(message.id);
  }
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== PORT_NAME) return;
  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg.id !== "string") return;
    if (msg.type === "open") {
      jobs.set(msg.id, { parts: [], url: "", timer: 0, ownerPort: port });
      // 回执：Service Worker 据此确认本文档的监听已就位，再开始送数据
      safePost(port, { id: msg.id, opened: true });
    } else if (msg.type === "chunk") {
      const job = jobs.get(msg.id);
      if (job && job.ownerPort === port) job.parts.push(String(msg.text));
    } else if (msg.type === "commit") {
      commit(port, msg);
    } else if (msg.type === "release") {
      const job = jobs.get(msg.id);
      if (job && job.ownerPort === port) release(msg.id);
    }
  });
  // 端口断开 = 该端 Service Worker 已不在：只释放属于本端口的作业，不影响其它并发端口
  port.onDisconnect.addListener(() => {
    for (const [id, job] of jobs) {
      if (job.ownerPort === port) release(id);
    }
  });
});

async function commit(port, msg) {
  const job = jobs.get(msg.id);
  if (!job || job.ownerPort !== port) return safePost(port, { id: msg.id, error: "NO_JOB" });
  let dirHandle = null;
  try {
    dirHandle = await loadOutputDirHandle();
  } catch (err) {
    release(msg.id);
    return safePost(port, { id: msg.id, error: "读取输出目录失败：" + String(err?.message || err) });
  }
  if (dirHandle) return commitToDir(port, msg, job, dirHandle);
  return commitDownload(port, msg, job);
}

// 自定义输出目录：直接写文件（同名覆盖），成功后顺手清理该域过期备份
async function commitToDir(port, msg, job, dirHandle) {
  const permission = await queryDirPermission(dirHandle);
  if (permission !== "granted") {
    release(msg.id);
    return safePost(port, {
      id: msg.id,
      error: "输出目录未授权：请在设置 → 数据管理 → 输出目录 中重新授权",
    });
  }
  const name = String(msg.name || "backup.json");
  try {
    const parts = msg.gzip ? [await gzipParts(job.parts)] : job.parts;
    job.parts = [];
    await writePartsToDir(dirHandle, name, parts, msg.mime || (msg.gzip ? "application/gzip" : "application/json"));
    if (msg.prune && msg.prune.domain) {
      await pruneDirBackups(dirHandle, msg.prune.prefix, [msg.prune.domain], msg.prune.keep).catch(() => {});
    }
    release(msg.id);
    safePost(port, { id: msg.id, saved: true, name });
  } catch (err) {
    release(msg.id);
    safePost(port, { id: msg.id, error: "写入输出目录失败：" + String(err?.message || err) });
  }
}

// 默认输出：页面级下载（落到浏览器「下载」目录根部）
async function commitDownload(port, msg, job) {
  try {
    let blob;
    if (msg.gzip) {
      const bytes = await gzipParts(job.parts);
      job.parts = []; // 压缩完成，释放分块字符串数组引用
      blob = new Blob([bytes], { type: msg.mime || "application/gzip" });
    } else {
      blob = new Blob(job.parts, { type: msg.mime || "application/json" });
      job.parts = []; // Blob 已持有数据，释放分块字符串数组引用
    }
    job.url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = job.url;
    anchor.download = String(msg.name || "backup.json");
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    job.timer = setTimeout(() => release(msg.id), RELEASE_AFTER_MS);
    safePost(port, { id: msg.id, url: job.url });
  } catch (err) {
    release(msg.id);
    safePost(port, { id: msg.id, error: String(err?.message || err) });
  }
}

// 把分块文本压成 gzip 字节（.json.gz）：解压后与手动导出逐字节一致
async function gzipParts(parts) {
  const stream = new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

function release(id) {
  const job = jobs.get(id);
  if (!job) return;
  clearTimeout(job.timer);
  if (job.url) URL.revokeObjectURL(job.url);
  jobs.delete(id);
}