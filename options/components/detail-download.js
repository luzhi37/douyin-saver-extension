// ---------- DetailDownload ----------
// 详情/批量下载子系统（自 Detail 迁出）：媒体取流、重试、文件名、落盘与 zip 打包。
// 纯下载职责，不触碰详情播放状态；Detail 只保留同名委托方法给 Batch / 网格复用。

import { config, utils } from "../core.js";
import { dialog } from "./dialog.js";
import { createZip } from "../data/zip.js";

class DetailDownload {
  // 下载/保存时按 MIME 取扩展名
  static MIME_EXT = {
    "image/jpeg": "jpg",
    "image/png": "png",
    "image/webp": "webp",
    "image/gif": "gif",
    "video/mp4": "mp4",
  };

  formatTime(seconds) {
    if (!seconds || !isFinite(seconds)) return "0:00";
    const m = Math.floor(seconds / 60);
    const s = Math.floor(seconds % 60);
    return `${m}:${s.toString().padStart(2, "0")}`;
  }

  getFilename(work, ext) {
    const nick = (work.nickname || "unknown").replace(/[\\/:*?"<>|]/g, "_");
    // 作者 uid 稳定、昵称会变/可重名；uid 缺失时整段省略，awemeId 始终保留（唯一主键）
    const uid = String(work.uid || "").replace(/[\\/:*?"<>|]/g, "_");
    const segments = [nick];
    if (uid) segments.push(uid);
    segments.push(work.awemeId);
    return `${segments.join("_")}.${ext}`;
  }

  async fetchBlob(url, signal) {
    const resp = await fetch(url, { signal });
    if (!resp.ok) {
      // 404/410 = 媒体对象已不存在（作品删除/私密/审核中/仅好友可见等），归为「不可用」：
      // 调用方跳过且不重试；其余状态码仍按下载失败处理（403 多为图片签名过期，可重同步修复）
      const err = new Error(`HTTP ${resp.status}`);
      err.code = resp.status === 404 || resp.status === 410 ? "MEDIA_UNAVAILABLE" : "HTTP_ERROR";
      err.status = resp.status;
      throw err;
    }
    const blob = await resp.blob();
    const ext = DetailDownload.MIME_EXT[blob.type] || "mp4";
    return { blob, ext };
  }

  triggerDownload(blob, filename) {
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), config.BLOB_REVOKE_DELAY);
  }

  // 拉取作品全部媒体为 [{ name, blob }]：视频=单条，图集=逐张。
  // 取流重试内置（DOWNLOAD_MAX_RETRY / FETCH_RETRY_DELAY），失败抛错由调用方计数/汇报；
  // signal 供批量下载取消使用（abort 立即中断在途 fetch，且不进入重试）
  fetchWorkMedia(work, signal, limiter = null) {
    return this.#fetchWorkMediaWithRetry(work, 0, signal, limiter);
  }

  async #fetchWorkMediaWithRetry(w, attempt, signal, limiter = null) {
    try {
      return await this.#fetchWorkMediaOnce(w, signal, limiter);
    } catch (err) {
      // 不可用是确定性结果，重试同一死链无意义；用户取消（signal.aborted）同样不重试
      if (signal?.aborted || err.code === "MEDIA_UNAVAILABLE" || attempt >= config.DOWNLOAD_MAX_RETRY) throw err;
      await new Promise((r) => setTimeout(r, config.FETCH_RETRY_DELAY));
      return this.#fetchWorkMediaWithRetry(w, attempt + 1, signal, limiter);
    }
  }

  async #fetchWorkMediaOnce(work, signal, limiter = null) {
    const run = (url) => (limiter ? limiter.run(() => this.fetchBlob(url, signal)) : this.fetchBlob(url, signal));
    const entries = [];
    if (work.type === "video" && utils.getVideoUrl(work)) {
      const { blob, ext } = await run(utils.getVideoUrl(work));
      entries.push({ name: this.getFilename(work, ext), blob });
    } else if (work.type === "note" && work.images?.length) {
      if (limiter) {
        // 批量路径：图集图片并发取流，结果按原图序回填；单张失败由 Promise.all 抛给批量失败计数
        const fetched = await Promise.all(
          work.images.map(async (img, i) => {
            const absUrl = utils.pickHttpsUrl(img || "");
            const { blob, ext } = await run(absUrl);
            return { name: this.getFilename(work, `${i + 1}.${ext}`), blob };
          }),
        );
        entries.push(...fetched);
      } else {
        // 单作品下载保持原有逐张串行语义
        for (const [i, img] of work.images.entries()) {
          const absUrl = utils.pickHttpsUrl(img || "");
          const { blob, ext } = await run(absUrl);
          entries.push({ name: this.getFilename(work, `${i + 1}.${ext}`), blob });
        }
      }
    }
    return entries;
  }

  // 视频=单文件直下；图集=打包 zip（全或无：任一张取流失败则整体失败，不产出半成品压缩包）
  async downloadWork(work) {
    try {
      const entries = await this.fetchWorkMedia(work);
      if (entries.length === 0) return true;
      if (work.type === "video") {
        this.triggerDownload(entries[0].blob, entries[0].name);
      } else {
        const zip = await createZip(entries);
        this.triggerDownload(zip, this.getFilename(work, "zip"));
      }
      return true;
    } catch (err) {
      // 不可用（404/410）属用户已知情况，不按下载失败报错。
      // 日志统一 info/debug：console.warn/error 会被 chrome://extensions 错误面板收录
      if (err.code === "MEDIA_UNAVAILABLE") {
        console.debug("[DY] work unavailable:", work?.awemeId);
        dialog.showToast("该作品已不可访问（可能已删除或设为私密）", "info");
        return false;
      }
      console.info("[DY] download failed:", err);
      dialog.showToast("下载失败: " + (err.message || "未知错误"), "error");
      return false;
    }
  }
}

export const detailDownload = new DetailDownload();
