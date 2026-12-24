(function () {
  "use strict";

  // ---------- config ----------
  const CONFIG = {
    URL_BASE: "https://www.douyin.com",
    API_PATTERNS: [
      "/aweme/v1/web/tab/feed",
      "/aweme/v1/web/aweme/post/",
      "/aweme/v1/web/aweme/detail/",
      "/aweme/v1/web/aweme/favorite/",
      "/aweme/v1/web/follow/feed",
      "/aweme/v1/web/familiar/feed",
      "/aweme/v1/web/search/item/",
      "/aweme/v1/web/general/search/single/",
      "/aweme/v1/web/aweme/related/",
      "/aweme/v1/web/mix/aweme/",
      "/aweme/v1/web/user/following/list",
      "/aweme/v1/web/user/profile/other/",
      "/aweme/v1/web/aweme/listcollection/",
    ],
    API: {
      FOLLOWING: "/aweme/v1/web/user/following/list",
      PROFILE_OTHER: "/aweme/v1/web/user/profile/other/",
      POST: "/aweme/v1/web/aweme/post/",
      FAVORITE: "/aweme/v1/web/aweme/favorite/",
      COLLECTION: "/aweme/v1/web/aweme/listcollection/",
      DETAIL: "/aweme/v1/web/aweme/detail/",
    },
    DEVICE_PARAMS: {
      device_platform: "webapp",
      aid: "6383",
      channel: "channel_pc_web",
      pc_client_type: "1",
      version_code: "170400",
      version_name: "17.4.0",
      cookie_enabled: "true",
      platform: "PC",
      publish_video_strategy_type: "2",
    },
    TIMEOUT: {
      FETCH_PAGE: 15000,
      FETCH_DETAIL: 8000,
    },
    // 点赞/收藏状态端点，按域组构（favorites=点赞域 digg 端点、collection=收藏 collect 端点；
    // 独立模式点赞由 background favorite-guard 用页面 localStorage 材料现签 tg blob，
    // 不再依赖页面 XHR；Tab 模式仍走本文件 XHR）：
    // body(id, active)：active=false 取消（type/action=0）、true 添加（type/action=1）；
    // url 值引用端点原文
    CANCEL: {
      favorites: {
        url: "https://www.douyin.com/aweme/v1/web/commit/item/digg/?aid=6383",
        body: (id, active = false) => "aweme_id=" + id + "&item_type=0&type=" + (active ? 1 : 0),
      },
      collection: {
        url: "https://www.douyin.com/aweme/v1/web/aweme/collect/?aid=6383",
        body: (id, active = false) => "action=" + (active ? 1 : 0) + "&aweme_id=" + id + "&aweme_type=0",
      },
    },
    SECURITY_KEY: "security-sdk/s_sdk_cert_key",
    GUARD_SIGN_KEY: "security-sdk/s_sdk_sign_data_key/web_protect",
    SERVER_CERT_KEY: "security-sdk/s_sdk_server_cert_key",
    CRYPT_KEY: "security-sdk/s_sdk_crypt_sdk",
    CANCEL_CONTENT_TYPE: "application/x-www-form-urlencoded; charset=UTF-8",
    FORM_CONTENT_TYPE: "application/x-www-form-urlencoded",
    AWEME_TYPE_NOTE: 68,
    BUTTON: {
      CONTAINER: ".basePlayerContainer",
      GRID: ".basePlayerContainer xg-right-grid",
      CLASS_SAVE: "dy-saver-btn",
      OBSERVER_DEBOUNCE: 100,
      // 连续未命中后的自适应延迟（无播放器页面退避，2s 兜底仍会补扫）
      OBSERVER_BACKOFF: [100, 250, 500],
      OBSERVER_FALLBACK: 2000,
      // 静止页兜底扫描间隔退避阶梯（2s → 5s → 15s → 30s 封顶；有 DOM 活动/新注入/位置修正即复位 2s）
      FALLBACK_BACKOFF: [2000, 5000, 15000, 30000],
    },
    EVENTS: {
      CAPTURE_WORKS: "DY_CAPTURE_WORKS",
      FETCH_DETAIL_REQUEST: "DY_FETCH_DETAIL_REQUEST",
      FETCH_DETAIL_RESULT: "DY_FETCH_DETAIL_RESULT",
      FETCH_WORK_DETAIL_REQUEST: "DY_FETCH_WORK_DETAIL_REQUEST",
      FETCH_WORK_DETAIL_RESULT: "DY_FETCH_WORK_DETAIL_RESULT",
      FETCH_FOLLOWING_PAGE_REQUEST: "DY_FETCH_FOLLOWING_PAGE_REQUEST",
      FETCH_FOLLOWING_PAGE_RESULT: "DY_FETCH_FOLLOWING_PAGE_RESULT",
      FETCH_PROFILE_OTHER_REQUEST: "DY_FETCH_PROFILE_OTHER_REQUEST",
      FETCH_PROFILE_OTHER_RESULT: "DY_FETCH_PROFILE_OTHER_RESULT",
      FETCH_FAVORITES_PAGE_REQUEST: "DY_FETCH_FAVORITES_PAGE_REQUEST",
      FETCH_FAVORITES_PAGE_RESULT: "DY_FETCH_FAVORITES_PAGE_RESULT",
      FETCH_COLLECTION_PAGE_REQUEST: "DY_FETCH_COLLECTION_PAGE_REQUEST",
      FETCH_COLLECTION_PAGE_RESULT: "DY_FETCH_COLLECTION_PAGE_RESULT",
      FETCH_WORKS_PAGE_REQUEST: "DY_FETCH_WORKS_PAGE_REQUEST",
      FETCH_WORKS_PAGE_RESULT: "DY_FETCH_WORKS_PAGE_RESULT",
      CANCEL_ONE_COLLECTION_REQUEST: "DY_CANCEL_ONE_COLLECTION_REQUEST",
      CANCEL_ONE_COLLECTION_RESULT: "DY_CANCEL_ONE_COLLECTION_RESULT",
      CANCEL_ONE_FAVORITES_REQUEST: "DY_CANCEL_ONE_FAVORITES_REQUEST",
      CANCEL_ONE_FAVORITES_RESULT: "DY_CANCEL_ONE_FAVORITES_RESULT",
      SET_ONE_COLLECTION_REQUEST: "DY_SET_ONE_COLLECTION_REQUEST",
      SET_ONE_COLLECTION_RESULT: "DY_SET_ONE_COLLECTION_RESULT",
      SET_ONE_FAVORITES_REQUEST: "DY_SET_ONE_FAVORITES_REQUEST",
      SET_ONE_FAVORITES_RESULT: "DY_SET_ONE_FAVORITES_RESULT",
      RECORD_STATUS_REQUEST: "DY_RECORD_STATUS_REQUEST",
      RECORD_STATUS_RESULT: "DY_RECORD_STATUS_RESULT",
      WORK_SAVED: "DY_WORK_SAVED",
      IMPORT_CANDIDATE_REQUEST: "DY_IMPORT_CANDIDATE_REQUEST",
      IMPORT_CANDIDATE_RESULT: "DY_IMPORT_CANDIDATE_RESULT",
      BUTTON_CLICK: "DY_BUTTON_CLICK",
      CAPTURE_BROWSER_FEATURES: "DY_CAPTURE_BROWSER_FEATURES",
      CAPTURE_FAVORITE_GUARD_REQUEST: "DY_CAPTURE_FAVORITE_GUARD_REQUEST",
      CAPTURE_FAVORITE_GUARD_RESULT: "DY_CAPTURE_FAVORITE_GUARD_RESULT",
      CAPTURE_FAVORITE_GUARD_PUSH: "DY_CAPTURE_FAVORITE_GUARD_PUSH",
      CAPTURE_MSTOKEN_PUSH: "DY_CAPTURE_MSTOKEN_PUSH",
    },
  };

  const PAGE_KEYS = new Set(["offset", "count"]);
  const SDK_INJECT_KEYS = new Set([
    "a_bogus",
    "timestamp",
    "x-secsdk-web-signature",
    "msToken",
    "verifyFp",
    "fp",
    "uifid",
  ]);

  // ---------- helpers ----------
  // 分页端点 has_more 字段归一（宽松判定：服务端可能返回 true/1/"1"，缺判只会多拉一页空数据）
  function hasMoreFlag(data) {
    return data.has_more === true || data.has_more === 1 || data.has_more === "1";
  }

  // API 响应业务码守卫（各拉页/详情取数共用）：非 0 一律抛 API_ERROR，附 status_code 便于排障
  function assertApiOk(data) {
    if (data && data.status_code !== undefined && data.status_code !== 0) {
      throw new Error("API_ERROR: status_code=" + data.status_code);
    }
  }

  // ---------- SignatureCapture ----------
  // 请求参数缓存：从页面 fetch 请求捕获各端点 query 参数，stripSdkKeys 剥签名键后供
  // ApiClient 代签请求合并（签名由页面包装器注入，捕获物不复用——预塞旧签名会让包装器
  // 不再处理导致 403，见 docs/06-tab-mode.md）。
  // 端点 → 缓存键名表（键名同时是 GET_SECURITY_STATUS signatures 的字段名）
  const CAPTURE_FIELDS = [
    ["following", CONFIG.API.FOLLOWING],
    ["profile", CONFIG.API.PROFILE_OTHER],
    ["post", CONFIG.API.POST],
    ["collection", CONFIG.API.COLLECTION],
    ["favorite", CONFIG.API.FAVORITE],
    ["detail", CONFIG.API.DETAIL],
  ];

  // ---------- MsTokenPush ----------
  // 页面请求 query 里的 msToken 是当前会话正在使用的真 token，但 stripSdkKeys 会在
  // 缓存签名参数时把它剥掉。这里在剥离前旁路捕获并节流推给 content → background，
  // 作为 bytedance.com Cookie（需主机权限读取）与 mssdk 兑换之外的稳定来源。
  class MsTokenPush {
    #lastToken = "";
    #lastAt = 0;
    #MIN_INTERVAL = 10 * 60 * 1000;

    note(token, url = "") {
      const value = String(token || "").trim();
      if (value.length < 16) return;
      const now = Date.now();
      if (value === this.#lastToken && now - this.#lastAt < this.#MIN_INTERVAL) return;
      this.#lastToken = value;
      this.#lastAt = now;
      document.dispatchEvent(
        new CustomEvent(CONFIG.EVENTS.CAPTURE_MSTOKEN_PUSH, {
          detail: { token: value, url: String(url || ""), at: now },
        }),
      );
    }
  }
  const msTokenPush = new MsTokenPush();

  class SignatureCapture {
    // 六端点捕获缓存（表驱动）：key → 参数 Map。端点串互不为子串，同一 URL 至多命中一个键
    #queries = new Map();

    captureFromUrl(url, parsedUrl) {
      try {
        // 双重粗筛前置：①全部捕获端点均以 /aweme/v1/web/ 开头（覆盖 fetch 兜底分支与
        // XHR 的 /aweme/ 粗筛更窄一层）；②pathname 命中判断移到参数 Map 构建之前——
        // 未命中捕获端点的请求（埋点/风控/分片占绝大多数）不再付出 new URL 全参数
        // 遍历建 Map 的成本
        if (typeof url !== "string" || url.indexOf("/aweme/v1/web/") === -1) return;
        const u = parsedUrl || new URL(url);
        const path = u.pathname;
        // 旁路捕获 msToken：必须在 stripSdkKeys 之前取，否则页面真 token 会被丢弃。
        // 用 search 字符串直接匹配而非 searchParams.get：非 msToken 请求不解析整串 query。
        const msTokenMatch = /[?&]msToken=([^&]*)/.exec(u.search);
        if (msTokenMatch && msTokenMatch[1]) {
          let msToken = msTokenMatch[1];
          try {
            msToken = decodeURIComponent(msToken);
          } catch {}
          msTokenPush.note(msToken, url);
        }
        if (!CAPTURE_FIELDS.some(([, api]) => path.includes(api))) return;
        const params = new Map();
        for (const entry of u.searchParams.entries()) params.set(entry[0], entry[1]);
        params.__dyCaptureTime = Date.now();
        for (const [key, api] of CAPTURE_FIELDS) {
          if (path.includes(api)) this.#queries.set(key, params);
        }
      } catch (_e) {}
    }

    buildUrl(pathname, params) {
      const url = new URL(pathname, window.location.origin);
      for (const key in params) {
        url.searchParams.set(key, String(params[key]));
      }
      return url;
    }

    // 供 ApiClient 各 fetch 函数组合签名参数
    mergeParams(url, captured) {
      if (!captured) return url;
      for (const entry of captured.entries()) {
        const k = entry[0],
          v = entry[1];
        if (!url.searchParams.has(k)) url.searchParams.set(k, v);
      }
      return url;
    }

    stripPageKeys(captured) {
      if (!captured) return null;
      const out = new Map();
      for (const [k, v] of captured) {
        if (PAGE_KEYS.has(k)) continue;
        if (k.startsWith("cursor") || k.startsWith("max_") || k.startsWith("min_")) continue;
        out.set(k, v);
      }
      return out;
    }

    stripSdkKeys(captured) {
      if (!captured) return null;
      const out = new Map();
      for (const [k, v] of captured) {
        if (SDK_INJECT_KEYS.has(k)) continue;
        out.set(k, v);
      }
      return out;
    }

    // ===== 共享工具函数 =====

    // 登录态 URL 为 /user/self 时无法从路径取真实 sec_uid：从已捕获的请求参数兜底解析
    //（sec_user_id 是业务参数，与签名键无关）
    resolveSelfSecUid() {
      for (const key of ["favorite", "post", "following", "collection"]) {
        const q = this.#queries.get(key);
        if (!q) continue;
        const secUid = q.get("sec_user_id");
        if (secUid && secUid !== "self") return secUid;
      }
      return "";
    }

    // profile/other 请求的签名源兜底链：profile 端点无专属捕获时按端点族回退。
    // 单一出处——EventRouter.#onFetchProfileOther 的 NO_SIGNATURE 预判与
    // ApiClient.fetchProfileOther 的实际取数共用，调整回退顺序只改这里
    profileSigSource() {
      return this.profileQuery || this.followingQuery || this.postQuery || this.favoriteQuery || this.collectionQuery;
    }

    get(key) {
      return this.#queries.get(key) || null;
    }
    get detailQuery() {
      return this.get("detail");
    }
    get profileQuery() {
      return this.get("profile");
    }
    get followingQuery() {
      return this.get("following");
    }
    get postQuery() {
      return this.get("post");
    }
    get collectionQuery() {
      return this.get("collection");
    }
    get favoriteQuery() {
      return this.get("favorite");
    }
  }
  const signatureCapture = new SignatureCapture();

  // ---------- GuardCapture ----------
  // 点赞 tg 签名材料：dtrait/csrf 由页面 SDK 逐请求写入头，本地无法生成——
  // 在 fetch/XHR 发请求前被动抓最近一次值，供 background favorite-guard 复用。
  // dtrait 值形如 d0_<rSA密文>_<AES密文>（本次实测 840 字符）；只认 d0_ 前缀，避免抓到空/降级值。
  class GuardCapture {
    #dtrait = "";
    #csrf = "";
    #dtraitAt = 0;
    #dtraitUrl = "";

    noteHeader(name, value, url = "") {
      const key = String(name || "").toLowerCase();
      const val = String(value || "").trim();
      if (!val) return;
      // 只认抖音主站请求：dtrait 可能出现在其它子域/统计请求上，串用会与 digg 会话不匹配
      const href = String(url || "");
      const absolute = /^[a-z][a-z0-9+.-]*:\/\//i.test(href);
      if (absolute && !/^https?:\/\/(?:www(?:-hj)?\.)?douyin\.com(?::\d+)?(?:[/?#]|$)/i.test(href)) {
        return;
      }
      if (key === "x-tt-session-dtrait" && val.startsWith("d0_")) {
        this.#dtrait = val;
        this.#dtraitAt = Date.now();
        this.#dtraitUrl = String(url || "");
      } else if (key === "x-secsdk-csrf-token") {
        this.#csrf = val;
      }
    }

    // 从 fetch 的 headers（Headers/数组/普通对象）与 Request 对象里补抓
    noteHeaders(headers, url = "") {
      if (!headers) return;
      try {
        const h = headers instanceof Headers ? headers : new Headers(headers);
        this.noteHeader("x-tt-session-dtrait", h.get("x-tt-session-dtrait"), url);
        this.noteHeader("x-secsdk-csrf-token", h.get("x-secsdk-csrf-token"), url);
      } catch {
        // headers 不可枚举（自定义 Headers 实现）时静默跳过
      }
    }

    snapshot() {
      return {
        dtrait: this.#dtrait,
        csrf: this.#csrf,
        dtraitAt: this.#dtraitAt,
        dtraitUrl: this.#dtraitUrl,
      };
    }

    // 页面侧材料快照：localStorage 四项 + 最近抓到的 dtrait/csrf。捕获请求与就绪
    // 推送共用同一份字段口径，避免两处各拼一份、推送缺字段被后台判无效。
    readMaterials() {
      const read = (key) => {
        try {
          return localStorage.getItem(key) || "";
        } catch {
          return "";
        }
      };
      return {
        signKey: read(CONFIG.GUARD_SIGN_KEY),
        certKey: read(CONFIG.SECURITY_KEY),
        serverCertKey: read(CONFIG.SERVER_CERT_KEY),
        cryptKey: read(CONFIG.CRYPT_KEY),
        signAt: Date.now(),
        ...this.snapshot(),
      };
    }
  }
  const guardCapture = new GuardCapture();

  // ---------- GuardPush ----------
  // 页面材料就绪主动推送：s_sdk_sign_data_key 由安全 SDK 在页面加载后才写入，dtrait
  // 也要页面先发出请求才有。两者齐备后向 content 推一次，由 background favorite-guard
  // 落库——打开抖音标签页即可自动刷新凭据缓存，不必等用户去设置页点「刷新全部」。
  // 每次页面加载最多推一次；扩展更新后旧标签页没有对应监听时推送被忽略，手动刷新兜底。
  class GuardPush {
    #timer = null;
    #attempts = 0;
    #MAX_ATTEMPTS = 30; // 1s × 30：覆盖安全 SDK 初始化与首个带 dtrait 的页面请求
    #INTERVAL = 1000;
    #pushed = false;

    start() {
      // 扩展重载后同文档可能二次注入：只允许第一个实例轮询并推送
      if (window.__dyManagerGuardPushStarted) return;
      window.__dyManagerGuardPushStarted = true;
      // 后台标签页计时器可能被节流：切回可见时补一次检查（已推送/仍未就绪则无副作用）
      document.addEventListener("visibilitychange", () => {
        if (!document.hidden) this.#tick();
      });
      this.#tick();
    }

    #tick() {
      if (this.#pushed) return;
      const materials = guardCapture.readMaterials();
      if (materials.signKey && materials.dtrait) {
        this.#pushed = true;
        document.dispatchEvent(
          new CustomEvent(CONFIG.EVENTS.CAPTURE_FAVORITE_GUARD_PUSH, { detail: materials }),
        );
        return;
      }
      if (++this.#attempts >= this.#MAX_ATTEMPTS) return;
      this.#timer = setTimeout(() => this.#tick(), this.#INTERVAL);
    }
  }
  const guardPush = new GuardPush();

  // ---------- WorkExtractor ----------
  // 作品提取：从响应/React fiber 还原 Work 结构。
  class WorkExtractor {
    #buildAuthorHomeUrl(author) {
      const secUid = author?.secUid || author?.sec_uid || "";
      return secUid ? `https://www.douyin.com/user/${secUid}` : "";
    }

    // 去掉 http: 前缀改为协议相对地址（https 原样返回）；规则同 background utils.stripHttp，此处容忍空值
    #stripHttp(url) {
      return url && url.startsWith("http:") ? url.replace("http:", "") : url || "";
    }

    // 作者头像（详情切换器下方展示）：avatar_larger 优先，退化 medium/thumb；
    // 原始对象可能是 { url_list } 或已压平成字符串，两种形态都容忍
    #extractAvatar(author) {
      const pick = (v) => (typeof v === "string" ? v : ((v && (v.url_list || v.urlList)) || [])[0] || "");
      return this.#stripHttp(
        pick(author.avatar_larger) ||
        pick(author.avatarLarger) ||
        pick(author.avatar_medium) ||
        pick(author.avatar_thumb) ||
        "",
      );
    }

    // 与 background 侧同款：aweme_id 高 32 位 = 发布 Unix 秒（fiber 水合对象缺 create_time 的兜底推导）；
    // 区间守卫：抖音上线(2016-09) ~ 明天，防畸形 ID 产出离谱时间
    #awemeIdCreateTime(id) {
      if (!/^\d+$/.test(String(id))) return 0;
      const sec = Number(BigInt(id) >> 32n);
      return sec > 1475000000 && sec < Date.now() / 1000 + 86400 ? sec : 0;
    }

    // 与 background 侧同款：从 CDN 直链 query 解析过期时间戳
    #parseExpire(value) {
      const n = Number(value);
      if (!isFinite(n) || n <= 0) return null;
      if (n > 1e11) return n > 1e13 ? null : n; // 毫秒时间戳
      if (n > 1e9) return n * 1000; // 秒时间戳
      if (n <= 86400 * 30) return Date.now() + n * 1000; // 剩余秒数
      return null;
    }

    #urlExpireAt(url) {
      try {
        const abs = url.startsWith("//") ? "https:" + url : url;
        const sp = new URL(abs).searchParams;
        // 键名含 expire（大小写不敏感）的参数优先，兼容 expire/x-expires/expires 等变体
        for (const key of sp.keys()) {
          if (/expire/i.test(key)) {
            const at = this.#parseExpire(sp.get(key));
            if (at != null) return at;
          }
        }
        return null;
      } catch {
        return null;
      }
    }

    // 返回 { url, expireAt }。api 源与 background formatWork 同款三级取链：
    // 长效（各档 playApi）→ 无 playApi 时用最高清档 play_addr.uri 合成 /aweme/v1/play/ 长效链
    // → CDN url_list 短效直链兜底。长效作为整体类目优先于 CDN，只在同类内部比分辨率；
    // 不要改回"混池按最高分辨率挑选"——最高清档恰好缺 playApi 时会把短效直链存进库。
    #extractVideo(raw, source) {
      const video = raw.video || {};
      const bitRateList = source === "fiber" ? video.bitRateList || video.bit_rate : video.bit_rate;

      if (!Array.isArray(bitRateList) || bitRateList.length === 0) {
        const url = this.#stripHttp(video.play_addr?.url_list?.[0] || "");
        return { url, expireAt: this.#urlExpireAt(url) || 0 };
      }

      const rates = [];
      for (const item of bitRateList) {
        const gear = (item.gearName || item.gear_name || "").toLowerCase();
        if (source === "fiber") {
          if (gear.includes("智能") || gear.includes("smart") || gear.includes("adapt")) continue;
        }
        if (item.isH265 || item.is_h265) continue;
        rates.push(item);
      }

      // fiber 分支维持原行为：只认 playApi、无 url_list 回退，按高度排序后仅留一档
      if (source === "fiber") {
        const picked = [];
        for (const item of rates) {
          if (!item.playApi) continue;
          const playAddr = item.play_addr || {};
          picked.push({
            url: item.playApi,
            height: playAddr.height || item.height || 0,
          });
        }
        picked.sort((a, b) => (b.height || 0) - (a.height || 0));
        picked.splice(1);
        const url = picked.length > 0 ? this.#stripHttp(picked[0].url) : "";
        return { url, expireAt: this.#urlExpireAt(url) || 0 };
      }

      const longs = [];
      for (const item of rates) {
        const api = String(item.playApi || "");
        if (!api) continue;
        const addr = item.play_addr || {};
        longs.push({
          url: /^https?:\/\//i.test(api) ? api : CONFIG.URL_BASE + (api.startsWith("/") ? "" : "/") + api,
          height: addr.height || item.height || 0,
        });
      }

      let url = "";
      let expireAt = 0;
      if (longs.length > 0) {
        // ID 型链接无时效参数，expireAt 保持 0（长效/未知）
        const maxH = Math.max(...longs.map((c) => c.height));
        url = (longs.find((c) => c.height === maxH) || longs[0]).url;
      } else {
        const bestBr = rates.reduce(
          (a, b) => (((b.play_addr || {}).height || 0) > (((a || {}).play_addr || {}).height || 0) ? b : a),
          null,
        );
        const uri =
          ((bestBr || {}).play_addr || {}).uri ||
          (video.play_addr && video.play_addr.uri) ||
          "";
        if (uri) {
          url =
            CONFIG.URL_BASE +
            "/aweme/v1/play/?video_id=" +
            encodeURIComponent(uri) +
            "&aid=6383&is_play_url=1&line=0";
        } else {
          // CDN 短效直链兜底：先取最高清档，档内比较 expireAt 取最长者
          const cands = [];
          for (const item of rates) {
            const addr = item.play_addr || {};
            const h = addr.height || item.height || 0;
            for (const u of Array.isArray(addr.url_list) ? addr.url_list : []) {
              if (u) cands.push({ url: u, height: h, expireAt: this.#urlExpireAt(u) });
            }
          }
          if (cands.length === 0) {
            for (const u of (video.play_addr && video.play_addr.url_list) || []) {
              if (u) cands.push({ url: u, height: 0, expireAt: this.#urlExpireAt(u) });
            }
          }
          if (cands.length > 0) {
            const maxH = Math.max(...cands.map((c) => c.height));
            const top = cands.filter((c) => c.height === maxH);
            let best = top[0];
            for (const c of top) {
              if (c.expireAt != null && (best.expireAt == null || c.expireAt > best.expireAt)) best = c;
            }
            url = best.url;
            expireAt = best.expireAt || 0;
          }
        }
      }
      return { url: this.#stripHttp(url), expireAt };
    }

    #extractCover(raw, firstImage = "") {
      const video = raw.video || {};
      const platform = this.#stripHttp(video.cover?.url_list?.[0] || video.coverUrlList?.[0] || "");
      const isNote = (raw.awemeType || raw.aweme_type) === CONFIG.AWEME_TYPE_NOTE;
      // 图集优先平台封面（video.cover 封面档，通常远轻于首图原图档），无封面回退首图；
      // 展示侧仍由 options utils.pickCardCover 按变体档位取轻（3000 档 vs 1440 档）
      if (isNote) return platform || firstImage;
      return platform;
    }

    // 内容项配对（静帧+实况视频）：单遍映射保证 images/imageVideos 逐位对位——
    // 图集每条可为纯静帧或实况（静帧+小视频），无静帧的项两者同步丢弃（视频无处可挂）
    #extractImagePairs(raw) {
      const imgList = raw.images;
      if (!Array.isArray(imgList)) return [];
      const pairs = [];
      for (const img of imgList) {
        const urlList = img.urlList || img.url_list || [];
        const imgUrl = urlList[0] || "";
        if (!imgUrl) continue;
        const v = img.video?.play_addr || img.video?.playAddr || {};
        const videoUrl = v.url_list?.[0] || v.urlList?.[0] || "";
        pairs.push({
          url: this.#stripHttp(imgUrl),
          video: this.#stripHttp(videoUrl),
        });
      }
      return pairs;
    }

    #extractMusic(raw) {
      const music = raw.music || {};
      return music.playUrl?.uri || music.play_url?.uri || "";
    }

    #extractAuthor(raw) {
      return raw.authorInfo || raw.author || {};
    }

    normalizeWork(raw, source) {
      if (!raw) return null;
      const awemeId = String(raw.aweme_id || raw.awemeId || "");
      if (!awemeId) return null;

      const author = this.#extractAuthor(raw);
      const isNote = (raw.awemeType || raw.aweme_type) === CONFIG.AWEME_TYPE_NOTE;
      const vid = this.#extractVideo(raw, source);
      const imagePairs = this.#extractImagePairs(raw);

      return {
        awemeId,
        type: isNote ? "note" : "video",
        nickname: String(author.nickname || author.nickName || ""),
        uid: String(author.uid || ""),
        authorHomeUrl: this.#buildAuthorHomeUrl(author),
        authorAvatar: this.#extractAvatar(author),
        cover: this.#extractCover(raw, imagePairs[0]?.url || ""),
        video: vid.url,
        videoExpireAt: vid.expireAt || 0,
        images: imagePairs.map((p) => p.url),
        imageVideos: imagePairs.map((p) => p.video),
        music: this.#extractMusic(raw),
        createTime: raw.create_time || raw.createTime || this.#awemeIdCreateTime(awemeId) || 0,
      };
    }

    extractWorkFromRaw(awemeData, { fromFiber } = {}) {
      return this.normalizeWork(awemeData, fromFiber ? "fiber" : "api");
    }

    extractWorksFromResponse(url, data, parsedUrl) {
      let list = [];
      const pathname = parsedUrl ? parsedUrl.pathname : new URL(url).pathname;

      if (pathname.includes(CONFIG.API.DETAIL)) {
        if (data.aweme_detail) list = [data.aweme_detail];
      } else if (pathname.includes("/aweme/v1/web/follow/feed") || pathname.includes("/aweme/v1/web/familiar/feed")) {
        if (Array.isArray(data.data)) {
          for (const item of data.data) {
            if (item.aweme) list.push(item.aweme);
          }
        }
      } else if (
        pathname.includes("/aweme/v1/web/search/item/") ||
        pathname.includes("/aweme/v1/web/general/search/single/")
      ) {
        if (Array.isArray(data.data)) {
          for (const item of data.data) {
            if (item.aweme_info) list.push(item.aweme_info);
          }
        }
      } else {
        if (Array.isArray(data.aweme_list)) {
          list = data.aweme_list;
        } else if (Array.isArray(data.data)) {
          for (const item of data.data) {
            if (item.aweme) list.push(item.aweme);
            else if (item.aweme_info) list.push(item.aweme_info);
          }
        }
      }

      return list.map((item) => this.extractWorkFromRaw(item, { fromFiber: false })).filter(Boolean);
    }

    transformAwemeItem(aw) {
      return this.normalizeWork(aw, "api");
    }

    shouldCapture(url) {
      // 粗筛前置：全部 API_PATTERNS 均以 /aweme/v1/web/ 开头——一个 indexOf 短路掉 99%
      // 页面流量（埋点/风控/分片）的 URL 对象构造，这是每请求一次的最热路径
      if (typeof url !== "string" || url.indexOf("/aweme/v1/web/") === -1) return null;
      try {
        const u = new URL(url);
        if (CONFIG.API_PATTERNS.some((p) => u.pathname.startsWith(p))) return u;
        return null;
      } catch {
        return null;
      }
    }

    dispatchWorks(works) {
      if (works.length === 0) return;
      document.dispatchEvent(new CustomEvent(CONFIG.EVENTS.CAPTURE_WORKS, { detail: works }));
    }
  }
  const workExtractor = new WorkExtractor();

  // ---------- TaskController ----------
  // 页面侧请求中断：DY_CANCEL_REQUEST 按 requestId 精确 abort（任务取消/暂停/超时）。
  class TaskController {
    #tasks = new Map(); // requestId -> abort（并发请求各自独立，互不误杀）

    constructor() {
      document.addEventListener("DY_CANCEL_REQUEST", (e) => this.#abort(e.detail?.requestId));
    }

    track(requestId, abort) {
      if (abort) this.#tasks.set(String(requestId), abort);
      else this.#tasks.delete(String(requestId));
    }

    #abort(requestId) {
      const key = String(requestId);
      const abort = this.#tasks.get(key);
      if (!abort) return;
      this.#tasks.delete(key);
      abort();
    }
  }
  const taskController = new TaskController();

  // ---------- ApiClient ----------
  // 请求签名（交由抖音页面 fetch 包装器注入）+ 各 API 请求函数。
  class ApiClient {
    #getDetailBrowserParams() {
      const conn = navigator.connection;
      return {
        request_source: "600",
        origin_type: "video_page",
        update_version_code: "170400",
        pc_libra_divert: "Windows",
        support_h265: "0",
        support_dash: "1",
        cpu_core_num: navigator.hardwareConcurrency || 4,
        device_memory: navigator.deviceMemory || 4,
        screen_width: screen.width,
        screen_height: screen.height,
        browser_language: navigator.language,
        browser_platform: navigator.platform,
        browser_name: "Edge",
        browser_version: "149.0.0.0",
        engine_name: "Blink",
        engine_version: "149.0.0.0",
        os_name: "Windows",
        os_version: "10",
        browser_online: navigator.onLine,
        downlink: (conn?.downlink || 10) + "",
        effective_type: conn?.effectiveType || "4g",
        round_trip_time: conn?.rtt || 50,
      };
    }

    getSecurityKey() {
      try {
        const raw = localStorage.getItem(CONFIG.SECURITY_KEY) || "{}";
        return (JSON.parse(raw).data || "").replace(/^pub\./, "");
      } catch (e) {
        return "";
      }
    }

    collectBrowserFeatures() {
      const chromeVer = (navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || "139";
      return {
        userAgent: navigator.userAgent,
        platform: navigator.platform,
        browserLanguage: navigator.language,
        browserName: navigator.userAgent.includes("Edg")
          ? "Edge"
          : navigator.userAgent.includes("Chrome")
            ? "Chrome"
            : "Unknown",
        browserVersion: chromeVer,
        engineName: "Blink",
        engineVersion: chromeVer,
        osName: navigator.platform.includes("Win")
          ? "Windows"
          : navigator.platform.includes("Mac")
            ? "Mac OS"
            : "Unknown",
        osVersion: "10",
        screenWidth: screen.width,
        screenHeight: screen.height,
        cpuCoreNum: navigator.hardwareConcurrency || 4,
        deviceMemory: navigator.deviceMemory || 4,
        securityKey: this.getSecurityKey(),
      };
    }

    // 六个 API fetch 共用的请求接线：外部 signal/超时 abort 合并到内部 controller，
    // fetch 结束（成功或失败）即清理超时定时器；返回 Response 交由调用方解析
    #guardedFetch(url, { method = "GET", headers, timeout, signal }) {
      const controller = new AbortController();
      if (signal) {
        if (signal.aborted) controller.abort();
        else signal.addEventListener("abort", () => controller.abort(), { once: true });
      }
      const tid = setTimeout(() => controller.abort(), timeout);
      return window
        .fetch(url, {
          credentials: "include",
          // Referer 属 forbidden header，JS 无法设置；页面上下文会按页面 URL 自动携带
          headers: headers || {},
          method,
          signal: controller.signal,
          _dyInternal: true,
        })
        .finally(() => clearTimeout(tid));
    }

    // ===== 详情拉取 (saver 现有) =====

    async fetchOneDetail(awemeId, externalController) {
      const url = new URL(CONFIG.API.DETAIL, window.location.origin);
      url.searchParams.set("aweme_id", String(awemeId));
      for (const [k, v] of Object.entries(CONFIG.DEVICE_PARAMS)) url.searchParams.set(k, v);
      for (const [k, v] of Object.entries(this.#getDetailBrowserParams())) url.searchParams.set(k, String(v));

      const capturedDetail = signatureCapture.stripSdkKeys(signatureCapture.detailQuery);
      if (capturedDetail) {
        for (const [k, v] of capturedDetail.entries()) {
          if (k === "aweme_id") continue;
          if (!url.searchParams.has(k)) url.searchParams.set(k, v);
        }
      }

      try {
        const resp = await this.#guardedFetch(url.toString(), {
          timeout: CONFIG.TIMEOUT.FETCH_DETAIL,
          signal: externalController ? externalController.signal : undefined,
        });
        const text = await resp.text();
        if (!text || !text.trim()) {
          throw new Error("RATE_LIMITED");
        }
        if (!resp.ok) throw new Error("HTTP " + resp.status);
        const data = JSON.parse(text);
        assertApiOk(data);
        const list = workExtractor.extractWorksFromResponse(url.toString(), data);
        return list[0] || null;
      } catch (e) {
        if (e && e.name === "AbortError") throw new Error("CANCELLED");
        throw e;
      }
    }

    // ===== 签名请求公共管道（关注/资料/作者作品/点赞收藏四族共用） =====

    // buildUrl(DEVICE_PARAMS) → strip×2 → mergeParams → guardedFetch → json。
    // following/profile 返回裸 json（无业务码断言），#fetchAwemeListPage 拿到后自行
    // assert+transform；query 传原始捕获缓存（strip 幂等，profile 的后置删除重复过一遍无害）
    async #signedFetch(api, params, query, { timeout = CONFIG.TIMEOUT.FETCH_PAGE, signal, method, headers } = {}) {
      const url = signatureCapture.buildUrl(api, Object.assign({}, CONFIG.DEVICE_PARAMS, params));
      const merged = signatureCapture.mergeParams(
        url,
        signatureCapture.stripPageKeys(signatureCapture.stripSdkKeys(query)),
      );
      const init = { timeout, signal };
      if (method) {
        init.method = method;
        init.headers = headers;
      }
      const resp = await this.#guardedFetch(merged.toString(), init);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      return await resp.json();
    }

    // ===== 关注列表拉取 (tools 移植) =====

    fetchFollowingPage(secUid, offset, count, externalSignal) {
      return this.#signedFetch(
        CONFIG.API.FOLLOWING,
        { sec_user_id: secUid, offset: String(offset), count: String(count) },
        signatureCapture.followingQuery,
        { signal: externalSignal },
      );
    }

    async fetchProfileOther({ secUid = "", uid = "" }, externalSignal) {
      const sigSource = signatureCapture.profileSigSource();
      // sigSource 跨端点兜底（profileQuery || followingQuery || ...），每环都必须经
      // stripSdkKeys 剥签名键——否则旧 x-secsdk-web-signature 预塞回 URL，页面包装器
      // 不再重签，Argus 按过期签名拒绝（post/profile 已被强制 webSign 校验）。
      // 捕获源里的另一用户标识必须删除：mergeParams 只补不删，残留 sec_user_id/user_id
      // 会让一次请求同时带两个标识，可能查到错误用户或被服务端拒绝。
      const captured = signatureCapture.stripPageKeys(signatureCapture.stripSdkKeys(sigSource));
      if (captured) captured.delete(uid ? "sec_user_id" : "user_id");
      return this.#signedFetch(
        CONFIG.API.PROFILE_OTHER,
        uid ? { user_id: String(uid) } : { sec_user_id: secUid },
        captured,
        { signal: externalSignal },
      );
    }

    // ===== 作者作品拉取 (tools 移植, 侧边栏用) =====

    async fetchAuthorWorks(secUid, startCursor, count, externalSignal) {
      const data = await this.#signedFetch(
        CONFIG.API.POST,
        { sec_user_id: secUid, max_cursor: String(startCursor || 0), count: String(count) },
        signatureCapture.postQuery,
        { signal: externalSignal },
      );
      assertApiOk(data);

      const works = (data.aweme_list || []).map((aw) => workExtractor.transformAwemeItem(aw));
      return {
        works,
        hasMore: hasMoreFlag(data),
        maxCursor: data.max_cursor || (startCursor || 0) + count,
      };
    }

    // ===== 点赞/收藏分页拉取 =====

    // 两分页拉取的公共体：仅端点/捕获缓存源/方法头/附加参数不同（点赞 GET 带 sec_user_id、
    // 收藏 POST urlencoded body）。签名管道见 #signedFetch；此处断言 → aweme_list 映射 →
    // hasMore/cursor 推进，返回 { items, hasMore, cursor, total, ok }。
    async #fetchAwemeListPage({ api, query, params, method, headers, cursor, count, signal }) {
      const data = await this.#signedFetch(api, params, query, { method, headers, signal });
      assertApiOk(data);
      const items = (data.aweme_list || []).map((aw) => workExtractor.transformAwemeItem(aw));
      return {
        items,
        hasMore: hasMoreFlag(data),
        cursor: data.cursor || data.max_cursor || cursor + count,
        total: data.total,
        ok: true,
      };
    }

    async fetchOneFavoritesPage(secUid, cursor, count, signal) {
      return this.#fetchAwemeListPage({
        api: CONFIG.API.FAVORITE,
        query: signatureCapture.favoriteQuery,
        params: {
          sec_user_id: secUid,
          count: String(count),
          max_cursor: String(cursor),
        },
        cursor,
        count,
        signal,
      });
    }

    async fetchOneCollectionPage(cursor, count, signal) {
      return this.#fetchAwemeListPage({
        api: CONFIG.API.COLLECTION,
        query: signatureCapture.collectionQuery,
        params: {
          count: String(count),
          cursor: String(cursor),
        },
        method: "POST",
        headers: {
          "content-type": CONFIG.FORM_CONTENT_TYPE,
        },
        cursor,
        count,
        signal,
      });
    }
  }
  const apiClient = new ApiClient();

  // ---------- ReactionHandler ----------
  // 点赞/收藏状态设置（active=false 取消、true 添加），Tab 模式用 XHR 而非 fetch——
  // a_bogus 签名与 XHR 原型链深度绑定。
  class ReactionHandler {
    #postOne(awemeId, endpoint, active, signal) {
      return new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        if (signal) {
          if (signal.aborted) {
            reject(new Error("CANCELLED"));
            return;
          }
          signal.addEventListener(
            "abort",
            () => {
              xhr.abort();
              reject(new Error("CANCELLED"));
            },
            { once: true },
          );
        }
        const key = apiClient.getSecurityKey();
        xhr.open("POST", endpoint.url);
        xhr.withCredentials = true;
        xhr.setRequestHeader("content-type", CONFIG.CANCEL_CONTENT_TYPE);
        // Referer 属 forbidden header，XHR 无法设置；实际 Referer 由页面上下文决定
        if (key) xhr.setRequestHeader("bd-ticket-guard-ree-public-key", key);
        xhr.onload = () => {
          if (xhr.status >= 200 && xhr.status < 300) {
            resolve();
          } else if (xhr.status === 401 || xhr.status === 403) {
            reject(new Error("AUTH_FAILED"));
          } else {
            reject(new Error("HTTP_" + xhr.status));
          }
        };
        xhr.onerror = () => reject(new Error("NETWORK_ERROR"));
        xhr.onabort = () => reject(new Error("CANCELLED"));
        xhr.send(endpoint.body(awemeId, active));
      });
    }

    cancelOneFavorites(awemeId, signal) {
      return this.#postOne(awemeId, CONFIG.CANCEL.favorites, false, signal);
    }

    cancelOneCollection(awemeId, signal) {
      return this.#postOne(awemeId, CONFIG.CANCEL.collection, false, signal);
    }

    setOneFavorites(awemeId, active, signal) {
      return this.#postOne(awemeId, CONFIG.CANCEL.favorites, active === true, signal);
    }

    setOneCollection(awemeId, active, signal) {
      return this.#postOne(awemeId, CONFIG.CANCEL.collection, active === true, signal);
    }
  }
  const reactionHandler = new ReactionHandler();

  // ---------- SecurityStatus ----------
  // 安全状态查询：汇总签名捕获快照 + hook 状态，供 options 安全面板展示。
  // 展示值剥离 SDK 注入键（修复后签名由页面包装器代签，捕获物只有业务/环境参数有价值）；
  // webSign 标记该端点捕获是否含 x-secsdk-web-signature，用于观察抖音风控策略变化。
  class SecurityStatus {
    #buildSigValue(captured) {
      if (!captured || captured.size === 0) return "";
      return Array.from(captured.entries())
        .filter(([k]) => !SDK_INJECT_KEYS.has(k))
        .map(([k, v]) => `${k}=${v}`)
        .join("&");
    }

    #sigData(captured) {
      const v = this.#buildSigValue(captured);
      return {
        value: v,
        updatedAt: captured && captured.__dyCaptureTime ? captured.__dyCaptureTime : 0,
        captured: !!(captured && captured.size > 0),
        webSign: !!(captured && captured.has("x-secsdk-web-signature")),
      };
    }

    collect() {
      const key = apiClient.getSecurityKey();
      return {
        key,
        keyUpdatedAt: key ? Date.now() : 0,
        signatures: Object.fromEntries(
          CAPTURE_FIELDS.map(([name]) => [name, this.#sigData(signatureCapture.get(name))]),
        ),
        hooks: {
          fetch: !!window.__dyManagerFetchHooked,
          xhr: !!window.__dyManagerXhrHooked,
        },
      };
    }
  }
  const securityStatus = new SecurityStatus();

  // ---------- FetchHook ----------
  // 合并 saver 提取 + tools 签名缓存：hook window.fetch 与 XHR，捕获作品与签名。
  class FetchHook {
    #origFetch = window.fetch;

    install() {
      this.#installFetch();
      this.#installXHR();
    }

    #installFetch() {
      // 对称 #installXHR 的防重复 hook 守卫：扩展重载后同文档双注入时 fetch 被包两层，捕获/签名双发
      if (window.__dyManagerFetchHooked) return;
      window.__dyManagerFetchHooked = true;
      const self = this;
      window.fetch = function (...args) {
        const request = args[0];
        const url = typeof request === "string" ? request : request?.url;
        const options = args[1] || {};
        const isInternal = options._dyInternal === true;
        // 点赞 guard 材料：页面 SDK 把 dtrait/csrf 放在请求头，发请求前顺手记一份
        try {
          guardCapture.noteHeaders(options.headers, url);
          if (request && typeof request === "object" && request.headers) {
            guardCapture.noteHeaders(request.headers, url);
          }
        } catch {
          // 热路径防御：抓头失败绝不影响页面请求
        }
        const parsedUrl =
          !isInternal && url && typeof url === "string" && url.startsWith("http") ? workExtractor.shouldCapture(url) : null;
        return self.#origFetch.apply(this, args).then((response) => {
          if (response.ok && parsedUrl) {
            try {
              signatureCapture.captureFromUrl(url, parsedUrl);
              response.clone().json().then((data) => {
                const works = workExtractor.extractWorksFromResponse(url, data, parsedUrl);
                workExtractor.dispatchWorks(works);
              }).catch(() => {});
            } catch (e) {
              console.warn("[DY] capture works failed:", e);
            }
          } else if (response.ok && !isInternal && url && typeof url === "string" && url.startsWith("http")) {
            // captureFromUrl 整体自包 try/catch（热路径防御单一出处），无需外层再兜
            signatureCapture.captureFromUrl(url);
          }
          return response;
        });
      };
    }

    #installXHR() {
      if (window.__dyManagerXhrHooked) return;
      window.__dyManagerXhrHooked = true;
      const origOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (method, url) {
        this._dyUrl = typeof url === "string" ? url : (url && url.href) || "";
        return origOpen.apply(this, arguments);
      };
      // dtrait/csrf 由页面 SDK 通过 setRequestHeader 写入：包一层记录，形参/返回值保持原样
      if (!window.__dyManagerXhrHeaderHooked) {
        window.__dyManagerXhrHeaderHooked = true;
        const origSetHeader = XMLHttpRequest.prototype.setRequestHeader;
        XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
          try {
            guardCapture.noteHeader(name, value, this._dyUrl || "");
          } catch {
            // 忽略抓头异常，不影响页面请求
          }
          return origSetHeader.apply(this, arguments);
        };
      }
      const origSend = XMLHttpRequest.prototype.send;
      XMLHttpRequest.prototype.send = function () {
        const self = this;
        this.addEventListener("load", function () {
          const u = self._dyUrl;
          if (u && u.includes("/aweme/")) signatureCapture.captureFromUrl(u);
        });
        return origSend.apply(this, arguments);
      };
    }
  }
  const fetchHook = new FetchHook();

  // ---------- ButtonInjector ----------
  // 按钮注入 (saver 现有)：播放器右侧保存按钮 + MutationObserver 兜底。
  class ButtonInjector {
    #observer = null;
    #observerTimer = null;
    #fallbackTimer = null;
    #misses = 0;
    #alignCheckedAt = new WeakMap();
    #fallbackDelay = CONFIG.BUTTON.OBSERVER_FALLBACK;
    #lastAlignChanged = false;

    constructor() {
      // 扩展重载后注入脚本可能在同一文档执行第二次：play 监听与已存推送只绑一次
      if (window.__dyManagerRecordStatusBound) return;
      window.__dyManagerRecordStatusBound = true;
      document.addEventListener("play", (e) => this.#onVideoPlay(e), true);
      document.addEventListener(CONFIG.EVENTS.WORK_SAVED, (e) => this.#onWorkSaved(e));
      // 从 options 改完数据切回抖音页：content 侧缓存已清空，挂载中的按钮同步补查
      document.addEventListener("visibilitychange", () => {
        if (document.hidden) return;
        for (const btn of document.querySelectorAll("." + CONFIG.BUTTON.CLASS_SAVE)) {
          if (btn.dataset.statusFor) this.#refreshStatus(btn, true);
        }
      });
    }

    #getReactFiber(el) {
      for (const key in el) {
        if (key.startsWith("__reactFiber$")) return el[key];
      }
      return null;
    }

    #searchAwemeInfoFromFiber(fiber) {
      function search(f) {
        if (!f) return null;
        if (f.memoizedProps?.awemeInfo) return f.memoizedProps.awemeInfo;
        if (f.memoizedState?.awemeInfo) return f.memoizedState.awemeInfo;
        if (f.return) return search(f.return);
        return null;
      }
      return search(fiber);
    }

    #getAwemeInfoFromButton(btn) {
      const parentFiber = this.#getReactFiber(btn.parentElement);
      if (parentFiber) {
        const info = this.#searchAwemeInfoFromFiber(parentFiber);
        if (info) return info;
      }

      const container = btn.closest(CONFIG.BUTTON.CONTAINER);
      if (container) {
        const containerFiber = this.#getReactFiber(container);
        if (containerFiber) {
          const info = this.#searchAwemeInfoFromFiber(containerFiber);
          if (info) return info;
        }
      }

      return null;
    }

    // ===== 记录状态（作品域 / 候选域角标） =====
    #getFullWork(btn) {
      const awemeInfo = this.#getAwemeInfoFromButton(btn);
      if (!awemeInfo) return null;
      try {
        return workExtractor.extractWorkFromRaw(awemeInfo, { fromFiber: true });
      } catch (_e) {
        return null;
      }
    }

    // 从按钮所在 fiber 重新取当前作品；forceRequest=true 时发起状态请求
    //（content 侧按 TTL 决定即时回包或回源）。同一按钮被 SPA 复用时按 awemeId 变化清空
    // 旧状态，避免旧角标挂到新视频。状态只走角标，按钮不提供 tooltip。
    #refreshStatus(btn, forceRequest) {
      const fullWork = this.#getFullWork(btn);
      if (!fullWork || !fullWork.awemeId) return;

      if (btn.dataset.statusFor !== fullWork.awemeId) {
        btn.dataset.statusFor = fullWork.awemeId;
        btn.dataset.statusState = "";
        btn.classList.remove("is-work-saved", "is-author-candidate");
      }

      // done 状态也要放行：content 侧有 TTL 缓存，未过期时即时回包，过期则顺带补查；
      // 只拦 pending，避免同一条视频重复挂监听
      if (forceRequest && btn.dataset.statusState !== "pending") {
        this.#requestStatus(btn, fullWork);
      }
    }

    #requestStatus(btn, fullWork) {
      btn.dataset.statusState = "pending";
      const requestId = "status_" + Date.now() + "_" + Math.random().toString(36).slice(2);
      let timer = null;
      const onResult = (e) => {
        const d = e.detail || {};
        if (d.requestId !== requestId) return;
        document.removeEventListener(CONFIG.EVENTS.RECORD_STATUS_RESULT, onResult);
        clearTimeout(timer);
        if (btn.dataset.statusFor !== fullWork.awemeId) return; // 视频已切换，结果过期
        if (!d.status) {
          btn.dataset.statusState = "";
          return;
        }
        btn.dataset.statusState = "done";
        this.#applyStatus(btn, d.status);
      };
      document.addEventListener(CONFIG.EVENTS.RECORD_STATUS_RESULT, onResult);
      timer = setTimeout(() => {
        document.removeEventListener(CONFIG.EVENTS.RECORD_STATUS_RESULT, onResult);
        if (btn.dataset.statusState === "pending") btn.dataset.statusState = "";
      }, 5000);
      document.dispatchEvent(
        new CustomEvent(CONFIG.EVENTS.RECORD_STATUS_REQUEST, {
          detail: { requestId, awemeId: fullWork.awemeId, uid: fullWork.uid || "" },
        }),
      );
    }

    #applyStatus(btn, status) {
      const work = status.work || {};
      const author = status.author || {};
      btn.classList.toggle("is-work-saved", !!work.exists);
      btn.classList.toggle("is-author-candidate", !!author.candidate);
    }

    #onVideoPlay(e) {
      const video = e.target;
      if (!video || video.tagName !== "VIDEO") return;
      const container = video.closest(CONFIG.BUTTON.CONTAINER);
      if (!container) return;
      const btn = container.querySelector("." + CONFIG.BUTTON.CLASS_SAVE);
      if (!btn) return;
      // 切换视频/续播都会触发；#refreshStatus 内部按 awemeId 与 pending 状态去重
      this.#refreshStatus(btn, true);
    }

    #onWorkSaved(e) {
      const { awemeId } = e.detail || {};
      if (!awemeId) return;
      for (const btn of document.querySelectorAll("." + CONFIG.BUTTON.CLASS_SAVE)) {
        if (btn.dataset.statusFor !== awemeId) continue;
        btn.classList.add("is-work-saved");
      }
    }

    // ===== 作者入候选（Ctrl/Cmd + 点击保存按钮） =====
    #getAuthorSecUid(btn, fullWork) {
      const awemeInfo = this.#getAwemeInfoFromButton(btn);
      const author = awemeInfo?.authorInfo || awemeInfo?.author || {};
      const direct = String(author.secUid || author.sec_uid || "");
      if (direct) return direct;
      // fiber 偶发缺 sec_uid 时从已生成的作者主页链接兜底
      try {
        const parts = new URL(fullWork?.authorHomeUrl || "").pathname.split("/").filter(Boolean);
        return parts[0] === "user" ? parts[1] || "" : "";
      } catch (_e) {
        return "";
      }
    }

    #requestCandidateImport(btn, fullWork) {
      if (btn.dataset.candidateBusy === "1") return;
      const secUid = this.#getAuthorSecUid(btn, fullWork);
      const awemeId = fullWork?.awemeId || "";
      const nickname = fullWork?.nickname || "";
      const requestId = "candidate_" + Date.now() + "_" + Math.random().toString(36).slice(2);
      btn.dataset.candidateBusy = "1";
      let timer = null;
      const onResult = (e) => {
        const d = e.detail || {};
        if (d.requestId !== requestId) return;
        document.removeEventListener(CONFIG.EVENTS.IMPORT_CANDIDATE_RESULT, onResult);
        clearTimeout(timer);
        btn.dataset.candidateBusy = "";
        if (d.ok && awemeId && btn.dataset.statusFor === awemeId) {
          btn.classList.add("is-author-candidate");
        }
      };
      document.addEventListener(CONFIG.EVENTS.IMPORT_CANDIDATE_RESULT, onResult);
      // 后台入库含 profile + 最近作品两段请求，给足超时；超时只解除按钮锁，content 侧仍会 toast
      timer = setTimeout(() => {
        document.removeEventListener(CONFIG.EVENTS.IMPORT_CANDIDATE_RESULT, onResult);
        btn.dataset.candidateBusy = "";
      }, 35000);
      document.dispatchEvent(
        new CustomEvent(CONFIG.EVENTS.IMPORT_CANDIDATE_REQUEST, {
          detail: { requestId, awemeId, secUid, nickname },
        }),
      );
    }

    #createButton(className, svgContent) {
      const btn = document.createElement("xg-icon");
      btn.className = className;
      btn.innerHTML = `
        <div class="xgplayer-icon">
          <span role="img" class="semi-icon semi-icon-default">${svgContent}</span>
        </div>
      `;
      return btn;
    }

    #injectStyles() {
      if (document.getElementById("dy-saver-styles")) return;
      const style = document.createElement("style");
      style.id = "dy-saver-styles";
      style.textContent = `
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE} {
          cursor: pointer;
          position: relative;
          overflow: visible;
          width: 32px;
          height: 32px;
          /* xg-right-grid 是 flex 容器、默认 align-items: stretch；本按钮写死 32px 高后
             stretch 失效会贴顶，先用 align-self: center 相对行高做基线居中。
             注意：抖音原生图标的视觉中心不一定等于网格几何中心（搜索页原生图标中心
             在 40px 行顶下约 25px，比行中心低约 5px），注入后由 #alignSaveButton()
             量原生可见图形中心，以内联 top 补齐这段差值。 */
          align-self: center;
          display: flex;
          align-items: center;
          justify-content: center;
          /* xgplayer 的跨域样式对本按钮的 margin 优先级更高，这里强制对齐原生图标间距：
             右侧贴齐按钮组边缘，与左侧满屏按钮之间保留 4px */
          margin-left: 4px !important;
          margin-right: 0 !important;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE} .semi-icon {
          display: flex;
          justify-content: center;
          align-items: center;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE} .dy-saver-badge {
          position: absolute;
          display: none;
          pointer-events: none;
          min-width: 14px;
          height: 14px;
          padding: 0;
          border-radius: 8px;
          color: #fff;
          font-size: 9px;
          line-height: 14px;
          font-weight: 600;
          text-align: center;
          z-index: 1;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE} .dy-saver-badge--work {
          top: -2px;
          right: -4px;
          background: #34c759;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE} .dy-saver-badge--author {
          bottom: -2px;
          right: -4px;
          background: #5856d6;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE} .dy-saver-badge--author::after {
          content: "";
          position: absolute;
          inset: 0;
          margin: auto;
          width: 5px;
          height: 5px;
          border-radius: 8px;
          background: #fff;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE}.is-work-saved .dy-saver-badge--work {
          display: block;
        }
        .basePlayerContainer .${CONFIG.BUTTON.CLASS_SAVE}.is-author-candidate .dy-saver-badge--author {
          display: block;
        }
      `;
      (document.head || document.documentElement).appendChild(style);
    }

    #createSaveButton() {
      const btn = this.#createButton(
        CONFIG.BUTTON.CLASS_SAVE,
        `
        <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="1em" height="1em"
          style="font-size:32px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round;">
          <rect x="7" y="7" width="18" height="18" rx="4" style="fill:none"/>
          <path d="M16 12v8M12 16h8"/>
        </svg>`,
      );
      const workBadge = document.createElement("span");
      workBadge.className = "dy-saver-badge dy-saver-badge--work";
      workBadge.textContent = "✓";
      const authorBadge = document.createElement("span");
      authorBadge.className = "dy-saver-badge dy-saver-badge--author";
      authorBadge.textContent = "";
      btn.append(workBadge, authorBadge);

      // 悬停时顺带刷新一次状态角标（不提供任何 tooltip）
      btn.addEventListener("mouseenter", () => {
        this.#refreshStatus(btn, true);
      });
      return btn;
    }

    #onSaveButtonClick(btn, event) {
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();

      const modifier = event.ctrlKey || event.metaKey;
      const awemeInfo = this.#getAwemeInfoFromButton(btn);
      if (!awemeInfo) {
        // fiber 取不到 awemeInfo 时普通点击维持原静默返回；Ctrl/Cmd 仍尝试按作者信息入库
        if (modifier) this.#requestCandidateImport(btn, null);
        return;
      }
      let fullWork = null;
      try {
        fullWork = workExtractor.extractWorkFromRaw(awemeInfo, { fromFiber: true });
      } catch (_e) {
        fullWork = null;
      }
      if (fullWork?.awemeId) btn.dataset.statusFor = fullWork.awemeId;
      if (modifier) {
        this.#requestCandidateImport(btn, fullWork);
        return;
      }
      document.dispatchEvent(new CustomEvent(CONFIG.EVENTS.BUTTON_CLICK, { detail: { fullWork } }));
    }

    // 对齐同排原生图标的实际垂直中心：CSS 的 align-self:center 只能对齐到网格几何中心，
    // 但抖音部分播放器（搜索页）的原生图标整体偏下（40px 行里视觉中心约 25px）。
    // 这里量原生图标可见图形（svg/img）的中心，用内联 top 把本按钮 svg 中心补到同一水平线；
    // 量不到原生图标（尚未渲染/隐藏）时保持 CSS 居中兜底，后续注入扫描会重试。
    // 第一阶段：只读几何，返回待应用的对齐信息；不写 style/dataset、不触发样式失效
    #measureSaveButtonAlign(grid, saveBtn) {
      const now = Date.now();
      if (saveBtn.dataset.alignTop && now - (this.#alignCheckedAt.get(saveBtn) || 0) < 1000) return null;
      let refCenter = null;
      let fallbackCenter = null;
      for (const child of grid.children) {
        if (child === saveBtn) continue;
        const box = child.getBoundingClientRect();
        if (!box.height) continue;
        const glyph = child.querySelector("svg, img");
        if (glyph) {
          const r = glyph.getBoundingClientRect();
          if (r.height) {
            refCenter = r.top + r.height / 2;
            break;
          }
        }
        if (fallbackCenter == null && child.tagName === "XG-ICON") {
          fallbackCenter = box.top + box.height / 2;
        }
      }
      if (refCenter == null) refCenter = fallbackCenter;
      if (refCenter == null) return null;
      const self = (saveBtn.querySelector("svg") || saveBtn).getBoundingClientRect();
      if (!self.height) return null;
      const current = parseFloat(saveBtn.style.top) || 0;
      const next = current + refCenter - (self.top + self.height / 2);
      const key = (Math.round(next * 100) / 100).toFixed(2);
      return { saveBtn, next, key, now };
    }

    // 第二阶段：批量测量完成后统一写样式（相同 key 跳过 style.top 写入，但仍刷新节流戳）
    #applySaveButtonAlign(item) {
      if (!item) return false;
      const { saveBtn, key, now } = item;
      this.#alignCheckedAt.set(saveBtn, now);
      if (saveBtn.dataset.alignTop === key) return false;
      saveBtn.dataset.alignTop = key;
      saveBtn.style.top = `${key}px`;
      return true;
    }

    #injectButtons() {
      const grids = document.querySelectorAll(CONFIG.BUTTON.GRID);
      const toMeasure = [];
      const newButtons = [];
      for (const grid of grids) {
        // 按钮是 grid.prepend 的直接子节点：:scope > 判幂等，避免 $.has() 让选择器
        // 放弃快路径；已注入的 grid 只需重新对齐（播放器尺寸/原生样式变化后自校正）
        const existing = grid.querySelector(`:scope > .${CONFIG.BUTTON.CLASS_SAVE}`);
        if (existing) {
          toMeasure.push([grid, existing]);
          continue;
        }
        const saveBtn = this.#createSaveButton();
        saveBtn.addEventListener("click", (e) => this.#onSaveButtonClick(saveBtn, e));
        grid.prepend(saveBtn);
        toMeasure.push([grid, saveBtn]);
        newButtons.push(saveBtn);
      }
      // 先集中测量完所有容器的 rect，再统一写 style.top，最后刷新状态角标：全程无跨容器读-写交错 reflow
      const measured = toMeasure.map(([g, b]) => this.#measureSaveButtonAlign(g, b));
      let aligned = 0;
      for (const item of measured) {
        if (this.#applySaveButtonAlign(item)) aligned++;
      }
      this.#lastAlignChanged = aligned > 0;
      // 注入即查一次（不依赖播放状态）：视频切换由 play 事件补查，悬停再兜底；
      // 同一 awemeId 在 content 侧有 TTL 缓存，重复容器不会重复回源
      for (const b of newButtons) this.#refreshStatus(b, true);
      return newButtons.length;
    }

    #scheduleInject() {
      // 有 DOM mutation 活动即恢复基础兜底间隔
      this.#fallbackDelay = CONFIG.BUTTON.OBSERVER_FALLBACK;
      if (this.#observerTimer) return;
      const table = CONFIG.BUTTON.OBSERVER_BACKOFF;
      const delay = table[Math.min(this.#misses, table.length - 1)];
      this.#observerTimer = setTimeout(() => {
        this.#observerTimer = null;
        const injected = this.#injectButtons();
        this.#misses = injected > 0 ? 0 : Math.min(this.#misses + 1, table.length - 1);
      }, delay);
    }

    #armFallback() {
      clearTimeout(this.#fallbackTimer);
      const delay = this.#fallbackDelay;
      this.#fallbackTimer = setTimeout(() => {
        this.#fallbackTimer = null;
        const injected = this.#injectButtons();
        // 本次无新注入且未修正任何按钮位置：视为空闲，按 FALLBACK_BACKOFF 阶梯退避（2s→5s→15s→30s）
        const table = CONFIG.BUTTON.FALLBACK_BACKOFF;
        if (injected === 0 && !this.#lastAlignChanged) {
          const idx = table.indexOf(delay);
          this.#fallbackDelay =
            idx >= 0 && idx < table.length - 1 ? table[idx + 1] : Math.min(table[table.length - 1], delay * 2);
        } else {
          this.#fallbackDelay = CONFIG.BUTTON.OBSERVER_FALLBACK;
        }
        this.#armFallback();
      }, delay);
    }

    start() {
      this.#injectStyles();
      this.#injectButtons();

      this.#observer = new MutationObserver(() => {
        // 无条件防抖 + 扫描移入定时器：抖音是重 SPA，childList 批次高频到达，绝大多数
        // 批次与注入无关；扫描去 :has() 后仍按次付费，连续未命中会自适应退避到 250/500ms。
        // 2s 兜底确保极端退避下仍能补注入。
        this.#scheduleInject();
      });
      this.#observer.observe(document, { subtree: true, childList: true });
      this.#armFallback();

      document.addEventListener("visibilitychange", () => {
        if (document.hidden) {
          this.#observer?.disconnect();
          clearTimeout(this.#observerTimer);
          this.#observerTimer = null;
          clearTimeout(this.#fallbackTimer);
          this.#fallbackTimer = null;
          return;
        }
        this.#observer?.observe(document, { subtree: true, childList: true });
        this.#misses = 0;
        this.#fallbackDelay = CONFIG.BUTTON.OBSERVER_FALLBACK;
        this.#injectButtons();
        this.#armFallback();
      });
    }
  }
  const buttonInjector = new ButtonInjector();

  // ---------- EventRouter ----------
  // 请求事件路由：监听 content.js 转发的请求事件，派发结果事件。
  class EventRouter {
    constructor() {
      document.addEventListener(CONFIG.EVENTS.FETCH_WORK_DETAIL_REQUEST, (e) => this.#onFetchWorkDetail(e));
      document.addEventListener(CONFIG.EVENTS.FETCH_DETAIL_REQUEST, (e) => this.#onFetchDetail(e));
      document.addEventListener(CONFIG.EVENTS.FETCH_WORKS_PAGE_REQUEST, (e) => this.#onFetchWorks(e));
      document.addEventListener(CONFIG.EVENTS.FETCH_FOLLOWING_PAGE_REQUEST, (e) => this.#onFetchFollowing(e));
      document.addEventListener(CONFIG.EVENTS.FETCH_PROFILE_OTHER_REQUEST, (e) => this.#onFetchProfileOther(e));
      document.addEventListener(CONFIG.EVENTS.FETCH_FAVORITES_PAGE_REQUEST, (e) => this.#onFetchFavorites(e));
      document.addEventListener(CONFIG.EVENTS.FETCH_COLLECTION_PAGE_REQUEST, (e) => this.#onFetchCollection(e));
      document.addEventListener(CONFIG.EVENTS.CANCEL_ONE_FAVORITES_REQUEST, (e) => this.#onCancelOneFavorites(e));
      document.addEventListener(CONFIG.EVENTS.CANCEL_ONE_COLLECTION_REQUEST, (e) => this.#onCancelOneCollection(e));
      document.addEventListener(CONFIG.EVENTS.SET_ONE_FAVORITES_REQUEST, (e) => this.#onSetOneFavorites(e));
      document.addEventListener(CONFIG.EVENTS.SET_ONE_COLLECTION_REQUEST, (e) => this.#onSetOneCollection(e));
      document.addEventListener("DY_GET_SECURITY_STATUS_REQUEST", (e) => this.#onGetSecurityStatus(e));
      document.addEventListener("DY_REQUEST_BROWSER_FEATURES", (e) => this.#onRequestBrowserFeatures(e));
      document.addEventListener(CONFIG.EVENTS.CAPTURE_FAVORITE_GUARD_REQUEST, (e) => this.#onCaptureFavoriteGuard(e));
    }

    #dispatchResult(eventName, detail) {
      document.dispatchEvent(new CustomEvent(eventName, { detail }));
    }

    // 带任务控制的请求包装（按 requestId 登记 + try/catch/finally）。
    // asyncFn 接收 AbortController，成功后把 result 透传给结果事件。
    #wrapTask(requestId, eventName, asyncFn) {
      const controller = new AbortController();
      taskController.track(requestId, () => controller.abort());
      return asyncFn(controller)
        .then((result) => this.#dispatchResult(eventName, { requestId, ...result }))
        .catch((e) => this.#dispatchResult(eventName, { requestId, ok: false, error: e.message }))
        .finally(() => taskController.track(requestId, null));
    }

    // 不带任务控制的请求包装（FETCH_DETAIL 为保存补链/侧栏取详情，不参与任务取消）
    #wrapRequest(requestId, eventName, asyncFn) {
      return asyncFn()
        .then((result) => this.#dispatchResult(eventName, { requestId, ...result }))
        .catch((e) => this.#dispatchResult(eventName, { requestId, error: e.message }));
    }

    #onFetchWorkDetail(e) {
      const { requestId, awemeId } = e.detail || {};
      if (!requestId || !awemeId) return;
      this.#wrapTask(requestId, CONFIG.EVENTS.FETCH_WORK_DETAIL_RESULT, (controller) =>
        // 请求成功但详情为空（作品已删除/不可见）也回 ok:true：调用方据此区分「真失效」与
        // 网络/解析异常（异常走 #wrapTask 的 catch，带 error）——校准分流只把前者移回收站
        apiClient.fetchOneDetail(awemeId, controller).then((work) => ({ work: work || null, ok: true })),
      );
    }

    #onFetchDetail(e) {
      const { awemeId, requestId } = e.detail || {};
      if (!awemeId || !requestId) return;
      this.#wrapRequest(requestId, CONFIG.EVENTS.FETCH_DETAIL_RESULT, () =>
        apiClient.fetchOneDetail(awemeId).then((work) => ({ work: work || null })),
      );
    }

    #onFetchWorks(e) {
      const detail = e.detail || {};
      if (!detail.requestId) return;
      // 作者作品分页也是长任务（入库翻页），必须接入任务控制才能取消/暂停在途页
      this.#wrapTask(detail.requestId, CONFIG.EVENTS.FETCH_WORKS_PAGE_RESULT, async (controller) => {
        const result = await apiClient.fetchAuthorWorks(
          detail.secUid,
          detail.maxCursor || 0,
          detail.count,
          controller.signal,
        );
        return { works: result.works, hasMore: result.hasMore, maxCursor: result.maxCursor };
      });
    }

    #onFetchFollowing(e) {
      const { requestId, secUid, offset, count } = e.detail || {};
      if (!requestId || !secUid) return;
      const sigSource =
        signatureCapture.followingQuery ||
        signatureCapture.postQuery ||
        signatureCapture.favoriteQuery ||
        signatureCapture.collectionQuery;
      if (!sigSource) {
        this.#dispatchResult(CONFIG.EVENTS.FETCH_FOLLOWING_PAGE_RESULT, { requestId, ok: false, error: "NO_SIGNATURE" });
        return;
      }
      const realSecUid = secUid === "self" ? signatureCapture.resolveSelfSecUid() : secUid;
      if (!realSecUid) {
        this.#dispatchResult(CONFIG.EVENTS.FETCH_FOLLOWING_PAGE_RESULT, { requestId, ok: false, error: "NO_SIGNATURE" });
        return;
      }
      this.#wrapTask(requestId, CONFIG.EVENTS.FETCH_FOLLOWING_PAGE_RESULT, async (controller) => {
        const data = await apiClient.fetchFollowingPage(realSecUid, offset || 0, count, controller.signal);
        assertApiOk(data);
        const items = (data.followings || []).map((item) => ({
          uid: String(item.uid || ""),
          nickname: item.nickname || "未知",
          avatarLarger: (item.avatar_larger && item.avatar_larger.url_list && item.avatar_larger.url_list[0]) || "",
          // 作品数不再取自关注列表（滞后快照），字段占位为 0，仅由 profile/other 校准写入
          awemeCount: 0,
          // 最近更新日期：与 background formatFollowing 同款占位，仅由校准阶段写入
          lastUpdateAt: 0,
          profileUrl: "https://www.douyin.com/user/" + (item.sec_uid || ""),
        }));
        const hasMore = hasMoreFlag(data);
        return {
          ok: true,
          items,
          hasMore,
          cursor: (offset || 0) + count,
          total: data.total,
        };
      });
    }

    #onFetchProfileOther(e) {
      const { requestId, secUid, uid } = e.detail || {};
      if (!requestId || (!secUid && !uid)) return;
      const sigSource = signatureCapture.profileSigSource();
      if (!sigSource) {
        this.#dispatchResult(CONFIG.EVENTS.FETCH_PROFILE_OTHER_RESULT, { requestId, ok: false, error: "NO_SIGNATURE" });
        return;
      }
      this.#wrapTask(requestId, CONFIG.EVENTS.FETCH_PROFILE_OTHER_RESULT, async (controller) => {
        const data = await apiClient.fetchProfileOther({ secUid, uid }, controller.signal);
        assertApiOk(data);
        const user = data.user || {};
        // 作品数供 CALIBRATE_FOLLOWING / CALIBRATE_CANDIDATE 使用；档案字段供候选域入库
        //（IMPORT_CANDIDATE）与 uid 反查（RESOLVE_USER_PROFILE）使用，扁平化抽取与
        // background 侧 #fetchProfileUser 独立分支保持一致
        return {
          ok: true,
          awemeCount: user.aweme_count || 0,
          nickname: user.nickname || "",
          uniqueId: user.unique_id || "",
          avatarLarger: ((user.avatar_larger && user.avatar_larger.url_list) || [])[0] || "",
          uid: String(user.uid || ""),
          secUid: user.sec_uid || "",
        };
      });
    }

    #onFetchFavorites(e) {
      const { requestId, secUid, cursor, count } = e.detail || {};
      if (!requestId || !secUid) return;
      if (!signatureCapture.favoriteQuery) {
        this.#dispatchResult(CONFIG.EVENTS.FETCH_FAVORITES_PAGE_RESULT, { requestId, ok: false, error: "NO_SIGNATURE" });
        return;
      }
      const realSecUid = secUid === "self" ? signatureCapture.resolveSelfSecUid() : secUid;
      if (!realSecUid) {
        this.#dispatchResult(CONFIG.EVENTS.FETCH_FAVORITES_PAGE_RESULT, { requestId, ok: false, error: "NO_SIGNATURE" });
        return;
      }
      this.#wrapTask(requestId, CONFIG.EVENTS.FETCH_FAVORITES_PAGE_RESULT, (controller) =>
        apiClient.fetchOneFavoritesPage(realSecUid, cursor || 0, count, controller.signal),
      );
    }

    #onFetchCollection(e) {
      const { requestId, cursor, count } = e.detail || {};
      if (!requestId) return;
      if (!signatureCapture.collectionQuery) {
        this.#dispatchResult(CONFIG.EVENTS.FETCH_COLLECTION_PAGE_RESULT, { requestId, ok: false, error: "NO_SIGNATURE" });
        return;
      }
      this.#wrapTask(requestId, CONFIG.EVENTS.FETCH_COLLECTION_PAGE_RESULT, (controller) =>
        apiClient.fetchOneCollectionPage(cursor || 0, count, controller.signal),
      );
    }

    #onCancelOneFavorites(e) {
      const { requestId, awemeId } = e.detail || {};
      if (!requestId || !awemeId) return;
      this.#wrapTask(requestId, CONFIG.EVENTS.CANCEL_ONE_FAVORITES_RESULT, (controller) =>
        reactionHandler.cancelOneFavorites(awemeId, controller.signal).then(() => ({ ok: true })),
      );
    }

    #onCancelOneCollection(e) {
      const { requestId, awemeId } = e.detail || {};
      if (!requestId || !awemeId) return;
      this.#wrapTask(requestId, CONFIG.EVENTS.CANCEL_ONE_COLLECTION_RESULT, (controller) =>
        reactionHandler.cancelOneCollection(awemeId, controller.signal).then(() => ({ ok: true })),
      );
    }

    #onSetOneFavorites(e) {
      const { requestId, awemeId, active } = e.detail || {};
      if (!requestId || !awemeId) return;
      this.#wrapTask(requestId, CONFIG.EVENTS.SET_ONE_FAVORITES_RESULT, (controller) =>
        reactionHandler.setOneFavorites(awemeId, active === true, controller.signal).then(() => ({ ok: true })),
      );
    }

    #onSetOneCollection(e) {
      const { requestId, awemeId, active } = e.detail || {};
      if (!requestId || !awemeId) return;
      this.#wrapTask(requestId, CONFIG.EVENTS.SET_ONE_COLLECTION_RESULT, (controller) =>
        reactionHandler.setOneCollection(awemeId, active === true, controller.signal).then(() => ({ ok: true })),
      );
    }

    #onGetSecurityStatus(e) {
      const { requestId } = e.detail || {};
      this.#dispatchResult("DY_GET_SECURITY_STATUS_RESULT", { requestId, status: securityStatus.collect() });
    }

    #onRequestBrowserFeatures(e) {
      const features = apiClient.collectBrowserFeatures();
      this.#dispatchResult("DY_CAPTURE_BROWSER_FEATURES_REFRESH", { features, requestId: e.detail?.requestId });
    }

    // 点赞 tg 签名材料：localStorage 里的 sign data/cert key + GuardCapture 最近一次 dtrait/csrf。
    // 读取失败不抛异常，统一用 error 码回传，由 background 归一成设置页可读提示。
    #onCaptureFavoriteGuard(e) {
      const requestId = e.detail?.requestId;
      if (!requestId) return;
      const materials = guardCapture.readMaterials();
      const error = !materials.signKey ? "NO_SIGN_KEY" : !materials.dtrait ? "NO_DTRAIT" : "";
      this.#dispatchResult(CONFIG.EVENTS.CAPTURE_FAVORITE_GUARD_RESULT, {
        requestId,
        ...materials,
        error,
      });
    }
  }
  const eventRouter = new EventRouter();

  // ---------- 启动 ----------
  fetchHook.install();
  const start = () => {
    document.dispatchEvent(
      new CustomEvent(CONFIG.EVENTS.CAPTURE_BROWSER_FEATURES, { detail: apiClient.collectBrowserFeatures() }),
    );
    guardPush.start();
    buttonInjector.start();
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start);
  else start();
})();
