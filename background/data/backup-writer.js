// background/data/backup-writer.js — 备份写入器：把导出文本经离屏文档变成文件
//
// Service Worker 既没有 URL.createObjectURL，调用 chrome.downloads.download 时 filename 又会被
// 忽略（见 background/offscreen/backup-writer.js 头注），所以落盘由离屏文档完成。本类是对端的
// 全部协议知识：
//   建文档 → 连专用端口 → open（等回执）→ 逐块 chunk → commit（带文件名、gzip 与清理参数）
//   → 自定义输出目录：离屏文档直接写目录并回 saved（无下载项）；
//     默认下载目录：取 blob: URL → 按 URL 在下载历史里找下载项 → 等到终态
//   → release → 关文档。
// gzip=true 时离屏文档在落盘前把分块文本压成 .json.gz（自动备份用；解压后与手动导出同构）。
// 一个文件一份离屏文档（见 write 末尾的说明）。
// 文本不落在 Service Worker 里累积：导出回调产出一块就送一块，大域备份的内存峰值只在离屏文档一侧。

import { CONFIG, utils } from "../core.js";

const DOC_PATH = "background/offscreen/backup-writer.html";
const PORT_NAME = "backup-writer";
// open 回执的等待上限：离屏文档的模块脚本若尚未执行完，端口上还没有监听——超时后重建
const HANDSHAKE_TIMEOUT_MS = 5000;
// 等下载项出现的上限：离屏文档点下 <a download> 后，浏览器建立下载项有少量延迟
const FIND_DOWNLOAD_TIMEOUT_MS = 10000;

// ---------- BackupWriter ----------
class BackupWriter {
  #port = null; // 与离屏文档的专用端口
  #connecting = null; // 建文档 + 连端口的进行中 Promise
  #waiters = new Map(); // 作业 id → { resolve, reject }

  // 写一个文件。produce(emit) 负责产出文本（emit 可多次调用）；prune = { prefix, domain, keep }
  // 交给离屏文档在自定义输出目录写完后清理旧备份；gzip=true 表示落盘前压成 gzip。
  // 返回 { ok: true, target: "dir" | "download" } 或 { ok: false, error }。
  // 默认下载路径必须等到终态才返回并释放 URL：提前撤销会截断下载
  async write(name, mime, produce, prune = null, gzip = false) {
    let job = null;
    try {
      job = await this.#openJob();
      await produce((text) => job.port.postMessage({ type: "chunk", id: job.id, text }));
      // commit 在自定义目录模式下包含整份文件的写盘（离屏文档侧异步完成），给足写超时
      const result = await this.#roundtrip(
        job.port,
        { type: "commit", id: job.id, mime, name, prune, gzip },
        CONFIG.BACKUP.WRITE_TIMEOUT_MS,
      );
      if (result.saved) return { ok: true, target: "dir" };
      const downloadId = await this.#findDownload(result.url || "");
      if (downloadId === null) return { ok: false, error: "下载未能发起（可能被浏览器的自动下载限制拦截）" };
      const error = await this.#waitDownload(downloadId);
      return error ? { ok: false, error } : { ok: true, target: "download" };
    } catch (err) {
      const message = String(err?.message || err);
      return { ok: false, error: message === "WRITER_TIMEOUT" ? "写入备份文件超时" : message };
    } finally {
      if (job) {
        try {
          job.port.postMessage({ type: "release", id: job.id });
        } catch {
          /* 端口已断开：离屏文档会在 onDisconnect 里自行释放 */
        }
      }
      // 一个文件一份离屏文档：页面级下载受「自动下载」限制约束——没有用户手势的页面只被允许
      // 发起一次下载。每写一个文件换新文档，一轮里多个域的后续文件不会被拦
      await this.close();
    }
  }

  // 关闭离屏文档并断开端口。write 每写完一个文件调用一次（一个文件一份文档）；备份管理器在
  // 一轮结束时与冷启动时也会调用，收掉中途留下的文档
  async close() {
    const port = this.#port;
    this.#port = null;
    this.#connecting = null;
    if (port) {
      try {
        port.disconnect();
      } catch {
        /* 已断开 */
      }
    }
    try {
      if (await chrome.offscreen.hasDocument()) await chrome.offscreen.closeDocument();
    } catch {
      /* 文档已随 Service Worker 一起回收，或当前浏览器没有 offscreen API */
    }
  }

  // 建立一个作业：取端口 → 发 open 并等回执。回执超时说明对端没有监听（上个 Service Worker
  // 留下的旧文档 / 模块脚本尚未执行完），重建文档后再试一次
  async #openJob() {
    try {
      return await this.#handshake(await this.#connect());
    } catch (err) {
      if (err?.message !== "WRITER_TIMEOUT") throw err;
      await this.close();
      return this.#handshake(await this.#connect());
    }
  }

  async #handshake(port) {
    const id = crypto.randomUUID();
    await this.#roundtrip(port, { type: "open", id }, HANDSHAKE_TIMEOUT_MS);
    return { port, id };
  }

  async #roundtrip(port, message, timeout = 0) {
    const reply = new Promise((resolve, reject) => this.#waiters.set(message.id, { resolve, reject }));
    let timer = 0;
    try {
      port.postMessage(message);
      if (timeout) {
        timer = setTimeout(() => {
          const waiter = this.#waiters.get(message.id);
          if (!waiter) return;
          this.#waiters.delete(message.id);
          waiter.reject(new Error("WRITER_TIMEOUT"));
        }, timeout);
      }
      const result = await reply;
      if (result?.error) throw new Error(result.error);
      return result || {};
    } catch (err) {
      // postMessage 同步抛错（端口已断开）或超时/对端错误：统一摘除 waiter 并向上抛
      this.#waiters.delete(message.id);
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async #connect() {
    if (this.#port) return this.#port;
    if (!this.#connecting) this.#connecting = this.#open();
    return this.#connecting;
  }

  async #open() {
    try {
      if (!(await chrome.offscreen.hasDocument())) {
        await chrome.offscreen.createDocument({
          url: DOC_PATH,
          reasons: ["BLOBS"],
          justification: "自动备份：后台脚本不能生成 Blob URL，需要离屏文档把导出内容变成可下载文件",
        });
      }
      const port = chrome.runtime.connect({ name: PORT_NAME });
      port.onMessage.addListener((msg) => {
        const waiter = this.#waiters.get(msg?.id);
        if (!waiter) return;
        this.#waiters.delete(msg.id);
        waiter.resolve(msg);
      });
      port.onDisconnect.addListener(() => {
        if (this.#port === port) this.#port = null;
        const err = new Error("备份写入器已断开");
        for (const [id, waiter] of this.#waiters) {
          this.#waiters.delete(id);
          waiter.reject(err);
        }
      });
      this.#port = port;
      return port;
    } finally {
      this.#connecting = null;
    }
  }

  // 离屏文档发起的下载拿不到 id：按 Blob URL 在下载历史里找对应项
  async #findDownload(url) {
    const deadline = Date.now() + FIND_DOWNLOAD_TIMEOUT_MS;
    for (;;) {
      const [item] = await chrome.downloads.search({ url });
      if (item) return item.id;
      if (Date.now() > deadline) return null;
      await utils.sleepWithKeepalive(250);
    }
  }

  async #waitDownload(id) {
    const deadline = Date.now() + CONFIG.BACKUP.WRITE_TIMEOUT_MS;
    for (;;) {
      const [item] = await chrome.downloads.search({ id });
      if (!item) return "下载记录不存在（可能被浏览器设置拦截）";
      if (item.state === "complete") return "";
      if (item.state === "interrupted") return `下载中断：${item.error || "未知原因"}`;
      if (Date.now() > deadline) return "写入备份文件超时";
      // 等待期间照常保活：Blob 归本扩展进程所有，SW 被回收会让进行中的下载中断
      await utils.sleepWithKeepalive(500);
    }
  }
}
const backupWriter = new BackupWriter();

export { backupWriter, BackupWriter };
