// ---------- 运行时参数默认值（options 设置面板与 background CONFIG 共用单一来源） ----------
// 纯常量 / 纯函数模块：不依赖 chrome.* / DOM；两侧改动默认值只改这一处。
import {
  GRID_MOUNT_MAX,
  GRID_FIRST_PAGE_SIZE,
  GRID_PAGE_SIZE,
  GRID_EXTEND_STEP,
  REVIEW_SEEN_MAX_DEFAULT,
} from "./limits.js";

// 批次休息：每个任务 kind 独立一套（互不影响）。SIZE = 累计 API 请求单元，
// 达标后暂停 PAUSE_MIN~MAX 毫秒；扫描/入库按页计 1 次，取消按条计 1 次，
// 校准按一位作者的 profile + post 两个请求计 2 次；限流重试不重复计。
export const BATCH_KINDS = Object.freeze([
  "syncWorks",
  "syncFollowings",
  "scanFavorites",
  "scanCollections",
  "cancelFavorites",
  "cancelCollections",
  "importWorks",
  "calibrateFollowings",
  "calibrateCandidates",
]);

const BATCH_DEFAULTS = Object.freeze({ size: 40, pauseMin: 10000, pauseMax: 20000 });

// 27 个批次键由 kind 表生成：<kind>BatchSize / <kind>BatchPauseMin / <kind>BatchPauseMax
const batchDefaults = Object.fromEntries(
  BATCH_KINDS.flatMap((kind) => [
    [`${kind}BatchSize`, BATCH_DEFAULTS.size],
    [`${kind}BatchPauseMin`, BATCH_DEFAULTS.pauseMin],
    [`${kind}BatchPauseMax`, BATCH_DEFAULTS.pauseMax],
  ]),
);

export const RUNTIME_DEFAULTS = Object.freeze({
  timeoutRequest: 30000,
  timeoutSecurityStatus: 5000,
  syncWorksDelayMin: 500,
  syncWorksDelayMax: 1000,
  syncFollowingsDelayMin: 500,
  syncFollowingsDelayMax: 1000,
  syncFavoritesDelayMin: 500,
  syncFavoritesDelayMax: 1000,
  syncCollectionDelayMin: 500,
  syncCollectionDelayMax: 1000,
  cancelFavoritesDelayMin: 500,
  cancelFavoritesDelayMax: 1000,
  cancelCollectionDelayMin: 500,
  cancelCollectionDelayMax: 1000,
  importWorksDelayMin: 500,
  importWorksDelayMax: 1000,
  // 校准两域各自独立延迟档（与扫描关注分离；2026-11-23 从共用 syncFollowings 拆出）
  calibrateFollowingsDelayMin: 500,
  calibrateFollowingsDelayMax: 1000,
  calibrateCandidatesDelayMin: 500,
  calibrateCandidatesDelayMax: 1000,
  // 批次休息默认值（9 个任务各一套）
  ...batchDefaults,
  syncKeepaliveInterval: 2000,
  syncRetryMax: 2,
  // 扫描族（关注/点赞/收藏）分块落库块大小：每累计 N 条单事务 upsert（静默确认写），
  // 设置面板可配正整数，不设上下限；过小事务频繁，过大单事务内存/取消残差增大
  scanChunkSize: 200,
  // 批量下载媒体 CDN 并发（作品级与图集图片级共用同一队列）；设置面板可配 ≥1，
  // 1 = 串行回退；只由 options 侧消费，background 仅透传/忽略该键
  downloadConcurrency: 3,
  // 网格加载 / 活动 DOM / 预铺上限（设置「高级」组三页可改）：只校验 ≥1 的正整数，
  // 不设上下限。gridFirstPageSize 决定 background 首屏页大小（PAGE.GRID_FIRST）；
  // gridPageSize 决定 background 续页大小（PAGE.GRID），也是搜索框计数的每次增量；
  // gridExtendStep 决定 options 滚近底部单次扩容槽位上限；gridMountMax 是 options
  // 活动 DOM 硬上限；两个预铺上限只由 options 渲染侧消费。
  gridFirstPageSize: GRID_FIRST_PAGE_SIZE,
  gridPageSize: GRID_PAGE_SIZE,
  gridExtendStep: GRID_EXTEND_STEP,
  gridMountMax: GRID_MOUNT_MAX,
  gridPremountCap: 1500,
  gridPremountCapFilter: Math.min(GRID_MOUNT_MAX, 600),
  // 全量加载分帧调度（P0）：每页让出主线程、每 N 页 rIC 深休息；默认关闭，
  // 关闭时 loadDomainData 行为与改造前完全一致。
  eagerLoadScheduler: false,
  eagerLoadDeepRestEvery: 10,
  eagerLoadDeepRestTimeoutMs: 50,
  eagerLoadPageBudgetMs: 8,
  // authorCount 加载期免归并（P1）：加载期只追加、收尾一次排序；
  // authorMergeTree 为收尾分块归并的可选升级（需先开启免归并）。
  authorCountDeferMerge: false,
  authorMergeTree: false,
  // 网格滚动/渲染的其余可调项（设置「高级」组三页可改）：默认值与原写死值一致。
  // 只校验下限，不设人为上限；gridExtendThreshold / gridWindowScreens 允许小数。
  gridExtendJumpStep: 4000,
  gridExtendThreshold: 1.5,
  renderChunkSize: 50,
  renderBuildBudgetMs: 8,
  fillFrameBudgetMs: 8,
  demoteFrameBudgetMs: 8,
  gridImgPerFrame: 10,
  probePrefetchInflight: 2,
  probeMaxQueue: 400,
  // 活动窗口上下对称余量（屏）：同一值同时用于视口上方和下方。
  gridWindowScreens: 5,
  observeChunkSize: 48,
  renderShellSwapMin: 300,
  // 侧边作品栏：探针配额、滚动触发、DOM 头部裁剪/重建、布局与默认展开列数。
  sidebarImgPerFrame: 6,
  sidebarScrollThreshold: 100,
  sidebarFillThreshold: 50,
  sidebarKeepItems: 300,
  sidebarPruneBatch: 40,
  sidebarRebuildPage: 20,
  sidebarRebuildThreshold: 120,
  sidebarRebuildGuardMs: 300,
  sidebarDefaultCols: 3,
  sidebarCoverRetryDelay: 300,
  // 媒体/详情页 UI 延迟与重试。
  videoRetryDelays: Object.freeze([200, 400, 600]),
  videoRetryMax: 3,
  videoRetryFallbackDelay: 1000,
  videoFallbackTimeout: 5000,
  mediaFailWindow: 5000,
  mediaFailMax: 10,
  mediaBreakCooldown: 15000,
  downloadMaxRetry: 1,
  fetchRetryDelay: 1000,
  // 后台运行参数：作者数视图内存 LRU 份数、导入单事务落库块大小、
  // STORE_CHANGED 点更新阈值。
  authorViewCacheMax: 3,
  importChunkSize: 2000,
  broadcastUpsertsMax: 8,
  // 校准每批处理量：一次校准任务最多处理的条目数；与 <kind>BatchSize（批间休息的请求数）
  // 语义不同。作品走 SYNC_WORKS 切片 + 确认分流；作者域按最近校准时间升序取前 N 位轮转。
  // 默认沿用用户手工搬运的 1350 条习惯。
  calibrateRunLimit: 1350,
  calibrateFollowingsRunLimit: 1350,
  calibrateCandidatesRunLimit: 1350,
  // 随机回顾去重（方案 A）：去重常开（设置开关已移除）；reviewDedupSeenMax 为记忆窗口条数
  //（作品三域共用 awemeId 空间、作者两域共用 uid 空间，只存主键）
  reviewDedupSeenMax: REVIEW_SEEN_MAX_DEFAULT,
});

// 旧键迁移：批次参数最早只有「同步作品」一档（全局 syncBatchSize / PauseMin / PauseMax），
// 现按任务拆分为 syncWorksBatch*；窗口余量由上下两键合并为单键。读取时若新键缺失、
// 旧键存在，则在内存中补齐新键；保存（runtimeConfig.save）只写新键，旧键自然淘汰。
// 纯函数，不改入参。
const LEGACY_BATCH_KEYS = Object.freeze({
  syncBatchSize: "syncWorksBatchSize",
  syncBatchPauseMin: "syncWorksBatchPauseMin",
  syncBatchPauseMax: "syncWorksBatchPauseMax",
});

// 旧「窗口上/下余量」两键 → 新「窗口余量」单键。两侧都有值时取平均并保留到 0.1 屏：
// 对称后总余量不变，避免单侧取大把活动 DOM 整体抬高；只有一侧有值时沿用该值。
const LEGACY_WINDOW_KEYS = Object.freeze({
  pre: "gridWindowPreScreens",
  post: "gridWindowPostScreens",
  next: "gridWindowScreens",
});

export function migrateLegacyRuntimeConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return cfg;
  let migrated = null;
  for (const [oldKey, newKey] of Object.entries(LEGACY_BATCH_KEYS)) {
    if (cfg[newKey] === undefined && cfg[oldKey] !== undefined) {
      migrated = migrated || { ...cfg };
      migrated[newKey] = cfg[oldKey];
    }
  }
  if (cfg[LEGACY_WINDOW_KEYS.next] === undefined) {
    const values = [cfg[LEGACY_WINDOW_KEYS.pre], cfg[LEGACY_WINDOW_KEYS.post]]
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value) && value > 0);
    if (values.length) {
      migrated = migrated || { ...cfg };
      const average = values.reduce((sum, value) => sum + value, 0) / values.length;
      migrated[LEGACY_WINDOW_KEYS.next] = Math.round(average * 10) / 10;
    }
  }
  return migrated || cfg;
}
