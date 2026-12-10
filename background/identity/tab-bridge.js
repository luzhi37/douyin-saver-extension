// background/identity/tab-bridge.js — 抖音标签页查找/转发（find/send/sendAsync + 3 个吸收分支）

import { CONFIG } from "../core.js";
import { requestGate, signalReason } from "../tasks/request-gate.js";

// ---------- TabBridge ----------
// 抖音标签页查找与转发；吸收 route 内 GET_SECURITY_STATUS / FETCH_WORKS_PAGE 非独立分支。
// 在途请求按 requestId 记账：取消/暂停只向「发起该请求的标签页」发 CANCEL_REQUEST，
// 不再用无 taskId 的全局中断误杀同标签页的其它交互请求。
class TabBridge {
  #inflight = new Map(); // requestId -> tabId

  async find() {
    const tabs = await chrome.tabs.query({ url: CONFIG.DOUYIN_URL_PATTERN });
    const tab = tabs.find((t) => t.url && !t.url.includes(CONFIG.DOUYIN_EXCLUDE_DOMAIN) && t.status === "complete");
    return tab || null;
  }

  // 发送并返回 requestId（sendAsync 据此刻画精确中断）；signal 在 find 期间命中时不再发请求
  send(type, data, sendResponse, { signal = null } = {}) {
    const requestId = crypto.randomUUID();
    const timeoutMs = data.timeout || CONFIG.TIMEOUT.REQUEST;
    let called = false;
    const respond = (resp) => {
      if (called) return;
      called = true;
      sendResponse(resp);
    };

    this.find()
      .then((tab) => {
        if (!tab) {
          respond({ ok: false, error: "NO_DOUYIN_TAB" });
          return;
        }
        const stopped = signalReason(signal);
        if (stopped) {
          respond({ ok: false, error: stopped });
          return;
        }
        this.#inflight.set(requestId, tab.id);

        const timer = setTimeout(() => {
          if (called) return;
          called = true;
          this.#inflight.delete(requestId);
          sendResponse({ ok: false, error: "TIMEOUT" });
          // 超时只中断这一条请求，避免误杀同标签页的其它交互请求
          chrome.tabs.sendMessage(tab.id, { type: "CANCEL_REQUEST", requestId }).catch(() => {});
        }, timeoutMs);

        chrome.tabs.sendMessage(tab.id, { type, requestId, ...data }, (resp) => {
          clearTimeout(timer);
          this.#inflight.delete(requestId);
          if (called) return;
          called = true;
          if (chrome.runtime.lastError) {
            sendResponse({ ok: false, error: "NO_LISTENER" });
            return;
          }
          sendResponse(resp || { ok: false, error: "EMPTY_RESPONSE" });
        });
      })
      .catch(() => respond({ ok: false, error: "TAB_QUERY_FAILED" }));
    return requestId;
  }

  // 页面侧精确中断：只 abort requestId 对应的那次请求（按发起时的标签页投递）
  cancelRequest(requestId) {
    const tabId = this.#inflight.get(requestId);
    if (tabId == null) return;
    chrome.tabs.sendMessage(tabId, { type: "CANCEL_REQUEST", requestId }).catch(() => {});
  }

  // 所有 Tab 侧异步请求共用全局请求车道：长任务循环即便各自带延迟，也不会在
  // 「某个任务刚发完、另一个任务立刻发」的间隙叠出双倍速率。
  // 任务循环可传 interval 让闸门承担条间节奏；交互式单条用默认 0（插队等一个在途请求）。
  // stopReason()/signal 命中即放弃本次请求（排队票由闸门摘除、页面请求由 CANCEL_REQUEST 精确中断），
  // 以异常 "CANCELLED"/"PAUSED" 上抛，供任务循环区分「取消」与「暂停后重发」。
  async sendAsync(type, data, { priority = 1, interval = 0, stopReason = null, signal = null } = {}) {
    const stop = () => (typeof stopReason === "function" ? stopReason() : "");
    const release = await requestGate.acquire({ priority, interval, stopReason: stop, signal });
    if (typeof release !== "function") {
      throw new Error(release?.error || stop() || signalReason(signal) || "CANCELLED");
    }
    try {
      return await new Promise((resolve, reject) => {
        let settled = false;
        let requestId = "";
        const cleanup = () => {
          if (signal) signal.removeEventListener("abort", onAbort);
        };
        const done = (resp) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(resp || { ok: false, error: "EMPTY_RESPONSE" });
        };
        const fail = (reason) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(new Error(reason));
        };
        const onAbort = () => {
          // stopReason 优先：不依赖 AbortSignal.reason 的浏览器也能区分取消/暂停
          const reason = stop() || signalReason(signal) || "CANCELLED";
          if (requestId) this.cancelRequest(requestId);
          fail(reason);
        };
        if (signal) {
          if (signal.aborted) {
            fail(stop() || signalReason(signal) || "CANCELLED");
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        }
        requestId = this.send(type, data, (resp) => done(resp), { signal });
      });
    } finally {
      release();
    }
  }

  getSecurityStatus(sendResponse) {
    this.send("GET_SECURITY_STATUS", { timeout: CONFIG.TIMEOUT.SECURITY_STATUS }, sendResponse);
  }

  fetchWorksPage(message, sendResponse) {
    this.send(
      "FETCH_WORKS_PAGE",
      {
        secUid: message.secUid,
        cursor: message.cursor || "",
        count: CONFIG.PAGE.POST,
        timeout: CONFIG.TIMEOUT.REQUEST,
      },
      sendResponse,
    );
  }
}
const tabBridge = new TabBridge();

export { tabBridge };
