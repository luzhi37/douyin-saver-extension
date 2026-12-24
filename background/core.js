// background/core.js — 共享基础：全局配置 + 五域映射 + 纯函数 + 格式化 + 运行时配置

import { MSSDK_STR_DATA } from "./identity/crypto.js";
import { BATCH_KINDS, RUNTIME_DEFAULTS, migrateLegacyRuntimeConfig } from "../shared/runtime-defaults.js";
import {
  GRID_FIRST_PAGE_SIZE,
  GRID_FIRST_PAGE_SIZE_LIMIT,
  GRID_PAGE_SIZE,
  EXPORT_CHUNK_CHARS,
  TRANSFER_SESSION_TTL,
  EXPORT_BATCH_KEYS,
} from "../shared/limits.js";
import { URL_BASE, tabUrl, profileUrl as buildProfileUrl } from "../shared/douyin-urls.js";
import { STORAGE_KEYS, DEFAULT_GROUPS, GROUP_IDS, DOMAINS, WORK_RECORD_DOMAINS, AUTHOR_RECORD_DOMAINS } from "../shared/domains.js";
// identity/independent-client.js 单向依赖本文件的 CONFIG；本模块不反向引用，避免无意义的循环依赖。

// ---------- DNR 头模板 ----------
// 同源 POST 端点（listcollection / collect）要求的 fetch 元数据。真实同源请求不带 Origin，
// 故只补 Sec-Fetch-*；Referer 对齐收藏 tab（页面同款）。
const SAME_ORIGIN_HEADERS = Object.freeze([
  { header: "Sec-Fetch-Site", operation: "set", value: "same-origin" },
  { header: "Sec-Fetch-Mode", operation: "set", value: "cors" },
  { header: "Sec-Fetch-Dest", operation: "set", value: "empty" },
  { header: "Accept-Language", operation: "set", value: "zh-CN,zh;q=0.9" },
  { header: "Referer", operation: "set", value: tabUrl("collections") },
]);

// rule 4/5 只有 urlFilter 与 resourceTypes 不同；priority 2 覆盖 rule 3 的 remove
const sameOriginRule = (id, urlFilter, resourceTypes = ["xmlhttprequest"]) => ({
  id,
  priority: 2,
  condition: {
    urlFilter,
    resourceTypes,
    excludedInitiatorDomains: ["www.douyin.com", "douyin.com"],
  },
  action: { type: "modifyHeaders", requestHeaders: [...SAME_ORIGIN_HEADERS] },
});

// rule 3：剥离 SW 跨域请求的 fetch 元数据，伪装成页面同源
const STRIP_FETCH_HEADERS = Object.freeze([
  { header: "Sec-Fetch-Site", operation: "remove" },
  { header: "Sec-Fetch-Mode", operation: "remove" },
  { header: "Sec-Fetch-Dest", operation: "remove" },
  { header: "Sec-Fetch-User", operation: "remove" },
  { header: "Sec-Fetch-Storage-Access", operation: "remove" },
  { header: "Origin", operation: "remove" },
  { header: "Accept-Language", operation: "remove" },
  { header: "Accept-Encoding", operation: "set", value: "gzip, deflate" },
  { header: "Referer", operation: "set", value: "https://www.douyin.com/" },
]);

// ---------- config ----------
const CONFIG = {
  // 存储键 / 域分类 / 默认分组的唯一来源是 shared/domains.js，这里仅别名挂载，
  // 既有 CONFIG.xxx 消费点保持不变
  STORAGE_KEYS,
  // 作者档案型域：复用同一 6 字段记录结构（uid/nickname/avatarLarger/awemeCount/profileUrl/lastUpdateAt）
  // 与合并语义；followings=账号原生关注镜像，
  // candidates=扩展自建候选作者池（数据来源不同、生命周期独立）
  AUTHOR_RECORD_DOMAINS,
  // 作品型三域（存储结构与 mergeWork 语义一致；作者数分页索引也只建在这三个域）
  WORK_RECORD_DOMAINS,
  // 各域默认分组（全部 → 未分组），消费处通过 .map 拷贝，避免原地改写污染共享引用
  DEFAULT_GROUPS,
  DNR_RULES: [
    {
      id: 1,
      priority: 1,
      condition: {
        urlFilter: "douyinvod.com",
        resourceTypes: ["media", "image", "xmlhttprequest"],
      },
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          {
            header: "Referer",
            operation: "set",
            value: "https://www.douyin.com/",
          },
          {
            header: "Origin",
            operation: "set",
            value: "https://www.douyin.com",
          },
        ],
      },
    },
    {
      id: 2,
      priority: 1,
      condition: {
        urlFilter: "douyinpic.com",
        resourceTypes: ["image", "xmlhttprequest"],
      },
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          {
            header: "Referer",
            operation: "set",
            value: "https://www.douyin.com/",
          },
        ],
      },
    },
    {
      id: 3,
      priority: 1,
      condition: {
        urlFilter: "||douyin.com/aweme/v1/web/",
        resourceTypes: ["xmlhttprequest", "other"],
        excludedInitiatorDomains: ["www.douyin.com", "douyin.com"],
      },
      action: {
        type: "modifyHeaders",
        requestHeaders: [...STRIP_FETCH_HEADERS],
      },
    },
    // 收藏扫描（listcollection）是独立模式唯一的 POST 端点，要求同源 fetch 元数据（缺则 403）；
    // 取消收藏（collect）同理。rule 3 会剥离这些头，故本规则 priority 2 覆盖它。
    // 注意：真实同源请求【不带 Origin】，绝不可 set Origin（会被 WAF 拦截）。
    sameOriginRule(4, "||douyin.com/aweme/v1/web/aweme/listcollection/", ["xmlhttprequest", "other"]),
    sameOriginRule(5, "||douyin.com/aweme/v1/web/aweme/collect/"),
    {
      // mssdk 兑换 msToken：SW 发起时 Origin 是 chrome-extension://...；且 fetch 的 headers
      // 里设 Referer 属 forbidden header，会被浏览器静默忽略。服务端校验这两头 → 拒签
      // （表现为 mintMsToken 拿不到 Set-Cookie，静默走随机兜底）。DNR 层直接改写为抖音
      // 页面同款值；排除 douyin 页面自身发起的兑换请求（页面 SDK 原生行为不动）。
      id: 7,
      priority: 1,
      condition: {
        urlFilter: "||mssdk.bytedance.com/",
        resourceTypes: ["xmlhttprequest", "other"],
        excludedInitiatorDomains: ["www.douyin.com", "douyin.com"],
      },
      action: {
        type: "modifyHeaders",
        requestHeaders: [
          { header: "Origin", operation: "set", value: "https://www.douyin.com" },
          { header: "Referer", operation: "set", value: "https://www.douyin.com/" },
        ],
      },
    },
  ],
  URL_BASE,
  TIMEOUT: {
    REQUEST: RUNTIME_DEFAULTS.timeoutRequest,
    SECURITY_STATUS: RUNTIME_DEFAULTS.timeoutSecurityStatus,
  },
  DELAY: {
    syncWorks: { MIN: RUNTIME_DEFAULTS.syncWorksDelayMin, MAX: RUNTIME_DEFAULTS.syncWorksDelayMax },
    syncFollowings: { MIN: RUNTIME_DEFAULTS.syncFollowingsDelayMin, MAX: RUNTIME_DEFAULTS.syncFollowingsDelayMax },
    syncFavorites: { MIN: RUNTIME_DEFAULTS.syncFavoritesDelayMin, MAX: RUNTIME_DEFAULTS.syncFavoritesDelayMax },
    syncCollection: { MIN: RUNTIME_DEFAULTS.syncCollectionDelayMin, MAX: RUNTIME_DEFAULTS.syncCollectionDelayMax },
    cancelFavorites: { MIN: RUNTIME_DEFAULTS.cancelFavoritesDelayMin, MAX: RUNTIME_DEFAULTS.cancelFavoritesDelayMax },
    cancelCollection: { MIN: RUNTIME_DEFAULTS.cancelCollectionDelayMin, MAX: RUNTIME_DEFAULTS.cancelCollectionDelayMax },
    // 作者作品入库翻页延迟（author-works-import 共用循环壳；曾错用 syncFavorites 键，
    // 域词对齐后延迟键一律按业务链路命名，不跨链路借用）
    importWorks: { MIN: RUNTIME_DEFAULTS.importWorksDelayMin, MAX: RUNTIME_DEFAULTS.importWorksDelayMax },
    // 校准两域独立延迟档：一位作者 = profile + 作品第一页两个请求，单元间节奏可单独调
    calibrateFollowings: {
      MIN: RUNTIME_DEFAULTS.calibrateFollowingsDelayMin,
      MAX: RUNTIME_DEFAULTS.calibrateFollowingsDelayMax,
    },
    calibrateCandidates: {
      MIN: RUNTIME_DEFAULTS.calibrateCandidatesDelayMin,
      MAX: RUNTIME_DEFAULTS.calibrateCandidatesDelayMax,
    },
    // 点赞/收藏详情校准：与扫描列表的延迟档分离（校准逐条取详情，一次一条请求）
    calibrateFavorites: {
      MIN: RUNTIME_DEFAULTS.calibrateFavoritesDelayMin,
      MAX: RUNTIME_DEFAULTS.calibrateFavoritesDelayMax,
    },
    calibrateCollections: {
      MIN: RUNTIME_DEFAULTS.calibrateCollectionsDelayMin,
      MAX: RUNTIME_DEFAULTS.calibrateCollectionsDelayMax,
    },
  },
  // 批次休息：每个任务 kind 独立一套（互不影响）。SIZE = 累计 API 请求数（扫描/入库
  // 按页计 1、取消按条计 1、校准按一位作者的两个请求计 2）；累计达标后在单元边界
  // 暂停 PAUSE_MIN~MAX 毫秒。运行时由 runtimeConfig.apply 按 kind 表驱动叠加。
  BATCH: Object.fromEntries(
    BATCH_KINDS.map((kind) => [
      kind,
      {
        SIZE: RUNTIME_DEFAULTS[`${kind}BatchSize`],
        PAUSE_MIN: RUNTIME_DEFAULTS[`${kind}BatchPauseMin`],
        PAUSE_MAX: RUNTIME_DEFAULTS[`${kind}BatchPauseMax`],
      },
    ]),
  ),
  // 校准每批处理量：五个校准任务各自独立（作品/点赞/收藏 = 一次 SYNC_WORKS 的条目上限；
  // 关注/候选 = 一次作者校准的任务上限）。与 BATCH.SIZE（批间休息请求数）语义不同。
  CALIBRATE: {
    WORKS: RUNTIME_DEFAULTS.calibrateRunLimit,
    FAVORITES: RUNTIME_DEFAULTS.calibrateFavoritesRunLimit,
    COLLECTIONS: RUNTIME_DEFAULTS.calibrateCollectionsRunLimit,
    FOLLOWINGS: RUNTIME_DEFAULTS.calibrateFollowingsRunLimit,
    CANDIDATES: RUNTIME_DEFAULTS.calibrateCandidatesRunLimit,
  },
  SYNC: {
    KEEPALIVE_INTERVAL: RUNTIME_DEFAULTS.syncKeepaliveInterval,
    RETRY_MAX: RUNTIME_DEFAULTS.syncRetryMax,
    // 四族长任务统一分块确认写块大小（扫描 upsert / 取消 deleteBatch / 同步 patchWorks /
    // 作者入库 mergeAndSave）：每累计 N 条单事务静默落库，写后释放缓冲；设置面板
    // scanChunkSize 可配正整数、不设上下限（过大单事务内存/取消残差增大，过小事务频繁）
    SCAN_CHUNK: RUNTIME_DEFAULTS.scanChunkSize,
    // 限速退避：RATE_LIMITED / HTTP 429 不再立刻终止整批，先退避重试同一条；
    // 连续命中达到上限才熔断（此时账号大概率已被风控，继续请求只会更糟）
    RATE_LIMIT_RETRY_MAX: 3,
    RATE_LIMIT_BACKOFF: 5000,
    RATE_LIMIT_BACKOFF_MAX: 30000,
  },
  GROUPS: {
    ID_PREFIX: "custom_",
    DEFAULT_ID: GROUP_IDS.UNCATEGORIZED,
  },
  // 自动备份（docs/08 §9）：前三项由 runtimeConfig.apply 叠加，其余为固定内部值。
  // FILE_PREFIX 是备份文件名前缀：备份走页面级下载，只能落在下载目录根部，靠它与手动导出
  // 文件（<domain>-<日期>.json）区分。LOSS_* 是「疑似丢库」判定——上次备份条数 ≥
  // LOSS_MIN_COUNT 且现在不足其 LOSS_RATIO 倍即判定；RECOVERY_DELAY_MS 是已暂停域每次
  // 写入后隔多久复查条数（尾部去抖：每次写入重置计时器，静默满才查，忙时顺延）。RETRY_* 是落盘失败后的退避；
  // MAX_ATTEMPTS 内失败到顶后停排，等新写入或手动「立即备份」再试，避免坏环境里无间隔空转
  BACKUP: {
    ENABLED: RUNTIME_DEFAULTS.backupEnabled,
    QUIET_MS: RUNTIME_DEFAULTS.backupQuietSec * 1000,
    KEEP: RUNTIME_DEFAULTS.backupKeep,
    FILE_PREFIX: "备份-",
    KEEPALIVE_MS: 20000, // 须短于 SW 空闲回收阈值（对齐 TaskRegistry.QUEUE_KEEPALIVE_MS）
    LOSS_MIN_COUNT: 20,
    LOSS_RATIO: 0.5,
    RECOVERY_DELAY_MS: 2000,
    RETRY_MS: 5 * 60000,
    MAX_ATTEMPTS: 6,
    WRITE_TIMEOUT_MS: 5 * 60000,
  },
  PAGE: {
    // 页大小键沿用 API 词：FAVORITE=点赞扫描（favorite 端点）、COLLECTION=收藏扫描（listcollection 端点）、POST=作者作品（post 端点）
    FAVORITE: 20,
    COLLECTION: 20,
    POST: 20,
    FOLLOWING: 20,
    // 网格渐进加载续页大小：keyset 游标串行依赖上一页末键，页间无法并行——吞吐靠加大
    // 页体摊薄每页固定开销（事务建立 + 消息往返）。默认 1000 条 ≈ 1-2MB/页；
    // 2026-12-11 起固定内部值，搜索框计数也按此步长增长。
    GRID: GRID_PAGE_SIZE,
    // 网格首屏页大小：首帧只等首屏配置条数（默认 600，设置「性能 → 加载」
    // 可改，runtimeConfig.apply 覆盖；与活动 DOM 上限独立配置），余页继续按 GRID 续传。
    // 万级域切域的首屏等待从「整页千级条的游标读取 + MB 级消息克隆」
    // 降到首屏配置条；keyset 游标 / hasMore / 首页 total 语义不变
    GRID_FIRST: GRID_FIRST_PAGE_SIZE,
  },
  // 作者数排序视图：SW 内存 LRU 上限。stats 模式视图只含 A 条作者排名（不再是 N 个 id）；
  // legacy 模式（空 uid / 类型混杂旧库）仍为完整内存视图。固定内部值，2026-12-11 移出设置。
  AUTHOR_VIEW_CACHE_MAX: 3,
  // 导入分块落库块大小：单事务 10 万级 put 会长时间独占 SW 的 IndexedDB——按块
  // mergeAndSave，块边界即 importData 任务坞 checkpoint（followings 域不分块，记录小单遍即可）
  IMPORT_CHUNK: RUNTIME_DEFAULTS.importChunkSize,
  // 导入导出消息分块：单条 chrome.runtime 消息硬上限 64MiB——导出按 EXPORT_CHUNK_CHARS
  // 分块拉取（键快照/导入缓冲会话 TRANSFER_SESSION_TTL 过期、块内按 EXPORT_BATCH_KEYS
  // 逐批 getBatch）；导入分块阈值/块大小由 options 侧按 shared/limits.js 执行，
  // SW 只按 transferId 缓冲。
  EXPORT_CHUNK_CHARS,
  TRANSFER_SESSION_TTL,
  EXPORT_BATCH_KEYS,
  // STORE_CHANGED 广播的点变化阈值：changed ≤ UPSERTS_MAX 时携带合并后记录（upserts），
  // options 局部应用；超过则发无载荷广播走整刷收口（批量变化逐条局部更新反而 thrash）。
  // 固定内部值，2026-12-11 移出设置。
  BROADCAST: {
    UPSERTS_MAX: 8,
  },
  WEBID_API: "https://mcs.zijieapi.com/webid",
  WEBID_QUERY: "aid=6383&sdk_version=5.1.18_zip&device_platform=web",
  MSSDK: {
    API: "https://mssdk.bytedance.com/web/common",
    STR_DATA: MSSDK_STR_DATA,
  },
  AWEME_TYPE_NOTE: 68,
  // 端点常量引用抖音 API 路径原文，命名沿用端点词：listcollection 端点=收藏列表
  //（收藏域键为 collections、链路词为 collection）。favorite 端点是点赞列表：
  // Tab 模式经页面请求自然捕获；独立模式用 sec_user_id + max_cursor 直连分页
  //（2026-12-09 实测 20 页/290 条无 Turing，见 tests/like_test/2026-12-09-复核.md）
  API: {
    FOLLOWING: "/aweme/v1/web/user/following/list",
    PROFILE_OTHER: "/aweme/v1/web/user/profile/other/",
    FAVORITE: "/aweme/v1/web/aweme/favorite/",
    COLLECTION: "/aweme/v1/web/aweme/listcollection/",
    DETAIL: "/aweme/v1/web/aweme/detail/",
    POST: "/aweme/v1/web/aweme/post/",
  },
  // Argus webSign 策略盐（页面 secsdk 动态策略常量，实测跨会话稳定；若服务端
  // 更新策略版本导致换盐，独立模式收藏扫描将重新出现 Signature Not Found）
  WEB_SIGN_SALT: "A96D855A08C0A9707F8BEF0D9A527E4E",
  CANCEL: {
    // 点赞 digg 端点：独立模式依赖 favorite-guard 的 tg 签名材料 + 页面抓取的 dtrait，
    // 按 path + 当前秒现签 bd-ticket-guard-client-data（见 identity/favorite-guard.js）；
    // Tab 模式仍走 inject 侧 XHR（a_bogus 与 XHR 原型链绑定，见 docs/06-tab-mode.md）。
    // body(id, active) 的 active=false 取消（type=0）、true 点赞（type=1）
    favorites: {
      api: "/aweme/v1/web/commit/item/digg/",
      body: (id, active = false) =>
        "aweme_id=" + encodeURIComponent(id) + "&item_type=0&type=" + (active ? 1 : 0),
      type: "application/x-www-form-urlencoded",
      referrer: "https://www.douyin.com/",
    },
    // 收藏 collect 端点双模均通（侧边栏卡片与批量取消共用）。键沿用 API 词 collection
    //（与 CANCEL_COLLECTION 消息对齐）；body(id, active) 的 active=false 取消（action=0）、
    // true 收藏（action=1）
    collection: {
      url: "https://www.douyin.com/aweme/v1/web/aweme/collect/?aid=6383",
      body: (id, active = false) => "action=" + (active ? 1 : 0) + "&aweme_id=" + id + "&aweme_type=0",
      type: "application/x-www-form-urlencoded",
      referrer: tabUrl("collections"),
    },
  },
  DOUYIN_URL_PATTERN: "*://*.douyin.com/*",
  DOUYIN_EXCLUDE_DOMAIN: "creator.douyin.com",
  FATAL_ERRORS: new Set([
    "NO_DOUYIN_TAB",
    "TAB_QUERY_FAILED",
    "NO_LISTENER",
    "EMPTY_RESPONSE",
    "RATE_LIMITED",
    "CANCELLED",
    "NO_BROWSER_FEATURES",
  ]),
};

// 五域结构即 shared/domains.js 的事实表；字段名由该模块定义
// （storeName / groupsName / defaultGroups / itemKey / idField / idToString）。
const DOMAIN_CONFIG = DOMAINS;

// ---------- runtimeConfig ----------
// 对标 options/core.js 的同名对象：从 chrome.storage.local 读取运行时配置并叠加进 CONFIG。
const runtimeConfig = {
  KEY: "runtimeConfig",
  // 默认运行配置：与 options/core.js 共用 shared/runtime-defaults.js（单一事实来源）。
  // 仅在首次安装时写入 chrome.storage.local 作为种子；后续 RELOAD_CONFIG 覆盖写入可变 CONFIG。
  DEFAULTS: { ...RUNTIME_DEFAULTS },
  async load() {
    const stored = await chrome.storage.local.get(this.KEY);
    // 旧全局 syncBatch* → syncWorksBatch* 的内存迁移（保存后旧键自然淘汰）
    const cfg = migrateLegacyRuntimeConfig(stored[this.KEY]);
    if (!cfg) {
      await chrome.storage.local.set({ [this.KEY]: { ...this.DEFAULTS } });
      return { ...this.DEFAULTS };
    }
    return { ...this.DEFAULTS, ...cfg };
  },
  // 把一份配置对象叠加进可变 CONFIG
  apply(cfg) {
    CONFIG.TIMEOUT.REQUEST = cfg.timeoutRequest ?? CONFIG.TIMEOUT.REQUEST;
    CONFIG.TIMEOUT.SECURITY_STATUS = cfg.timeoutSecurityStatus ?? CONFIG.TIMEOUT.SECURITY_STATUS;
    // 延迟档键名与 RUNTIME_DEFAULTS 严格遵循 <kind>DelayMin/Max 规则，表驱动（新增档自动纳入）
    for (const kind of Object.keys(CONFIG.DELAY)) {
      CONFIG.DELAY[kind] = {
        MIN: cfg[kind + "DelayMin"] ?? CONFIG.DELAY[kind].MIN,
        MAX: cfg[kind + "DelayMax"] ?? CONFIG.DELAY[kind].MAX,
      };
    }
    // 批次休息：每个任务 kind 各自独立，键名 <kind>BatchSize / BatchPauseMin / BatchPauseMax
    for (const kind of Object.keys(CONFIG.BATCH)) {
      const cur = CONFIG.BATCH[kind];
      CONFIG.BATCH[kind] = {
        SIZE: cfg[`${kind}BatchSize`] ?? cur.SIZE,
        PAUSE_MIN: cfg[`${kind}BatchPauseMin`] ?? cur.PAUSE_MIN,
        PAUSE_MAX: cfg[`${kind}BatchPauseMax`] ?? cur.PAUSE_MAX,
      };
    }
    CONFIG.SYNC.KEEPALIVE_INTERVAL = cfg.syncKeepaliveInterval ?? CONFIG.SYNC.KEEPALIVE_INTERVAL;
    CONFIG.SYNC.RETRY_MAX = cfg.syncRetryMax ?? CONFIG.SYNC.RETRY_MAX;
    CONFIG.SYNC.SCAN_CHUNK = Math.max(
      1,
      Math.floor(Number(cfg.scanChunkSize) || CONFIG.SYNC.SCAN_CHUNK),
    );
    // 网格首屏页大小跟随 options「性能 → 加载」设置：首帧只等配置条数，余页仍按
    // PAGE.GRID 续传；非法值回落到 shared/limits.js 的 GRID_FIRST_PAGE_SIZE(600)，
    // 超过上限钳到 GRID_FIRST_PAGE_SIZE_LIMIT——单页物化不能逼近 64MiB 消息边界。
    // 与 gridMountMax 独立：首屏不需要等于活动 DOM 上限。
    const gridFirstPageSize = Number(cfg.gridFirstPageSize);
    CONFIG.PAGE.GRID_FIRST =
      Number.isFinite(gridFirstPageSize) && gridFirstPageSize >= 1
        ? Math.min(GRID_FIRST_PAGE_SIZE_LIMIT, Math.floor(gridFirstPageSize))
        : GRID_FIRST_PAGE_SIZE;
    // 五个校准任务各自的上限；非法值在任务侧再钳制，避免坏配置直接进入循环
    CONFIG.CALIBRATE.WORKS = cfg.calibrateRunLimit ?? CONFIG.CALIBRATE.WORKS;
    CONFIG.CALIBRATE.FAVORITES = cfg.calibrateFavoritesRunLimit ?? CONFIG.CALIBRATE.FAVORITES;
    CONFIG.CALIBRATE.COLLECTIONS =
      cfg.calibrateCollectionsRunLimit ?? CONFIG.CALIBRATE.COLLECTIONS;
    CONFIG.CALIBRATE.FOLLOWINGS = cfg.calibrateFollowingsRunLimit ?? CONFIG.CALIBRATE.FOLLOWINGS;
    CONFIG.CALIBRATE.CANDIDATES = cfg.calibrateCandidatesRunLimit ?? CONFIG.CALIBRATE.CANDIDATES;
    CONFIG.IMPORT_CHUNK = Math.max(
      1,
      Math.floor(Number(cfg.importChunkSize) || RUNTIME_DEFAULTS.importChunkSize),
    );
    // 自动备份：安静期允许 0（0 秒 = 写完即备），负数/NaN 回默认
    CONFIG.BACKUP.ENABLED = cfg.backupEnabled !== false;
    const backupQuietSec = Math.floor(Number(cfg.backupQuietSec));
    CONFIG.BACKUP.QUIET_MS =
      (backupQuietSec >= 0 ? backupQuietSec : RUNTIME_DEFAULTS.backupQuietSec) * 1000;
    CONFIG.BACKUP.KEEP = Math.max(1, Math.floor(Number(cfg.backupKeep) || RUNTIME_DEFAULTS.backupKeep));
  },
  async reload() {
    const cfg = await this.load();
    this.apply(cfg);
  },
  delayRange(type) {
    const d = CONFIG.DELAY[type];
    if (d) return d;
    // 未知 kind 说明任务节奏配置拼错；静默返回 0 会让限流节奏消失，必须显式失败
    throw new Error("[DY] unknown delay kind: " + type);
  },
  randomDelay(type) {
    const d = this.delayRange(type);
    return d.MIN + Math.random() * (d.MAX - d.MIN);
  },
};

// ---------- utils ----------
// 纯函数集（无状态，对标 options/core.js 的 utils）
const utils = {
  // 分组排序唯一口径：固定分组按 DEFAULT_GROUPS 声明序钉前，其余按持久化 order 升序
  //（缺失/非法 order 回退入参位置，sort 稳定）；返回副本并按索引重排 order。
  // 注意：IDB getAll 返回的是主键(id)序，绝不能当作显示序——本地整理顺序只存于 order
  normalizeGroups(list) {
    const fixedIds = CONFIG.DEFAULT_GROUPS.map((g) => g.id);
    const items = list || [];
    const fixed = fixedIds.map((id) => items.find((g) => g.id === id)).filter(Boolean);
    const rest = items
      .filter((g) => !fixedIds.includes(g.id))
      .map((g, i) => ({ g, o: Number.isFinite(g.order) ? g.order : i }))
      .sort((a, b) => a.o - b.o)
      .map((x) => x.g);
    return [...fixed, ...rest].map((g, i) => ({ ...g, order: i }));
  },
  // aweme_id 高 32 位 = 发布 Unix 秒（fiber 捕获等响应缺 create_time 时的兜底推导）；
  // 区间守卫：抖音上线(2016-09) ~ 明天，防畸形 ID 产出离谱时间
  awemeIdCreateTime(id) {
    if (!/^\d+$/.test(String(id))) return 0;
    const sec = Number(BigInt(id) >> 32n);
    return sec > 1475000000 && sec < Date.now() / 1000 + 86400 ? sec : 0;
  },
  parseExpire(value) {
    const n = Number(value);
    if (!isFinite(n) || n <= 0) return null;
    if (n > 1e11) return n > 1e13 ? null : n; // 毫秒时间戳
    if (n > 1e9) return n * 1000; // 秒时间戳
    if (n <= 86400 * 30) return Date.now() + n * 1000; // 剩余秒数
    return null;
  },
  urlExpireAt(url) {
    try {
      const abs = url.startsWith("//") ? "https:" + url : url;
      const sp = new URL(abs).searchParams;
      // 键名含 expire（大小写不敏感）的参数优先，兼容 expire/x-expires/xpires 等变体
      for (const key of sp.keys()) {
        if (/expire/i.test(key)) {
          const at = utils.parseExpire(sp.get(key));
          if (at != null) return at;
        }
      }
      return null;
    } catch {
      return null;
    }
  },
  // 长效 ID 型播放链接（与推荐页手动"添加"按钮存的同款）：无 expire 参数，
  // 访问时由服务端 302 到即时签名的 douyinvod 地址。注意部分 douyinvod 短效直链
  // 的过期时间藏在路径段里（/<sig>/<8位hex过期秒>），query 里查不到。
  isLongLivedVideoUrl(u) {
    return typeof u === "string" && /\/\/www\.douyin\.com\/aweme\/v1\/play\/\?/.test(u);
  },
  // 剥离 http: 前缀（抖音 CDN 裸协议地址统一走页面同协议）
  stripHttp(u) {
    return u.replace(/^http:/, "");
  },
  extractMsTokenFromCookie(cookieStr) {
    if (!cookieStr) return "";
    for (const pair of cookieStr.split(";")) {
      const trimmed = pair.trim();
      const idx = trimmed.indexOf("=");
      if (idx > 0 && trimmed.slice(0, idx) === "msToken") {
        return trimmed.slice(idx + 1);
      }
    }
    return "";
  },
  asyncHandler(fn, sendResponse) {
    // 调用方（main.js 路由）传入的恒为 async 方法调用，result 必为 Promise。
    // 全部路由的唯一错误收口：非 Error 抛出（字符串等）也归一为文本；err.code
    //（作者视图等业务错误码）随响应透传——处理器内不再各自 try/catch 包装
    fn().catch((err) =>
      sendResponse({ error: String(err?.message || err), ...(err?.code ? { code: err.code } : {}) }),
    );
    return true;
  },
  // 分页端点 has_more 字段归一（宽松判定：服务端可能返回 true/1/"1"，缺判只会多拉一页空数据）
  hasMoreFlag(data) {
    return data.has_more === true || data.has_more === 1 || data.has_more === "1";
  },
  // 长任务循环的致命错误判定（tab/独立双模 syncWorks 共用）：缺 Cookie/限流空 body/401/429
  // 等系统性失败重试无意义，命中即中止整批、剩余条目计入 skipped
  isFatalTaskError(errMsg) {
    return CONFIG.FATAL_ERRORS.has(errMsg) || errMsg.startsWith("HTTP 429") || errMsg.startsWith("HTTP 401");
  },
  sendMessageSafe(msg) {
    return chrome.runtime.sendMessage(msg).catch(() => {});
  },
  // 纯等待 + SW 保活（限流退避/批间休息/条间延迟共用）：等待期间不持有请求车道。
  // shouldStop() 返回停止原因（"CANCELLED"/"PAUSED"）时立即返回该原因，调用方据此
  // 放弃本次等待（暂停/取消不必干等完整退避或随机延迟）；空串 = 正常睡满。
  // 轮询步长固定 250ms（响应速度），SW 保活仍按 KEEPALIVE_INTERVAL 节流。
  async sleepWithKeepalive(ms, { shouldStop = null } = {}) {
    const deadline = Date.now() + Math.max(0, ms);
    let keepaliveAt = Date.now();
    for (;;) {
      if (shouldStop) {
        const reason = shouldStop();
        if (reason) return reason;
      }
      const remain = deadline - Date.now();
      if (remain <= 0) return "";
      await new Promise((r) => setTimeout(r, Math.min(250, remain)));
      if (Date.now() - keepaliveAt >= CONFIG.SYNC.KEEPALIVE_INTERVAL) {
        keepaliveAt = Date.now();
        await chrome.storage.local.get("keepalive");
      }
    }
  },
  // ---------- 批次休息（每任务独立配置） ----------
  // 计数按 API 请求数：扫描/入库一页 1 次、取消一条 1 次、校准一位作者 2 次。
  // 调用方在单元边界 rest()；返回 true 表示已休息（调用方跳过本轮条间延迟）。
  // 末批（hasMore=false）不休息；暂停分段 keepalive，shouldStop 传 stopReason 即可
  // 「取消 ∨ 暂停」命中即提前返回，由下一轮 checkpoint 让出。
  createRequestBatcher(kind) {
    let count = 0;
    return {
      add(n = 1) {
        count += Math.max(0, Number(n) || 0);
      },
      get count() {
        return count;
      },
      async rest({ shouldStop = null, hasMore = true } = {}) {
        const cfg = CONFIG.BATCH[kind];
        if (!hasMore || !cfg || !(cfg.SIZE > 0) || count < cfg.SIZE) return false;
        count = 0;
        const span = Math.max(0, cfg.PAUSE_MAX - cfg.PAUSE_MIN);
        // 返回 true 只表示「到点休息已发生」，不传播停止原因；下一轮 checkpoint 让出
        await utils.sleepWithKeepalive(cfg.PAUSE_MIN + Math.random() * span, { shouldStop });
        return true;
      },
    };
  },
  // 限流识别：独立模式空 body → RATE_LIMITED；HTTP 429（Tab 空格 / 独立取消端点下划线）
  // 与 API_ERROR(429) 一并识别
  isRateLimitError(errMsg) {
    const msg = String(errMsg || "");
    return msg === "RATE_LIMITED" || /^HTTP[_ ]429/.test(msg) || /API_ERROR.*429/.test(msg);
  },
  // 任务级限流守卫（每任务实例一个，hits 跨请求累计、成功即复位）：
  // fn 可返回 { ok:false, error } 或抛错；仅对限流退避重试同一次请求，
  // 连续 RATE_LIMIT_RETRY_MAX 次 → 抛 RATE_LIMITED，由调用方按族语义中止。
  // onRateLimited(hits, backoff) 用于立即上报 TASK_PROGRESS { rateLimited:true }。
  // shouldStop（返回 "CANCELLED"/"PAUSED"）为必填；退避等待同样可中断——否则暂停/取消
  // 要干等满 5s→10s→20s 的退避。
  createRateLimitGuard({ shouldStop, onRateLimited = null, max = CONFIG.SYNC.RATE_LIMIT_RETRY_MAX } = {}) {
    if (typeof shouldStop !== "function") {
      throw new TypeError("createRateLimitGuard requires shouldStop()");
    }
    let hits = 0;
    const stopReason = shouldStop;
    const backoffFor = (n) =>
      Math.min(CONFIG.SYNC.RATE_LIMIT_BACKOFF_MAX, CONFIG.SYNC.RATE_LIMIT_BACKOFF * 2 ** (n - 1));
    return {
      get hits() {
        return hits;
      },
      reset() {
        hits = 0;
      },
      async run(fn) {
        for (;;) {
          const stop = stopReason();
          if (stop) throw new Error(stop);
          let result;
          let thrown = null;
          try {
            result = await fn();
          } catch (e) {
            thrown = e;
          }
          const errMsg = thrown
            ? String(thrown?.message || thrown)
            : result && result.ok === false
              ? String(result.error || "FAILED")
              : "";
          if (!errMsg || !utils.isRateLimitError(errMsg)) {
            hits = 0;
            if (thrown) throw thrown;
            return result;
          }
          hits += 1;
          if (hits >= max) throw new Error("RATE_LIMITED");
          if (onRateLimited) onRateLimited(hits, backoffFor(hits));
          const stopped = await utils.sleepWithKeepalive(backoffFor(hits), { shouldStop: stopReason });
          if (stopped) throw new Error(stopped);
        }
      },
    };
  },
  // 任务坞统一进度上报（绝对值，由各循环按节流调用）
  emitTaskProgress(taskId, payload) {
    return utils.sendMessageSafe({ type: "TASK_PROGRESS", taskId, ...payload });
  },
  // 任务坞统一终态：数据落库后发送（有 STORE_CHANGED 的族先广播后发；批量取消族不发 STORE_CHANGED，
  // 由 options 收到后先按 deletedIds 本地摘卡再进任务坞），所有 options 页（含只读观察页）据此收口
  emitTaskDone(taskId, payload) {
    return utils.sendMessageSafe({ type: "TASK_DONE", taskId, ...payload });
  },
};

// ---------- formatters ----------
const formatters = {
  formatWork(aw) {
    if (!aw || !aw.aweme_id) return null;
    const author = aw.author || aw.author_info || {};
    const video = aw.video || {};
    const bitRate = Array.isArray(video.bit_rate) ? video.bit_rate : [];
    // 候选集：各码率 play_addr.url_list 全部项；无码率候选时兜底 video.play_addr.url_list
    const cands = [];
    for (const br of bitRate) {
      if (br.is_h265) continue;
      const addr = br.play_addr || {};
      const h = addr.height || 0;
      for (const u of Array.isArray(addr.url_list) ? addr.url_list : []) {
        if (u) cands.push({ url: u, height: h, expireAt: utils.urlExpireAt(u) });
      }
    }
    if (cands.length === 0) {
      for (const u of (video.play_addr && video.play_addr.url_list) || []) {
        if (u) cands.push({ url: u, height: 0, expireAt: utils.urlExpireAt(u) });
      }
    }
    // 长效候选优先：bit_rate[].playApi（手动"添加"按钮同款），缺失时用最高清档
    // play_addr.uri 合成裸 video_id 形态（实测服务端认、访问即 302 到新签直链）。
    // CDN url_list 直链仅作兜底——预签名短效，几小时即过期。
    const rates = bitRate.filter((br) => !br.is_h265);
    const longs = [];
    for (const br of rates) {
      const api = String(br.playApi || "");
      if (!api) continue;
      longs.push({
        url: /^https?:\/\//i.test(api) ? api : CONFIG.URL_BASE + (api.startsWith("/") ? "" : "/") + api,
        height: (br.play_addr && br.play_addr.height) || 0,
      });
    }
    if (longs.length === 0) {
      const bestBr = rates.reduce(
        (a, b) => (((b.play_addr || {}).height || 0) > (((a || {}).play_addr || {}).height || 0) ? b : a),
        null,
      );
      const uri =
        ((bestBr || {}).play_addr || {}).uri ||
        (video.play_addr && video.play_addr.uri) ||
        "";
      if (uri) {
        longs.push({
          url:
            CONFIG.URL_BASE +
            "/aweme/v1/play/?video_id=" +
            encodeURIComponent(uri) +
            "&aid=6383&is_play_url=1&line=0",
          height: ((bestBr || {}).play_addr || {}).height || 0,
        });
      }
    }
    let videoUrl = "";
    let videoExpireAt = 0;
    if (longs.length > 0) {
      // ID 型链接无时效参数，videoExpireAt 保持 0（长效/未知）
      const maxH = Math.max(...longs.map((c) => c.height));
      videoUrl = (longs.find((c) => c.height === maxH) || longs[0]).url;
    } else if (cands.length > 0) {
      // 先取最高清档，档内比较 expireAt 取最长者；全解析失败则取档内第一项（与原逻辑一致）
      const maxH = Math.max(...cands.map((c) => c.height));
      const top = cands.filter((c) => c.height === maxH);
      let best = top[0];
      for (const c of top) {
        if (c.expireAt != null && (best.expireAt == null || c.expireAt > best.expireAt)) best = c;
      }
      videoUrl = best.url;
      videoExpireAt = best.expireAt || 0;
    }
    videoUrl = utils.stripHttp(videoUrl);
    // 内容项配对（静帧+实况视频）：同源一次映射保证 images/imageVideos 逐位对位——
    // 图集每条可为纯静帧或实况（静帧+小视频），无静帧的项两者同步丢弃（视频无处可挂）
    const imagePairs = (aw.images || [])
      .map((i) => {
        const v = (i.video || {}).play_addr || (i.video || {}).playAddr || {};
        return {
          url: utils.stripHttp((i.url_list || i.urlList || [])[0] || ""),
          video: utils.stripHttp((v.url_list || v.urlList || [])[0] || ""),
        };
      })
      .filter((p) => p.url);
    return {
      awemeId: String(aw.aweme_id),
      type: (aw.aweme_type || aw.awemeType) === CONFIG.AWEME_TYPE_NOTE ? "note" : "video",
      nickname: String(author.nickname || author.nickName || ""),
      uid: String(author.uid || ""),
      authorHomeUrl: author.sec_uid ? buildProfileUrl(author.sec_uid) : "",
      // 作者头像（详情切换器下方展示）：avatar_larger 优先，退化 medium/thumb；与作者域
      // avatarLarger 同源同口径，空值不落可见节点（options 侧探针先行）
      authorAvatar: utils.stripHttp(
        ((author.avatar_larger && author.avatar_larger.url_list) || [])[0] ||
        ((author.avatar_medium && author.avatar_medium.url_list) || [])[0] ||
        ((author.avatar_thumb && author.avatar_thumb.url_list) || [])[0] || "",
      ),
      cover: ((video.cover && video.cover.url_list) || [])[0] ? utils.stripHttp(video.cover.url_list[0]) : "",
      video: videoUrl,
      videoExpireAt,
      images: imagePairs.map((p) => p.url),
      imageVideos: imagePairs.map((p) => p.video),
      music: (aw.music && (aw.music.play_url || aw.music.playUrl || {}).uri) || "",
      createTime: aw.create_time || aw.createTime || utils.awemeIdCreateTime(aw.aweme_id) || 0,
    };
  },
  formatFollowing(item) {
    return {
      uid: String(item.uid || ""),
      nickname: item.nickname || "未知",
      avatarLarger: ((item.avatar_larger && item.avatar_larger.url_list) || [])[0] || "",
      // 作品数不再取自关注列表（滞后快照），字段占位为 0，仅由 profile/other 校准写入
      awemeCount: 0,
      // 最近更新日期（毫秒时间戳）：仅由校准阶段取作品第一页 max(create_time) 写入，未校准占位 0
      lastUpdateAt: 0,
      profileUrl: buildProfileUrl(item.sec_uid || ""),
    };
  },
  // profile/other 权威档案 → 作者域记录：入参是归一化 user 摘要（scanTasks.#fetchProfileUser
  // 独立分支与 inject FETCH_PROFILE_OTHER 做同款原始字段抽取）。与 formatFollowing 的差异：
  // 作品数直接取 profile 权威值（profile/other 正是校准源，>0）。不设 groupId，分组由
  // mergeAndSaveAuthors 分配（已在域的保留原分组、新作者落「未分组」）；lastUpdateAt 由调用方补采
  formatAuthorFromProfile(user) {
    return {
      uid: String(user.uid || ""),
      nickname: user.nickname || "未知",
      avatarLarger: user.avatarLarger || "",
      awemeCount: user.awemeCount || 0,
      lastUpdateAt: 0,
      profileUrl: buildProfileUrl(user.secUid || ""),
    };
  },
};

export { CONFIG, DOMAIN_CONFIG, utils, formatters, runtimeConfig };
