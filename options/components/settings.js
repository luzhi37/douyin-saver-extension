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
import {
  loadOutputDirHandle,
  saveOutputDirHandle,
  clearOutputDirHandle,
  queryDirPermission,
  requestDirPermission,
} from '../../shared/output-dir.js';

// 任务运行参数单一来源：一行 = 一个任务的延迟 min/max + 暂停 min/max + 批次请求数；
// 五个校准任务额外带「每批处理量」。11 个任务完全独立：延迟键与批次 kind 可不同名
//（如扫描收藏 delayKey=syncCollection、batchKind=scanCollections），但同一行内的参数只作用于该任务。
// 任务锁只锁延迟/暂停/批次请求数（运行中实时读取）；每批处理量启动时读取，保持可改（下次生效）。
// 批次大小按 API 请求单元累计：扫描/入库按页计 1 次、取消按条计 1 次、校准每位作者计 2 次。
// group 决定「任务调度」手风琴的分组卡片（校准 / 扫描与入库 / 取消），作者入库按概念稿归入扫描与入库组。
const TASK_FIELDS = [
  { label: "校准作品", group: "校准", delayKey: "syncWorks", batchKind: "syncWorks", runLimitKey: "calibrateRunLimit" },
  { label: "校准点赞", group: "校准", delayKey: "calibrateFavorites", batchKind: "calibrateFavorites", runLimitKey: "calibrateFavoritesRunLimit" },
  { label: "校准收藏", group: "校准", delayKey: "calibrateCollections", batchKind: "calibrateCollections", runLimitKey: "calibrateCollectionsRunLimit" },
  { label: "校准关注", group: "校准", delayKey: "calibrateFollowings", batchKind: "calibrateFollowings", runLimitKey: "calibrateFollowingsRunLimit" },
  { label: "校准候选", group: "校准", delayKey: "calibrateCandidates", batchKind: "calibrateCandidates", runLimitKey: "calibrateCandidatesRunLimit" },
  { label: "扫描关注", group: "扫描与入库", delayKey: "syncFollowings", batchKind: "syncFollowings" },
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
  "calibrateFavorites",
  "calibrateCollections",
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
// 校准每批处理量边界（五个校准任务共用）：一次校准任务的条目上限（与批次休息的请求数无关）
const CALIBRATE_RUN_LIMIT_MIN = 1;
const CALIBRATE_RUN_LIMIT_MAX = 100000;

// 非延迟运行参数（键与 runtimeConfig.DEFAULTS 一致）
const PLAIN_CONFIG_FIELDS = [
  "timeoutRequest", "timeoutSecurityStatus",
  "syncKeepaliveInterval", "syncRetryMax",
  "scanChunkSize", "importChunkSize", "downloadConcurrency",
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
  unloadRootMarginScreens: "侧栏卸载屏数",
};

// 性能键 → 展示名（保存校验 toast 用）；默认值/上下限统一取 core 的 PERFORMANCE_SPEC
const PERFORMANCE_LABELS = {
  gridFirstPageSize: "网格首屏条数",
  gridMountMax: "网格活动卡片上限",
  sidebarScrollThreshold: "侧栏触底加载距离",
  sidebarDefaultCols: "侧边栏默认展开列数",
};

// 自动备份设置（键与 runtimeConfig.DEFAULTS 一致）：一个开关 + 两个整数项。安静期单位秒、
// 保留份数按每域计；上下限只拦明显错值
const BACKUP_FIELDS = [
  { key: "backupEnabled", label: "自动备份", boolean: true },
  { key: "backupQuietSec", label: "安静期", min: 0, max: 86400, unit: "秒" },
  { key: "backupKeep", label: "保留份数", min: 1, max: 365, unit: "份" },
];

// 容差带成对校验：下限必须小于上限（相等即零宽容差带，布局无可行解）
const APPEARANCE_PAIRS = [["cardSizeBandMin", "cardSizeBandMax", "卡片尺寸调整范围"]];

// 视图元数据：左导航 data-view → 头部标题/描述/脚部提示（提示口径随视图：参数页可改、诊断页只读）。
// 导航为单一列表，不分组；无可见组标题、无折叠。
// 任务锁按「实时读取 + 任务 kind」细分（data-task-lock 锁键），不再整页/整段 inert。
const SETTINGS_VIEWS = {
  appearance: {
    title: "外观",
    desc: "主题、网格与侧边栏卡片尺寸与间距；主题即时生效，尺寸/间距关闭设置时保存。",
    hint: "主题即时生效；尺寸与间隙关闭设置时保存",
  },
  network: {
    title: "网络与下载",
    desc: "网络请求、超时重试与批量下载；带锁项在对应任务运行中不可改。",
    hint: "关闭设置时保存",
  },
  independent: {
    title: "独立模式",
    desc: "运行模式、secUid 与凭据缓存；后台任务期间仅锁运行模式。",
    hint: "关闭设置时保存",
  },
  data: {
    title: "数据管理",
    desc: "整域导出、导入、重置，输出目录与自动备份；导入分块在导入任务期间锁定。",
    hint: "输出目录立即生效；其余关闭设置时保存",
  },
  tasks: {
    title: "任务调度",
    desc: "写入分块、请求延迟、批次休息与每批处理量；任务运行时锁定对应实时参数。",
    hint: "关闭设置时保存",
  },
  performance: {
    title: "性能",
    desc: "网格滚动预载与卸载距离、首屏条数与活动卡片上限，以及侧边栏触底加载距离。",
    hint: "关闭设置时保存",
  },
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
    label: "browserFeatures",
    title: "ABogus 指纹参数：UA / platform / 语言 / 屏幕 / CPU / 内存；页面采集优先，缺失字段由后台纯算补齐",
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

// 凭据缓存时间戳键：面板打开期间只订阅这些键的变化（任务数据写库不触发缓存行重渲）
const CACHE_TIME_KEYS = [
  "savedCookieTime",
  "savedMsTokenTime",
  "savedWebIdTime",
  "browserFeaturesTime",
  "favoriteGuardTime",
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
  // 缓存时间轻量重渲的防抖定时器：一次 capture 会连写 storage，只在尾部重画一次缓存行
  #cacheTimeTimer = null;
  // 输出目录：句柄缓存（选择器/授权需要用户手势，点击时不能再 await 读取）与展示信息
  #outputDirHandle = null;
  #outputDirInfo = null;

  constructor() {
    // 任务锁按「任务 kind + 实时读取」细分：一个任务结束、另一个接上时 busy 仍为 true，
    // 所以订阅 kind/status 签名变化，而不是只看非终态布尔值。
    taskDock.onTasksChange(() => this.setTaskLocked());
    // 凭据缓存时间实时回填：打开抖音标签页会自动推送签名材料/Cookie 等，面板开着时
    // 只重画缓存行（不碰运行参数输入，避免覆盖用户未保存的编辑）。
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (CACHE_TIME_KEYS.some((key) => key in changes)) this.#scheduleCacheTimesPatch();
    });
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
      scanChunk: taskDock.isAnyKindBusy([
        "syncWorks",
        "calibrateFavorites",
        "calibrateCollections",
        "importWorks",
      ]),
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
    // 输出目录：句柄与权限状态（必须在自动备份状态行之前回填，状态行的位置提示要用到）
    await this.#renderOutputDirSection();
    // 自动备份：开关与三个数值项回填；状态行取最近一次 BACKUP_STATE 快照
    this.#renderBackupSection();
    this.#renderBackupStatus();
    // 外观单选：偏好归 theme.js（localStorage），即时生效、不参与关闭保存
    const themePref = theme.pref();
    for (const input of this.#dialogBody.querySelectorAll('input[name="uiTheme"]')) {
      input.checked = input.value === themePref;
    }
  }

  // 设置面板是否正在显示：dialogOverlay 的 hidden 是全局「有无弹窗」信号；
  // 弹窗关闭后基层 body 内容仍留在 DOM，必须同时校验 .settings-shell 还在。
  #cachePanelVisible() {
    return !!this.#dialogBody?.querySelector(".settings-shell")
      && !dom.dialogOverlay.classList.contains("hidden");
  }

  // 缓存时间变化后的轻量重渲：防抖合并一次 capture 的连续写库，只重画 .cache-item，
  // 不动运行参数/外观输入（用户可能正在编辑未保存的值）。
  #scheduleCacheTimesPatch() {
    if (!this.#cachePanelVisible()) return;
    if (this.#cacheTimeTimer) clearTimeout(this.#cacheTimeTimer);
    this.#cacheTimeTimer = setTimeout(() => {
      this.#cacheTimeTimer = null;
      this.#patchCacheTimes();
    }, 200);
  }

  async #patchCacheTimes() {
    if (!this.#cachePanelVisible()) return;
    try {
      const [ci, ct] = await Promise.all([
        services.bgMsg({ type: "GET_COOKIE_INFO" }),
        services.bgMsg({ type: "GET_CACHE_TIMES" }),
      ]);
      // 读取失败保持旧行，避免把时间列清成「未捕获」
      if (ci?.error || ct?.error || !this.#cachePanelVisible()) return;
      this.#renderCacheList(ci, ct);
    } catch {
      // 面板关闭/后台重启：下次打开设置时全量重读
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
  // 布尔项回填 checked，其余直接写数值。
  #renderPerformanceSection() {
    const cfg = runtimeConfig._cache || runtimeConfig.DEFAULTS;
    for (const input of this.#dialogBody.querySelectorAll(".performance-input")) {
      const key = input.dataset.key;
      const value = cfg[key];
      if (input.type === "checkbox") {
        input.checked = value === true;
        continue;
      }
      input.value = value ?? "";
    }
  }

  // 输出目录：句柄存 IndexedDB（shared/output-dir.js），这里查权限状态并回填状态行。
  // 浏览器不暴露完整路径，只能显示所选文件夹名称；未选择 = 默认的浏览器「下载」目录
  async #renderOutputDirSection() {
    const status = this.#$("outputDirStatus");
    const pick = this.#$("outputDirPickBtn");
    const reauth = this.#$("outputDirReauthBtn");
    const reset = this.#$("outputDirResetBtn");
    if (!status || !pick || !reauth || !reset) return;
    let info = { configured: false, name: "", permission: "" };
    try {
      const handle = await loadOutputDirHandle();
      this.#outputDirHandle = handle;
      if (handle) {
        info = {
          configured: true,
          name: handle.name || "已选目录",
          permission: await queryDirPermission(handle),
        };
      }
    } catch {
      this.#outputDirHandle = null;
    }
    this.#outputDirInfo = info;
    if (!info.configured) {
      status.textContent = "当前：浏览器「下载」目录（默认）";
      status.title = "";
    } else if (info.permission === "granted") {
      status.textContent = `当前：自定义目录「${info.name}」（已授权）`;
      status.title = `已选文件夹：${info.name}（浏览器不暴露完整路径）`;
    } else if (info.permission === "denied") {
      status.textContent = `当前：自定义目录「${info.name}」（未授权，请重新选择或授权）`;
      status.title = "权限已被拒绝：重新选择目录，或恢复默认";
    } else {
      status.textContent = `当前：自定义目录「${info.name}」（需要重新授权，自动备份无法写入）`;
      status.title = "浏览器重启后需要重新授权：点「授权」并在弹窗里允许";
    }
    reauth.classList.toggle("hidden", !(info.configured && info.permission !== "granted"));
    reset.classList.toggle("hidden", !info.configured);
    pick.textContent = info.configured ? "更改目录" : "选择目录";
    const supported = typeof window.showDirectoryPicker === "function";
    pick.disabled = !supported;
    pick.title = supported ? "" : "当前浏览器不支持选择文件夹";
    // 备份状态行的 title 也带当前位置，目录变化后一并刷新
    this.#renderBackupStatus();
  }

  // 选择输出目录：showDirectoryPicker 必须在用户手势内同步调用（前面不能再 await），
  // 因此上一次的句柄用渲染时缓存的 #outputDirHandle，而不是现读 IndexedDB
  async #pickOutputDir() {
    if (typeof window.showDirectoryPicker !== "function") {
      dialog.showToast("当前浏览器不支持选择文件夹", "error");
      return;
    }
    let handle;
    try {
      handle = await window.showDirectoryPicker({ id: "douyin-saver-output-dir", mode: "readwrite" });
    } catch (err) {
      // 用户取消选档不提示；其余（如选了系统目录本身被浏览器拒绝）给出原因
      if (err?.name === "AbortError") return;
      dialog.showToast("选择目录失败：" + (err?.message || String(err)), "error");
      return;
    }
    try {
      await saveOutputDirHandle(handle);
    } catch (err) {
      dialog.showToast("保存目录选择失败：" + (err?.message || String(err)), "error");
      return;
    }
    await this.#renderOutputDirSection();
    await this.#notifyOutputDirChanged();
    dialog.showToast(`输出目录已设为「${handle?.name || "已选目录"}」`, "success");
  }

  // 重新授权：requestPermission 同样需要用户手势（点「授权」即是）；成功后立刻把各域排一轮
  async #reauthOutputDir() {
    if (!this.#outputDirHandle) await this.#renderOutputDirSection();
    const handle = this.#outputDirHandle;
    if (!handle) {
      dialog.showToast("未找到已选目录，请重新选择目录", "error");
      return;
    }
    const permission = await requestDirPermission(handle);
    if (permission !== "granted") {
      dialog.showToast("未获得目录授权，请重新选择目录", "error");
      return;
    }
    await this.#renderOutputDirSection();
    await this.#notifyOutputDirChanged();
    dialog.showToast("已授权，自动备份将写入该目录", "success");
  }

  // 恢复默认：删除保存的句柄，导出与备份回到浏览器「下载」目录；旧目录里已有的文件不动
  async #resetOutputDir() {
    try {
      await clearOutputDirHandle();
    } catch (err) {
      dialog.showToast("恢复默认失败：" + (err?.message || String(err)), "error");
      return;
    }
    await this.#renderOutputDirSection();
    await this.#notifyOutputDirChanged();
    dialog.showToast("已恢复为浏览器「下载」目录", "success");
  }

  // 通知后台输出目录已变化：清掉失败退避、各域标脏备一轮，并带回最新状态快照
  async #notifyOutputDirChanged() {
    try {
      const res = await services.bgMsg({ type: "BACKUP_OUTPUT_CHANGED" });
      if (res?.ok && res.enabled !== undefined) this.onBackupState(res);
    } catch {
      /* 后台无响应时下次打开设置/备份会重新读取 */
    }
  }

  // 自动备份输入回填：布尔项回填 checked，其余直接写数值（与运行参数共用 runtimeConfig）
  #renderBackupSection() {
    const cfg = runtimeConfig._cache || runtimeConfig.DEFAULTS;
    for (const input of this.#dialogBody.querySelectorAll(".backup-input")) {
      const key = input.dataset.key;
      if (input.type === "checkbox") {
        input.checked = cfg[key] !== false;
        continue;
      }
      input.value = cfg[key] ?? "";
    }
  }

  // 备份状态行：最近一次成功备份时刻 + 失败 / 进行中 / 已暂停 / 待备提示。数据取
  // state.backup（BACKUP_STATE 广播实时更新）；没有快照时提示读取中并禁用「立即备份」
  #renderBackupStatus() {
    const status = this.#$("backupStatus");
    const btn = this.#$("backupNowBtn");
    if (!status || !btn) return;
    const snap = state.backup;
    const domainLabel = (domain) => config.DOMAINS_META[domain]?.label || domain;
    const latest = Math.max(0, ...Object.values(snap?.lastBackupAt || {}));
    let text = latest ? `上次备份 ${utils.formatCacheTime(latest)}` : "尚未备份";
    if (!snap) text = "正在读取…";
    else if (!snap.enabled) text = "自动备份已关闭";
    else if (snap.lastError) text += ` · ${domainLabel(snap.lastError.domain)}域备份失败：${snap.lastError.error}`;
    else if (snap.running) text += " · 正在备份";
    else if (snap.lost?.length) text += ` · 已暂停：${snap.lost.map(domainLabel).join("、")}（条数异常，见页面提醒）`;
    else if (snap.pending?.length) text += ` · 待备：${snap.pending.map(domainLabel).join("、")}`;
    status.textContent = text;
    const dirText = this.#outputDirInfo?.configured
      ? `自定义目录「${this.#outputDirInfo.name}」`
      : "浏览器的「下载」目录";
    status.title = snap?.prefix ? `备份位置：${dirText}，文件名以「${snap.prefix}」开头` : "";
    btn.disabled = !snap || snap.running || !snap.enabled;
  }

  // 自动备份读数：按 BACKUP_FIELDS 的上下限校验（安静期允许 0）。
  // 返回 null 表示校验失败（已 toast）
  #readBackupValues() {
    const values = {};
    for (const { key, label, boolean, min, max, unit } of BACKUP_FIELDS) {
      const input = this.#dialogBody.querySelector(`.backup-input[data-key="${key}"]`);
      if (boolean) {
        values[key] = input.checked === true;
        continue;
      }
      const raw = input.value.trim();
      const num = Number(raw);
      if (raw === "" || !Number.isInteger(num) || num < min || num > max) {
        dialog.showToast(`"${label}" 需为 ${min}~${max} 的整数（${unit}）`, "error");
        return null;
      }
      values[key] = num;
    }
    return values;
  }

  // BACKUP_STATE 广播到达：存快照；设置面板开着时只重画状态行，不动用户正在编辑的输入
  onBackupState(snapshot) {
    state.backup = snapshot;
    if (this.#dialogBody?.querySelector(".settings-shell") && !dom.dialogOverlay.classList.contains("hidden")) {
      this.#renderBackupStatus();
    }
  }

  // 「立即备份」：不看脏标记备全部域，等本轮结束按结果提示；疑似丢库的域由 background 跳过
  async #backupNow() {
    const btn = this.#$("backupNowBtn");
    const status = this.#$("backupStatus");
    btn.disabled = true;
    status.textContent = "正在备份…";
    try {
      const res = await services.bgMsg({ type: "BACKUP_RUN" });
      if (!res || res.ok !== true) {
        dialog.showToast(
          res?.error === "BACKUP_DISABLED" ? "自动备份已关闭，请先打开开关" : `备份失败: ${res?.error || "未知错误"}`,
          "error",
        );
        return;
      }
      const written = (res.done || []).filter((item) => !item.skipped).length;
      const failed = res.failed || [];
      const suspended = (res.suspended || []).length;
      if (failed.length) {
        dialog.showToast(`备份完成：${written} 个域已写入，${failed.length} 个域失败`, "error");
      } else if (suspended) {
        dialog.showToast(`备份完成：${written} 个域已写入，${suspended} 个域因条数异常已暂停`, "info");
      } else {
        dialog.showToast(`备份完成：${written} 个域已写入`, written ? "success" : "info");
      }
    } catch {
      dialog.showToast("备份失败: 后台无响应", "error");
    } finally {
      // 结果同时经 BACKUP_STATE 广播到达；这里兜底重查，避免广播先于本页订阅到达时状态行停在旧值
      services.bgMsg({ type: "BACKUP_GET_STATE" }).then((snap) => snap?.ok && this.onBackupState(snap));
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

  // 性能读数：下拉/数值项统一按 PERFORMANCE_SPEC 的上下限校验；保留的四项都为整数。
  // 返回 null 表示校验失败（已 toast）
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
      const num = Number(raw);
      const belowMin = Number.isFinite(spec.min) && num < spec.min;
      const aboveMax = Number.isFinite(spec.max) && num > spec.max;
      if (!raw || !Number.isInteger(num) || belowMin || aboveMax) {
        const range = Number.isFinite(spec.max)
          ? `${spec.min}~${spec.max}`
          : `≥${spec.min}`;
        dialog.showToast(
          `"${PERFORMANCE_LABELS[key] || key}" 需为 ${range} 的整数`,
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
    // 自动备份「立即备份」：备全部域并等本轮结束；进行中由按钮禁用防重复
    this.#$("backupNowBtn").addEventListener("click", () => this.#backupNow());
    // 输出目录：选择 / 重新授权 / 恢复默认（选择与授权都必须在点击手势内直接调用）
    this.#$("outputDirPickBtn")?.addEventListener("click", () => this.#pickOutputDir());
    this.#$("outputDirReauthBtn")?.addEventListener("click", () => this.#reauthOutputDir());
    this.#$("outputDirResetBtn")?.addEventListener("click", () => this.#resetOutputDir());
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
    // 五个校准任务每批处理量：整数 + 上下界（任务条目上限，不是批间休息的请求数）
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
    // 外观/性能（卡片尺寸 + 滚动预载）：独立于运行参数，校验失败同样保持弹窗打开
    const appearanceValues = this.#readAppearanceValues();
    if (!appearanceValues) return false;
    // 性能：首屏条数与活动上限走 runtimeConfig（首屏同步 background 页大小）；
    // 滚动预载仍在 appearance 本地偏好里。保存前先记下旧值，用于判断是否需要收口当前网格
    const performanceValues = this.#readPerformanceValues();
    if (!performanceValues) return false;
    // 自动备份与其余运行参数同一通道落库；background 收到 RELOAD_CONFIG 后按开关变化重排
    const backupValues = this.#readBackupValues();
    if (!backupValues) return false;
    Object.assign(values, backupValues);
    const prevPerformance = runtimeConfig._cache || runtimeConfig.DEFAULTS;
    const performanceChanged = Object.keys(performanceValues).some(
      (key) => performanceValues[key] !== prevPerformance[key],
    );
    Object.assign(values, performanceValues);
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
