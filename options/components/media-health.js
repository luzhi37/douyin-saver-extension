// ---------- MediaHealth ----------
// 全局媒体熔断状态（自 Detail 迁出）：网格/侧栏/详情共用同一失败窗口与冷却期。
// 仅供媒体加载路径读写，不持有任何 DOM 或详情导航状态。

import { config } from "../core.js";

// Chromium 对 404/403/内容已删除的媒体源统一抛 MEDIA_ERR_SRC_NOT_SUPPORTED(4)。
// 这是该 URL 的终态，不是网络抖动：重试没有意义，也不能计入全局网络熔断。
const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

class MediaHealth {
  #failCount = 0;
  #lastFailAt = 0;
  #breakUntil = 0;

  markMediaFail() {
    const now = Date.now();
    this.#failCount =
      now - this.#lastFailAt > config.MEDIA_FAIL_WINDOW ? 1 : this.#failCount + 1;
    this.#lastFailAt = now;
    if (this.#failCount >= config.MEDIA_FAIL_MAX) {
      this.#breakUntil = now + config.MEDIA_BREAK_COOLDOWN;
      this.#failCount = 0;
    }
  }

  markMediaOk() {
    this.#failCount = 0;
    this.#breakUntil = 0;
  }

  mediaRetryBlocked() {
    return Date.now() < this.#breakUntil;
  }

  handleVideoError(video, ui) {
    if (!video.src) return;
    const retries = parseInt(video.dataset.retries || "0");
    // 失效链接（404/403/作品已删除）是该卡的终态：直接降级，不重试、不计全局熔断。
    // 否则单张失效卡会被算成「首载 + 3 次重试」4 次失败，几张过期封面就能把全局窗口打满。
    if (video.error?.code === MEDIA_ERR_SRC_NOT_SUPPORTED) {
      ui.onMax(retries);
      return;
    }
    // 同一 src 的一次加载只计一次失败：重试是同一个 URL 的继续尝试，不应重复计入全局窗口。
    // 熔断已生效时也不再计数（否则冷却期内继续失败会不断把 breakUntil 往后推）。
    if (retries === 0 && !this.mediaRetryBlocked()) this.markMediaFail();
    if (retries >= config.VIDEO_RETRY_MAX || this.mediaRetryBlocked()) {
      ui.onMax(retries);
      return;
    }
    video.dataset.retries = String(retries + 1);
    const delay = config.VIDEO_RETRY_DELAYS[retries] ?? config.VIDEO_RETRY_FALLBACK_DELAY;
    ui.onRetry(retries, delay);
    clearTimeout(video._retryTimer);
    video._retryTimer = setTimeout(() => {
      if (!video.isConnected) return;
      video.load();
      video.play().catch(() => {});
    }, delay);
  }
}

export const mediaHealth = new MediaHealth();
