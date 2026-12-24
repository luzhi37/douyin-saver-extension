// background/identity/credentials.js — 客户端凭据/签名/特性/Cookie/缓存时间戳

import { CONFIG, utils } from "../core.js";
import { tabBridge } from "./tab-bridge.js";
import { ABogus, Crypto } from "./crypto.js";
import { computeLocalBrowserFeatures } from "./browser-features.js";

// jar 内存镜像跟踪的三个身份 cookie 名：任一在 douyin.com 域变更即失效镜像
//（cookies.onChanged 精确失效，保持这三键原「逐请求实时 jar 读」的换号/轮换时效——
// uifid/odin_tt 是签名输入，必须与服务端校验用的会话参数一致）
const JAR_IDENTITY_COOKIE_NAMES = new Set(["webid", "UIFID", "odin_tt"]);

// msToken 可信来源：浏览器 Cookie（cookie）、mssdk 兑换（mssdk）、页面请求捕获（page）。
// 旧版本可能写入随机兜底值但没有 source，一律视为不可信并清除。
const MS_TOKEN_TRUSTED_SOURCES = new Set(["cookie", "mssdk", "page"]);
// 无 token 的负缓存 TTL：一次失败不再锁死整个 SW 生命周期（页面加载会重试，
// 但 SW 可能长期存活；60s 后允许同生命周期内再走一次真实来源）。
const MS_TOKEN_MISS_TTL = 60000;
const MS_TOKEN_MIN_LENGTH = 16;

// ---------- Credentials ----------
// 客户端凭据、特性、Cookie 与缓存时间戳的读写与刷新；持有 ABogus 实例与时钟偏移。
// 独立请求链的凭据读取走 SW 内存镜像（每请求 7-9 次串行 chrome.* IPC 是独立模式慢于
// Tab 模式的根因）：storage 四快照键（browserFeatures/savedCookie/savedMsToken/
// savedWebId）与 jar 三身份 cookie 各持一份缓存。新鲜度契约与「逐请求重读」完全一致
// ——storage 值本来就是快照，新鲜度由写入时机决定、与读取时机无关：
// 1. 写穿：本类内所有写入点在 storage set/remove 的同时更新/失效镜像（覆盖
//    refreshCookie→refreshMsToken 这类「写后立即读」的同 tick 序列）；
// 2. 兜底：storage.onChanged 失效四键镜像（防未来绕开本类的直写）；
// 3. jar 精确失效：cookies.onChanged 只盯 JAR_IDENTITY_COOKIE_NAMES 三名。
// 镜像随 SW 回收清零，重启后首请求重建（等同原有单请求成本），无跨重启陈旧。
class Credentials {
  #abOgus = null;
  #abOgusFor = null; // #abOgus 构建所用的 features 对象引用（代数判据：镜像换了对象即重建）
  // —— 本地校时（2026-11-29 定案，取代原「HEAD douyin.com 取 Date」的联网校时）——
  // 前提：扩展与抖音页面同机同钟，页面能签过即说明本机时钟在服务端容忍窗口内；
  // 校时不需要额外网络请求：任何 API 响应都带 Date（秒级），拿到即回填偏移。
  // 语义：0 = 完全信本机时钟（页面同款）；非 0 = 从真实响应 Date 学到的偏移。
  // 持久化到 chrome.storage.session：SW 回收后首请求沿用上次偏移（免一次被拒重试），
  // 浏览器重启即清空，与「无跨重启陈旧」原口径一致；落盘按 60s 节流。
  #clockSkew = 0;
  #clockSkewAt = 0; // 学到偏移时的本机时刻（时钟回拨检测 + 落盘新鲜度）
  #clockSkewLoaded = false; // session 快照是否已懒加载（失败也不重试，内存学习仍生效）
  #clockSkewLoading = null; // 懒加载单飞：冷启动并发请求共用同一次 session 读
  #clockSkewPersistAt = 0; // 上次落盘时刻（节流）
  // webid 刷新单飞：并发任务同时命中 403 时只发一次刷新，全部复用同一结果
  #webIdRefresh = null;
  // —— SW 内存镜像（undefined=未加载，加载后为 string/object，"" 表示「已加载且无值」）——
  #bfCache; // browserFeatures（对象或 null=storage 无值）
  #cookieCache; // savedCookie 字符串（请求本体 Cookie 由 credentials:"include" 实时附带，不经此值）
  #msTokenCache; // savedMsToken 字符串
  #msTokenCacheAt = 0; // 上次 msToken 解析时刻（负缓存 TTL 用）
  #savedWebIdCache; // savedWebId 字符串
  #jarCache; // jar 三键 { webid, uifid, odin_tt }（""=jar 无此 cookie）

  constructor() {
    // 失效监听与实例同生命周期（SW 全局单例，无需解绑）。写穿之外多一层事件兜底，
    // 两者对同一写各失效一次是幂等的（下次读回 storage 同值）
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if ("browserFeatures" in changes) this.#bfCache = undefined;
      if ("savedCookie" in changes) this.#cookieCache = undefined;
      if ("savedMsToken" in changes || "savedMsTokenSource" in changes) {
        // 只失效值，不清 #msTokenCacheAt：负缓存写入 storage 时也会触发本监听，
        // 清时间戳会让「无 token」的 60s TTL 失效、每次读都重试兑换。
        this.#msTokenCache = undefined;
      }
      if ("savedWebId" in changes) this.#savedWebIdCache = undefined;
    });
    chrome.cookies.onChanged.addListener((changeInfo) => {
      const c = changeInfo && changeInfo.cookie;
      if (!c || !JAR_IDENTITY_COOKIE_NAMES.has(c.name)) return;
      if (!String(c.domain || "").includes("douyin.com")) return;
      this.#jarCache = undefined;
    });
  }

  async ensureABogus() {
    // 幂等：镜像对象引用未换不重建（原逐调用重建是 profile 链路每请求的纯浪费）。
    // browserFeatures 变更的两个入口（captureBrowserFeatures/refreshBrowserFeatures）
    // 各自写穿镜像并重建，onChanged 兜底失效后下次调用经引用比对自动重建
    if (this.#abOgus && this.#abOgusFor === this.#bfCache) return;
    const f = (await this.getFeatures()) || {};
    this.#abOgus = new ABogus(f.userAgent || navigator.userAgent, f.platform || navigator.platform, f);
    this.#abOgusFor = this.#bfCache;
  }

  // browserFeatures 内存镜像读取（ensureABogus/buildBaseParams 与独立模式收藏鉴权共用；
  // GET_BROWSER_FEATURES 消息处理器复用）。捕获值优先，缺失字段用 SW 本地纯算补齐；
  // 纯算不做持久化覆盖，只在内存/安装入口合并。
  async getFeatures() {
    if (this.#bfCache === undefined) {
      const { browserFeatures } = await chrome.storage.local.get("browserFeatures");
      this.#bfCache = await this.#mergeFeatures(browserFeatures);
    }
    return this.#bfCache;
  }

  async #mergeFeatures(features) {
    let pure = null;
    try {
      pure = await computeLocalBrowserFeatures();
    } catch (e) {
      console.warn("[DY] local browserFeatures failed:", e?.message);
    }
    return { ...(pure || {}), ...(features || {}) };
  }

  // savedCookie 快照内存镜像读取（独立请求 NO_COOKIE 门禁 / msToken 兜底提取 /
  // uifid、odin_tt 回退共用）
  async getSavedCookie() {
    if (this.#cookieCache === undefined) {
      const { savedCookie } = await chrome.storage.local.get("savedCookie");
      this.#cookieCache = savedCookie || "";
    }
    return this.#cookieCache;
  }

  // 本地校时读取（零网络请求）：默认 0，有历史学习值时返回该偏移。
  // 首次调用懒加载一次 session 快照（1 次 IPC，远小于原联网校时的往返）；单飞避免
  // 冷启动并发请求各读一次、也避免后到者误用 0 签名。
  async getClockSkew() {
    if (!this.#clockSkewLoaded) {
      if (!this.#clockSkewLoading) {
        this.#clockSkewLoading = this.#loadClockSkew().finally(() => {
          this.#clockSkewLoading = null;
        });
      }
      await this.#clockSkewLoading;
    }
    return this.#clockSkew;
  }

  async #loadClockSkew() {
    try {
      const { clockSkew } = await chrome.storage.session.get("clockSkew");
      // 本机钟被往回拨过（Date.now 早于记录时刻）时旧偏移不可信，丢弃，等下一次响应重学
      if (
        this.#clockSkewAt === 0 &&
        clockSkew &&
        Number.isFinite(clockSkew.skew) &&
        Number.isFinite(clockSkew.at) &&
        Date.now() - clockSkew.at >= 0
      ) {
        this.#clockSkew = clockSkew.skew;
        this.#clockSkewAt = clockSkew.at;
      }
    } catch (_e) {
      // storage.session 不可用（理论上不会）时按 0 走，内存学习仍生效
    } finally {
      this.#clockSkewLoaded = true;
    }
  }

  // 从真实响应回填钟差（本地校时核心）：Date 只到秒，用往返中点估计本机时刻再作差。
  // 只喂本项目 API 响应：query 每次唯一（含 a_bogus/timestamp），不会命中 HTTP 缓存，
  // Date 必定是新鲜的服务端时间；解析失败/缺头静默忽略。
  // 节流策略：1s 内的抖动不算新偏移（Date 量化 + RTT 误差本就在这个量级），
  // 避免每个响应都把偏移刷成噪声值；material 变化（≥1s）才更新并（每 60s）落盘。
  noteServerDate(dateHeader, sentAt = 0, receivedAt = 0) {
    if (!dateHeader) return;
    const serverTime = Date.parse(dateHeader);
    if (!Number.isFinite(serverTime)) return;
    const localNow = receivedAt || Date.now();
    const localTime = sentAt > 0 ? (sentAt + localNow) / 2 : localNow;
    const skew = Math.round(serverTime - localTime);
    if (this.#clockSkewAt > 0 && Math.abs(skew - this.#clockSkew) < 1000) return;
    this.#clockSkew = skew;
    this.#clockSkewAt = localNow;
    this.#clockSkewLoaded = true;
    if (localNow - this.#clockSkewPersistAt >= 60000) {
      this.#clockSkewPersistAt = localNow;
      try {
        chrome.storage.session.set({ clockSkew: { skew, at: localNow } }).catch(() => {});
      } catch (_e) {}
    }
  }

  // 仅供 IndependentClient.request 调用：对完整查询串（含 msToken/uifid/odin_tt，不含 a_bogus）签名。
  sign(qs, method, skew) {
    return this.#abOgus.getValue(qs, method, skew);
  }

  get userAgent() {
    return this.#abOgus ? this.#abOgus.userAgent : navigator.userAgent;
  }

  async fetchMsToken() {
    // 页面 SDK 与 mssdk 都把 msToken 签发在 bytedance.com 域；优先读该 jar。
    // 打开过抖音页面后通常已有现成 token，不必每次冷启动都 POST 兑换（也避开
    // 「mssdk 签发成功但读回无权限」的窗口）。manifest 必须包含
    // *://*.bytedance.com/*，否则 chrome.cookies 会按 Cookie 自身域过滤掉。
    try {
      const bytedanceCookies = await chrome.cookies.getAll({ domain: "bytedance.com", name: "msToken" });
      const token = bytedanceCookies.find((c) => c.value)?.value;
      if (token) return token;
    } catch (e) {
      console.warn("[DY] read bytedance msToken failed:", e?.message);
    }

    try {
      const browserCookies = await chrome.cookies.getAll({ domain: "douyin.com", name: "msToken" });
      const token = browserCookies.find((c) => c.value)?.value;
      if (token) return token;
    } catch {}

    try {
      const msToken = utils.extractMsTokenFromCookie(await this.getSavedCookie());
      if (msToken) return msToken;
    } catch {}

    return "";
  }

  // 通过 mssdk 静态载荷兑换真 msToken（参考 TikTokDownloader src/encrypt/msToken.py）。
  // 抖音页面 SDK 现走同一机制：签发的 cookie 落在 bytedance.com 域，douyin.com jar 里
  // 本来就没有 msToken；而随机兜底 token 服务端不认，严格端点（listcollection POST）会 403。
  // SW 的 fetch 读不到 Set-Cookie：先删 jar 旧值，POST 后从 bytedance.com jar 读回新签发的值。
  async mintMsToken() {
    try {
      const stale = await chrome.cookies.getAll({ domain: "bytedance.com", name: "msToken" });
      if (stale.length > 0) {
        await chrome.cookies.remove({ url: "https://mssdk.bytedance.com/", name: "msToken" });
      }
      const resp = await fetch(CONFIG.MSSDK.API, {
        method: "POST",
        credentials: "include",
        // Referer 不能放 headers（forbidden header，静默忽略）：用 referrer 选项 + rule 7
        // DNR set 双保险。Origin 由 rule 7 改写为 douyin 同款。
        referrer: "https://www.douyin.com/",
        referrerPolicy: "unsafe-url",
        headers: {
          Accept: "*/*",
          "Content-Type": "text/plain;charset=UTF-8",
        },
        body: JSON.stringify({
          magic: 538969122,
          version: 1,
          dataType: 8,
          strData: CONFIG.MSSDK.STR_DATA,
          tspFromClient: Date.now(),
          ulr: 0,
        }),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => "");
        console.warn("[DY] mint msToken: HTTP", resp.status, text.trim().slice(0, 120));
        return "";
      }
      const fresh = await chrome.cookies.getAll({ domain: "bytedance.com", name: "msToken" });
      const freshToken = fresh.find((c) => c.value)?.value || "";
      if (!freshToken) {
        // getAll 对无权限的域是「返回空」而不是抛错，必须显式提示，否则表现为
        // 「兑换成功但没有 token」。新增权限后需在扩展管理页重新加载并接受。
        console.warn(
          "[DY] mint msToken: mssdk 已响应但未读到 bytedance.com Cookie；" +
            "请确认 manifest host_permissions 含 *://*.bytedance.com/* 且已接受新增权限",
        );
      }
      return freshToken;
    } catch (e) {
      console.warn("[DY] mint msToken failed:", e?.message);
      return "";
    }
  }

  async getMsToken() {
    // 负缓存 TTL：同一次失败不能让 SW 在存活期间永远返回空；过期后重新走真实来源。
    if (this.#msTokenCache === "" && Date.now() - this.#msTokenCacheAt < MS_TOKEN_MISS_TTL) {
      return "";
    }
    if (this.#msTokenCache === "") this.#msTokenCache = undefined;

    if (this.#msTokenCache === undefined) {
      const { savedMsToken, savedMsTokenSource } = await chrome.storage.local.get([
        "savedMsToken",
        "savedMsTokenSource",
      ]);
      // 只接受真实来源：浏览器 Cookie（cookie）、mssdk 兑换（mssdk）或页面请求捕获（page）。
      // 旧版本可能把随机兜底值写进 savedMsToken；没有可信 source 的一律视为不可信并清除。
      const trusted = MS_TOKEN_TRUSTED_SOURCES.has(savedMsTokenSource);
      if (savedMsToken && trusted) {
        this.#msTokenCache = savedMsToken;
        this.#msTokenCacheAt = Date.now();
      } else {
        if (savedMsToken) {
          await chrome.storage.local.remove(["savedMsToken", "savedMsTokenTime", "savedMsTokenSource"]);
        }
        let msToken = await this.fetchMsToken();
        let source = msToken ? "cookie" : "";
        if (!msToken) {
          msToken = await this.mintMsToken();
          source = msToken ? "mssdk" : "";
          console.info("[DY] msToken: mssdk 兑换" + (msToken ? "成功" : "失败"));
        }
        if (!msToken) {
          // 严格端点不认随机值；这里不再生成假 token，直接省略 msToken。
          console.warn("[DY] msToken: 无可用真 token，省略 msToken（不回退随机值）");
          this.#msTokenCache = "";
          this.#msTokenCacheAt = Date.now();
          return "";
        }
        await chrome.storage.local.set({
          savedMsToken: msToken,
          savedMsTokenTime: Date.now(),
          savedMsTokenSource: source,
        });
        this.#msTokenCache = msToken;
        this.#msTokenCacheAt = Date.now();
      }
    }
    return this.#msTokenCache;
  }

  // 页面侧捕获到的 msToken（Tab 模式请求 query）：content.js 收到
  // DY_CAPTURE_MSTOKEN_PUSH 后转发 PUSH_MSTOKEN。页面请求里的 token 正在被当前
  // 会话使用，可直接作为可信来源 "page" 落库；它不依赖 bytedance.com Cookie
  // 读取权限，是 Cookie/mssdk 两条来源之外的兜底。
  async pushMsToken(token) {
    const value = String(token || "").trim();
    if (value.length < MS_TOKEN_MIN_LENGTH || value.length > 8192) return false;
    try {
      const now = Date.now();
      await chrome.storage.local.set({
        savedMsToken: value,
        savedMsTokenTime: now,
        savedMsTokenSource: "page",
      });
      this.#msTokenCache = value;
      this.#msTokenCacheAt = now;
      return true;
    } catch (e) {
      console.warn("[DY] push msToken failed:", e?.message);
      return false;
    }
  }

  async fetchWebIdFromApi() {
    try {
      const ua = this.userAgent;
      const resp = await fetch(CONFIG.WEBID_API + "?" + CONFIG.WEBID_QUERY, {
        method: "POST",
        // Referer / User-Agent 属 forbidden header，fetch 设置会被浏览器静默丢弃；
        // 需要的值随 body 上报（见下），不要在这里重复设置
        headers: {
          Accept: "*/*",
          "Content-Type": "text/plain;charset=UTF-8",
        },
        body: JSON.stringify({
          app_id: 6383,
          url: "https://www.douyin.com/",
          user_agent: ua,
          referer: "https://www.douyin.com/",
          user_unique_id: "",
        }),
      });
      if (!resp.ok) return "";
      const data = await resp.json();
      return String(data.web_id || "");
    } catch {
      return "";
    }
  }

  async syncWebIdCookie(webid) {
    if (!webid) return;
    try {
      await chrome.cookies.set({
        url: "https://www.douyin.com/",
        name: "webid",
        value: webid,
        domain: "douyin.com",
        path: "/",
        secure: true,
        sameSite: "no_restriction",
        expirationDate: Math.floor(Date.now() / 1000) + 365 * 86400,
      });
    } catch (e) {
      console.warn("[DY] sync webid cookie failed:", e.message);
    }
  }

  // jar 三身份 cookie 的内存镜像：一次全域枚举同时取 webid/UIFID/odin_tt（替代原
  // 每请求两次 cookies.getAll）。webid 取首个（原 getWebId 的 getAll[0] 口径），
  // UIFID/odin_tt 末次覆盖（原 cmap 逐个赋值口径）；cookies.onChanged 三键精确失效
  // 保持换号/轮换时效，读取失败不缓存、下次请求重试实时读（与原 try/catch 降级一致）
  async #loadJarIdentity() {
    if (this.#jarCache !== undefined) return this.#jarCache;
    try {
      const cookies = await chrome.cookies.getAll({ domain: "douyin.com" });
      const jar = { webid: "", uifid: "", odin_tt: "" };
      for (const c of cookies) {
        if (c.name === "webid") {
          if (!jar.webid) jar.webid = c.value;
        } else if (c.name === "UIFID") {
          jar.uifid = c.value;
        } else if (c.name === "odin_tt") {
          jar.odin_tt = c.value;
        }
      }
      this.#jarCache = jar;
    } catch (e) {
      console.warn("[DY] jar identity cookies read failed:", e?.message);
      return { webid: "", uifid: "", odin_tt: "" };
    }
    return this.#jarCache;
  }

  async #loadSavedWebId() {
    if (this.#savedWebIdCache === undefined) {
      const { savedWebId } = await chrome.storage.local.get("savedWebId");
      this.#savedWebIdCache = savedWebId || "";
    }
    return this.#savedWebIdCache;
  }

  async getWebId() {
    const jar = await this.#loadJarIdentity();
    const cookieWebId = jar.webid;
    if (cookieWebId) {
      const saved = await this.#loadSavedWebId();
      if (saved !== cookieWebId) {
        await chrome.storage.local.set({ savedWebId: cookieWebId, savedWebIdTime: Date.now() });
        this.#savedWebIdCache = cookieWebId;
      }
      return cookieWebId;
    }
    const saved = await this.#loadSavedWebId();
    if (saved) return saved;
    const webid = await this.fetchWebIdFromApi();
    await this.#persistWebId(webid);
    return webid;
  }

  // webid 缓存清理（refreshWebIdChain / refreshWebId 共用）
  async #resetWebIdCache() {
    await chrome.storage.local.remove(["savedWebId", "savedWebIdTime"]);
    this.#savedWebIdCache = "";
  }

  async #persistWebId(webid) {
    if (!webid) return;
    await chrome.storage.local.set({ savedWebId: webid, savedWebIdTime: Date.now() });
    this.#savedWebIdCache = webid;
    await this.syncWebIdCookie(webid);
  }

  async refreshWebIdChain() {
    // 单飞：两个任务在途请求同时被拒时，后发起的刷新会把前一个刚拿到的新 webid 再换掉，
    // 导致双方重试都撞旧值。in-flight Promise 复用 + finally 清位，保证同代只刷一次
    if (!this.#webIdRefresh) {
      this.#webIdRefresh = (async () => {
        await this.#resetWebIdCache();
        const webid = await this.fetchWebIdFromApi();
        await this.#persistWebId(webid);
        return webid;
      })().finally(() => {
        this.#webIdRefresh = null;
      });
    }
    return this.#webIdRefresh;
  }

  async buildBaseParams(extra = {}) {
    const bf = await this.getFeatures();
    // 缺特征时不再用 cpu=8 / 1536x864 / Edge 149 这类硬编码默认值伪造；
    // 捕获和 SW 纯算都拿不到时明确报错，避免指纹自相矛盾。
    const required = [
      "userAgent",
      "platform",
      "browserLanguage",
      "browserName",
      "browserVersion",
      "engineName",
      "osName",
      "cpuCoreNum",
      "deviceMemory",
      "screenWidth",
      "screenHeight",
    ];
    const missing = bf
      ? required.filter(
          (k) => bf[k] === undefined || bf[k] === null || bf[k] === "" || bf[k] === 0,
        )
      : required;
    if (missing.length) {
      const err = new Error("NO_BROWSER_FEATURES");
      err.hint =
        "缺少浏览器特征（" + missing.join(", ") + "），请打开抖音页面刷新，或确认扩展的 system.display 权限";
      throw err;
    }
    const webid = await this.getWebId();
    const jar = await this.#loadJarIdentity(); // getWebId 已加载镜像，稳态零 IPC
    const savedCookie = await this.getSavedCookie();
    let uifid = jar.uifid,
      odin_tt = jar.odin_tt;
    // odin_tt / uifid 必须来自「当前登录会话」的 Cookie，否则签名虽正确但与服务端
    // 校验用的会话参数不一致 → 403 sign invalid。jar 镜像按 cookies.onChanged 三键
    // 精确失效，保持原实时读语义；savedCookie 仅作 jar 缺值时的快照回退
    if (!uifid && savedCookie) {
      const mu = savedCookie.match(/\bUIFID=([^;]+)/);
      if (mu) uifid = mu[1];
    }
    if (!odin_tt && savedCookie) {
      const mo = savedCookie.match(/\bodin_tt=([^;]+)/);
      if (mo) odin_tt = mo[1];
    }
    return {
      device_platform: "webapp",
      aid: "6383",
      channel: "channel_pc_web",
      pc_client_type: "1",
      version_code: "290100",
      version_name: "29.1.0",
      cookie_enabled: "true",
      platform: "PC",
      publish_video_strategy_type: "2",
      cpu_core_num: String(bf.cpuCoreNum),
      screen_width: String(bf.screenWidth),
      screen_height: String(bf.screenHeight),
      browser_language: String(bf.browserLanguage),
      browser_platform: String(bf.platform),
      browser_name: String(bf.browserName),
      browser_version: String(bf.browserVersion),
      browser_online: "true",
      engine_name: String(bf.engineName),
      engine_version: String(bf.engineVersion || bf.browserVersion),
      os_name: String(bf.osName),
      os_version: String(bf.osVersion || ""),
      device_memory: String(bf.deviceMemory),
      downlink: "10",
      effective_type: "4g",
      round_trip_time: "200",
      whale_cut_token: "",
      cut_version: "1",
      update_version_code: "290100",
      pc_libra_divert: "Windows",
      support_h265: "0",
      support_dash: "1",
      webid,
      uifid,
      ...(odin_tt ? { odin_tt } : {}),
      ...extra,
    };
  }

  // 由 inject 捕获浏览器特性后重建 ABogus 实例（页面注入路径）
  async captureBrowserFeatures(message, sendResponse) {
    if (message.features) {
      await this.#installFeatures(await this.#mergeFeatures(message.features));
      this.#autoRefreshCredentials();
    }
    sendResponse({ ok: true });
  }

  // —— 客户端凭据/特性/Cookie/缓存时间戳的读取与刷新（吸收原 route 内 8 个内联处理器）——

  async refreshMsToken(sendResponse) {
    // 刷新失败时保留上次可信 token：页面捕获的 token 可能正是当前会话唯一可用的值，
    // 不能因为一次 mssdk/Cookie 读取失败就把它清掉。
    const previous = await chrome.storage.local.get(["savedMsToken", "savedMsTokenSource"]);
    await chrome.storage.local.remove(["savedMsToken", "savedMsTokenTime", "savedMsTokenSource"]);
    this.#msTokenCache = undefined; // 写穿失效，getMsToken 走真 token 重取
    this.#msTokenCacheAt = 0;
    let msToken = await this.getMsToken();
    if (!msToken && MS_TOKEN_TRUSTED_SOURCES.has(previous.savedMsTokenSource) && previous.savedMsToken) {
      msToken = previous.savedMsToken;
      await chrome.storage.local.set({
        savedMsToken: msToken,
        savedMsTokenTime: Date.now(),
        savedMsTokenSource: previous.savedMsTokenSource,
      });
      this.#msTokenCache = msToken;
      this.#msTokenCacheAt = Date.now();
      console.warn("[DY] msToken 刷新失败，保留上次可信 token");
    }
    const { savedMsTokenTime } = await chrome.storage.local.get("savedMsTokenTime");
    sendResponse?.({
      ok: !!msToken,
      msToken,
      time: savedMsTokenTime || null,
      ...(msToken ? {} : { error: "NO_MSTOKEN", hint: "未获得真 msToken；请打开抖音页面刷新，或检查扩展是否已接受 bytedance.com 主机权限" }),
    });
  }

  async refreshWebId(sendResponse) {
    await this.#resetWebIdCache();
    const webId = await this.getWebId();
    const { savedWebIdTime } = await chrome.storage.local.get("savedWebIdTime");
    sendResponse?.({ ok: true, webId, time: savedWebIdTime || null });
  }

  // 重建 ABogus 需跨类经 TabBridge 向页面索取最新特性
  async refreshBrowserFeatures(sendResponse) {
    await chrome.storage.local.remove(["browserFeatures", "browserFeaturesTime"]);
    const resp = await tabBridge.sendAsync("REQUEST_CAPTURE_BROWSER_FEATURES", { timeout: 10000 });
    if (resp?.ok && resp.features) {
      const features = await this.#mergeFeatures(resp.features);
      await this.#installFeatures(features);
      sendResponse({ ok: true, features, time: Date.now() });
    } else {
      sendResponse({ ok: false, error: resp?.error || "CAPTURE_FAILED", hint: "请打开抖音页面后重试" });
    }
  }

  // 特性安装收尾：写库 + 写穿镜像 + 重建 ABogus（捕获/刷新两条路径共用）
  async #installFeatures(features) {
    await chrome.storage.local.set({ browserFeatures: features, browserFeaturesTime: Date.now() });
    this.#bfCache = features; // 写穿镜像
    this.#abOgus = new ABogus(
      features.userAgent || navigator.userAgent,
      features.platform || navigator.platform,
      features,
    );
    this.#abOgusFor = this.#bfCache;
  }

  async getBrowserFeatures(sendResponse) {
    sendResponse({ ok: true, features: (await this.getFeatures()) || null });
  }

  // 纯算 browserFeatures（SW 本地 + system.display）；可选传入 securityKey 或
  // ecPublicKeyPem 补齐 s_sdk_cert_key 对应的字段。未接入请求路径，供 auto/诊断使用。
  async deriveBrowserFeatures(sendResponse, options = {}) {
    try {
      const features = await computeLocalBrowserFeatures(options);
      sendResponse?.({ ok: true, features });
      return features;
    } catch (e) {
      sendResponse?.({ ok: false, error: e.message });
      return null;
    }
  }

  async getCookieInfo(sendResponse) {
    const savedCookie = await this.getSavedCookie();
    if (!savedCookie) return sendResponse({ ok: true, pairs: [], hasSessionid: false, time: null });
    const { savedCookieTime } = await chrome.storage.local.get("savedCookieTime");
    const pairs = Crypto.parseCookieToPairs(savedCookie);
    sendResponse({
      ok: true,
      pairs,
      rawCookie: savedCookie,
      hasSessionid: pairs.some((p) => p.key === "sessionid"),
      count: pairs.length,
      time: savedCookieTime || null,
    });
  }

  async getCacheTimes(sendResponse) {
    const { savedMsTokenTime, savedWebIdTime, browserFeaturesTime, savedCookieTime, favoriteGuardTime } =
      await chrome.storage.local.get(["savedMsTokenTime", "savedWebIdTime", "browserFeaturesTime", "savedCookieTime", "favoriteGuardTime"]);
    sendResponse({
      ok: true,
      times: {
        msToken: savedMsTokenTime || null,
        webId: savedWebIdTime || null,
        browserFeatures: browserFeaturesTime || null,
        cookie: savedCookieTime || null,
        favoriteGuard: favoriteGuardTime || null,
      },
    });
  }

  async refreshCookie(sendResponse) {
    try {
      const cookies = await chrome.cookies.getAll({ domain: "douyin.com" });
      const pairs = cookies.map((c) => c.name + "=" + c.value);
      const rawCookie = pairs.join("; ");
      const time = Date.now();
      await chrome.storage.local.set({ savedCookie: rawCookie, savedCookieTime: time });
      this.#cookieCache = rawCookie; // 写穿镜像
      sendResponse?.({
        ok: true,
        pairs: cookies.map((c) => ({ key: c.name, value: c.value })),
        rawCookie,
        count: cookies.length,
        time,
      });
    } catch (e) {
      sendResponse?.({ ok: false, error: e.message });
    }
  }

  // 抖音页面加载时机顺带自动刷新三项独立模式凭据（fire-and-forget，不阻塞 capture 响应）：
  // cookie 快照先行（msToken 第二来源与 UIFID/odin_tt 兜底都读它），msToken/webid 并行兑换。
  // 与设置面板手动刷新同链路，sendResponse 缺省即静默执行。
  async #autoRefreshCredentials() {
    await this.refreshCookie();
    await Promise.allSettled([this.refreshMsToken(), this.refreshWebId()]);
  }
}
const credentials = new Credentials();

export { credentials };
