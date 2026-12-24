// ---------- 五域事实表（background / options 单一来源） ----------
// 纯常量模块：不依赖 chrome.* / DOM。新增/调整域只改这里。
//
// 三个键位语义不同，禁止混用：
//   idField  → 存储表主键（GET_* 分页 / 合并落库用）
//   idKey    → 内存条目键（options 视图 / 批量勾选用）
//   itemKey  → GET_* 响应里的数组键
// 五域的 idField 与 idKey 同值、itemKey 即域名。已移除的「回顾」域是唯一例外（三者各异、
// 存批次引用）——再引入这类「引用型」域时，不得按同名合并直接落库。

export const STORAGE_KEYS = {
  WORKS: "works",
  WORKS_GROUPS: "works_groups",
  FOLLOWINGS: "followings",
  FOLLOWINGS_GROUPS: "followings_groups",
  FAVORITES: "favorites",
  FAVORITES_GROUPS: "favorites_groups",
  COLLECTIONS: "collections",
  COLLECTIONS_GROUPS: "collections_groups",
  CANDIDATES: "candidates",
  CANDIDATES_GROUPS: "candidates_groups",
};

// 各域默认分组结构一致（全部 → 未分组），共用同一份定义；
// 消费处通过 .map 拷贝，避免原地改写污染共享引用。
export const DEFAULT_GROUPS = [
  { id: "all", name: "全部", fixed: true },
  { id: "uncategorized", name: "未分组", fixed: true },
];

export const GROUP_IDS = { UNCATEGORIZED: "uncategorized" };

// 五域事实表：键序即 options 设置弹窗「数据管理 → 备份与重置」区的列内按钮顺序（works → candidates），禁止随意调整
// canCalibrate / canScan / canCleanup：顶栏工具菜单「校准」「扫描」「清理」按钮的域能力
// （2026-11-23；2026-12-12「同步」更名「扫描」；2026-12-16 清理自工具弹窗迁入工具菜单）。
// 校准 = 重取已存记录（works/favorites/collections/followings/candidates）；
// 扫描 = 扫描账号原生列表（favorites/collections/followings）；
// 清理 = 本地关注全集比对后移入「稍后删除」（favorites/collections 清未关注作者作品，candidates 清已关注作者）。
export const DOMAINS = {
  works: {
    label: "作品",
    storeName: STORAGE_KEYS.WORKS,
    groupsName: STORAGE_KEYS.WORKS_GROUPS,
    itemKey: STORAGE_KEYS.WORKS,
    idField: "awemeId",
    idKey: "awemeId",
    defaultGroups: DEFAULT_GROUPS,
    isAuthorRecord: false,
    canImportExport: true,
    canCalibrate: true,
    canScan: false,
    canCleanup: false,
  },
  followings: {
    label: "关注",
    storeName: STORAGE_KEYS.FOLLOWINGS,
    groupsName: STORAGE_KEYS.FOLLOWINGS_GROUPS,
    itemKey: STORAGE_KEYS.FOLLOWINGS,
    idField: "uid",
    idKey: "uid",
    idToString: true,
    defaultGroups: DEFAULT_GROUPS,
    isAuthorRecord: true,
    canImportExport: true,
    canCalibrate: true,
    canScan: true,
    canCleanup: false,
  },
  favorites: {
    label: "点赞",
    storeName: STORAGE_KEYS.FAVORITES,
    groupsName: STORAGE_KEYS.FAVORITES_GROUPS,
    itemKey: STORAGE_KEYS.FAVORITES,
    idField: "awemeId",
    idKey: "awemeId",
    defaultGroups: DEFAULT_GROUPS,
    isAuthorRecord: false,
    canImportExport: true,
    canCalibrate: true,
    canScan: true,
    canCleanup: true,
  },
  collections: {
    label: "收藏",
    storeName: STORAGE_KEYS.COLLECTIONS,
    groupsName: STORAGE_KEYS.COLLECTIONS_GROUPS,
    itemKey: STORAGE_KEYS.COLLECTIONS,
    idField: "awemeId",
    idKey: "awemeId",
    defaultGroups: DEFAULT_GROUPS,
    isAuthorRecord: false,
    canImportExport: true,
    canCalibrate: true,
    canScan: true,
    canCleanup: true,
  },
  candidates: {
    label: "候选",
    storeName: STORAGE_KEYS.CANDIDATES,
    groupsName: STORAGE_KEYS.CANDIDATES_GROUPS,
    itemKey: STORAGE_KEYS.CANDIDATES,
    idField: "uid",
    idKey: "uid",
    idToString: true,
    defaultGroups: DEFAULT_GROUPS,
    isAuthorRecord: true,
    canImportExport: true,
    canCalibrate: true,
    canScan: false,
    canCleanup: true,
  },
};

// 作品型三域「校准详情」任务 kind：works 沿用历史 kind syncWorks（消息/设置键均已落库），
// 点赞/收藏各自独立 kind，任务坞据此区分行文案与同 kind 去重。
export const WORK_CALIBRATE_KINDS = Object.freeze({
  works: "syncWorks",
  favorites: "calibrateFavorites",
  collections: "calibrateCollections",
});

export function workCalibrateKind(domain) {
  return Object.prototype.hasOwnProperty.call(WORK_CALIBRATE_KINDS, domain)
    ? WORK_CALIBRATE_KINDS[domain]
    : "";
}

// 作品型三域（存储结构与 mergeWork 语义一致；作者数分页索引也只建在这三个域）
export const WORK_RECORD_DOMAINS = ["works", "favorites", "collections"];
// 作者档案型域：followings=账号原生关注镜像，candidates=扩展自建候选作者池
export const AUTHOR_RECORD_DOMAINS = ["followings", "candidates"];
// 可导出域 = 自动备份范围（docs/08 §9）：五个数据域全部可导出/导入/重置，顺序即备份落盘序
export const SOURCE_DOMAINS = ["works", "favorites", "collections", "followings", "candidates"];

export function isKnownDomain(domain) {
  return Object.prototype.hasOwnProperty.call(DOMAINS, domain);
}

export function isWorkDomain(domain) {
  return WORK_RECORD_DOMAINS.includes(domain);
}

export function isAuthorDomain(domain) {
  return AUTHOR_RECORD_DOMAINS.includes(domain);
}
