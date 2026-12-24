// ---------- 运行时参数默认值（options 设置面板与 background CONFIG 共用单一来源） ----------
// 纯常量 / 纯函数模块：不依赖 chrome.* / DOM；两侧改动默认值只改这一处。
import { GRID_MOUNT_MAX, GRID_FIRST_PAGE_SIZE } from "./limits.js";

// 批次休息：每个任务 kind 独立一套（互不影响）。SIZE = 累计 API 请求单元，
// 达标后暂停 PAUSE_MIN~MAX 毫秒；扫描/入库按页计 1 次，取消按条计 1 次，
// 校准按一位作者的 profile + post 两个请求计 2 次；限流重试不重复计。
export const BATCH_KINDS = Object.freeze([
  "syncWorks",
  "calibrateFavorites",
  "calibrateCollections",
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

// 33 个批次键由 kind 表生成：<kind>BatchSize / <kind>BatchPauseMin / <kind>BatchPauseMax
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
  // 点赞/收藏详情校准的独立延迟档（与列表扫描分离）：一次一条详情请求
  calibrateFavoritesDelayMin: 500,
  calibrateFavoritesDelayMax: 1000,
  calibrateCollectionsDelayMin: 500,
  calibrateCollectionsDelayMax: 1000,
  // 批次休息默认值（11 个任务各一套）
  ...batchDefaults,
  syncKeepaliveInterval: 2000,
  syncRetryMax: 2,
  // 扫描族（关注/点赞/收藏）分块落库块大小：每累计 N 条单事务 upsert（静默确认写），
  // 设置面板可配正整数，不设上下限；过小事务频繁，过大单事务内存/取消残差增大
  scanChunkSize: 200,
  // 批量下载媒体 CDN 并发（作品级与图集图片级共用同一队列）；设置面板可配 ≥1，
  // 1 = 串行回退；只由 options 侧消费，background 仅透传/忽略该键
  downloadConcurrency: 3,
  // 网格：设置页只保留用户能感知的首屏条数与活动卡片上限（正整数输入，不设上限）。
  // gridFirstPageSize 决定 background 首屏页大小（PAGE.GRID_FIRST）；
  // gridMountMax 是 options 活动 DOM 硬上限。续页、预铺、渲染预算等为固定内部值。
  gridFirstPageSize: GRID_FIRST_PAGE_SIZE,
  gridMountMax: GRID_MOUNT_MAX,
  // 侧边作品栏：只保留触底加载距离与默认展开列数；裁剪/重建/探针配额为固定内部值。
  sidebarScrollThreshold: 100,
  sidebarDefaultCols: 3,
  downloadMaxRetry: 1,
  fetchRetryDelay: 1000,
  // 后台运行参数：导入单事务落库块大小（设置「数据管理」可改）。
  importChunkSize: 2000,
  // 校准每批处理量：一次校准任务最多处理的条目数；与 <kind>BatchSize（批间休息的请求数）
  // 语义不同。作品型三域走 SYNC_WORKS 切片 + 确认分流；作者域（关注/候选）按最近校准时间升序
  // 取前 N 位轮转，同样走确认分流（通过 →「校准通过」、账号级不可见 →「稍后删除」）。
  // 默认沿用用户手工搬运的 1350 条习惯。
  calibrateRunLimit: 1350,
  calibrateFavoritesRunLimit: 1350,
  calibrateCollectionsRunLimit: 1350,
  calibrateFollowingsRunLimit: 1350,
  calibrateCandidatesRunLimit: 1350,
  // 自动备份（docs/08 §9）。backupQuietSec = 数据停止变化后的安静期（秒），到点写备份文件；
  // backupKeep = 每域按天保留的份数。默认值是初始值而非用户选择，设置页可改。
  backupEnabled: true,
  backupQuietSec: 60,
  backupKeep: 7,
});

// 旧键迁移：批次参数最早只有「同步作品」一档（全局 syncBatchSize / PauseMin / PauseMax），
// 现按任务拆分为 syncWorksBatch*。读取时若新键缺失、旧键存在，则在内存中补齐新键；
// 保存（runtimeConfig.save）只写新键，旧键自然淘汰。纯函数，不改入参。
const LEGACY_BATCH_KEYS = Object.freeze({
  syncBatchSize: "syncWorksBatchSize",
  syncBatchPauseMin: "syncWorksBatchPauseMin",
  syncBatchPauseMax: "syncWorksBatchPauseMax",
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
  return migrated || cfg;
}
