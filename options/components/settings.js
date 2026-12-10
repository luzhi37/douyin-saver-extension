// ---------- Settings ----------
import {
  config,
  dom,
  state,
  runtimeConfig,
  services,
  utils,
  appearance,
  APPEARANCE_SPEC,
  PERFORMANCE_SPEC,
} from '../core.js';
import { dialog } from './dialog.js';
import { taskDock } from './task-dock.js';
import { status } from './status.js';
import { theme } from '../theme.js';
// 数据备份与重置（作品/关注/点赞/收藏/候选五域导出/导入/重置）由「数据管理」页承载：ImportExport 只提供
// 按钮生成与事件，页面本体仍归 Settings 打开/关闭（importExport → appShell → settings 的环由 live binding 在调用时消解）
import { importExport } from '../data/import-export.js';
// 外观保存后的全局生效入口（写 config/CSS 变量 + 侧栏/网格重落布局）：settings → appShell 与
// appShell → settings 构成环，只在关闭保存时调用，靠 live binding 安全消解
import { appShell } from './app-shell.js';

// 任务运行参数单一来源：一行 = 一个任务的延迟 min/max + 暂停 min/max + 批次请求数；
// 三个校准任务额外带「每批处理量」。9 个任务完全独立：延迟键与批次 kind 可不同名
//（如扫描收藏 delayKey=syncCollection、batchKind=scanCollections），但同一行内的参数只作用于该任务。
// 任务锁只锁延迟/暂停/批次请求数（运行中实时读取）；每批处理量启动时读取，保持可改（下次生效）。
// 批次大小按 API 请求单元累计：扫描/入库按页计 1 次、取消按条计 1 次、校准每位作者计 2 次。
// group 决定「任务调度」手风琴的分组卡片（校准 / 扫描与入库 / 取消），作者入库按概念稿归入扫描与入库组。
const TASK_FIELDS = [
  { label: "校准作品", group: "校准", delayKey: "syncWorks", batchKind: "syncWorks", runLimitKey: "calibrateRunLimit" },
  { label: "校准关注", group: "校准", delayKey: "calibrateFollowings", batchKind: "calibrateFollowings", runLimitKey: "calibrateFollowingsRunLimit" },
  { label: "校准候选", group: "校准", delayKey: "calibrateCandidates", batchKind: "calibrateCandidates", runLimitKey: "calibrateCandidatesRunLimit" },
  { label: "同步关注", group: "扫描与入库", delayKey: "syncFollowings", batchKind: "syncFollowings" },
  { label: "扫描点赞", group: "扫描与入库", delayKey: "syncFavorites", batchKind: "scanFavorites" },
  { label: "扫描收藏", group: "扫描与入库", delayKey: "syncCollection", batchKind: "scanCollections" },
  { label: "作者入库", group: "扫描与入库", delayKey: "importWorks", batchKind: "importWorks" },
  { label: "取消点赞", group: "取消", delayKey: "cancelFavorites", batchKind: "cancelFavorites" },
  { label: "取消收藏", group: "取消", delayKey: "cancelCollection", batchKind: "cancelCollections" },
];
const TASK_GROUPS = ["校准", "扫描与入库", "取消"];

// 实时读取网络请求参数的 background 任务：导入/导出/批量下载不读这些键，
// 因此网络锁只跟这些 kind 走，不再「任意任务全锁」。
const API_TASK_KINDS = new Set([
  "syncWorks",
  "scanFavorites",
  "scanCollections",
  "syncFollowings",
  "calibrateFollowings",
  "calibrateCandidates",
  "importWorks",
  "cancelFavorites",
  "cancelCollections",
]);

// 渲染、成对校验、键列表共用同一张任务表：延迟/批次/处理量视图仅按各自键名投影
const DELAY_FIELDS = TASK_FIELDS.map(({ label, delayKey }) => ({ label, key: delayKey }));
const BATCH_FIELDS = TASK_FIELDS.map(({ label, batchKind }) => ({ label, kind: batchKind }));
const RUN_LIMIT_FIELDS = TASK_FIELDS.filter(({ runLimitKey }) => runLimitKey)
  .map(({ label, runLimitKey }) => ({ label, key: runLimitKey }));

// 批次大小边界（整数）：过小会让事务/请求切换过于频繁，过大则失去批次休息意义
const BATCH_SIZE_MIN = 1;
const BATCH_SIZE_MAX = 100000;
// 校准每批处理量边界（三个校准任务共用）：一次校准任务的条目上限（与批次休息的请求数无关）
const CALIBRATE_RUN_LIMIT_MIN = 1;
const CALIBRATE_RUN_LIMIT_MAX = 100000;

// 非延迟运行参数（键与 runtimeConfig.DEFAULTS 一致）
const PLAIN_CONFIG_FIELDS = [
  "timeoutRequest", "timeoutSecurityStatus",
  "syncKeepaliveInterval", "syncRetryMax",
  "scanChunkSize", "reviewDedupSeenMax", "importChunkSize", "downloadConcurrency",
  "downloadMaxRetry", "fetchRetryDelay",
  ...RUN_LIMIT_FIELDS.map(({ key }) => key),
];

// 面板渲染与关闭保存共用单一来源：TASK_FIELDS 一行同时给出延迟键、批次 kind 与处理量键，
// DELAY_FIELDS / BATCH_FIELDS / RUN_LIMIT_FIELDS 只作校验投影；新增一档任务只改 TASK_FIELDS。
const CONFIG_FIELDS = [
  ...PLAIN_CONFIG_FIELDS,
  ...DELAY_FIELDS.flatMap(({ key }) => [`${key}DelayMin`, `${key}DelayMax`]),
  ...BATCH_FIELDS.flatMap(({ kind }) => [
    `${kind}BatchSize`, `${kind}BatchPauseMin`, `${kind}BatchPauseMax`,
  ]),
];

// 运行参数键 → 展示名（保存校验 toast 用）；普通静态表 + 任务键按 TASK_FIELDS 派生
const FIELD_LABELS = {
  timeoutRequest: "请求超时",
  timeoutSecurityStatus: "安全状态超时",
  syncRetryMax: "最大重试次数",
  syncKeepaliveInterval: "保活间隔",
  scanChunkSize: "扫描分块大小",
  reviewDedupSeenMax: "去重记忆窗口",
  importChunkSize: "导入分块条数",
  downloadConcurrency: "批量下载并发",
  downloadMaxRetry: "下载最大重试次数",
  fetchRetryDelay: "下载重试间隔",
};
for (const { label, delayKey, batchKind, runLimitKey } of TASK_FIELDS) {
  FIELD_LABELS[`${delayKey}DelayMin`] = `${label}延迟下限`;
  FIELD_LABELS[`${delayKey}DelayMax`] = `${label}延迟上限`;
  FIELD_LABELS[`${batchKind}BatchPauseMin`] = `${label}暂停下限`;
  FIELD_LABELS[`${batchKind}BatchPauseMax`] = `${label}暂停上限`;
  FIELD_LABELS[`${batchKind}BatchSize`] = `${label}批次请求数`;
  if (runLimitKey) FIELD_LABELS[runLimitKey] = `${label}每批处理量`;
}

// 外观键 → 展示名（保存校验 toast 用）；边界/默认值统一取 core 的 APPEARANCE_SPEC
// （卡片尺寸分两套：作品卡/作者卡共用 cardSize，侧边作品栏独立 sidebarCardSize）
const APPEARANCE_LABELS = {
  cardSize: "卡片尺寸",
  sidebarCardSize: "侧边栏卡片尺寸",
  cardGap: "间距与边距",
  sidebarCardGap: "侧边栏间距与边距",
  cardSizeBandMin: "卡片尺寸下限",
  cardSizeBandMax: "卡片尺寸上限",
  observerRootMarginScreens: "网格预载屏数",
  unloadRootMarginScreens: "网格卸载屏数",
};

// 性能键 → 展示名（保存校验 toast 用）；默认值/下限统一取 core 的 PERFORMANCE_SPEC
const PERFORMANCE_LABELS = {
  gridFirstPageSize: "网格首屏条数",
  gridPageSize: "网格每次续页条数",
  eagerLoadScheduler: "全量加载分帧",
  eagerLoadDeepRestEvery: "深休息间隔页数",
  eagerLoadDeepRestTimeoutMs: "深休息最长等待",
  eagerLoadPageBudgetMs: "单页预算告警阈值",
  authorCountDeferMerge: "作品数排序延迟归并",
  authorMergeTree: "收尾树形归并",
  gridExtendStep: "网格单次扩容步长",
  gridMountMax: "网格活动卡片上限",
  gridPremountCap: "网格普通预铺上限",
  gridPremountCapFilter: "网格筛选预铺上限",
  gridExtendJumpStep: "网格远跳追赶步长",
  gridExtendThreshold: "网格触底扩容阈值",
  renderChunkSize: "网格渲染分块条数",
  renderBuildBudgetMs: "网格构建每帧预算",
  fillFrameBudgetMs: "网格填充每帧预算",
  demoteFrameBudgetMs: "网格降级每帧预算",
  gridImgPerFrame: "网格每帧封面数",
  probePrefetchInflight: "封面预取并发",
  probeMaxQueue: "封面队列上限",
  gridWindowScreens: "网格窗口余量",
  observeChunkSize: "网格单次观察条数",
  renderShellSwapMin: "网格整窗换壳阈值",
  sidebarImgPerFrame: "侧栏每帧封面数",
  sidebarScrollThreshold: "侧栏触底加载距离",
  sidebarFillThreshold: "侧栏首屏填充阈值",
  sidebarKeepItems: "侧栏 DOM 保留条数",
  sidebarPruneBatch: "侧栏单次摘除条数",
  sidebarRebuildPage: "侧栏重建每页条数",
  sidebarRebuildThreshold: "侧栏上滚重建阈值",
  sidebarRebuildGuardMs: "侧栏重建保护窗",
  sidebarDefaultCols: "侧边栏默认展开列数",
  sidebarCoverRetryDelay: "侧栏封面重试间隔",
  videoRetryDelays: "视频重试间隔列表",
  videoRetryMax: "视频最大重试次数",
  videoRetryFallbackDelay: "视频兜底重试间隔",
  videoFallbackTimeout: "视频兜底超时",
  mediaFailWindow: "媒体熔断统计窗口",
  mediaFailMax: "媒体熔断失败阈值",
  mediaBreakCooldown: "媒体熔断冷却时长",
  authorViewCacheMax: "作品数排序视图缓存份数",
  broadcastUpsertsMax: "列表局部更新阈值",
};

// 容差带成对校验：下限必须小于上限（相等即零宽容差带，布局无可行解）
const APPEARANCE_PAIRS = [["cardSizeBandMin", "cardSizeBandMax", "卡片尺寸调整范围"]];

// 视图元数据：左导航 data-view → 头部标题/描述/脚部提示（提示口径随视图：参数页可改、诊断页只读）。
// 导航按「基础 / 高级 / 状态」三组分段；组间只用留白区分，不设可见组标题、无折叠。
// 任务锁按「实时读取 + 任务 kind」细分（data-task-lock 锁键），不再整页/整段 inert。
const SETTINGS_VIEWS = {
  appearance: {
    title: "外观",
    desc: "主题、网格与侧边栏卡片尺寸与间距；主题即时生效，尺寸/间距关闭设置时保存。",
    hint: "主题即时生效；尺寸与间隙关闭设置时保存",
  },
  network: {
    title: "网络与下载",
    desc: "网络请求、超时重试与批量下载行为；请求超时/重试/保活在 API 任务非终态时锁定，下载重试仅在下载任务非终态时锁定。",
    hint: "关闭设置时保存",
  },
  independent: {
    title: "独立模式",
    desc: "运行模式开关、secUid 与凭据缓存；后台任务期间仅锁运行模式，凭据可刷新。",
    hint: "关闭设置时保存",
  },
  data: {
    title: "数据管理",
    desc: "整域导出、导入与重置；导入分块在导入任务期间锁定，回顾去重不影响任务。",
    hint: "关闭设置时保存",
  },
  tasks: {
    title: "任务调度",
    desc: "扫描写入分块、请求延迟、批次休息与每批处理量；任务非终态时锁该任务的实时参数，其余可改。",
    hint: "关闭设置时保存",
  },
  performanceGrid: {
    title: "网格",
    desc: "滚动缓冲、分页、加载调度、作品数排序、增量更新，以及挂载、滚动扩容、渲染预算与观察换壳。",
    hint: "关闭设置时保存",
  },
  performanceSidebar: {
    title: "侧边栏",
    desc: "侧边作品栏的加载裁剪与重建。",
    hint: "关闭设置时保存",
  },
  performanceMedia: { title: "媒体", desc: "封面加载、视频重试与熔断。", hint: "关闭设置时保存" },
  diagnostics: { title: "诊断", desc: "Tab 模式的签名捕获与 Hook 运行情况（只读）。", hint: "只读 · 进入该页时刷新" },
};

// 进入时重查的视图：仅诊断页（独立模式的凭据缓存由展开时按需拉取）
const STATUS_VIEWS = new Set(["diagnostics"]);

// 缓存条目单一来源：面板渲染（#renderCacheList）、展开全文（#fillCachePanel）、
// 复制分发（#bind）与顶部刷新全部（#refreshAllCache）共用一张表。cookie 的 hasCopyAll
// 依赖 rawCookie 存在性，四类 ticket-guard 材料依赖 favoriteGuard 捕获时间；time/text
// 取数路径各异。
//
// 抖音网页端原生材料拆开呈现：不再用「点赞签名材料」这种用途名，直接使用可在
// DevTools / localStorage 里搜到的原生键名。四行在「刷新全部」中按 refreshType 去重，
// 只触发一次 capture，避免刷新动作重复请求。
async function readFavoriteGuardInfo() {
  const res = await services.bgMsg({ type: "GET_FAVORITE_GUARD" });
  return res?.info || null;
}

const favoriteGuardItem = (key, text, title = "") => ({
  key,
  label: key,
  title,
  refreshType: "FAVORITE_GUARD",
  hasCopyAll: (_ci, times) => !!times.favoriteGuard,
  time: (_ci, times) => times.favoriteGuard,
  text,
});

const CACHE_ITEMS = [
  {
    key: "cookie",
    label: "Cookie",
    refreshType: "COOKIE",
    hasCopyAll: (ci) => !!ci?.rawCookie,
    time: (ci, times) => ci?.time || times.cookie,
    text: async () => {
      const ci = await services.bgMsg({ type: "GET_COOKIE_INFO" });
      return ci?.rawCookie || "";
    },
  },
  {
    key: "mstoken",
    label: "msToken",
    refreshType: "MSTOKEN",
    hasCopyAll: () => true,
    time: (_ci, times) => times.msToken,
    text: async () => (await chrome.storage.local.get("savedMsToken")).savedMsToken || "",
  },
  {
    key: "webid",
    label: "webId",
    refreshType: "WEBID",
    hasCopyAll: () => true,
    time: (_ci, times) => times.webId,
    text: async () => (await chrome.storage.local.get("savedWebId")).savedWebId || "",
  },
  {
    key: "browser_features",
    label: "浏览器特征",
    refreshType: "BROWSER_FEATURES",
    hasCopyAll: () => true,
    time: (_ci, times) => times.browserFeatures,
    text: async () => {
      const res = await services.bgMsg({ type: "GET_BROWSER_FEATURES" });
      return res?.features ? JSON.stringify(res.features, null, 2) : "";
    },
  },
  favoriteGuardItem("s_sdk_sign_data_key", async () => {
    const info = await readFavoriteGuardInfo();
    if (!info) return "";
    return JSON.stringify({
      ticket: info.ticket,
      ts_sign: info.tsSign,
      client_cert: info.clientCert,
      aes_sign_safari: info.aesSignSafari,
      log_id: info.logId,
      create_time: info.createTime,
      ecdh_key: info.ecdhKey,
      origin: info.origin,
    }, null, 2);
  }, "localStorage: security-sdk/s_sdk_sign_data_key/web_protect"),
  favoriteGuardItem("s_sdk_cert_key", async () => {
    const info = await readFavoriteGuardInfo();
    if (!info?.certKey) return "";
    return info.certKey.startsWith("pub.") ? info.certKey : `pub.${info.certKey}`;
  }, "localStorage: security-sdk/s_sdk_cert_key"),
  favoriteGuardItem("x-tt-session-dtrait", async () => {
    const info = await readFavoriteGuardInfo();
    return info?.dtrait || "";
  }, "request header: x-tt-session-dtrait"),
  favoriteGuardItem("x-secsdk-csrf-token", async () => {
    const info = await readFavoriteGuardInfo();
    return info?.csrf || "";
  }, "request header: x-secsdk-csrf-token"),
];

// 任务运行参数行生成：每任务一张手风琴卡（头部行 = 名称 + 摘要 + 箭头，面板 = 延迟 min/max +
// 暂停 min/max + 批次请求数 + 每批处理量），按 TASK_GROUPS 分组各成一张卡片。
// 结构全部来自 options.html 模板（taskSectionTemplate / taskItemTemplate / settingsPairTemplate），
// 本函数只做 clone + 键名/aria 填充。面板常驻模板 DOM（默认 hidden），展开只翻 hidden/
// aria-expanded——不重建 DOM，输入值与监听不丢；摘要在输入事件里实时重算。
function fillPairControl(container, label, minKey, maxKey) {
  const frag = document.getElementById("settingsPairTemplate").content.cloneNode(true);
  const inputs = frag.querySelectorAll("input");
  inputs[0].dataset.key = minKey;
  inputs[0].setAttribute("aria-label", `${label}下限`);
  inputs[1].dataset.key = maxKey;
  inputs[1].setAttribute("aria-label", `${label}上限`);
  container.replaceChildren(frag);
}

function buildTaskItem(task) {
  const item = document
    .getElementById("taskItemTemplate")
    .content.firstElementChild.cloneNode(true);
  const panelId = `taskPanel-${task.delayKey}`;
  item.dataset.taskItem = task.delayKey;
  item.dataset.taskKind = task.batchKind;
  const head = item.querySelector(".task-head");
  head.dataset.task = task.delayKey;
  head.setAttribute("aria-controls", panelId);
  item.querySelector(".settings-row-label").textContent = task.label;
  const panel = item.querySelector(".task-panel");
  panel.id = panelId;
  for (const slot of panel.querySelectorAll(".tf-pair")) {
    if (slot.dataset.pair === "delay") {
      fillPairControl(slot, "请求延迟", `${task.delayKey}DelayMin`, `${task.delayKey}DelayMax`);
    } else {
      fillPairControl(slot, "批次暂停", `${task.batchKind}BatchPauseMin`, `${task.batchKind}BatchPauseMax`);
    }
    // 延迟/暂停两组实时读取：该 kind 非终态时只锁这两个字段组，头部与每批处理量仍可看可改
    const field = slot.closest(".task-field");
    if (field) field.dataset.taskLock = `task:${task.batchKind}`;
  }
  const sizeInput = panel.querySelector(".tf-size-input");
  sizeInput.dataset.key = `${task.batchKind}BatchSize`;
  sizeInput.setAttribute("aria-label", `${task.label}批次请求数`);
  const sizeField = sizeInput.closest(".task-field");
  if (sizeField) sizeField.dataset.taskLock = `task:${task.batchKind}`;
  // 每批处理量双形态（校准任务 = 数字输入；其余 = 「不适用」）：模板内成对预置，按键有无翻显
  const rlInput = panel.querySelector(".tf-rl-input");
  const rlUnit = panel.querySelector(".tf-rl-unit");
  const rlNA = panel.querySelector(".tf-rl-na");
  if (task.runLimitKey) {
    rlInput.dataset.key = task.runLimitKey;
    rlInput.setAttribute("aria-label", `${task.label}每批处理量`);
    rlInput.hidden = false;
    rlUnit.hidden = false;
  } else {
    rlNA.hidden = false;
  }
  return item;
}

function buildSettingsTaskRows() {
  // 占位容器在 <template> content（惰性文档片段）内，document.getElementById 不可达，须经 content 查找
  const root = document
    .getElementById("settingsDialogTemplate")
    ?.content?.getElementById("settingsTaskRows");
  if (!root || root.childElementCount > 0) return;
  const sectionTmpl = document.getElementById("taskSectionTemplate").content;
  for (const group of TASK_GROUPS) {
    const section = sectionTmpl.firstElementChild.cloneNode(true);
    // 任务页标题已给出上下文，三张组卡片只写分区名
    section.querySelector(".settings-sec-title").textContent = group;
    const card = section.querySelector(".settings-card");
    for (const task of TASK_FIELDS.filter((task) => task.group === group)) {
      card.appendChild(buildTaskItem(task));
    }
    root.appendChild(section);
  }
}

// ---------- Settings ----------
class Settings {
  #dialogBody = null;
  #pendingIndependent = null;
  // 打开时落在哪个视图：外观（主题与卡片尺寸是最常调的项）
  #view = "appearance";
  // 凭据缓存展开项（key）：刷新重渲后据此恢复展开态；面板重开重置
  #expandedCacheKey = null;
  // 凭据缓存顶部「刷新全部」进行中：避免重复触发并发刷新
  #cacheRefreshing = false;

  constructor() {
    // 任务锁按「任务 kind + 实时读取」细分：一个任务结束、另一个接上时 busy 仍为 true，
    // 所以订阅 kind/status 签名变化，而不是只看非终态布尔值。
    taskDock.onTasksChange(() => this.setTaskLocked());
  }

  #$(id) {
    return this.#dialogBody.querySelector("#" + id);
  }

  setTaskLocked() {
    const panel = this.#dialogBody?.querySelector(".settings-shell");
    if (!panel) return;
    // 锁键只覆盖「在途任务会实时读取」的设置；启动时快照的参数不锁（下次任务生效）。
    // 任务级锁用 task: 前缀，按 kind 精确到任务卡的延迟/暂停/批次请求数字段。
    const busy = {
      mode: taskDock.isBackgroundBusy(),
      api: taskDock.isAnyKindBusy(API_TASK_KINDS),
      download: taskDock.isKindBusy("batchDownload"),
      import: taskDock.isKindBusy("importData"),
      scanChunk: taskDock.isAnyKindBusy(["syncWorks", "importWorks"]),
    };
    for (const el of panel.querySelectorAll("[data-task-lock]")) {
      const key = el.dataset.taskLock || "";
      el.inert = key.startsWith("task:")
        ? taskDock.isKindBusy(key.slice(5))
        : Boolean(busy[key]);
    }
  }

  async openPanel() {
    const tmpl = document.getElementById("settingsDialogTemplate");
    const body = tmpl.content.cloneNode(true);
    // chromeless：弹窗框架 header/footer 对本弹窗隐藏，壳层自带头/脚（close/done 由 main.js 委托进
    // requestDialogClose，与 X/Esc 同一收口；Esc 不自管——main.js 单点收口红线）
    dialog.showDialog("设置", body, null, null, { chromeless: true });
    this.#dialogBody = dom.dialogBody;
    this.#view = "appearance";
    // 数据管理页：面板每次打开都是新 clone，按钮在此按域元数据生成
    importExport.mount(this.#dialogBody);
    // 开关的未保存选择：#refresh 渲染时 pending 优先于存储值，落库统一走 saveBeforeClose
    this.#pendingIndependent = null;
    this.#expandedCacheKey = null;
    this.#bind();
    try {
      this.#$("settingsVersion").textContent = `v${chrome.runtime.getManifest().version}`;
    } catch {
      /* 非扩展上下文（如直接打开 options.html 调试）静默缺省 */
    }
    this.#applyView();
    // 打开时即刷新全部页面数据：参数/缓存/secUid 由 #refresh 承担，只读快照由 Status.render 承担
    //（快照只读，重开面板即最新；任务运行中也可打开查看，按任务类型锁定的项此时 inert）
    this.setTaskLocked();
    state.preventDialogClose = true;
    try {
      await Promise.all([this.#refresh(), status.render(this.#dialogBody)]);
    } finally {
      state.preventDialogClose = false;
    }
    this.#updateTaskSummaries();
  }

  async #refresh() {
    const [ci, { independentMode }, ct] = await Promise.all([
      services.bgMsg({ type: "GET_COOKIE_INFO" }),
      chrome.storage.local.get("independentMode"),
      services.bgMsg({ type: "GET_CACHE_TIMES" }).catch(() => ({ ok: false, times: {} })),
    ]);
    const modeSwitch = this.#$("settingsModeSwitch");
    modeSwitch.checked = Boolean(this.#pendingIndependent ?? independentMode);
    // secUid
    const { secUid } = await chrome.storage.local.get("secUid");
    this.#$("settingsSecUid").value = secUid || "";
    // 缓存状态
    this.#renderCacheList(ci, ct);
    // 运行参数
    this.#renderConfigSection();
    // 外观本地偏好（卡片尺寸 + 滚动缓冲屏数）
    this.#renderAppearanceSection();
    // 性能（网格挂载上限等 runtimeConfig）
    this.#renderPerformanceSection();
    // 外观单选：偏好归 theme.js（localStorage），即时生效、不参与关闭保存
    const themePref = theme.pref();
    for (const input of this.#dialogBody.querySelectorAll('input[name="uiTheme"]')) {
      input.checked = input.value === themePref;
    }
  }

  #renderConfigSection() {
    const cfg = runtimeConfig._cache || runtimeConfig.DEFAULTS;
    for (const key of CONFIG_FIELDS) {
      const input = this.#dialogBody.querySelector(`.config-input[data-key="${key}"]`);
      if (input) input.value = cfg[key] ?? "";
    }
  }

  // 外观本地偏好回填（主网格/侧栏两套卡片尺寸 + 滚动缓冲屏数；键名走模板静态 data-key）
  #renderAppearanceSection() {
    const values = appearance.values();
    for (const input of this.#dialogBody.querySelectorAll(".appearance-input")) {
      input.value = values[input.dataset.key] ?? "";
    }
  }

  // 性能输入回填（runtimeConfig 值；与运行参数共用 chrome.storage.local）。
  // 布尔项回填 checked，列表项（videoRetryDelays）用逗号拼接，其余直接写数值。
  #renderPerformanceSection() {
    const cfg = runtimeConfig._cache || runtimeConfig.DEFAULTS;
    for (const input of this.#dialogBody.querySelectorAll(".performance-input")) {
      const key = input.dataset.key;
      const value = cfg[key];
      if (input.type === "checkbox") {
        input.checked = value === true;
        continue;
      }
      input.value = Array.isArray(value) ? value.join(",") : value ?? "";
    }
  }

  #renderCacheList(ci, ct) {
    const list = this.#dialogBody.querySelector("#settingsCacheList");
    const times = ct?.times || {};
    // 行结构来自 cacheRowTemplate：头部按钮（label），右侧「时间 + 复制」，
    // 面板放全文；刷新统一走卡首「刷新全部」。时间按项各显各的（四项签名材料共用
    // favoriteGuard 一次采集时间），不再在卡首取所有项的最早值——那会让最新刷新
    // 被某一项旧值掩盖。
    // 卡首工具行常驻 HTML，重渲只替换 .cache-item，避免清掉刷新按钮。
    for (const old of list.querySelectorAll(".cache-item")) old.remove();
    const rowTmpl = document.getElementById("cacheRowTemplate").content;
    for (const item of CACHE_ITEMS) {
      const row = rowTmpl.firstElementChild.cloneNode(true);
      row.dataset.cacheItem = item.key;
      const head = row.querySelector(".cache-head");
      head.dataset.cacheKey = item.key;
      if (item.title) head.title = item.title;
      head.setAttribute("aria-controls", `cachePanel-${item.key}`);
      head.querySelector(".settings-row-label").textContent = item.label;
      row.querySelector(".cache-panel").id = `cachePanel-${item.key}`;
      // 该项自己的获取时间：无值显示「未捕获」，悬停给完整时间戳
      const time = Number(item.time(ci, times));
      const timeEl = row.querySelector(".cache-time");
      timeEl.textContent = utils.formatCacheTime(time) || "未捕获";
      timeEl.title = Number.isFinite(time) && time > 0
        ? `获取时间：${new Date(time).toLocaleString("zh-CN", { hour12: false })}`
        : "尚未获取该缓存";
      const copyBtn = row.querySelector(".cookie-copy-all-btn");
      copyBtn.dataset.copyType = item.key;
      copyBtn.classList.toggle("hidden", !item.hasCopyAll(ci, times));
      list.appendChild(row);
    }
    // 刷新重渲不丢展开态：同一项仍展开时按新行重新展开并拉取最新全文
    if (this.#expandedCacheKey) {
      const head = list.querySelector(
        `.cache-head[data-cache-key="${CSS.escape(this.#expandedCacheKey)}"]`,
      );
      if (head) this.#expandCacheItem(head);
      else this.#expandedCacheKey = null;
    }
  }

  // 展开单项：头部 aria + 行高亮 + 面板显隐；全文按需拉取（与复制同一取数函数，避免两处口径漂移）
  #expandCacheItem(head) {
    const row = head.closest(".cache-item");
    head.setAttribute("aria-expanded", "true");
    row.classList.add("expanded");
    row.querySelector(".cache-panel").hidden = false;
    this.#expandedCacheKey = head.dataset.cacheKey;
    this.#fillCachePanel(head);
  }

  #collapseCacheItem(head) {
    const row = head.closest(".cache-item");
    head.setAttribute("aria-expanded", "false");
    row.classList.remove("expanded");
    row.querySelector(".cache-panel").hidden = true;
  }

  // 缓存行单开手风琴：展开一项收起同卡其余项；面板 DOM 常驻（刷新才重渲），收起不清内容
  #toggleCacheItem(head) {
    const willOpen = head.getAttribute("aria-expanded") !== "true";
    if (!willOpen) {
      this.#collapseCacheItem(head);
      this.#expandedCacheKey = null;
      return;
    }
    const card = head.closest(".settings-card") || this.#dialogBody;
    for (const other of card.querySelectorAll('.cache-head[aria-expanded="true"]')) {
      if (other !== head) this.#collapseCacheItem(other);
    }
    this.#expandCacheItem(head);
  }

  // 展开面板全文：先占位「加载中…」，取回后仅当该行仍在文档时落笔（刷新重渲会用新行替换旧行）
  async #fillCachePanel(head) {
    const def = CACHE_ITEMS.find((item) => item.key === head.dataset.cacheKey);
    const panel = head.closest(".cache-item")?.querySelector(".cache-panel");
    const valueEl = panel?.querySelector(".cache-full");
    if (!def || !valueEl) return;
    valueEl.textContent = "加载中…";
    try {
      const text = await def.text();
      if (head.isConnected) valueEl.textContent = text || "未捕获";
    } catch {
      if (head.isConnected) valueEl.textContent = "读取失败";
    }
  }

  // 顶部「刷新全部」：同一 refreshType 只请求一次（四项签名共用一次 capture），
  // 单项失败不中断后续项；全部结束后统一重渲并用一条 toast 汇报成功/失败。
  async #refreshAllCache(btn) {
    if (this.#cacheRefreshing) return;
    this.#cacheRefreshing = true;
    const originalText = btn.textContent;
    btn.classList.add("loading");
    btn.disabled = true;
    btn.textContent = "刷新中…";
    const types = new Map();
    for (const item of CACHE_ITEMS) {
      if (item.refreshType && !types.has(item.refreshType)) types.set(item.refreshType, item);
    }
    let ok = 0;
    const failures = [];
    try {
      for (const item of types.values()) {
        const label = item.refreshType === "FAVORITE_GUARD" ? "签名缓存" : item.label;
        try {
          const res = await services.bgMsg({ type: "REFRESH_" + item.refreshType });
          if (res?.ok) ok += 1;
          else failures.push(`${label}：${res?.hint || res?.error || "刷新失败"}`);
        } catch (e) {
          failures.push(`${label}：${e?.message || "刷新失败"}`);
        }
      }
      try {
        await this.#refresh();
      } catch {
        // 面板可能在刷新期间关闭；数据已落库，下次打开设置时重读
      }
    } finally {
      this.#cacheRefreshing = false;
      const current = this.#dialogBody ? this.#$("settingsCacheRefreshAll") : null;
      const target = current || btn;
      target.classList.remove("loading");
      target.disabled = false;
      target.textContent = originalText;
    }
    if (!failures.length) {
      dialog.showToast("已刷新全部凭据", "success");
      return;
    }
    const detail = failures.slice(0, 2).join("；");
    dialog.showToast(ok ? `部分凭据刷新失败：${detail}` : `刷新失败：${detail}`, "error");
  }

  // 视图切换：只翻 hidden + 同步头部标题/描述、脚部提示、导航 aria-current；输入值不动
  #applyView() {
    const meta = SETTINGS_VIEWS[this.#view] || SETTINGS_VIEWS.appearance;
    for (const el of this.#dialogBody.querySelectorAll(".settings-view")) {
      el.hidden = el.dataset.view !== this.#view;
    }
    for (const item of this.#dialogBody.querySelectorAll(".settings-nav-item")) {
      if (item.dataset.view === this.#view) item.setAttribute("aria-current", "page");
      else item.removeAttribute("aria-current");
    }
    this.#$("settingsHeadTitle").textContent = meta.title;
    this.#$("settingsHeadDesc").textContent = meta.desc;
    this.#$("settingsHint").textContent = meta.hint;
    this.#$("settingsBody").scrollTop = 0;
  }

  #switchView(view) {
    if (!SETTINGS_VIEWS[view]) return;
    this.#view = view;
    this.#applyView();
    // 状态视图为打开时数据：进入即重查最新（签名捕获/Hook），不重绑监听；
    // 失败保留上次数据（重查是 bgMsg 只读往返，失败静默）
    if (STATUS_VIEWS.has(view)) status.refresh().catch(() => {});
    this.#dialogBody.querySelector(".settings-shell").classList.remove("nav-open");
  }

  // 任务手风琴：单开展开（同页其余面板收起），面板 DOM 常驻只翻 hidden——不重建输入值
  #toggleTask(head) {
    const shell = this.#dialogBody;
    const willOpen = head.getAttribute("aria-expanded") !== "true";
    for (const other of shell.querySelectorAll('.task-head[aria-expanded="true"]')) {
      if (other !== head) {
        other.setAttribute("aria-expanded", "false");
        shell.querySelector(`#${CSS.escape(other.getAttribute("aria-controls"))}`)?.setAttribute("hidden", "");
      }
    }
    head.setAttribute("aria-expanded", String(willOpen));
    const panel = shell.querySelector(`#${CSS.escape(head.getAttribute("aria-controls"))}`);
    if (panel) panel.hidden = !willOpen;
    if (willOpen) {
      head.focus({ preventScroll: true });
      requestAnimationFrame(() => head.closest(".task-item")?.scrollIntoView({ block: "nearest" }));
    }
  }

  // 任务头部摘要：延迟 min–max ms · 暂停 min–max ms · N 请求（+ N 条），随输入实时重算；
  // 展开面板时摘要隐藏（CSS），收起后回到头部展示
  #updateTaskSummary(item) {
    const def = TASK_FIELDS.find((task) => task.delayKey === item.dataset.taskItem);
    const summary = item.querySelector(".task-summary");
    if (!def || !summary) return;
    const read = (key) => {
      const v = item.querySelector(`.config-input[data-key="${key}"]`)?.value?.trim();
      return v ? v : "?";
    };
    const seg = (minKey, maxKey, unit) => `${read(minKey)}–${read(maxKey)} ${unit}`;
    const parts = [
      seg(`${def.delayKey}DelayMin`, `${def.delayKey}DelayMax`, "ms"),
      seg(`${def.batchKind}BatchPauseMin`, `${def.batchKind}BatchPauseMax`, "ms"),
      `${read(`${def.batchKind}BatchSize`)} 请求`,
    ];
    if (def.runLimitKey) parts.push(`${read(def.runLimitKey)} 条`);
    summary.textContent = parts.join(" · ");
  }

  #updateTaskSummaries() {
    for (const item of this.#dialogBody.querySelectorAll(".task-item")) {
      this.#updateTaskSummary(item);
    }
  }

  // min/max 成对即时校验：两端同亮同灭，避免只标一端造成误读。运行参数（config-input）
  // 与外观容差带（appearance-input）共用——按 key 后缀 Min/Max 找同基座另一端
  #validatePair(input) {
    const key = input.dataset.key || "";
    // key 来自模板静态 data-key
    if (!(key.endsWith("Min") || key.endsWith("Max"))) return;
    const base = key.slice(0, -3);
    const find = (k) =>
      this.#dialogBody.querySelector(`.config-input[data-key="${k}"], .appearance-input[data-key="${k}"]`);
    const minInput = find(`${base}Min`);
    const maxInput = find(`${base}Max`);
    if (!minInput || !maxInput) return;
    const min = Number(minInput.value);
    const max = Number(maxInput.value);
    const filled = minInput.value.trim() !== "" && maxInput.value.trim() !== "";
    const invalid = filled && Number.isFinite(min) && Number.isFinite(max) && min > max;
    minInput.classList.toggle("input-invalid", invalid);
    maxInput.classList.toggle("input-invalid", invalid);
  }

  // 外观读数：整数/小数 + 逐键边界（APPEARANCE_SPEC 同一来源）；容差带下限必须小于上限。
  // 卡宽/容差带为整数，滚动预载屏数允许小数；无 max 的键只校验下限，不再套人为区间。
  // 返回 null 表示校验失败（已 toast，调用方保持弹窗打开）
  #readAppearanceValues() {
    const values = {};
    for (const input of this.#dialogBody.querySelectorAll(".appearance-input")) {
      const key = input.dataset.key;
      const spec = APPEARANCE_SPEC[key];
      if (!spec) continue;
      const raw = input.value.trim();
      const num = Number(raw);
      const decimal = spec.integer === false;
      const belowMin = Number.isFinite(spec.min) && num < spec.min;
      const aboveMax = Number.isFinite(spec.max) && num > spec.max;
      const validNumber = decimal ? Number.isFinite(num) : Number.isInteger(num);
      if (!raw || !validNumber || belowMin || aboveMax) {
        const range = Number.isFinite(spec.max)
          ? `${spec.min}~${spec.max}`
          : `≥${spec.min}`;
        dialog.showToast(
          `"${APPEARANCE_LABELS[key] || key}" 需为 ${range} 的${decimal ? "数" : "整数"}`,
          "error",
        );
        return null;
      }
      values[key] = decimal ? Math.round(num * 100) / 100 : num;
    }
    for (const [minKey, maxKey, label] of APPEARANCE_PAIRS) {
      if (values[minKey] >= values[maxKey]) {
        dialog.showToast(`${label}下限需小于上限`, "error");
        return null;
      }
    }
    return values;
  }

  // 性能读数：整数项校验下限、不设上限；gridExtendThreshold / 窗口余量允许小数；
  // 视频重试间隔按逗号/空格分隔的正整数列表读取。返回 null 表示校验失败（已 toast）
  #readPerformanceValues() {
    const values = {};
    for (const input of this.#dialogBody.querySelectorAll(".performance-input")) {
      const key = input.dataset.key;
      const spec = PERFORMANCE_SPEC[key];
      if (!spec) continue;
      if (spec.boolean) {
        values[key] = input.checked === true;
        continue;
      }
      const raw = input.value.trim();
      if (spec.list) {
        const list = raw
          .split(/[\s,，]+/)
          .filter(Boolean)
          .map((part) => Number(part));
        if (
          !list.length ||
          list.some((value) => !Number.isInteger(value) || value < spec.min)
        ) {
          dialog.showToast(
            `"${PERFORMANCE_LABELS[key] || key}" 需为 ≥${spec.min} 的整数列表，用逗号分隔`,
            "error",
          );
          return null;
        }
        values[key] = list;
        continue;
      }
      const num = Number(raw);
      const validNumber = spec.integer === false ? Number.isFinite(num) : Number.isInteger(num);
      const meetsMin = spec.positive ? num > 0 : num >= spec.min;
      if (!raw || !validNumber || !meetsMin) {
        const kind = spec.integer === false ? "数" : "整数";
        const bound = spec.positive ? ">0" : `≥${spec.min}`;
        dialog.showToast(
          `"${PERFORMANCE_LABELS[key] || key}" 需为 ${bound} 的${kind}`,
          "error",
        );
        return null;
      }
      values[key] = num;
    }
    return values;
  }

  #bind() {
    const shell = this.#dialogBody.querySelector(".settings-shell");
    // 左导航：视图切换（点击后收窄屏抽屉）
    this.#$("settingsNav").addEventListener("click", (e) => {
      const item = e.target.closest(".settings-nav-item");
      if (!item) return;
      this.#switchView(item.dataset.view);
    });
    // 窄屏抽屉：菜单钮开合；点击侧栏外任意处收起
    this.#$("settingsMenuBtn").addEventListener("click", (e) => {
      e.stopPropagation();
      shell.classList.toggle("nav-open");
    });
    shell.addEventListener("click", (e) => {
      if (shell.classList.contains("nav-open") && !e.target.closest(".settings-side")) {
        shell.classList.remove("nav-open");
      }
    });
    // 任务手风琴 + min/max 即时校验/摘要联动：委托绑在壳层（clone 内节点）——面板每次打开都是
    // 新 clone，监听随 clone 一并换新；若绑在常驻的 dialogBody 上会随重开次数累加，
    // 一次点击触发偶数次 toggle 即表现为「点击无效」
    shell.addEventListener("click", (e) => {
      const head = e.target.closest(".task-head");
      if (head) this.#toggleTask(head);
    });
    // 输入期红框提示 + 任务摘要实时重算，保存拦截仍由 saveBeforeClose 兜底
    shell.addEventListener("input", (e) => {
      const input = e.target.closest?.(".config-input, .appearance-input, .performance-input");
      if (!input) return;
      this.#validatePair(input);
      const item = input.closest(".task-item");
      if (item) this.#updateTaskSummary(item);
    });
    // 外观单选：即时切换（theme.js 写 data-theme + localStorage），无需关闭弹窗
    shell.addEventListener("change", (e) => {
      const radio = e.target.closest?.('input[name="uiTheme"]');
      if (radio) theme.set(radio.value);
    });
    // 开关仅切换视觉态；持久化与副作用统一走「关闭时校验并持久化」（saveBeforeClose）
    const modeSwitch = this.#$("settingsModeSwitch");
    modeSwitch.addEventListener("change", () => {
      this.#pendingIndependent = modeSwitch.checked;
    });
    // 缓存复制 + 顶部「刷新全部」（分发仍按 CACHE_ITEMS 单表）
    const cacheList = this.#$("settingsCacheList");
    if (cacheList) {
      const byKey = new Map(CACHE_ITEMS.map((item) => [item.key, item]));
      cacheList.addEventListener("click", async (e) => {
        const refreshAll = e.target.closest("#settingsCacheRefreshAll");
        if (refreshAll) {
          e.stopPropagation();
          this.#refreshAllCache(refreshAll);
          return;
        }
        // 行内除复制按钮外整块可点（头部按钮、右侧时间、行内边距同一点击目标）
        const copyBtn = e.target.closest("[data-copy-type]");
        if (copyBtn) {
          e.stopPropagation();
          const read = byKey.get(copyBtn.dataset.copyType)?.text;
          if (read) {
            const text = await read();
            if (text) {
              navigator.clipboard.writeText(text).then(
                () => dialog.showToast("已复制", "success")
              );
            }
          }
          return;
        }
        const row = e.target.closest(".cache-row");
        if (row) {
          this.#toggleCacheItem(row.querySelector(".cache-head"));
        }
      });
    }
  }

  // 关闭时校验并持久化运行参数与 secUid；返回 false 表示校验未通过、保持弹窗打开
  //（由 appShell.requestDialogClose 调用：X/Esc/壳层关闭钮/完成钮 同一收口）
  async saveBeforeClose() {
    if (!this.#dialogBody) return true;
    const shell = this.#dialogBody.querySelector(".settings-shell");
    // 设置面板未打开（当前弹窗是其它面板）时无需处理
    if (!shell) return true;
    const values = {};
    for (const key of CONFIG_FIELDS) {
      const input = this.#dialogBody.querySelector(`.config-input[data-key="${key}"]`);
      const raw = input.value.trim();
      const num = Number(raw);
      if (!raw || !Number.isFinite(num) || num <= 0) {
        dialog.showToast(`"${FIELD_LABELS[key] || key}" 需为有效的正数`, "error");
        return false;
      }
      values[key] = num;
    }
    for (const { label, key } of DELAY_FIELDS) {
      if (values[`${key}DelayMin`] > values[`${key}DelayMax`]) {
        dialog.showToast(`${label}延迟最小值不能大于最大值`, "error");
        return false;
      }
    }
    // 批次休息：每任务独立校验（批次大小为整数，暂停 min ≤ max）
    for (const { label, kind } of BATCH_FIELDS) {
      const size = values[`${kind}BatchSize`];
      if (!Number.isInteger(size) || size < BATCH_SIZE_MIN || size > BATCH_SIZE_MAX) {
        dialog.showToast(`${label}批次请求数需为 ${BATCH_SIZE_MIN}~${BATCH_SIZE_MAX} 的整数`, "error");
        return false;
      }
      if (values[`${kind}BatchPauseMin`] > values[`${kind}BatchPauseMax`]) {
        dialog.showToast(`${label}批次暂停最小值不能大于最大值`, "error");
        return false;
      }
    }
    // 批量下载并发：作品级与图集图片级共用同一队列，1=串行；只有下限，不设人为上限
    if (
      !Number.isInteger(values.downloadConcurrency) ||
      values.downloadConcurrency < config.DOWNLOAD_CONCURRENCY_MIN
    ) {
      dialog.showToast(
        `批量下载并发需为 ≥${config.DOWNLOAD_CONCURRENCY_MIN} 的整数`,
        "error",
      );
      return false;
    }
    // 下载重试次数 / 间隔：与并发同区块，均为正整数
    for (const key of ["downloadMaxRetry", "fetchRetryDelay"]) {
      if (!Number.isInteger(values[key]) || values[key] < 1) {
        dialog.showToast(`"${FIELD_LABELS[key]}" 需为正整数`, "error");
        return false;
      }
    }
    // 扫描分块大小：只校验正整数；不设上下限，过大/过小的内存与事务风险由设置页提示
    if (!Number.isInteger(values.scanChunkSize) || values.scanChunkSize < 1) {
      dialog.showToast("扫描分块大小需为正整数", "error");
      return false;
    }
    // 导入分块条数：只校验正整数；不设上下限，过大/过小的内存与事务风险由设置页提示
    if (!Number.isInteger(values.importChunkSize) || values.importChunkSize < 1) {
      dialog.showToast("导入分块条数需为正整数", "error");
      return false;
    }
    // 三个校准任务每批处理量：整数 + 上下界（任务条目上限，不是批间休息的请求数）
    for (const { label, key } of RUN_LIMIT_FIELDS) {
      const value = values[key];
      if (
        !Number.isInteger(value) ||
        value < CALIBRATE_RUN_LIMIT_MIN ||
        value > CALIBRATE_RUN_LIMIT_MAX
      ) {
        dialog.showToast(
          `${label}每批处理量需为 ${CALIBRATE_RUN_LIMIT_MIN}~${CALIBRATE_RUN_LIMIT_MAX} 的整数`,
          "error",
        );
        return false;
      }
    }
    // 回顾去重窗口：只校验正整数；不设上下限，内存/存储风险由设置页提示
    if (!Number.isInteger(values.reviewDedupSeenMax) || values.reviewDedupSeenMax < 1) {
      dialog.showToast("去重记忆窗口需为正整数", "error");
      return false;
    }
    // 外观/性能（卡片尺寸 + 滚动预载）：独立于运行参数，校验失败同样保持弹窗打开
    const appearanceValues = this.#readAppearanceValues();
    if (!appearanceValues) return false;
    // 性能：网格首屏/续页/扩容/活动/预铺上限走 runtimeConfig（首屏与续页同步 background 页大小）；
    // 滚动预载仍在 appearance 本地偏好里。保存前先记下旧值，用于判断是否需要收口当前网格
    const performanceValues = this.#readPerformanceValues();
    if (!performanceValues) return false;
    const prevPerformance = runtimeConfig._cache || runtimeConfig.DEFAULTS;
    const performanceChanged = Object.keys(performanceValues).some((key) => {
      const next = performanceValues[key];
      const prev = prevPerformance[key];
      return Array.isArray(next)
        ? !Array.isArray(prev) || next.join(",") !== prev.join(",")
        : next !== prev;
    });
    Object.assign(values, performanceValues);
    // 回顾去重窗口与其余运行参数同一通道落库；去重常开，无开关
    try {
      await runtimeConfig.save(values);
      const secUidInput = this.#dialogBody.querySelector("#settingsSecUid");
      await chrome.storage.local.set({ secUid: secUidInput?.value.trim() || "" });
    } catch {
      dialog.showToast("保存失败", "error");
      return false;
    }
    // 外观：与运行参数同走关闭保存；有实际变化才重落布局（未改不动滚动位置/不触重排）
    const prevAppearance = appearance.values();
    if (Object.keys(appearanceValues).some((key) => appearanceValues[key] !== prevAppearance[key])) {
      appearance.save(appearanceValues);
      appShell.applyAppearance();
    }
    // 性能变更：runtimeConfig.save 已把新值回写 config；活动网格按新硬上限收口，
    // 探针队列同步热更新
    if (performanceChanged) appShell.applyGridPerformance(prevPerformance);
    // 独立模式：与运行参数同走关闭通道；与存储值有变化才下发 SET_MODE（写存储+background 运行态+a-bogus 初始化）
    const modeOn = this.#pendingIndependent ?? Boolean(this.#dialogBody.querySelector("#settingsModeSwitch")?.checked);
    const { independentMode: savedOn } = await chrome.storage.local.get("independentMode");
    if (modeOn !== (savedOn === true)) {
      try {
        const res = await services.bgMsg({ type: "SET_MODE", enabled: modeOn });
        if (!res || res.ok !== true) {
          dialog.showToast(res?.error === "BUSY" ? "任务运行中，模式未切换" : "独立模式切换失败", "error");
          return false;
        }
        this.#pendingIndependent = null;
      } catch {
        dialog.showToast("独立模式切换失败", "error");
        return false;
      }
    }
    return true;
  }
}

export const settings = new Settings();

// ---------- 模板占位填充 ----------
// 模块载入即填充 <template> 内占位（模板元素本身在文档中、content 片段可查）；openPanel 时
// 惰性 clone 模板，生成时机只需早于首次打开设置面板
buildSettingsTaskRows();
