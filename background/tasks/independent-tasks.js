// background/tasks/independent-tasks.js — 独立模式长任务（fetchFollowing / fetchCollection / syncWorks / fetchWorksPage / importUserWorks / cancel）

import { CONFIG, formatters, utils, runtimeConfig } from "../core.js";
import { workCalibrateKind } from "../../shared/domains.js";
import { credentials } from "../identity/credentials.js";
import { independentClient } from "../identity/independent-client.js";
import { favoriteGuard } from "../identity/favorite-guard.js";
import {
  createScanWriter,
  runSyncWorks,
  runCancelTask,
  startScanTask,
  makeScanReporter,
  finishScanTask,
} from "./scan-tasks.js";
import { taskRegistry } from "./task-registry.js";
import { runAuthorWorksImport } from "./author-works-import.js";
import { tabUrl } from "../../shared/douyin-urls.js";

// 点赞端点风控保护：所有点赞请求（扫描/批量取消/侧栏单条）带 3–6s 随机最小间隔
//（用户 2026-12-09 定案；页面空闲时闸门不会额外等待，连续请求才兜底）。
const favoriteGap = () => 3000 + Math.floor(Math.random() * 3001);

// ---------- IndependentTasks ----------
// 独立模式长任务（经 IndependentClient.request 直连循环）
class IndependentTasks {
  // 关注同步（独立）：分块确认写 + 终态结论（与 Tab 模式同一 createScanWriter 落库器），
  // 循环壳/收尾见 runIndependentScan。关注列表归属由 Cookie 决定（与收藏扫描同款）：仅传
  // sec_user_id 标识目标，不额外附带 user_id——user_id 从 uid cookie 取第一个值，存在
  // 多账号/过期 cookie 时可能与当前会话 uid 不一致，私密账户会据此判定为「他人查看」
  // 而返回 2096（errorMap 映射为明确错误）。"self" 前置解析见 preflight。
  fetchFollowing(secUid, sendResponse, taskId) {
    const seen = new Set(); // 服务端重叠页去重：整页重复即去重完尽，构成完整扫描结论
    return runIndependentScan({
      taskId,
      kind: "syncFollowings",
      delayKind: "syncFollowings",
      domain: CONFIG.STORAGE_KEYS.FOLLOWINGS,
      shape: "followings",
      totalFallback: true,
      sendResponse,
      preflight: async () => {
        if (secUid === "self" || !secUid) {
          const { secUid: stored } = await chrome.storage.local.get("secUid");
          secUid = stored && stored !== "self" ? stored : (await independentClient.resolveSelfSecUid()) || "";
          if (!secUid) throw new Error("NO_SEC_UID");
        }
      },
      buildRequest: async (offset) => ({
        api: CONFIG.API.FOLLOWING,
        params: await credentials.buildBaseParams({
          sec_user_id: secUid,
          count: String(CONFIG.PAGE.FOLLOWING),
          offset: String(offset),
          min_time: "0", max_time: "0", source_type: "4",
          gps_access: "0", address_book_access: "0", is_top: "1",
        }),
      }),
      parsePage: (data, offset, writer) => {
        if (!(data.status_code === 0 && Array.isArray(data.followings))) return null;
        // seen 以原始 uid 标记（旧实现口径）；格式化过滤后计数——earlyStop 用
        // 「writer.collected + 本页有效新增」与旧循环「加完再判」同口径
        const newRaw = data.followings.filter((item) => !seen.has(String(item.uid)));
        newRaw.forEach((item) => seen.add(String(item.uid)));
        const newItems = newRaw.map(formatters.formatFollowing).filter((f) => f && f.uid);
        const total = Number(data.total) || 0;
        // collected + 本页新增 ≥ total 早停（与旧循环「加完再判」同口径）
        const earlyStop = total > 0 && writer.collected + newItems.length >= total;
        return {
          items: newItems,
          hasMore: newItems.length > 0 && utils.hasMoreFlag(data) && !earlyStop,
          cursor: offset + CONFIG.PAGE.FOLLOWING,
          total,
        };
      },
      // 2096 = 目标账号关注列表因隐私设置不可见；独立模式同步「我的关注」时若
      // sec_uid 解析为其他账号即会触发，给出明确错误而非通用 API_ERROR
      errorMap: (e) => (e.statusCode === 2096 ? "FOLLOWING_LIST_PRIVATE" : e.message),
    });
  }

  // 点赞扫描（独立）：与收藏扫描同构，差异在端点/参数（sec_user_id + max_cursor）。
  // 2026-12-09 实测 20 页/290 条无 Turing；预热打一次 listcollection 探针，从响应头
  // cookie_ttwidinfo_webid 学会话当前 webid（页面轮换后 jar 里的旧值会 403），
  // 本次扫描统一带入，并回写 cookie 供后续复用。探针失败不阻断扫描（沿用现有 webid）。
  fetchFavorites(secUid, persist, sendResponse, taskId) {
    let learnedWebid = "";
    return runIndependentScan({
      taskId,
      kind: "scanFavorites",
      delayKind: "syncFavorites",
      domain: persist,
      shape: "works",
      totalFallback: true,
      sendResponse,
      preflight: async () => {
        if (secUid === "self" || !secUid) {
          const { secUid: stored } = await chrome.storage.local.get("secUid");
          secUid = stored && stored !== "self"
            ? stored
            : (await independentClient.resolveSelfSecUid({ gateInterval: favoriteGap(), gatePriority: 1 })) || "";
          if (!secUid) throw new Error("NO_SEC_UID");
        }
        await credentials.ensureABogus();
        try {
          const ctl = await independentClient.request(
            CONFIG.API.COLLECTION,
            await credentials.buildBaseParams({}),
            {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: "count=1&cursor=0",
              referrer: tabUrl("collections"),
              gatePriority: 1,
              gateInterval: favoriteGap(),
              returnHeaders: true,
            },
          );
          learnedWebid = ctl?.headers?.["cookie_ttwidinfo_webid"] || "";
          if (learnedWebid) await credentials.syncWebIdCookie(learnedWebid);
        } catch (e) {
          // 预热只是学 webid：失败时沿用 jar 现有值，让真正的列表请求给出结论
          console.warn("[DY] favorite scan webid probe failed:", e.message);
        }
      },
      buildRequest: async (cursor) => {
        const params = await credentials.buildBaseParams({
          sec_user_id: secUid,
          count: String(CONFIG.PAGE.FAVORITE),
          max_cursor: String(cursor || 0),
        });
        if (learnedWebid) params.webid = learnedWebid;
        return {
          api: CONFIG.API.FAVORITE,
          params,
          init: { gateInterval: favoriteGap(), referrer: tabUrl("favorites") },
        };
      },
      parsePage: (data, cursor) => {
        if (!(data.status_code === 0 && Array.isArray(data.aweme_list))) return null;
        const items = data.aweme_list.map(formatters.formatWork).filter((w) => w && w.awemeId);
        return {
          items,
          hasMore: items.length > 0 && utils.hasMoreFlag(data),
          cursor: data.max_cursor || data.cursor || Number(cursor) + CONFIG.PAGE.FAVORITE,
          total: Number(data.total) || 0,
        };
      },
    });
  }

  // 收藏扫描（独立）：分块确认写 + 终态结论（与 Tab 模式 #paginate 同一 createScanWriter
  // 落库器），循环壳/收尾见 runIndependentScan。参考项目 TikTokDownloader 同端点形态：
  // 环境参数走 query，count/cursor 走 urlencoded body——空 body 的 POST 会被服务端 Argus
  // 以 Signature Not Found 拒绝；身份由 Cookie 决定，query/body 均不带 sec_user_id。
  fetchCollection(persist, sendResponse, taskId) {
    return runIndependentScan({
      taskId,
      kind: "scanCollections",
      delayKind: "syncCollection",
      domain: persist,
      shape: "works",
      sendResponse,
      buildRequest: async (cursor) => ({
        api: CONFIG.API.COLLECTION,
        params: await credentials.buildBaseParams({}),
        init: {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ count: String(CONFIG.PAGE.COLLECTION), cursor: String(cursor) }).toString(),
          referrer: tabUrl("collections"),
        },
      }),
      parsePage: (data, cursor) => {
        if (!(data.status_code === 0 && Array.isArray(data.aweme_list))) return null;
        const items = data.aweme_list.map(formatters.formatWork).filter((w) => w && w.awemeId);
        // 空页自然收尾同样构成完整结论（丢失检测仅完整扫描执行）
        return {
          items,
          hasMore: items.length > 0 && utils.hasMoreFlag(data),
          cursor: data.cursor || data.max_cursor || cursor + CONFIG.PAGE.COLLECTION,
          total: Number(data.total) || 0,
        };
      },
    });
  }

  // 作者作品批量入库（独立模式）：aweme/post 取页器 + runAuthorWorksImport 共用循环壳。
  // 语义与 Tab 模式 importUserWorks 一致：无丢失检测、每页即落库、分页结果不预置 groupId
  //（已在作品域的保留原分组、新条目落「未分组」）；单页请求失败记入 lastError 续行收尾，
  // 首页即失败才整体报错
  async importUserWorks(secUid, sendResponse, taskId) {
    if (!secUid) return sendResponse({ ok: false, error: "BAD_PARAMS" });
    try {
      await credentials.ensureABogus();
    } catch (e) {
      return sendResponse({ ok: false, error: e.message });
    }
    return runAuthorWorksImport(
      secUid,
      async (cursor, signal, stopReason) => {
        const data = await independentClient.request(
          CONFIG.API.POST,
          await credentials.buildBaseParams({
            sec_user_id: secUid,
            max_cursor: String(cursor || 0),
            count: String(CONFIG.PAGE.POST),
          }),
          { gatePriority: 1, stopReason, signal },
        );
        const works = (data.aweme_list || []).map(formatters.formatWork).filter(Boolean);
        return {
          works,
          hasMore: utils.hasMoreFlag(data),
          maxCursor: data.max_cursor,
          total: data.total || 0,
        };
      },
      sendResponse,
      taskId,
      "independent",
    );
  }

  // 作品型三域详情校准（独立）：domain 决定落库表与任务 kind；端点/Cookie 预检三域相同
  async syncWorks(domain, awemeIds, sendResponse, taskId = null) {
    const persist = domain || CONFIG.STORAGE_KEYS.WORKS;
    const delayKind = workCalibrateKind(persist);
    return runSyncWorks({
      mode: "independent",
      domain: persist,
      awemeIds,
      sendResponse,
      taskId,
      preflight: async () => {
        await credentials.ensureABogus();
        // Cookie 缺失时独立模式每条详情都会失败；预检直接收口，避免白白消耗额度
        if (!(await credentials.getSavedCookie())) throw new Error("NO_COOKIE");
      },
      // 详情响应缺 aweme_detail 计一条失败；RETRY_MAX 内隔一次随机延迟重试
      fetchOne: async (awemeId, signal, stopReason) => {
        const params = await credentials.buildBaseParams({
          aweme_id: awemeId,
          request_source: "600",
          origin_type: "video_page",
        });
        let w = null;
        for (let attempt = 0; attempt < CONFIG.SYNC.RETRY_MAX; attempt++) {
          const data = await independentClient.request(CONFIG.API.DETAIL, params, {
            gatePriority: 1,
            gateInterval: runtimeConfig.randomDelay(delayKind),
            stopReason,
            signal,
          });
          w = data.aweme_detail ? formatters.formatWork(data.aweme_detail) : null;
          if (w) break;
          if (attempt === 0) {
            const stopped = await utils.sleepWithKeepalive(runtimeConfig.randomDelay(delayKind), {
              shouldStop: stopReason,
            });
            if (stopped) throw new Error(stopped);
          }
        }
        return { work: w };
      },
    });
  }

  async fetchWorksPage(secUid, cursor, sendResponse, gateOpts = null) {
    try {
      await credentials.ensureABogus();
      const data = await independentClient.request(
        CONFIG.API.POST,
        await credentials.buildBaseParams({
          sec_user_id: secUid,
          max_cursor: String(cursor || 0),
          count: String(CONFIG.PAGE.POST),
        }),
        gateOpts || undefined,
      );
      const works = (data.aweme_list || []).map(formatters.formatWork).filter(Boolean);
      sendResponse({
        ok: true,
        works,
        hasMore: utils.hasMoreFlag(data),
        maxCursor: data.max_cursor || "",
      });
    } catch (e) {
      sendResponse({ ok: false, error: e.message });
    }
  }

  // 收藏端点鉴权：savedCookie 门禁 + ticket-guard 公钥（凭据走 credentials 内存镜像）
  async #collectionAuth() {
    const savedCookie = await credentials.getSavedCookie();
    if (!savedCookie) return { ok: false, error: "NO_COOKIE" };
    const bf = await credentials.getFeatures();
    let key = (bf && bf.securityKey) || "";
    if (!key) {
      // browserFeatures 的纯算对象不一定带 securityKey；用 favoriteGuard 落库的
      // client_cert/cert_key 兜底，缺失时允许触发一次页面捕获补缺。
      key = await favoriteGuard.getSecurityKey({ allowCapture: true });
    }
    return { ok: true, key: String(key || "").replace(/^pub\./, "") };
  }

  // 点赞端点鉴权：savedCookie + a_bogus 预热 + tg 签名材料（缺失时尝试从页面自动复采）。
  // 与收藏不同，点赞还需要 dtrait/csrf 与每请求现签的 client-data，鉴权失败的错误
  // 带 hint，交给设置页「凭据缓存」刷新引导。
  async #favoriteAuth() {
    const savedCookie = await credentials.getSavedCookie();
    if (!savedCookie) return { ok: false, error: "NO_COOKIE" };
    await credentials.ensureABogus();
    try {
      await favoriteGuard.getMaterials();
    } catch (e) {
      return { ok: false, error: e.message, hint: e.hint };
    }
    return { ok: true };
  }

  // 点赞端点 POST 单一实现：active=false 取消（type=0）、true 点赞（type=1）。
  // 每次请求用 favoriteGuard 按 path + 当前秒现签 client-data；403 时强制复采
  // dtrait/签名材料后重试一次（digg 幂等，取消/点赞可安全重放）。
  async #postFavoriteAction(awemeId, active, { signal = null, stopReason = null, gatePriority = 2, gateInterval = 0 } = {}) {
    const stop = () => (typeof stopReason === "function" ? stopReason() : "");
    if (signal?.aborted) throw new Error(stop() || "CANCELLED");
    const ep = CONFIG.CANCEL.favorites;
    const params = await credentials.buildBaseParams({});
    const send = async () => {
      const guardHeaders = await favoriteGuard.headersFor(ep.api);
      const data = await independentClient.request(ep.api, params, {
        method: "POST",
        headers: { ...guardHeaders, "Content-Type": ep.type },
        body: ep.body(awemeId, active === true),
        referrer: ep.referrer,
        gatePriority,
        gateInterval,
        stopReason,
        signal,
      });
      // digg 成功必须是 status_code=0；HTTP 200 + 业务错误码（2053 视频不存在、
      // 风控码等）不能当成成功去改本地域，否则会出现「本地已取消、远端没动」
      if (!data) {
        const err = new Error("EMPTY_RESPONSE");
        err.hint = "点赞接口返回空响应，请稍后重试";
        throw err;
      }
      const code = data.status_code;
      if (code !== undefined && Number(code) !== 0) {
        const err = new Error("API_" + code);
        err.statusCode = Number(code);
        err.hint = `点赞接口返回业务错误码 ${code}，请稍后重试或在设置 → 独立模式 → 凭据缓存点击「刷新全部」`;
        throw err;
      }
      return data;
    };
    try {
      return await send();
    } catch (e) {
      if (/^HTTP 403\b/.test(String(e.message || ""))) {
        try {
          await favoriteGuard.capture();
        } catch {}
        try {
          return await send();
        } catch (retryErr) {
          if (/^HTTP 403\b/.test(String(retryErr.message || ""))) {
            retryErr.hint = "签名缓存可能已失效，请打开抖音页面后在设置 → 独立模式 → 凭据缓存点击「刷新全部」";
          }
          throw retryErr;
        }
      }
      throw e;
    }
  }

  // 收藏端点 POST 单一实现：active=false 取消、true 收藏；单作品切换与批量取消共用
  async #postCollectionAction(awemeId, active, key, signal = null) {
    if (signal?.aborted) return { ok: false, error: "CANCELLED" };
    try {
      const ep = CONFIG.CANCEL.collection;
      const resp = await fetch(ep.url, {
        method: "POST",
        credentials: "include",
        referrer: ep.referrer,
        referrerPolicy: "unsafe-url",
        headers: {
          "content-type": ep.type,
          ...(key ? { "bd-ticket-guard-ree-public-key": key } : {}),
        },
        body: ep.body(awemeId, active === true),
        signal: signal || undefined,
      });
      return resp.ok ? { ok: true } : { ok: false, error: "HTTP_" + resp.status };
    } catch (e) {
      // 任务中断（任务取消/暂停以 Error(reason) abort）与网络错误分开，交给循环壳判定
      if (signal?.aborted) {
        const r = signal.reason;
        const msg = typeof r === "string" ? r : r && r.message;
        return { ok: false, error: msg === "PAUSED" ? "PAUSED" : "CANCELLED" };
      }
      return { ok: false, error: e.message || "NETWORK_ERROR" };
    }
  }

  // 侧边栏卡片单作品收藏/取消收藏（独立模式）：与批量取消同一 collect 端点，
  // action 由 active 决定；本地域落库/删除由路由层收口
  async setReaction(awemeId, active) {
    if (!awemeId) return { ok: false, error: "EMPTY" };
    const auth = await this.#collectionAuth();
    if (!auth.ok) return auth;
    return this.#postCollectionAction(awemeId, active, auth.key);
  }

  // 侧边栏卡片单作品点赞/取消点赞（独立模式）：tg 签名材料 + dtrait 直连 digg，
  // 本地域落库/删除由路由层收口
  async setFavorite(awemeId, active) {
    if (!awemeId) return { ok: false, error: "EMPTY" };
    try {
      const auth = await this.#favoriteAuth();
      if (!auth.ok) return auth;
      // 单条交互用默认高优先级；仍带 3–6s 最小间隔——页面刚发过请求时不会叠加等待，
      // 连续快速点 ♥ 时由闸门兜住防封底线（用户 2026-12-09 定案）。
      await this.#postFavoriteAction(awemeId, active === true, { gateInterval: favoriteGap() });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message, hint: e.hint };
    }
  }

  // 批量「取消并移除」（独立）：任务坞统一生命周期，终态走 TASK_DONE；循环壳/分块确认删
  // 见 runCancelTask（与 Tab 模式共用）。鉴权在启动前完成（失败直接 ack 错误，不登记任务）
  async cancel(awemeIds, persistDomain, sendResponse, taskId) {
    if (!Array.isArray(awemeIds) || awemeIds.length === 0) return sendResponse({ ok: false, error: "EMPTY" });
    let auth;
    try {
      auth = await this.#collectionAuth();
    } catch (e) {
      return sendResponse({ ok: false, error: e.message });
    }
    if (!auth.ok) return sendResponse(auth);
    return runCancelTask({
      mode: "independent",
      awemeIds,
      kind: "cancelCollections",
      domain: persistDomain,
      sendResponse,
      taskId,
      cancelOne: async (awemeId, signal, stopReason) => {
        // 暂停/取消在发起前命中：不发出本条（由壳回退索引/退出）
        const stop = stopReason();
        if (stop) return { ok: false, error: stop };
        const result = await this.#postCollectionAction(awemeId, false, auth.key, signal);
        // 发起后、fetch 前被中断的竞态：按当前任务状态补正原因，避免 PAUSED 被当成 CANCELLED 吞掉
        if (!result.ok && signal?.aborted) return { ok: false, error: stopReason() || result.error };
        return result;
      },
    });
  }

  // 批量「取消点赞并移除」（独立）：与收藏取消同一 runCancelTask 壳；鉴权在启动前
  // 完成（missing materials 直接 ack 错误 + hint，不登记任务）
  async cancelFavorites(awemeIds, persistDomain, sendResponse, taskId) {
    if (!Array.isArray(awemeIds) || awemeIds.length === 0) {
      return sendResponse({ ok: false, error: "EMPTY" });
    }
    let auth;
    try {
      auth = await this.#favoriteAuth();
    } catch (e) {
      return sendResponse({ ok: false, error: e.message, hint: e.hint });
    }
    if (!auth.ok) return sendResponse(auth);
    return runCancelTask({
      mode: "independent",
      awemeIds,
      kind: "cancelFavorites",
      domain: persistDomain,
      sendResponse,
      taskId,
      cancelOne: async (awemeId, signal, stopReason) => {
        const stop = stopReason();
        if (stop) return { ok: false, error: stop };
        try {
          await this.#postFavoriteAction(awemeId, false, {
            signal,
            stopReason,
            gatePriority: 1,
            gateInterval: favoriteGap(),
          });
          return { ok: true };
        } catch (e) {
          if (signal?.aborted) return { ok: false, error: stopReason() || "CANCELLED" };
          return { ok: false, error: e.message };
        }
      },
    });
  }
}
const independentTasks = new IndependentTasks();

// ---------- 独立模式扫描族共用循环壳（fetchFollowing / fetchCollection） ----------
// 任务坞统一生命周期与 Tab 模式 #paginate 同构：start（全局单飞）→ 立即 ack → 键集快照 →
// ensureABogus → preflight → while { checkpoint(onSuspend 冲刷) → request → parse →
// writer.add → report → 延迟 } → finishScanTask。差异收敛在三个注入点：
// - preflight(): secUid "self" 解析等前置（可抛；异常经 errorMap 归一后走失败收尾）
// - buildRequest(pageVar): 返回 { api, params, init? }，init 并入请求选项
//   （gatePriority/stopReason/signal 由壳固定，init 不可覆盖）
// - parsePage(data, pageVar, writer): 返回 { items(已格式化且主键齐), hasMore, cursor, total }
//   | null（null = 坏响应记 FETCH_FAILED）；空页/去重完尽/total 早停一律折算成 hasMore:false
//   ——与旧实现「break 即完整结论（不出丢失结论）」同口径
// 与 scan-tasks.js #paginate 同构：取消/暂停/批次休息/限流语义改动必须两处同步。
// 合并为 runPagedScan 需专项回归（暂停/取消/限流/批次休息），当前保留双实现。
async function runIndependentScan({ taskId, kind, delayKind, domain, shape, totalFallback = false, sendResponse, preflight = null, buildRequest, parsePage, errorMap = null }) {
  const task = await startScanTask({ taskId, kind, mode: "independent", domain, sendResponse });
  if (!task) return sendResponse({ ok: false, error: "QUEUE_FULL" });
  const requestId = task.taskId;
  const isCancelled = () => taskRegistry.isCancelled(requestId);
  const writer = createScanWriter(domain);
  let hasMore = true, pageVar = 0, total = 0, lastError = "";
  const report = makeScanReporter(requestId, task, kind, domain, writer);
  // 批次休息按页计 1 次请求；限流守卫按任务实例累计，退避期间立即上报 rateLimited
  const stopReason = () => taskRegistry.stopReason(requestId);
  const batcher = utils.createRequestBatcher(kind);
  const rateGuard = utils.createRateLimitGuard({
    shouldStop: stopReason,
    onRateLimited: () => report(total, hasMore, { rateLimited: true }),
  });
  try {
    // 键集快照在 try 内取（IDB 异常走 catch 收尾，防 RUNNING 泄漏卡死 isBusy 门禁）；
    // 排队期已被取消的任务跳过全表快照、签名准备与预检请求，直接走取消收尾
    if (!isCancelled()) {
      await writer.snapshot();
      await credentials.ensureABogus();
      if (preflight) await preflight();
    }
    while (hasMore && !isCancelled()) {
      // 队列接入点 2：暂停请求在此让出（挂起前冲刷当前块）
      await taskRegistry.checkpoint(requestId, { onSuspend: () => writer.flush() });
      if (isCancelled()) break;
      const { api, params, init = {} } = await buildRequest(pageVar);
      const req = taskRegistry.beginRequest(requestId);
      let data;
      try {
        data = await rateGuard.run(() =>
          independentClient.request(api, params, {
            ...init,
            gatePriority: 1,
            stopReason,
            signal: req.signal,
          }),
        );
      } catch (e) {
        const msg = String(e?.message || e);
        if (msg === "PAUSED") continue; // 本页未完成：恢复后从同一游标重发
        throw e;
      } finally {
        req.release();
      }
      if (isCancelled()) break;
      batcher.add(1);
      const page = parsePage(data, pageVar, writer);
      if (!page) {
        // 坏响应与 Tab 模式同口径：记错误并以 failed 收尾，禁止静默 break 后带着
        // 部分数据走完整扫描的结论写（部分拉取误算 lostUids 已定案废除）
        lastError = "FETCH_FAILED";
        break;
      }
      for (const item of page.items) await writer.add(item);
      hasMore = page.hasMore;
      pageVar = page.cursor;
      total = page.total;
      report(total, hasMore);
      if (hasMore && !isCancelled()) {
        const rested = await batcher.rest({
          shouldStop: stopReason,
          hasMore,
        });
        if (!rested) {
          const stopped = await utils.sleepWithKeepalive(runtimeConfig.randomDelay(delayKind), {
            shouldStop: stopReason,
          });
          if (stopped) continue;
        }
      }
    }
    return finishScanTask({ requestId, task, kind, domain, writer, lastError, total, totalFallback, shape });
  } catch (e) {
    // 异常路径同样冲刷已抓部分（真实数据无假结论），残差与取消同口径
    return finishScanTask({
      requestId, task, kind, domain, writer,
      lastError: errorMap ? errorMap(e) : e.message, total, totalFallback, shape,
    });
  }
}

export { independentTasks };
