// background/identity/independent-client.js — 独立模式开关 + 签名直连 request + resolveSelfSecUid
//
// 独立模式请求安全间隔：用户 2026-12-09 定案，凡本客户端发起的抖音 API
// 至少间隔 3–6s 随机值；调用方可用 options.gateInterval 覆盖（点赞链路传同款随机值）。
const randomGateGap = () => 3000 + Math.floor(Math.random() * 3001);

import { CONFIG } from "../core.js";
import { credentials } from "./credentials.js";
import { Crypto } from "./crypto.js";
import { requestGate, signalReason } from "../tasks/request-gate.js";

// ---------- IndependentClient ----------
// 独立模式开关与签名直连客户端；持有 2 个模式开关字段。
class IndependentClient {
  #mode = false;
  #loaded = false;

  async loadMode() {
    if (!this.#loaded) {
      const { independentMode } = await chrome.storage.local.get("independentMode");
      this.#mode = independentMode === true;
      this.#loaded = true;
    }
    return this.#mode;
  }

  async setMode(message, sendResponse) {
    await chrome.storage.local.set({ independentMode: message.enabled === true });
    this.#mode = message.enabled === true;
    this.#loaded = true;
    if (message.enabled) await credentials.ensureABogus();
    sendResponse({ ok: true });
  }

  // 抖音服务端验证 a_bogus 时剥离签名族键（a_bogus/timestamp/x-secsdk-web-signature）、
  // 对其余"完整查询串"做哈希，因此签名必须基于与最终 URL 完全一致（仅缺 a_bogus）的
  // 查询串，键顺序也需一致。
  // 注意：msToken / uifid / odin_tt 等 SDK 注入键也参与签名（实测真实 a_bogus
  // 的 pa 段与"含这些键的完整查询串"逐字节吻合），绝不能剔除。
  async request(apiPath, params, options = {}) {
    const stop = () => (typeof options.stopReason === "function" ? options.stopReason() : "");
    // 已取消/已暂停的任务不再发起新请求（信号在排队/签名前就命中，省一次往返）
    if (options.signal?.aborted) {
      throw new Error(stop() || signalReason(options.signal) || "CANCELLED");
    }
    // 凭据读取走 credentials 内存镜像（NO_COOKIE 门禁；请求本体 Cookie 由
    // credentials:"include" 实时附带，不依赖 savedCookie 快照的新鲜度）
    const savedCookie = await credentials.getSavedCookie();
    if (!savedCookie) throw new Error("NO_COOKIE");
    const msToken = await credentials.getMsToken();
    if (msToken) params.msToken = msToken;
    else delete params.msToken;
    const method = options.method || "GET";
    // qs 即实际发送的查询串（含 msToken/uifid/odin_tt，不含 a_bogus），顺序与 URL 一致
    const qs = new URLSearchParams(params).toString();
    // 本地校时（2026-11-29）：与页面同机同钟，偏移由响应 Date 回填，不再发联网校时 HEAD。
    // 同一请求内只取一次——a_bogus 的 startTime 与 webSign 的 timestamp 必须同源
    const clockSkew = await credentials.getClockSkew();
    const a_bogus = credentials.sign(qs, method, clockSkew);
    // Argus webSign（与页面 window.use("webSignUrl") 同款算法），默认开启：
    // sig = md5(uifid + "_" + ts + "_" + SALT + "_" + 待签查询串)，其中待签查询串 =
    // 最终发送的完整 query 去掉 x-secsdk-web-signature 自身（含 a_bogus 与 timestamp）；
    // 同时随请求携带 uifid / x-secsdk-web-signature / x-secsdk-web-expire 头。
    // 服务端验 a_bogus 时剥离整个签名族键，故无策略端点多带这三键无害，而被风控强制
    // webSign 的端点（listcollection 常驻、aweme/post 间歇）缺了则 403 Signature Not
    // Found——默认开启免除逐端点补签；某端点实测排斥时传 options.webSign === false 关闭。
    let urlQuery = qs + "&a_bogus=" + a_bogus;
    const webSignHeaders = {};
    if (options.webSign !== false) {
      const uifid = String(params.uifid || "");
      if (uifid) {
        const tsSec = Math.floor((Date.now() + clockSkew) / 1000);
        urlQuery += "&timestamp=" + tsSec;
        const sig = Crypto.md5Hex(uifid + "_" + tsSec + "_" + CONFIG.WEB_SIGN_SALT + "_" + urlQuery);
        urlQuery += "&x-secsdk-web-signature=" + sig;
        webSignHeaders.uifid = uifid;
        webSignHeaders["x-secsdk-web-signature"] = sig;
        webSignHeaders["x-secsdk-web-expire"] = String(tsSec);
      }
    }
    const url = CONFIG.URL_BASE + apiPath + "?" + urlQuery;
    // 全局请求闸门：所有独立模式请求共用一条车道。优先级 2=交互式单条（默认）、1=后台任务；
    // interval 为距上一次请求开始的全局最小间隔，由任务按运行时配置传入。闸门只包住网络
    // 往返本身——403 重试递归会重新排队，不会持槽等待自己。排队期间被取消则放弃本次请求
    const release = await requestGate.acquire({
      priority: options.gatePriority ?? 2,
      interval: options.gateInterval ?? 0,
      stopReason: stop,
      signal: options.signal || null,
    });
    if (typeof release !== "function") {
      throw new Error(release?.error || stop() || signalReason(options.signal) || "CANCELLED");
    }
    const controller = new AbortController();
    const tid = setTimeout(() => controller.abort(), options.timeout || CONFIG.TIMEOUT.REQUEST);
    // 外部 signal（任务取消/暂停）合并进内部 controller：外部先 abort 时按外部原因收口，
    // 否则 30s 超时仍归 TIMEOUT
    let abortReason = "";
    const onAbort = () => {
      abortReason = stop() || signalReason(options.signal) || "CANCELLED";
      controller.abort(new Error(abortReason));
    };
    if (options.signal) {
      if (options.signal.aborted) onAbort();
      else options.signal.addEventListener("abort", onAbort, { once: true });
    }
    let resp, raw;
    // 往返中点：sentAt 在 fetch 前取，receivedAt 在响应头到手时取（正文读取耗时不计入）
    const sentAt = Date.now();
    try {
      resp = await fetch(url, {
        credentials: "include",
        referrer: options.referrer || "https://www.douyin.com/",
        referrerPolicy: "unsafe-url",
        headers: {
          Accept: "application/json, text/plain, */*",
          "User-Agent": credentials.userAgent,
          ...(options.body ? { "Content-Type": "application/json" } : {}),
          ...webSignHeaders,
          ...options.headers,
        },
        method,
        body: options.body,
        signal: controller.signal,
      });
      const receivedAt = Date.now();
      // 本地校时：任何响应（含 4xx/风控）都带 Date，顺手回填真实偏移，零额外请求
      credentials.noteServerDate(resp.headers.get("date"), sentAt, receivedAt);
      raw = await resp.text();
    } catch (e) {
      // 外部中断优先（暂停/取消），其次是 30s 超时；不依赖 abort reason 的浏览器
      //（旧实现 abort 无 reason）也按 signal.aborted 兜底归类
      if (abortReason) throw new Error(abortReason);
      if (options.signal?.aborted) throw new Error(stop() || signalReason(options.signal) || "CANCELLED");
      if (e?.name === "AbortError") throw new Error("TIMEOUT");
      throw e;
    } finally {
      clearTimeout(tid);
      if (options.signal) options.signal.removeEventListener("abort", onAbort);
      release();
    }
    const argusCode = resp.headers.get("argus_security_code") || "";
    // 空 body 对齐 tab 模式 inject 的 RATE_LIMITED 语义（限流/风控典型响应），避免抛不可读的 SyntaxError
    if (!raw || !raw.trim()) throw new Error("RATE_LIMITED");
    if (!resp.ok) {
      const bodyPreview = raw.trim().slice(0, 160);
      const signInvalid = argusCode === "web_id_sign_invalid" || (resp.status === 403 && /sign invalid/i.test(bodyPreview));
      // 钟差自愈：上一步已用本次响应的 Date 回填偏移。若新偏移与签名时用的相差 ≥1s，
      // 说明这次拒绝大概率是时间戳歪了——按新偏移重打一次（错误响应的 Date 同样有效，
      // 不发额外校时请求）。判定只认「服务端时间」这一实证，普通风控/限流 403 不触发
      const freshSkew = await credentials.getClockSkew();
      if (!options._skewRetried && Math.abs(freshSkew - clockSkew) >= 1000) {
        console.warn("[DY] signature rejected, retrying with locally corrected clock skew", apiPath);
        return this.request(apiPath, params, { ...options, _skewRetried: true });
      }
      if (signInvalid && !options._webIdRetried) {
        console.warn("[DY] a_bogus rejected (web_id_sign_invalid), refreshing webid and retrying", apiPath);
        const freshWebId = await credentials.refreshWebIdChain();
        if (freshWebId) params.webid = freshWebId;
        return this.request(apiPath, params, { ...options, _webIdRetried: true });
      }
      throw new Error(bodyPreview ? `HTTP ${resp.status}: ${bodyPreview}` : `HTTP ${resp.status}`);
    }
    let data;
    try {
      data = JSON.parse(raw);
    } catch (_e) {
      throw new Error("INVALID_JSON");
    }
    if (data.status_code !== undefined && data.status_code !== 0) {
      console.warn("[DY] API_ERROR status_code=%s url=%s", data.status_code, apiPath);
      // 真实状态码拼进 message（tab 模式同款 status_code=X 形态）；err.statusCode 保留供 2096 等业务判断
      const err = new Error("API_ERROR(" + data.status_code + ")");
      err.statusCode = data.status_code;
      throw err;
    }
    // 少数调用方（favorite 扫描预热）需要响应头学习 webid；默认仍返回纯 data，保持既有协议不变
    if (options.returnHeaders) {
      return { data, headers: Object.fromEntries(resp.headers.entries()) };
    }
    return data;
  }

  // im/user/info 兑换 sec_uid：入参传 uid（本人场景）或 sec_uid 端点均可接受。
  // 任意 uid 未实测收录，兑换失败（未收录/风控）返回空串，由调用方降级提示
  async resolveSecUidById(id, options = {}) {
    try {
      // RESOLVE_SEC_UID 是唯一不经 ensureABogus 预热的独立模式请求链：SW 冷启动后
      // 首个消息若是它，sign() 会因 #abOgus 未初始化抛 TypeError，此处先补热
      await credentials.ensureABogus();
      const data = await this.request("/aweme/v1/web/im/user/info/", await credentials.buildBaseParams(), {
        method: "POST",
        body: JSON.stringify({ sec_user_ids: [String(id)] }),
        gateInterval: options.gateInterval ?? randomGateGap(),
        gatePriority: options.gatePriority,
      });
      const users = data.data?.users || data.users || (Array.isArray(data.data) ? data.data : []);
      for (const u of users) {
        if (u.sec_uid) return u.sec_uid;
      }
    } catch (e) {
      console.warn("[DY] resolveSecUidById failed:", e.message);
    }
    return "";
  }

  // 用签名客户端解析自身 sec_uid（消费方，非身份原语）
  // options.gateInterval / gatePriority 透传给底层请求，点赞链路用它保证 3–6s 间隔
  async resolveSelfSecUid(options = {}) {
    let uid = "";
    try {
      const cookies = await chrome.cookies.getAll({ domain: "douyin.com", name: "uid" });
      uid = cookies[0]?.value || "";
    } catch {}

    if (!uid) {
      const savedCookie = await credentials.getSavedCookie();
      if (savedCookie) {
        uid = Crypto.parseCookieToPairs(savedCookie).find((p) => p.key.toLowerCase() === "uid")?.value || "";
      }
    }

    if (!uid) return "";
    return this.resolveSecUidById(uid, options);
  }
}
const independentClient = new IndependentClient();

export { independentClient };
