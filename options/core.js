// ---------- 共享基础设施（core） ----------
// 由原 options/options.js 顶层 7 个全局对象拆出：config / dom / state / store / utils / runtimeConfig / services；
// 另含 appearance（外观/性能：主网格与侧栏卡片尺寸 + 滚动预载本地偏好，第 8 个共享全局，见下方 appearance 段）。
// 仅依赖 shared/ 下的纯函数/常量模块，是模块图中第一个被完全求值的模块；所有类模块经 ES import 引用本模块导出物。

import { sortSavedAtDesc, mergeSavedAtDesc, mergeSavedAtDescFast, authorKeyOf } from "../shared/author-sort.js";
import { RUNTIME_DEFAULTS, migrateLegacyRuntimeConfig } from "../shared/runtime-defaults.js";
import {
  REVIEW_DEFAULT_COUNT,
  REVIEW_MAX_COUNT,
  REVIEW_MAX_EXCLUDE,
  IMPORT_TRANSFER_THRESHOLD,
  IMPORT_TRANSFER_CHUNK,
} from "../shared/limits.js";
import { URL_BASE, URL_USER_SELF, TAB_QUERY } from "../shared/douyin-urls.js";
import { DOMAINS, WORK_RECORD_DOMAINS, AUTHOR_RECORD_DOMAINS, SOURCE_DOMAINS, REVIEW_DOMAIN, isKnownDomain, isWorkDomain, isAuthorDomain } from "../shared/domains.js";
import { EagerLoadScheduler } from "./data/eager-load-scheduler.js";

// ---------- config ----------
export const config = {
  // 结构断言开关（?ddm_debug=1）：P0-1 归并唯一性等开发期检查；生产不打开
  DEBUG_GRID_ASSERT: typeof location !== "undefined" && new URLSearchParams(location.search).has("ddm_debug"),

  // 视频重试（设置「媒体」可改）
  VIDEO_RETRY_DELAYS: [...RUNTIME_DEFAULTS.videoRetryDelays],
  VIDEO_RETRY_MAX: RUNTIME_DEFAULTS.videoRetryMax,
  VIDEO_RETRY_FALLBACK_DELAY: RUNTIME_DEFAULTS.videoRetryFallbackDelay,

  // 媒体熔断：窗口内失败密集超阈值时暂停媒体重试（网络异常降级）
  MEDIA_FAIL_WINDOW: RUNTIME_DEFAULTS.mediaFailWindow,
  MEDIA_FAIL_MAX: RUNTIME_DEFAULTS.mediaFailMax,
  MEDIA_BREAK_COOLDOWN: RUNTIME_DEFAULTS.mediaBreakCooldown,

  // 超时
  FETCH_RETRY_DELAY: RUNTIME_DEFAULTS.fetchRetryDelay,
  VIDEO_FALLBACK_TIMEOUT: RUNTIME_DEFAULTS.videoFallbackTimeout,

  // UI 延迟（固定内部值，2026-12-03 移出设置）
  HOVER_PREVIEW_DELAY: 200,
  BLOB_REVOKE_DELAY: 10000,
  NOTE_AUTO_PLAY_INTERVAL: 3000,
  // 侧边栏档位：N 列 × 侧栏固定卡宽（wN = N×SIDEBAR_CARD_SIZE + (N+1)*SIDEBAR_CARD_GAP +
  // 滚动条槽宽）与收起(0)，无连续宽度、无容差带。卡宽由设置
  //「外观 → 侧边栏卡片 → 卡片尺寸」独立决定（appearance.sidebarCardSize，启动/保存时覆盖
  // 本键），不随主网格实际落笔卡宽浮动（2026-12-04 解耦）。N 从 1 起因可用宽度上限
  // 决定（展开默认列数见 config.SIDEBAR_DEFAULT_COLS，设置「侧边栏」可改）；
  // 可用上限只约束面板最大宽度——保证主网格至少保留两列最小卡宽（见 SidebarWidth
  // #stopList），不参与侧栏卡宽求解；全部档位放不下（非拖拽路径）被动收起归 0，窗口
  // 回宽自动恢复。
  // 2026-12-08 单一间距：卡片间距与网格四周内边距同值——原 SIDEBAR_GRID_PADDING 独立常数
  // 已删除，内边距一律取本键（CSS 侧 --sb-card-gap 同时供 gap 与 padding 使用，由
  // Sidebar #applyCardMetrics 写节点、options.css 兜底）。档位宽同一常数计算：
  // 档位公式里「(N−1) 个列间距 + 左右 2 个内边距」合并成 (N+1) 个间距。
  // 设置「外观 → 侧边栏卡片 → 间距与边距」可改（appearance.sidebarCardGap 覆盖本键）
  SIDEBAR_CARD_GAP: 8,
  // 侧栏卡片尺寸（px；缺省值须与 options.css 的 --sb-card-size 兜底一致）：只影响
  // 侧边作品栏的列轨，与主网格 CARD_SIZE_FALLBACK 完全独立，由 appearance.apply 覆盖
  SIDEBAR_CARD_SIZE: 220,
  SIDEBAR_SCROLL_THRESHOLD: RUNTIME_DEFAULTS.sidebarScrollThreshold,
  SIDEBAR_FILL_THRESHOLD: RUNTIME_DEFAULTS.sidebarFillThreshold,
  SIDEBAR_IMG_PER_FRAME: RUNTIME_DEFAULTS.sidebarImgPerFrame,
  // 侧栏 DOM 头部裁剪：保留上限、单次最多摘除数、上滚重建页大小与触发阈值。
  // KEEP_ITEMS=0 关闭裁剪；上滚重建重新查 presence 后 prepend。
  SIDEBAR_KEEP_ITEMS: RUNTIME_DEFAULTS.sidebarKeepItems,
  SIDEBAR_PRUNE_BATCH: RUNTIME_DEFAULTS.sidebarPruneBatch,
  SIDEBAR_REBUILD_PAGE: RUNTIME_DEFAULTS.sidebarRebuildPage,
  SIDEBAR_REBUILD_THRESHOLD: RUNTIME_DEFAULTS.sidebarRebuildThreshold,
  SIDEBAR_REBUILD_GUARD_MS: RUNTIME_DEFAULTS.sidebarRebuildGuardMs,
  // 侧栏封面失败重试间隔（毫秒）：探针失败先等一拍再换次选/原 URL，避开瞬时 CDN 抖动；
  // 只重试一次，避免失效 URL 反复占用探针队列
  SIDEBAR_COVER_RETRY_DELAY: RUNTIME_DEFAULTS.sidebarCoverRetryDelay,
  // 拖拽判定阈值：固定内部值（2026-12-03 移出设置，不再走 runtimeConfig）
  SIDEBAR_DRAG_THRESHOLD: 4,
  SIDEBAR_DEFAULT_COLS: RUNTIME_DEFAULTS.sidebarDefaultCols,

  // 卡片（CARD_HEIGHT_OFFSET = 封面矩形外的信息块高度：8 顶 + 18 作者行 + 8 底 = 34；
  // 必须与 options.css 的 --dy-card-info-height 一致）
  // CARD_SIZE_FALLBACK / 容差带的当前值由下方 appearance 在启动时与应用时覆盖
  //（此处为未读到本地偏好时的缺省；2026-12-04 起作品卡 / 作者卡共用一套尺寸，
  //  侧边作品栏另有独立的 SIDEBAR_CARD_SIZE）
  CARD_SIZE_FALLBACK: 240,
  // 主网格间距（单一值）：同时充当「卡片之间的行列间距」与「#mainGrid 的四边内边距」
  //（2026-12-08 内外合并：首列卡片与分组标签共用一条边线，视窗四周的呼吸 = 卡间留白）。
  // 列宽求解、行高估算、CSS 变量 --dy-card-gap（.main-container 的 gap 与 #mainGrid 的
  // padding 都读它）三处同源；设置「外观 → 网格卡片 → 间距与边距」可改（appearance.cardGap）。
  // 侧边作品栏用独立的 SIDEBAR_CARD_GAP。改这里必须同步 CSS 兜底值，反之亦然。
  // 2026-12-08：18 → 14 → 8（与侧栏 8 对齐，全套外距/间距统一 8；仍是 4pt 网格步长）
  CARD_GAP: 8,
  CARD_HEIGHT_OFFSET: 34,
  // 自适应卡宽容差带（占理想卡宽比例，缺省 0.80–1.20，全域共用一套）：VirtualGrid
  // #applyLayout 带内卡宽钳在 [MIN, MAX]×ideal——上限防「为填满而把卡片拉得过胖」，下限防
  // 「卡片过小不可读」；无可行解（相邻列宽差跨过整个带宽）时改取较少列、钳到上限，
  // 余量由 justify-content 均分——容差带是硬约束，不向下破下限
  CARD_SIZE_BAND_MIN: 0.8,
  CARD_SIZE_BAND_MAX: 1.2,

  // 提示与下载：Toast 停留时长固定（设置项已移除）
  TOAST_DURATION: 2000,
  TOAST_ERROR_DURATION: 4500,
  DOWNLOAD_MAX_RETRY: RUNTIME_DEFAULTS.downloadMaxRetry,
  // 批量下载媒体 CDN 并发（作品级与图集图片级共用）；1=串行回退。
  // 默认值来自 runtimeConfig（设置「网络与下载 → 下载」可改），运行时由 applyRuntimeConfigToClient 覆盖。
  DOWNLOAD_CONCURRENCY: RUNTIME_DEFAULTS.downloadConcurrency,
  DOWNLOAD_CONCURRENCY_MIN: 1,

  // 分块渲染（设置「网格 → 渲染预算」可改；只校验下限，不设人为上限）
  RENDER_CHUNK_SIZE: RUNTIME_DEFAULTS.renderChunkSize,
  RENDER_BUILD_BUDGET_MS: RUNTIME_DEFAULTS.renderBuildBudgetMs,
  // render 换壳：活动槽位超过阈值时用 O(1) replaceWith 换空壳，旧树空闲销毁；
  // 小列表/空态保留同步 innerHTML，避免为清空也制造额外容器
  RENDER_SHELL_SWAP_MIN: RUNTIME_DEFAULTS.renderShellSwapMin,
  // 填充带（预填圈）：带键骨架进入滚动口+N 即触发填充。N 以“屏”为单位保存
  //（APPEARANCE_SPEC.observerRootMarginScreens），运行时按主网格视口高度换算为 px；
  // 默认 1.8 屏 ≈ 4 行——给结构填充后的封面探针留网络提前量（正常滚速下封面在入画前
  // 已提交）。换算后的像素值须 < OBSERVE_CHUNK_SIZE 的单圈行距——哨兵链的观察前沿要
  // 永远盖得住填充带。当前值经「网格 → 滚动缓冲」可改（正数屏，允许小数）
  OBSERVER_ROOT_MARGIN_SCREENS: 1.8,
  OBSERVER_ROOT_MARGIN: "1600px", // 运行时由 OBSERVER_ROOT_MARGIN_SCREENS 派生，勿手改
  OBSERVE_CHUNK_SIZE: RUNTIME_DEFAULTS.observeChunkSize,
  FILL_FRAME_BUDGET_MS: RUNTIME_DEFAULTS.fillFrameBudgetMs,
  // 卸载带：完整卡滚出滚动口+N 降级回骨架。N 以“屏”保存，运行时换算 px；与填充圈
  // 默认保持约 0.9 屏滞回间隙——振幅超过间隙的往返滚动才会触发同一批卡反复填/降级
  //（发生在屏外、探针走 HTTP 缓存，单次成本毫秒级），勿把两圈调到重合；任何闲置预热
  // 范围必须 ⊆ 卸载圈（圈外卡填完会被 unload IO 立即降级，fill→demote 对冲空转）。
  // 当前值经「网格 → 滚动缓冲」可改（正数屏，允许小数；建议仍保持 卸载 > 预载）
  UNLOAD_ROOT_MARGIN_SCREENS: 2.7,
  UNLOAD_ROOT_MARGIN: "2400px", // 运行时由 UNLOAD_ROOT_MARGIN_SCREENS 派生，勿手改
  FAST_SCROLL_THRESHOLD: 300, // 快滚判定固定内部值，2026-12-03 移出设置
  // 预铺槽位上限 + 接近底部扩容阈值（剩余空间 < N 屏时倍增扩容）：
  // 首帧预铺目标由此限制，实际活 DOM 规模仍由 GRID_MOUNT_MAX 硬封顶——切组拆卸、
  // 布局、绘制的 O(N) 成本全部以 N=已挂载数为分母。
  // 默认值来自 shared/runtime-defaults.js；设置「网格 → 挂载」可改（正整数，
  // 不设上下限；实际首铺数仍受 GRID_MOUNT_MAX 封顶）
  GRID_PREMOUNT_CAP: RUNTIME_DEFAULTS.gridPremountCap,
  // 筛选态（封闭视图）预铺上限：筛选视图全量已知、无「未来分页」占位需求，且每次
  // 筛选切换都全量拆建——预铺数直接决定切换的 DOM 成本；滚近底部由键控扩容
  // （#extendIfNeeded 键控分支）倍增补齐真实键卡。上限不得超过活动 DOM 硬上限；
  // 设置「网格 → 挂载」可改，运行时按 min(GRID_MOUNT_MAX, 配置值) 生效
  GRID_PREMOUNT_CAP_FILTER: RUNTIME_DEFAULTS.gridPremountCapFilter,
  // 活动 DOM 硬上限（预铺与自动翻页追加共用）：改一次卡宽要对每张已挂载卡重排其内部
  // 子树，实测约 60µs/张——2000 张时折叠侧栏 = 120ms+，600 张约 20ms。自动翻页把
  // 整域条目全挂进 DOM 是卡顿根因（数据仍在 #viewItems/#itemMap，滚近键控扩容铺卡）。
  // 设置「网格 → 挂载」可改（正整数，不设上下限）；首屏/续页页大小由
  // runtimeConfig.gridFirstPageSize / gridPageSize 独立控制，不再跟随本值。
  GRID_MOUNT_MAX: RUNTIME_DEFAULTS.gridMountMax,
  GRID_EXTEND_THRESHOLD: RUNTIME_DEFAULTS.gridExtendThreshold,
  // 扩容单步新增槽位上限：深域（十万级 totalSlots）倍增到后段时单步会是数千上万张
  // 占位卡克隆 + 整容器布局的长任务——超出部分留待后续滚动 rAF 继续扩，小槽位段
  // 倍增语义不变（2S < S+步长时仍按倍增）。设置「网格 → 挂载」可改
  //（正整数，不设上下限；实际仍受活动窗口上限与已加载条数截断）
  GRID_EXTEND_STEP: RUNTIME_DEFAULTS.gridExtendStep,
  // 远跳追赶单步上限：拖拽把视口丢进尾部占位区（封闭视图）后，按视口带区直铺追赶的
  // 单步新增槽位上限——大 M 下每次容器追加都是全网格重排（实测 2 万卡单次追加约
  // 130ms、4 万卡可达 1s），单步封顶防长冻结，未覆盖视口时下一帧续铺
  GRID_EXTEND_JUMP_STEP: RUNTIME_DEFAULTS.gridExtendJumpStep,
  // 活动窗口上下对称余量（按视口行数的倍数）；值越小重挂越频繁，越大活动 DOM 越多
  GRID_WINDOW_SCREENS: RUNTIME_DEFAULTS.gridWindowScreens,
  // 停稳降级分帧预算：快滚期冻结的降级在停稳后成批积压（沿途数千张），一次性执行
  // 是数百毫秒单任务——按帧预算分帧执行且让位于填充队列
  DEMOTE_FRAME_BUDGET_MS: RUNTIME_DEFAULTS.demoteFrameBudgetMs,
  // 网格媒体探针每帧派发配额（works 封面 + 作者域头像；sidebar 窄列沿用
  // SIDEBAR_IMG_PER_FRAME）。滚入新带时数十张探针按 6/帧要摊十几帧——提到 10
  // 缩短起跑排队；派发只是 new Image()，实际网络并发由浏览器按 host 连接数自限
  GRID_IMG_PER_FRAME: RUNTIME_DEFAULTS.gridImgPerFrame,
  // 预取带封面探针的在途并发上限（可见优先调度的配套，见 probe-queue）：填充圈
  // （OBSERVER_ROOT_MARGIN 默认 1.8 屏，900px 视口约 1600px）内有约 4 行屏外卡，一次性派发曾把同 host 的 6 条
  // 连接占满，屏内封面排在其后要空等十几秒（2Mbps 实测 6 张 note 原图封面 >30s）。
  // 2 条刚好让 CDN 连接保持热态，又不与可见封面抢连接
  PROBE_PREFETCH_INFLIGHT: RUNTIME_DEFAULTS.probePrefetchInflight,
  // 探针队列积压上限：超过后从队首丢弃最旧任务（多半是已滚出/复用的预取项）
  PROBE_MAX_QUEUE: RUNTIME_DEFAULTS.probeMaxQueue,
  // 程序化 scrollTop 回写的保护窗：窗口内落到同值的 scroll 事件不算用户快滚
  // 固定内部值，2026-12-03 移出设置
  PROGRAMMATIC_SCROLL_WINDOW_MS: 150,

  // 全量加载分帧调度（P0）：打开即全量是产品约束，这里只优化尾载让出时机。
  // 设置「网格 → 加载调度」可改；关闭时行为与改造前完全一致。
  EAGER_LOAD_SCHEDULER: RUNTIME_DEFAULTS.eagerLoadScheduler,
  EAGER_LOAD_DEEP_REST_EVERY: RUNTIME_DEFAULTS.eagerLoadDeepRestEvery,
  EAGER_LOAD_DEEP_REST_TIMEOUT_MS: RUNTIME_DEFAULTS.eagerLoadDeepRestTimeoutMs,
  EAGER_LOAD_PAGE_BUDGET_MS: RUNTIME_DEFAULTS.eagerLoadPageBudgetMs,
  // authorCount 加载期免归并（P1）：加载期 state 只追加、收尾一次排序。
  AUTHOR_COUNT_DEFER_MERGE: RUNTIME_DEFAULTS.authorCountDeferMerge,
  // 收尾归并树：按页块两两归并、逐层让出（需先开启免归并）。
  AUTHOR_MERGE_TREE: RUNTIME_DEFAULTS.authorMergeTree,

  // 分组/存储
  TAB_SCROLL_THRESHOLD: 2,
  GROUP_NAME_MAX_LEN: 20,
  TRASH_GROUP_NAME: "稍后删除",
  CALIBRATE_PASS_GROUP_NAME: "校准通过",
  // 导入文件分块上行：单条 chrome.runtime 消息硬上限 64MiB——文件超过阈值时按块大小切片
  // 分条发送，background 缓冲拼回后走既有 import()（值与 background CONFIG 同源于 shared/limits.js）
  IMPORT_TRANSFER_THRESHOLD,
  IMPORT_TRANSFER_CHUNK,

  // 随机回顾（真实回顾域）：本轮数量可自定义（1–500），批次引用最多 500 条
  RANDOM_REVIEW_DEFAULT_COUNT: REVIEW_DEFAULT_COUNT,
  RANDOM_REVIEW_MAX_COUNT: REVIEW_MAX_COUNT,
  RANDOM_REVIEW_MAX_EXCLUDE: REVIEW_MAX_EXCLUDE,

  // URL
  URL_BASE,
  URL_USER_SELF,
  URL_FAVORITE_TAB: TAB_QUERY.favorites,
  URL_COLLECTION_TAB: TAB_QUERY.collections,
  URL_FOLLOWING_TAB: TAB_QUERY.followings,

  // 域元数据唯一来源 shared/domains.js：作品型三域（works/favorites/collections）同构 Work
  // 记录；作者档案型两域（followings 原生关注镜像 / candidates 扩展自建候选池）同构 6 字段记录
  WORK_RECORD_DOMAINS,
  AUTHOR_RECORD_DOMAINS,
  REVIEW_DOMAIN,
  SOURCE_DOMAINS,
  DOMAINS_META: DOMAINS,

  // 正则
  SEC_UID_REGEX: /^\/user\/([^/?]+)/,
};

// ---------- dom ----------
export const dom = {
  domainSwitch: document.querySelector(".domain-switch"),
  dsSlider: document.querySelector(".ds-slider"),
  groupTabs: document.querySelector("#groupTabs"),
  groupTabsTrack: document.querySelector("#groupTabsTrack"),
  crumbDomain: document.querySelector("#crumbDomain"),
  mainContainer: document.querySelector("#mainContainer"),
  emptyState: document.querySelector("#emptyState"),
  batchMove: document.querySelector("#btnBatchMove"),
  batchDelete: document.querySelector("#btnBatchDelete"),
  batchSelectAll: document.querySelector("#btnBatchSelectAll"),
  btnBatchDone: document.querySelector("#btnBatchDone"),
  detailOverlay: document.querySelector("#detailOverlay"),
  detailClose: document.querySelector("#detailClose"),
  detailVideoContainer: document.querySelector("#detailVideoContainer"),
  detailVideoWrap: document.querySelector("#detailVideoWrap"),
  detailVideo: document.querySelector("#detailVideo"),
  detailImageContainer: document.querySelector("#detailImageContainer"),
  detailImage: document.querySelector("#detailImage"),
  detailAudio: document.querySelector("#detailAudio"),
  detailNavLeft: document.querySelector("#detailNavLeft"),
  detailNavRight: document.querySelector("#detailNavRight"),
  detailLoader: document.querySelector("#detailLoader"),
  detailProgress: document.querySelector("#detailProgress"),
  noteSegs: document.querySelector("#noteSegs"),
  detailOrder: document.querySelector("#detailOrder"),
  detailSwitchPrev: document.querySelector("#detailSwitchPrev"),
  detailSwitchNext: document.querySelector("#detailSwitchNext"),
  detailPlayBtn: document.querySelector("#detailPlayBtn"),
  detailTime: document.querySelector("#detailTime"),
  detailAuthor: document.querySelector("#detailAuthor"),
  detailVisit: document.querySelector("#detailVisit"),
  detailAuthorLink: document.querySelector("#detailAuthorLink"),
  detailAuthorAvatar: document.querySelector("#detailAuthorAvatar"),
  detailLikeBtn: document.querySelector("#detailLikeBtn"),
  detailCollectBtn: document.querySelector("#detailCollectBtn"),
  detailSaveBtn: document.querySelector("#detailSaveBtn"),
  detailCreateTime: document.querySelector("#detailCreateTime"),
  detailMuteBtn: document.querySelector("#detailMuteBtn"),
  detailLoopBtn: document.querySelector("#detailLoopBtn"),
  detailDownloadBtn: document.querySelector("#detailDownloadBtn"),
  detailCounter: document.querySelector("#detailCounter"),
  detailCounterInput: document.querySelector("#detailCounterInput"),
  detailCounterTotal: document.querySelector("#detailCounterTotal"),
  detailBody: document.querySelector(".detail-body"),
  dialogOverlay: document.querySelector("#dialogOverlay"),
  // 弹窗四元素由 Dialog 动态指向顶层实例元素（仅 components/dialog.js 可写），即时访问自动命中顶层；
  // dialogOverlay 恒指基层，其 hidden 即「有无弹窗」全局信号
  dialogTitle: document.querySelector("#dialogTitle"),
  dialogBody: document.querySelector("#dialogBody"),
  dialogFooter: document.querySelector("#dialogFooter"),
  dialogClose: document.querySelector("#dialogClose"),
  fileInput: document.querySelector("#fileInput"),
  btnReviewRandom: document.querySelector("#btnReviewRandom"),
  btnReviewAppend: document.querySelector("#btnReviewAppend"),
  taskDock: document.querySelector("#taskDock"),
  taskDockTitle: document.querySelector("#taskDockTitle"),
  taskDockStatus: document.querySelector("#taskDockStatus"),
  taskDockPips: document.querySelector("#taskDockPips"),
  taskDockToggle: document.querySelector("#taskDockToggle"),
  taskDockBody: document.querySelector("#taskDockBody"),
  btnTaskDock: document.querySelector("#btnTaskDock"),
  railTaskBadge: document.querySelector("#railTaskBadge"),
  btnBatch: document.querySelector("#btnBatch"),
  btnGroupManage: document.querySelector("#btnGroupManage"),
  mainGrid: document.querySelector("#mainGrid"),
  errorState: document.querySelector("#errorState"),
  btnRetry: document.querySelector("#btnRetry"),
  btnAuthorImport: document.querySelector("#btnAuthorImport"),
  // 顶栏工具菜单（2026-12-08 自左导航轨迁入）：触发器 + 弹出面板 + 面板内两枚域动作
  toolMenu: document.querySelector("#toolMenu"),
  btnToolMenu: document.querySelector("#btnToolMenu"),
  toolMenuPanel: document.querySelector("#toolMenuPanel"),
  btnToolCalibrate: document.querySelector("#btnToolCalibrate"),
  btnToolSync: document.querySelector("#btnToolSync"),
  btnSettings: document.querySelector("#btnSettings"),
  sidebar: document.querySelector("#sidebar"),
  sidebarBody: document.querySelector("#sidebarBody"),
  sidebarWorksGrid: document.querySelector("#sidebarWorksGrid"),
  sidebarAuthorName: document.querySelector("#sidebarAuthorName"),
  sidebarAuthorStatus: document.querySelector("#sidebarAuthorStatus"),
  sidebarAuthorSub: document.querySelector("#sidebarAuthorSub"),
  sidebarAuthorToggleCandidate: document.querySelector("#sidebarAuthorToggleCandidate"),
  sidebarAuthorImportWorks: document.querySelector("#sidebarAuthorImportWorks"),
  sidebarAuthorClose: document.querySelector("#sidebarAuthorClose"),
  sidebarLoader: document.querySelector("#sidebarLoader"),
  sidebarEndNotice: document.querySelector("#sidebarEndNotice"),
  sidebarResizeHandle: document.querySelector("#sidebarResizeHandle"),
  sidebarWorkTemplate: document.querySelector("#sidebarWorkTemplate"),
  batchSaveToWorks: document.querySelector("#btnBatchSaveToWorks"),
  batchSaveToCandidates: document.querySelector("#btnBatchSaveToCandidates"),
  batchDownload: document.querySelector("#btnBatchDownload"),
  batchCount: document.querySelector("#batchCount"),
  batchTotal: document.querySelector("#batchTotal"),
  searchInput: document.querySelector("#searchInput"),
  sbCount: document.querySelector("#sbCount"),
  sbWorkFilters: document.querySelector("#sbWorkFilters"),
  sbSort: document.querySelector("#sbSort"),
  sbType: document.querySelector("#sbType"),
  sbFollowFilters: document.querySelector("#sbFollowFilters"),
  sbFollowSort: document.querySelector("#sbFollowSort"),
  sbReviewSource: document.querySelector("#sbReviewSource"),
  sbReviewCount: document.querySelector("#sbReviewCount"),
  btnClearInBar: document.querySelector("#btnClearInBar"),
  btnSearchGo: document.querySelector("#btnSearchGo"),
  // 全局 Toast 容器（顶部居中堆叠；Dialog.showToast 按条创建）
  toastStack: document.querySelector("#toastStack"),
};

// ---------- state ----------
export const state = {
  domain: "works",
  works: [],
  followings: [],
  favorites: [],
  collections: [],
  candidates: [],
  currentGroupId: "all",
  batchMode: false,
  selectedIds: new Set(),
  // 全页媒体静音偏好（网格卡片预览 + 详情播放器共用单一事实源）：两处静音按钮都读写
  // 此标志，所有媒体渲染/起播路径统一施加；仅页面生命周期内保持，不落存储
  mediaMuted: false,
  activeDialog: null,
  currentAuthorSecUid: null,
  sidebarCursor: null,
  sidebarLoading: false,
  // 关注全集 uid 集合（候选域重叠比对 + 作品卡作者状态 chip 共用）：全量不受分组影响，
  // 加载失败时保留旧集合
  followedUids: new Set(),
  // 候选域 uid 全集（作品卡作者状态 chip）：与 followedUids 同款主键集
  candidateUids: new Set(),
  // 短操作弹窗锁：为 true 时禁止点击 X 关闭，待操作完成才解锁
  preventDialogClose: false,
  // 渐进加载的一次性预铺额度 { domain, groupId, total }：首页渲染时消费（renderCards
  // 读取后即清），按 total 建立滚动总高、首屏预铺至 premountCap 上限，余页经 fillSlots
  // 以键前缀自锚定回填
  gridSlots: null,
  // 当前域+分组的后台权威总量（作品型三域 = GET_* page:0 的 total；作者域 = 单发全量
  // 长度）：用于加载期占位与分组 tab 数字校正；搜索栏只显示 K，不再展示该总量。
  // 切域/切组瞬间由 gridTotals 缓存先给出占位，首页到达后校正；无缓存显示「…」
  gridTotal: null,
  // 「domain|groupId」→ page-0 权威 total 缓存：切域/切组的占位与当前分组 tab 校正共用。
  // 分组栏数字不走这里——由 GET_DOMAIN_GROUPS 的原子快照一次渲染
  gridTotals: {},
  // 首屏数据未到达（切域/切组后网格已清场）：K 恒 0；首页落库即清
  gridPending: false,
  // 域数据写入版本号：SearchBar 视图阶段缓存（#viewCache）的失效判据。store 的数据
  // 变更方法自动自增；绕过 store 封装的原地写入（StoreSync.#tryHeadInsert /
  // #applyStoreUpserts）必须手动自增，否则缓存读到脏视图
  //（红线见 docs/07-options-ui.md「视图缓存」）
  dataVersion: 0,
  // 回顾域是真实域：state.review 为回源 hydration 后的当前批次，reviewSourceDomain/kind
  // 记录批次来源与卡片类型（works/authors），用于动态选择搜索视图与网格实例
  review: [],
  reviewSourceDomain: null,
  reviewKind: "works",
  // 作品型三域的分页模式（由 SearchBar.syncPagingState 写入）：saved 走现有 keyset
  // 分页；authorCount 走 background 作者视图游标。ascending 仅 saved 升序使用
  pagingMode: { sort: "saved", direction: "desc", ascending: false },
  // authorCount 的 trusted 视图：items 为按作者视图序到达的已加载前缀；counts 为全组
  // 作者计数（page0 authorMeta），用于本地 fallback rank；complete 标记所有作者视图页
  // 已加载完（只有此时才允许本地摘卡而不整域重载）。写入/切域/切组即失效
  authorViewOrder: null,
  // authorCount 加载期延迟归并（P1）：pending 只在加载代际内有效，收尾 flush 一次排序。
  authorPending: null,
  authorStatePending: false,
};

// ---------- store ----------
export const store = {
  _listeners: new Map(),

  on(event, fn) {
    if (!this._listeners.has(event)) this._listeners.set(event, new Set());
    this._listeners.get(event).add(fn);
  },

  notify(event, ...args) {
    const fns = this._listeners.get(event);
    if (!fns) return;
    requestAnimationFrame(() => {
      fns.forEach((fn) => fn(...args));
    });
  },

  // ---------- P1 authorCount 延迟归并状态 ----------
  clearAuthorPending() {
    state.authorPending = null;
    state.authorStatePending = false;
  },

  async beginAuthorLoad({ loadSeq, domain, groupId, direction, baseItems = null }) {
    this.clearAuthorPending();
    state.authorPending = {
      loadSeq,
      domain,
      groupId,
      direction,
      count: 0,
      // 归并树的分块已排序 run：page0 为已排序 domainItems 的副本（不能与 state 数组同引用，
      // 后续 defer 追加会原地 push 到 state，若共用会把新页重复计入 page0 run）。
      runs:
        config.AUTHOR_MERGE_TREE && Array.isArray(baseItems)
          ? [baseItems.slice()]
          : null,
    };
  },

  // 加载收尾：state[domain] 在加载期只保证集合完整、不保证 savedAt 序；
  // 这里一次排序恢复域数组不变量。必须早于 grid-load-idle。
  async flushAuthorPendingPages({ loadSeq = null, reason = "manual" } = {}) {
    const pending = state.authorPending;
    if (!pending) return false;
    // 代际校验必须先于 count 判断：旧 load 的 finally 不能清掉新 load 的 count=0 pending。
    if (loadSeq != null && pending.loadSeq !== loadSeq) return false;
    if (pending.count === 0) {
      this.clearAuthorPending();
      return false;
    }
    if (pending.domain !== state.domain || pending.groupId !== state.currentGroupId) {
      // 旧域/旧组残留不排序新视图；保留标记，等新 load 的 page0 store.set 替换。
      console.warn("[DDM] author pending domain/group mismatch; leave for next load");
      return false;
    }
    // 归并树：按页块两两归并、每对让出一次主线程；runs 失效（中途删除/兜底路径）
    // 则回退一次全量排序——两条路径的最终 savedAt 序完全一致。
    let merged;
    if (
      config.AUTHOR_MERGE_TREE &&
      Array.isArray(pending.runs) &&
      pending.runs.length > 0
    ) {
      let runs = pending.runs.slice();
      let runsInvalid = false;
      while (runs.length > 1) {
        const next = [];
        for (let i = 0; i < runs.length; i += 2) {
          if (i + 1 < runs.length) {
            next.push(mergeSavedAtDescFast(runs[i], runs[i + 1], { presorted: true }));
            await new Promise((resolve) => setTimeout(resolve, 0));
            // 让出期间新 load 接管/切域：直接放弃，不能覆盖新视图
            if (
              state.authorPending !== pending ||
              pending.domain !== state.domain ||
              pending.groupId !== state.currentGroupId
            ) {
              return false;
            }
            // 删除/旁路写入把 runs 作废：退回收尾全量排序（集合已是最新）
            if (!Array.isArray(pending.runs)) {
              runsInvalid = true;
              break;
            }
          } else {
            next.push(runs[i]);
          }
        }
        if (runsInvalid) break;
        runs = next;
      }
      merged = runsInvalid ? sortSavedAtDesc(state[state.domain]) : runs[0];
      // runs 未覆盖当前域数组（加载期旁路写入/重复页）时不能采信，退回全量排序
      if (!Array.isArray(merged) || merged.length !== state[state.domain].length) {
        merged = sortSavedAtDesc(state[state.domain]);
      }
    } else {
      merged = sortSavedAtDesc(state[state.domain]);
    }
    // 收尾落笔前再校验一次代际与域/组（让出期间可能已被新 load 接管或切域）
    if (
      state.authorPending !== pending ||
      pending.domain !== state.domain ||
      pending.groupId !== state.currentGroupId
    ) {
      return false;
    }
    state[state.domain] = merged;
    this.clearAuthorPending();
    state.dataVersion++;
    this.notify("author-view-merged", {
      domain: state.domain,
      groupId: state.currentGroupId,
      count: state[state.domain].length,
      reason,
    });
    return true;
  },

  set(key, val) {
    const old = state[key];
    state[key] = val;
    if (old !== val) {
      // 域数据替换计入数据版本（domain/currentGroupId/batchMode 等非数据键不计）
      if (isKnownDomain(key)) {
        state.dataVersion++;
      }
      // 作者视图按 (domain, groupId, direction) 绑定当前数据：域数据整体替换即失效；
      // authorCount page0 会在 store.set 之后同步重建（rAF 渲染前）
      if (isWorkDomain(key) || key === config.REVIEW_DOMAIN) {
        state.authorViewOrder = null;
        this.clearAuthorPending();
      }
      this.notify(key, val, old);
    }
  },

  // 触发 groups 数据重新加载（总是从 background 获取最新分组数据）
  refreshGroups() {
    this.notify("groups");
  },

  // 静默清空非当前作品型域的内存数组（域切换后释放旧 Work 记录）。
  // 不 notify、不 bump dataVersion：旧域已不是当前视图，当前网格/视图缓存已由
  // appShell.clearActiveGrid 的 reset 释放。只允许 works/favorites/collections；
  // followings/candidates/review 有跨域读取，永远不在这里清。
  clearDomainSilent(domain) {
    if (!config.WORK_RECORD_DOMAINS.includes(domain)) return false;
    if (domain === state.domain) return false;
    if (!Array.isArray(state[domain])) return false;
    // 视图/延迟归并标记先于空数组早退清理：本地已删空时也必须丢掉旧域残留。
    if (state.authorViewOrder?.domain === domain) state.authorViewOrder = null;
    if (state.authorPending?.domain === domain) this.clearAuthorPending();
    if (state[domain].length === 0) return false;
    state[domain] = [];
    return true;
  },

  // 作品型三域通用的静默移除（按当前域数据源过滤）。
  // preserveAuthorOrder=true：authorCount 完整视图下的本地摘卡——保留已渲染顺序，只从
  // 视图前缀里剔除记录并递减作者计数，不触发整域重载；顺序在下次显式切排序/分组/域时
  // 由后台作者视图重新校准。视图不完整/加载中仍走 preserve=false（随后整域重载兜底）。
  removeWorkRecordSilent(domain, idSet, { preserveAuthorOrder = false, adjustAllTotal = true } = {}) {
    if (!idSet || idSet.size === 0) return 0;
    const removed = [];
    for (const w of state[domain]) {
      if (idSet.has(w.awemeId)) removed.push(w);
    }
    if (removed.length === 0) return 0;
    state[domain] = state[domain].filter((w) => !idSet.has(w.awemeId));
    const order = state.authorViewOrder;
    const orderMatches =
      order && order.domain === domain && order.groupId === state.currentGroupId;
    // P1 pending 期间即使调用方传 preserve=false，也必须保住 order.items：
    // 否则后续页 matches=false 会走每页全量排序兜底。complete 保持原值——
    // false 表示仍有尾页未到，true 表示 page0 已无尾页。
    const pending = Boolean(state.authorPending);
    // 归并树的 runs 持有记录引用，删除后必须失效，否则收尾归并会把已删记录带回来；
    // 退回收尾一次全量排序（集合已是最新）。
    if (pending && state.authorPending.runs) state.authorPending.runs = null;
    const keepOrder = preserveAuthorOrder || pending;
    if (keepOrder && orderMatches) {
      order.items = order.items.filter((w) => !idSet.has(w.awemeId));
      for (const w of removed) {
        const key = authorKeyOf(w);
        const count = order.counts?.get(key);
        if (count == null) continue;
        if (count <= 1) order.counts.delete(key);
        else order.counts.set(key, count - 1);
      }
    } else {
      state.authorViewOrder = null;
    }
    state.dataVersion++;
    // 当前分组总数缓存局部递减（切组占位数字用；page0 到达后仍以后台 total 校正）。
    // 删除会影响「全部」总数；移出当前分组不影响「全部」，由调用方关闭 adjustAllTotal
    const keys = [`${domain}|${state.currentGroupId}`];
    if (adjustAllTotal && state.currentGroupId !== "all") keys.push(`${domain}|all`);
    for (const key of keys) {
      if (typeof state.gridTotals[key] === "number") {
        state.gridTotals[key] = Math.max(0, state.gridTotals[key] - removed.length);
      }
    }
    const cur = state.gridTotal;
    if (cur && cur.domain === domain && cur.groupId === state.currentGroupId) {
      cur.total = Math.max(0, cur.total - removed.length);
    }
    return removed.length;
  },

  // 「全部」分组内移动：只改分组归属，不改变当前视图集合与作者计数，因此不摘卡、
  // 不整域重载。记录对象同时被 state[domain] 与 authorViewOrder.items 持有（同引用），
  // 一次原地写入即可两处一致
  updateWorkGroupSilent(domain, idSet, targetGroupId) {
    let changed = false;
    let moved = 0;
    const sourceGroups = new Map();
    for (const w of state[domain]) {
      if (!idSet.has(w.awemeId) || w.groupId === targetGroupId) continue;
      if (w.groupId) sourceGroups.set(w.groupId, (sourceGroups.get(w.groupId) || 0) + 1);
      w.groupId = targetGroupId;
      changed = true;
      moved++;
    }
    if (!changed) return;
    state.dataVersion++;
    // 分组缓存是「切组首帧占位」用的近似值；源/目标组的数字先按本地变更挪动，
    // 后台 count 快照（refreshGroups）随后校正
    const targetKey = `${domain}|${targetGroupId}`;
    if (typeof state.gridTotals[targetKey] === "number") state.gridTotals[targetKey] += moved;
    for (const [groupId, count] of sourceGroups) {
      const key = `${domain}|${groupId}`;
      if (typeof state.gridTotals[key] === "number") {
        state.gridTotals[key] = Math.max(0, state.gridTotals[key] - count);
      }
    }
  },

  // 分页渐进加载追加（作品型三域）：push 进域数组后发专属事件，与 set 的全量替换
  // 事件分流——避免逐页触发 refreshGridView 全量重渲（骨架闪烁 + 封面重探）。
  // 消费方（main.js）按页序是否与视图序对齐决定按槽回填或静默累积；回填落点由视图下标
  // 推算（筛选子集下页域下标不可用），items 按到达序携带。
  // ascending 标记取数方向：页内为升序块时消费方须按「视图下标」续填（见 prependWorkRecord）
  appendWorkRecord(domain, groupId, items, done) {
    // 归并树 runs 不含这条新记录，必须失效退回全量排序，否则收尾会丢记录
    if (state.authorPending) state.authorPending.runs = null;
    state[domain].push(...items);
    state.dataVersion++;
    this.notify("work-record-appended", { domain, groupId, items, done, mode: "saved", ascending: false });
  },

  // 升序取数（从最旧一端分页）的对称操作：items 为到达序（savedAt 升序块，即视图序）。
  // 域数组须保持 savedAt 降序不变量（头插比较器/键集游标/导出等消费方均按该序假设），
  // 故前插前先反转回降序；事件仍按到达序派发，让消费方按视图下标续填（尾部单调追加）
  prependWorkRecord(domain, groupId, items, done) {
    if (state.authorPending) state.authorPending.runs = null;
    state[domain].unshift(...items.slice().reverse());
    state.dataVersion++;
    this.notify("work-record-appended", { domain, groupId, items, done, mode: "saved", ascending: true });
  },

  // 作者数分页续页：页条目按 authorCount 视图序到达。
  // 默认路径：页内 sorted + 与域数组双指针归并，state 始终保持 savedAt 降序。
  // P1 开关打开：加载期直接追加（集合完整、顺序暂缓），收尾 flushAuthorPendingPages
  // 一次排序恢复不变量；避免每页 O(已加载量) 的归并。
  appendAuthorViewRecord(domain, groupId, items, done, direction, { loadSeq } = {}) {
    const order = state.authorViewOrder;
    const matches =
      order && order.domain === domain && order.groupId === groupId && order.direction === direction;
    const pending = state.authorPending;
    const pendingMatches =
      matches &&
      pending &&
      pending.loadSeq === loadSeq &&
      pending.domain === domain &&
      pending.groupId === groupId;

    if (config.AUTHOR_COUNT_DEFER_MERGE && pendingMatches) {
      // 集合完整：直接追加，不排序；order.items 仍保持作者视图到达序。
      state[domain].push(...items);
      order.items.push(...items);
      if (done) order.complete = true;
      pending.count += items.length;
      // 归并树：每页块单独排序作为一个 run，收尾两两归并；不改变加载期零排序。
      if (config.AUTHOR_MERGE_TREE && Array.isArray(pending.runs)) {
        pending.runs.push(sortSavedAtDesc(items));
      }
      state.authorStatePending = true;
      state.dataVersion++;
      this.notify("work-record-appended", {
        domain,
        groupId,
        items,
        done,
        mode: "authorCount",
        direction,
      });
      return;
    }

    // P1 开关打开但 pending 失配（旧页混入/异常）：state 可能已含未排序页，
    // 不能直接走 mergeSavedAtDescFast；全量排序兜底，保证不写坏不变量。
    if (config.AUTHOR_COUNT_DEFER_MERGE && (matches || state.authorStatePending)) {
      // 走全量排序兜底后 runs 不再可信（可能含重复/缺失页），收尾必须重排。
      if (state.authorPending) state.authorPending.runs = null;
      state[domain] = sortSavedAtDesc([...state[domain], ...items]);
      if (matches) {
        order.items.push(...items);
        if (done) order.complete = true;
      }
      state.dataVersion++;
      this.notify("work-record-appended", {
        domain,
        groupId,
        items,
        done,
        mode: "authorCount",
        direction,
      });
      console.warn("[DDM] author pending mismatch, full sort fallback");
      return;
    }

    // 旧路径（开关关闭，或非 authorCount 视图）：作者视图页游标保证页间唯一，
    // 先走快路径；debug 发现重复时快路径返回 null，回退全局去重的慢路径兜底。
    const merged = mergeSavedAtDescFast(state[domain], items, {
      assertUnique: config.DEBUG_GRID_ASSERT === true,
    });
    state[domain] = merged || mergeSavedAtDesc(state[domain], items);
    if (matches) {
      order.items.push(...items);
      if (done) order.complete = true;
    }
    state.dataVersion++;
    this.notify("work-record-appended", {
      domain,
      groupId,
      items,
      done,
      mode: "authorCount",
      direction,
    });
  },

  // 作者档案型域通用的静默移除（按当前域数据源过滤）
  removeAuthorRecordsSilent(domain, idSet) {
    state[domain] = state[domain].filter((f) => !idSet.has(f.uid));
    state.dataVersion++;
  },

  // 回顾域引用移除（idKey 由 reviewKind 决定：作品 awemeId / 作者 uid）
  removeReviewItemsSilent(idSet, idKey) {
    state.review = state.review.filter((item) => !idSet.has(String(item[idKey])));
    state.dataVersion++;
  },

};

// ---------- utils ----------
export const utils = {
  // 域类型判定：回顾域按 state.reviewKind 动态归入作品型或作者型
  isWorkRecordDomain(domain = state.domain) {
    return (
      isWorkDomain(domain) ||
      (domain === config.REVIEW_DOMAIN && state.reviewKind === "works")
    );
  },
  isAuthorRecordDomain(domain = state.domain) {
    return (
      isAuthorDomain(domain) ||
      (domain === config.REVIEW_DOMAIN && state.reviewKind === "authors")
    );
  },
  pickHttpsUrl(url) {
    if (!url) return "";
    return url.startsWith("//") ? "https:" + url : url;
  },
  // 卡片展示封面（四网格/侧边栏共用）：图集优先平台 cover（video.cover 小图），但首图
  // URL 带压缩档标记（tplv 模板短边 < 2000，如 :1440:）时首图更轻，保留首图；视频与
  // 模板不可解析一律 cover 优先、缺失回退。背景：平台给图集首图签发的 3000 档 ≈ 原图
  //（实测 6-8.7MP），cover 是封面档（实测轻 1.4-4.6×）；tplv 改写小变体被签名拒绝（403）
  pickCardCover(work) {
    const cover = this.pickHttpsUrl(work?.cover || "");
    if (!work || work.type !== "note") return cover;
    const still = this.pickHttpsUrl(work.images?.[0] || "");
    if (!cover || !still) return cover || still;
    const m = still.match(/~tplv-[^/:]+:(\d+):/);
    return m && Number(m[1]) < 2000 ? still : cover;
  },
  formatCount(num) {
    if (num == null || Number.isNaN(Number(num))) return "0";
    const n = Number(num);
    if (n >= 10000) return (n / 10000).toFixed(1) + "w";
    if (n >= 1000) return (n / 1000).toFixed(1) + "k";
    return String(n);
  },
  getVideoUrl(work) {
    return this.pickHttpsUrl(work?.video || "");
  },
  // 背景图 url() 包装：转义引号/反斜杠（四网格/侧边栏/详情共用）
  cssUrl(url) {
    return `url("${url.replace(/["\\]/g, "\\$&")}")`;
  },
  // 视口内目标集（探针队列的"可见优先"判据）：IntersectionObserver 维护的 WeakSet，
  // 查询是纯内存判位、不读布局。**禁止改回逐元素 getBoundingClientRect**：队列每帧要判
  // 十余项，rect 读会在与卡片填充/封面提交（改 background-image）交替时反复强制同步布局，
  // 8s 连续滚动实测占主线程 20%（见 docs/09-invariants.md 媒体红线）。root 传滚动容器——主网格传
  // dom.mainGrid，侧边栏传 dom.sidebarBody；容器折叠（侧栏收起）时交集为空，整列自然降为预取
  createOnScreenSet(root) {
    const inside = new WeakSet();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) inside.add(entry.target);
          else inside.delete(entry.target);
        }
      },
      { root, rootMargin: "0px", threshold: 0 },
    );
    return {
      observe(el) {
        if (el) observer.observe(el);
      },
      unobserve(el) {
        if (!el) return;
        inside.delete(el);
        observer.unobserve(el);
      },
      has(el) {
        return !!el && inside.has(el);
      },
      disconnect() {
        observer.disconnect();
      },
    };
  },
  secUidFromUrl(url) {
    if (!url) return "";
    // SEC_UID_REGEX 锚定 pathname 起始；完整 URL 先取 pathname 再匹配
    const m = new URL(url, config.URL_BASE).pathname.match(config.SEC_UID_REGEX);
    return m ? m[1] : "";
  },
  formatCacheTime(ts) {
    if (!ts) return null;
    const d = new Date(ts);
    const now = Date.now();
    const diff = now - d.getTime();
    if (diff < 60000) return "刚刚";
    if (diff < 3600000) return Math.floor(diff / 60000) + " 分钟前";
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    const hour = String(d.getHours()).padStart(2, "0");
    const min = String(d.getMinutes()).padStart(2, "0");
    if (d.toDateString() === new Date(now).toDateString()) return hour + ":" + min;
    return month + "/" + day + " " + hour + ":" + min;
  },
  // 关注者最近更新日期展示：今天 → "今天 HH:MM"，同年 → "M月D日 HH:MM"，更早 → "YYYY年M月D日"；无数据 → "—"
  formatUpdateTime(ts) {
    if (!ts) return "—";
    const d = new Date(ts);
    const now = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    const hm = pad(d.getHours()) + ":" + pad(d.getMinutes());
    if (d.toDateString() === now.toDateString()) return "今天 " + hm;
    if (d.getFullYear() === now.getFullYear()) return d.getMonth() + 1 + "月" + d.getDate() + "日 " + hm;
    return d.getFullYear() + "年" + (d.getMonth() + 1) + "月" + d.getDate() + "日";
  },
  // 作品发布日期展示：create_time 为秒级 Unix 时间戳 → "YYYY-MM-DD"；缺失/0 返回空串（调用方隐藏日期位）
  formatPublishDate(sec) {
    if (!sec) return "";
    const d = new Date(sec * 1000);
    const pad = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
  },
};

// ---------- runtimeConfig ----------
export const runtimeConfig = {
  KEY: "runtimeConfig",
  DEFAULTS: { ...RUNTIME_DEFAULTS },
  _cache: null,
  async load() {
    if (this._cache) return this._cache;
    const stored = await chrome.storage.local.get(this.KEY);
    // 旧全局 syncBatch* → syncWorksBatch* 的内存迁移（保存后旧键自然淘汰）
    const cfg = migrateLegacyRuntimeConfig(stored[this.KEY]);
    if (!cfg) {
      await chrome.storage.local.set({ [this.KEY]: { ...this.DEFAULTS } });
      this._cache = { ...this.DEFAULTS };
    } else {
      this._cache = { ...this.DEFAULTS, ...cfg };
    }
    applyRuntimeConfigToClient();
    return this._cache;
  },
  async save(values) {
    const next = { ...this.DEFAULTS, ...values };
    await chrome.storage.local.set({ [this.KEY]: next });
    // 先落盘再更新内存缓存：写盘失败时不能留下“UI 已生效、磁盘仍旧值”的假象
    this._cache = next;
    applyRuntimeConfigToClient();
    // bgMsg 对后台业务失败是 resolve({ error })，必须检查 res.ok；catch 只兜上下文失效
    const res = await services.bgMsg({ type: "RELOAD_CONFIG" });
    if (!res || res.ok !== true) throw new Error(res?.error || "RELOAD_CONFIG_FAILED");
  },
};

// runtimeConfig 中由 options 侧直接消费的派生配置：批量下载并发、网格滚动/渲染、
// 媒体探针、侧栏与媒体参数。统一在 load/save 后回写 config，确保设置页保存后
// 无需刷新页面即可生效；非法值按默认值回落，整数项只保留下限、不设人为上限。
function positiveInt(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 1 ? Math.floor(value) : fallback;
}

function nonNegativeInt(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

function positiveNumber(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function normalizeRetryDelays(raw, fallback) {
  const source = Array.isArray(raw) ? raw : fallback;
  const out = source
    .map((value) => Number(value))
    .filter((value) => Number.isInteger(value) && value >= 1);
  return out.length ? out : [...fallback];
}

function applyRuntimeConfigToClient() {
  const cfg = runtimeConfig._cache || runtimeConfig.DEFAULTS;
  config.DOWNLOAD_CONCURRENCY = Math.max(
    config.DOWNLOAD_CONCURRENCY_MIN,
    positiveInt(cfg.downloadConcurrency, RUNTIME_DEFAULTS.downloadConcurrency),
  );
  // 活动 DOM 硬上限；筛选预铺上限再按活动上限收口（与 VirtualGrid.render 的
  // min 三重上限同口径，配置里保留用户原值，只在运行时钳制）
  const mountMax = positiveInt(cfg.gridMountMax, RUNTIME_DEFAULTS.gridMountMax);
  config.GRID_MOUNT_MAX = mountMax;
  config.GRID_PREMOUNT_CAP = positiveInt(
    cfg.gridPremountCap,
    RUNTIME_DEFAULTS.gridPremountCap,
  );
  config.GRID_PREMOUNT_CAP_FILTER = Math.min(
    mountMax,
    positiveInt(cfg.gridPremountCapFilter, RUNTIME_DEFAULTS.gridPremountCapFilter),
  );
  // 滚近底部单次扩容步长（options 侧消费；首屏/续页页大小由 background 自己读 runtimeConfig）
  config.GRID_EXTEND_STEP = positiveInt(
    cfg.gridExtendStep,
    RUNTIME_DEFAULTS.gridExtendStep,
  );
  // 网格滚动/渲染
  config.GRID_EXTEND_JUMP_STEP = positiveInt(
    cfg.gridExtendJumpStep,
    RUNTIME_DEFAULTS.gridExtendJumpStep,
  );
  config.GRID_EXTEND_THRESHOLD = positiveNumber(
    cfg.gridExtendThreshold,
    RUNTIME_DEFAULTS.gridExtendThreshold,
  );
  config.RENDER_CHUNK_SIZE = positiveInt(
    cfg.renderChunkSize,
    RUNTIME_DEFAULTS.renderChunkSize,
  );
  config.RENDER_BUILD_BUDGET_MS = positiveInt(
    cfg.renderBuildBudgetMs,
    RUNTIME_DEFAULTS.renderBuildBudgetMs,
  );
  config.FILL_FRAME_BUDGET_MS = positiveInt(
    cfg.fillFrameBudgetMs,
    RUNTIME_DEFAULTS.fillFrameBudgetMs,
  );
  config.DEMOTE_FRAME_BUDGET_MS = positiveInt(
    cfg.demoteFrameBudgetMs,
    RUNTIME_DEFAULTS.demoteFrameBudgetMs,
  );
  config.GRID_IMG_PER_FRAME = positiveInt(
    cfg.gridImgPerFrame,
    RUNTIME_DEFAULTS.gridImgPerFrame,
  );
  config.PROBE_PREFETCH_INFLIGHT = positiveInt(
    cfg.probePrefetchInflight,
    RUNTIME_DEFAULTS.probePrefetchInflight,
  );
  config.PROBE_MAX_QUEUE = positiveInt(
    cfg.probeMaxQueue,
    RUNTIME_DEFAULTS.probeMaxQueue,
  );
  config.GRID_WINDOW_SCREENS = positiveNumber(
    cfg.gridWindowScreens,
    RUNTIME_DEFAULTS.gridWindowScreens,
  );
  config.OBSERVE_CHUNK_SIZE = positiveInt(
    cfg.observeChunkSize,
    RUNTIME_DEFAULTS.observeChunkSize,
  );
  config.RENDER_SHELL_SWAP_MIN = positiveInt(
    cfg.renderShellSwapMin,
    RUNTIME_DEFAULTS.renderShellSwapMin,
  );
  // 全量加载调度 / authorCount 免归并：布尔开关按 true 严格判定，数值项只保下限
  config.EAGER_LOAD_SCHEDULER = cfg.eagerLoadScheduler === true;
  config.EAGER_LOAD_DEEP_REST_EVERY = positiveInt(
    cfg.eagerLoadDeepRestEvery,
    RUNTIME_DEFAULTS.eagerLoadDeepRestEvery,
  );
  config.EAGER_LOAD_DEEP_REST_TIMEOUT_MS = nonNegativeInt(
    cfg.eagerLoadDeepRestTimeoutMs,
    RUNTIME_DEFAULTS.eagerLoadDeepRestTimeoutMs,
  );
  config.EAGER_LOAD_PAGE_BUDGET_MS = positiveInt(
    cfg.eagerLoadPageBudgetMs,
    RUNTIME_DEFAULTS.eagerLoadPageBudgetMs,
  );
  config.AUTHOR_COUNT_DEFER_MERGE = cfg.authorCountDeferMerge === true;
  config.AUTHOR_MERGE_TREE = cfg.authorMergeTree === true;
  // 侧边作品栏
  config.SIDEBAR_IMG_PER_FRAME = positiveInt(
    cfg.sidebarImgPerFrame,
    RUNTIME_DEFAULTS.sidebarImgPerFrame,
  );
  config.SIDEBAR_SCROLL_THRESHOLD = positiveInt(
    cfg.sidebarScrollThreshold,
    RUNTIME_DEFAULTS.sidebarScrollThreshold,
  );
  config.SIDEBAR_FILL_THRESHOLD = positiveInt(
    cfg.sidebarFillThreshold,
    RUNTIME_DEFAULTS.sidebarFillThreshold,
  );
  config.SIDEBAR_KEEP_ITEMS = nonNegativeInt(
    cfg.sidebarKeepItems,
    RUNTIME_DEFAULTS.sidebarKeepItems,
  );
  config.SIDEBAR_PRUNE_BATCH = positiveInt(
    cfg.sidebarPruneBatch,
    RUNTIME_DEFAULTS.sidebarPruneBatch,
  );
  config.SIDEBAR_REBUILD_PAGE = positiveInt(
    cfg.sidebarRebuildPage,
    RUNTIME_DEFAULTS.sidebarRebuildPage,
  );
  config.SIDEBAR_REBUILD_THRESHOLD = positiveInt(
    cfg.sidebarRebuildThreshold,
    RUNTIME_DEFAULTS.sidebarRebuildThreshold,
  );
  config.SIDEBAR_REBUILD_GUARD_MS = positiveInt(
    cfg.sidebarRebuildGuardMs,
    RUNTIME_DEFAULTS.sidebarRebuildGuardMs,
  );
  config.SIDEBAR_DEFAULT_COLS = positiveInt(
    cfg.sidebarDefaultCols,
    RUNTIME_DEFAULTS.sidebarDefaultCols,
  );
  config.SIDEBAR_COVER_RETRY_DELAY = positiveInt(
    cfg.sidebarCoverRetryDelay,
    RUNTIME_DEFAULTS.sidebarCoverRetryDelay,
  );
  // 媒体
  config.VIDEO_RETRY_DELAYS = normalizeRetryDelays(
    cfg.videoRetryDelays,
    RUNTIME_DEFAULTS.videoRetryDelays,
  );
  config.VIDEO_RETRY_MAX = positiveInt(
    cfg.videoRetryMax,
    RUNTIME_DEFAULTS.videoRetryMax,
  );
  config.VIDEO_RETRY_FALLBACK_DELAY = positiveInt(
    cfg.videoRetryFallbackDelay,
    RUNTIME_DEFAULTS.videoRetryFallbackDelay,
  );
  config.VIDEO_FALLBACK_TIMEOUT = positiveInt(
    cfg.videoFallbackTimeout,
    RUNTIME_DEFAULTS.videoFallbackTimeout,
  );
  config.MEDIA_FAIL_WINDOW = positiveInt(
    cfg.mediaFailWindow,
    RUNTIME_DEFAULTS.mediaFailWindow,
  );
  config.MEDIA_FAIL_MAX = positiveInt(
    cfg.mediaFailMax,
    RUNTIME_DEFAULTS.mediaFailMax,
  );
  config.MEDIA_BREAK_COOLDOWN = positiveInt(
    cfg.mediaBreakCooldown,
    RUNTIME_DEFAULTS.mediaBreakCooldown,
  );
  config.DOWNLOAD_MAX_RETRY = positiveInt(
    cfg.downloadMaxRetry,
    RUNTIME_DEFAULTS.downloadMaxRetry,
  );
  config.FETCH_RETRY_DELAY = positiveInt(
    cfg.fetchRetryDelay,
    RUNTIME_DEFAULTS.fetchRetryDelay,
  );
}

// ---------- appearance（外观：主网格/侧栏卡片尺寸与间隙 + 滚动预载，纯 options 侧） ----------
// 理想卡宽 / 容差带 / 两套卡片间隙 / 两个滚动观察圈屏数的本地偏好：localStorage 单键持久化，
// 不进 runtimeConfig（这些值只影响管理页渲染，background 不消费）。启动时 values() 读回 →
// apply() 覆盖 config 常量并注入主网格 CSS 变量，必须早于首屏渲染；设置面板保存后再次
// apply() 即生效，观察圈屏数另经 appShell.applyAppearance → Sidebar.refreshScrollBands
// 重建 IO。作品卡 / 作者卡共用一套 cardSize；侧边作品栏另有独立 sidebarCardSize
//（2026-12-04 解耦：不随主网格卡宽浮动，由 Sidebar #applyCardMetrics 注入 --sb-card-size）。
// 卡片间隙同样两套（cardGap / sidebarCardGap，2026-12-08 从写死常量转为外观项）。
const APPEARANCE_KEY = "douyin_appearance";
// 存储 schema：v2 把观察圈从 px（observerRootMargin / unloadRootMargin）改为「屏」
//（observerRootMarginScreens / unloadRootMarginScreens）；v3 把作品卡/作者卡两套尺寸合并为
// 一套「卡片」（旧 works*/author* 键按 works → author 顺序回退）；v4 把侧边作品栏从主网格
// 卡宽解耦（新增 sidebarCardSize，旧数据缺省继承当时的 cardSize）。旧数据在首次 apply() 时
// 一次性换算/合并/继承并落盘当前 schemaVersion，避免把 600px 误读成 600 屏、也避免丢用户调过的尺寸。
// v4 之后新增键（2026-12-08 的 cardGap / sidebarCardGap）不 bump schema：缺键在 values() 里
// 自然回落 spec.def，旧数据无需迁移、也不会被误判成需要迁移
const APPEARANCE_SCHEMA = 4;
const SCROLL_BAND_REFERENCE_VIEWPORT_H = 900;
// 主网格可视高度：预载/卸载的“屏”统一按它换算；布局未就绪（隐藏/首帧）时用参考值，
// 之后由主网格 ResizeObserver 触发 syncScrollBandPx 重新换算并重建观察器。
function mainGridViewportHeight() {
  const height = dom?.mainGrid?.clientHeight || 0;
  return height > 0 ? height : SCROLL_BAND_REFERENCE_VIEWPORT_H;
}
// 键 → 默认值/边界（卡宽与容差带 %、卡片间隙、观察圈屏数）：设置面板渲染校验与本地读取
// 清洗共用。两个卡宽缺省值须分别与 options.css 的 --dy-card-size（240）/ --sb-card-size（220）
// 一致；两个间距缺省值须分别与 config.CARD_GAP（8）/ config.SIDEBAR_CARD_GAP（8）一致。
// 容差带百分比不设上限；观察圈屏数只要求 >0，允许小数（默认 1.8 屏 / 2.7 屏，约等于旧版
// 1600px / 2400px 在 900px 视口下的距离）。无 max 的键在 values() 中不做上限钳制。
export const APPEARANCE_SPEC = Object.freeze({
  // 主网格卡宽：作品族（works/favorites/collections）与作者域（followings/candidates/
  // review）共用一套，实际列宽在容差带内自适应
  cardSize: Object.freeze({ def: 240, min: 120, max: 480 }),
  // 侧边作品栏独立卡宽：固定值，不随主网格卡宽/窗口宽度在容差带内浮动；只影响侧栏
  // 列数与档位宽。v4 前没有该键，旧数据按当时的 cardSize 继承一次（见 values()）
  sidebarCardSize: Object.freeze({ def: 220, min: 80, max: 480 }),
  // 卡片间隙（左右与上下同值，整数 px，允许 0=贴边）：主网格一套、侧边作品栏一套，
  // 与上面两套卡宽一一对应。上限 48 是「还能看出是一格格卡片」的实务边界（再大只是
  // 稀疏排布，不如缩小卡宽）；两套间隙各自独立，互不联动。
  // 缺省值 2026-12-08 紧凑档：主网格 18 → 14（卡片靠留白分组，不必留出「一整个
  // 信息条高」的沟），侧栏保持 8（面板窄、3 列时 8 已是分得清又省宽的最优）
  // 主网格「间距与边距」单一值：既是卡间行列间距，也是网格视窗四边内边距
  cardGap: Object.freeze({ def: 8, min: 0, max: 48 }),
  sidebarCardGap: Object.freeze({ def: 8, min: 0, max: 48 }),
  cardSizeBandMin: Object.freeze({ def: 80, min: 1 }),
  cardSizeBandMax: Object.freeze({ def: 120, min: 1 }),
  // 滚动填充/卸载观察圈（屏，按主网格视口高换算 px）。只校验 >0，不做任何上限约束
  //（两圈滞回关系由设置页文案提示，不硬拦）
  observerRootMarginScreens: Object.freeze({ def: 1.8, min: 0.1, integer: false }),
  unloadRootMarginScreens: Object.freeze({ def: 2.7, min: 0.1, integer: false }),
});

// v3 合并前的两套卡尺寸键：读取新键缺失时按 works → author 回退（作品域卡片多、更可能
// 是用户实际调过的那套）。仅在 schemaVersion 不匹配（v3 及更早）时启用
const LEGACY_CARD_KEYS = Object.freeze({
  cardSize: ["worksCardSize", "authorCardSize"],
  cardSizeBandMin: ["worksBandMin", "authorBandMin"],
  cardSizeBandMax: ["worksBandMax", "authorBandMax"],
});

// 网格加载/挂载/滚动、侧栏、媒体参数（设置「高级」组三页）；作品数排序/增量更新/扫描分块等
// 后台处理键同在本表，入口在「网格 → 作品数排序/增量更新」「任务调度 → 写入与分块」：走 runtimeConfig 的跨层
// 运行参数，默认值与 background 共用 shared/runtime-defaults.js。整数项只校验下限、
// 不设人为上限；gridExtendThreshold / gridWindowScreens 允许小数；视频重试间隔
// 以正整数列表保存。gridFirstPageSize / gridPageSize 分别驱动 background 首屏页与续页大小，
// gridExtendStep 控制 options 滚近底部单次扩容步长，活动上限与两个预铺上限影响
// options 当前 DOM 规模。
export const PERFORMANCE_SPEC = Object.freeze({
  gridFirstPageSize: Object.freeze({ def: RUNTIME_DEFAULTS.gridFirstPageSize, min: 1 }),
  gridPageSize: Object.freeze({ def: RUNTIME_DEFAULTS.gridPageSize, min: 1 }),
  eagerLoadScheduler: Object.freeze({ def: RUNTIME_DEFAULTS.eagerLoadScheduler, boolean: true }),
  eagerLoadDeepRestEvery: Object.freeze({ def: RUNTIME_DEFAULTS.eagerLoadDeepRestEvery, min: 1 }),
  eagerLoadDeepRestTimeoutMs: Object.freeze({ def: RUNTIME_DEFAULTS.eagerLoadDeepRestTimeoutMs, min: 0 }),
  eagerLoadPageBudgetMs: Object.freeze({ def: RUNTIME_DEFAULTS.eagerLoadPageBudgetMs, min: 1 }),
  authorCountDeferMerge: Object.freeze({ def: RUNTIME_DEFAULTS.authorCountDeferMerge, boolean: true }),
  authorMergeTree: Object.freeze({ def: RUNTIME_DEFAULTS.authorMergeTree, boolean: true }),
  gridExtendStep: Object.freeze({ def: RUNTIME_DEFAULTS.gridExtendStep, min: 1 }),
  gridMountMax: Object.freeze({ def: RUNTIME_DEFAULTS.gridMountMax, min: 1 }),
  gridPremountCap: Object.freeze({ def: RUNTIME_DEFAULTS.gridPremountCap, min: 1 }),
  gridPremountCapFilter: Object.freeze({ def: RUNTIME_DEFAULTS.gridPremountCapFilter, min: 1 }),
  gridExtendJumpStep: Object.freeze({ def: RUNTIME_DEFAULTS.gridExtendJumpStep, min: 1 }),
  gridExtendThreshold: Object.freeze({ def: RUNTIME_DEFAULTS.gridExtendThreshold, min: 0, integer: false, positive: true }),
  renderChunkSize: Object.freeze({ def: RUNTIME_DEFAULTS.renderChunkSize, min: 1 }),
  renderBuildBudgetMs: Object.freeze({ def: RUNTIME_DEFAULTS.renderBuildBudgetMs, min: 1 }),
  fillFrameBudgetMs: Object.freeze({ def: RUNTIME_DEFAULTS.fillFrameBudgetMs, min: 1 }),
  demoteFrameBudgetMs: Object.freeze({ def: RUNTIME_DEFAULTS.demoteFrameBudgetMs, min: 1 }),
  gridImgPerFrame: Object.freeze({ def: RUNTIME_DEFAULTS.gridImgPerFrame, min: 1 }),
  probePrefetchInflight: Object.freeze({ def: RUNTIME_DEFAULTS.probePrefetchInflight, min: 1 }),
  probeMaxQueue: Object.freeze({ def: RUNTIME_DEFAULTS.probeMaxQueue, min: 1 }),
  gridWindowScreens: Object.freeze({ def: RUNTIME_DEFAULTS.gridWindowScreens, min: 0, integer: false, positive: true }),
  observeChunkSize: Object.freeze({ def: RUNTIME_DEFAULTS.observeChunkSize, min: 1 }),
  renderShellSwapMin: Object.freeze({ def: RUNTIME_DEFAULTS.renderShellSwapMin, min: 1 }),
  sidebarImgPerFrame: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarImgPerFrame, min: 1 }),
  sidebarScrollThreshold: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarScrollThreshold, min: 1 }),
  sidebarFillThreshold: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarFillThreshold, min: 1 }),
  sidebarKeepItems: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarKeepItems, min: 0 }),
  sidebarPruneBatch: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarPruneBatch, min: 1 }),
  sidebarRebuildPage: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarRebuildPage, min: 1 }),
  sidebarRebuildThreshold: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarRebuildThreshold, min: 1 }),
  sidebarRebuildGuardMs: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarRebuildGuardMs, min: 1 }),
  sidebarDefaultCols: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarDefaultCols, min: 1 }),
  sidebarCoverRetryDelay: Object.freeze({ def: RUNTIME_DEFAULTS.sidebarCoverRetryDelay, min: 1 }),
  videoRetryDelays: Object.freeze({ def: RUNTIME_DEFAULTS.videoRetryDelays, min: 1, list: true }),
  videoRetryMax: Object.freeze({ def: RUNTIME_DEFAULTS.videoRetryMax, min: 1 }),
  videoRetryFallbackDelay: Object.freeze({ def: RUNTIME_DEFAULTS.videoRetryFallbackDelay, min: 1 }),
  videoFallbackTimeout: Object.freeze({ def: RUNTIME_DEFAULTS.videoFallbackTimeout, min: 1 }),
  mediaFailWindow: Object.freeze({ def: RUNTIME_DEFAULTS.mediaFailWindow, min: 1 }),
  mediaFailMax: Object.freeze({ def: RUNTIME_DEFAULTS.mediaFailMax, min: 1 }),
  mediaBreakCooldown: Object.freeze({ def: RUNTIME_DEFAULTS.mediaBreakCooldown, min: 1 }),
  authorViewCacheMax: Object.freeze({ def: RUNTIME_DEFAULTS.authorViewCacheMax, min: 1 }),
  broadcastUpsertsMax: Object.freeze({ def: RUNTIME_DEFAULTS.broadcastUpsertsMax, min: 1 }),
});

export const appearance = {
  KEY: APPEARANCE_KEY,
  // 读原始 localStorage；JSON 损坏时按缺省处理（存储被手改也不破布局）
  readStored() {
    try {
      return JSON.parse(localStorage.getItem(APPEARANCE_KEY) || "null");
    } catch {
      return null;
    }
  },
  // 当前外观值（读本地存储；缺省/脏值按键回退默认并钳到边界——存储被手改也不破布局）。
  // 仅当 schemaVersion 与当前不一致时才读旧键（v2 的 px 观察圈、v3 前的两套卡尺寸），
  // 匹配后只读新键
  values() {
    const stored = this.readStored();
    const legacy = !stored || Number(stored.schemaVersion) !== APPEARANCE_SCHEMA;
    // 旧 px 迁移固定按 900px 参考视口换算，不随首次打开窗口大小漂移；迁移只发生一次。
    const viewportH = SCROLL_BAND_REFERENCE_VIEWPORT_H;
    const values = {};
    for (const [key, spec] of Object.entries(APPEARANCE_SPEC)) {
      let raw = stored?.[key];
      // v4：侧栏独立卡宽首次出现，旧 schema 下继承当时的 cardSize（升级不改变外观）；
      // 之后两键各自独立（schemaVersion 匹配后只读新键，不再回退）
      if (raw == null && legacy && key === "sidebarCardSize") {
        raw = values.cardSize;
      }
      // v3：旧版作品卡/作者卡分开存，按 works → author 回退（仅新键缺失且 schema 旧时）
      if (raw == null && legacy) {
        const legacyKeys = LEGACY_CARD_KEYS[key];
        const legacyKey = legacyKeys?.find(
          (k) => typeof stored?.[k] === "number" && Number.isFinite(stored[k]),
        );
        if (legacyKey) raw = stored[legacyKey];
      }
      // 旧版存的是 px：只在没有新键时换算，避免把 600px 误读成 600 屏
      if (raw == null && legacy) {
        const legacyPx =
          key === "observerRootMarginScreens"
            ? stored?.observerRootMargin
            : key === "unloadRootMarginScreens"
              ? stored?.unloadRootMargin
              : null;
        if (typeof legacyPx === "number" && Number.isFinite(legacyPx)) {
          raw = legacyPx / viewportH;
        }
      }
      const decimal = spec.integer === false;
      const rounded =
        typeof raw === "number" && Number.isFinite(raw)
          ? decimal
            ? Math.round(raw * 100) / 100
            : Math.round(raw)
          : spec.def;
      const lower = Number.isFinite(spec.min) ? spec.min : 1;
      values[key] = Number.isFinite(spec.max)
        ? Math.min(spec.max, Math.max(lower, rounded))
        : Math.max(lower, rounded);
    }
    return values;
  },
  // 旧 schema 数据只迁移一次：写入当前键集 + schemaVersion（v2→v3 把作品/作者两套卡尺寸
  // 合并为一套；v3→v4 让侧栏独立卡宽继承当时的 cardSize），后续不再受旧键与参考视口高影响
  migrateLegacy(values = this.values()) {
    const stored = this.readStored();
    if (!stored || Number(stored.schemaVersion) === APPEARANCE_SCHEMA) return;
    localStorage.setItem(
      APPEARANCE_KEY,
      JSON.stringify({ ...values, schemaVersion: APPEARANCE_SCHEMA }),
    );
  },
  save(values) {
    localStorage.setItem(
      APPEARANCE_KEY,
      JSON.stringify({ ...this.values(), ...values, schemaVersion: APPEARANCE_SCHEMA }),
    );
  },
  // 屏数 → 运行时 px：主网格与侧栏的 IntersectionObserver 共用同一像素距离。
  // 返回是否发生变化，调用方据此决定是否重建观察器。
  syncScrollBandPx() {
    const viewportH = mainGridViewportHeight();
    const preloadScreens =
      Number(config.OBSERVER_ROOT_MARGIN_SCREENS) ||
      APPEARANCE_SPEC.observerRootMarginScreens.def;
    const unloadScreens =
      Number(config.UNLOAD_ROOT_MARGIN_SCREENS) ||
      APPEARANCE_SPEC.unloadRootMarginScreens.def;
    const fill = Math.max(1, Math.round(preloadScreens * viewportH)) + "px";
    const unload = Math.max(1, Math.round(unloadScreens * viewportH)) + "px";
    const changed =
      config.OBSERVER_ROOT_MARGIN !== fill || config.UNLOAD_ROOT_MARGIN !== unload;
    config.OBSERVER_ROOT_MARGIN = fill;
    config.UNLOAD_ROOT_MARGIN = unload;
    return changed;
  },
  // 覆盖 config 中的卡片常量与滚动观察圈屏数，注入主网格 CSS 变量
  // （grid 布局在 #applyLayout 时经 getComputedStyle 读理想卡宽、经 sizeBand() 读容差带，
  // 故此处不触碰已挂载卡；IO 的 rootMargin 只在创建时读取，需要后由 refreshScrollBands 重建）
  apply(values) {
    values = values || this.values();
    this.migrateLegacy(values);
    config.CARD_SIZE_FALLBACK = values.cardSize;
    config.SIDEBAR_CARD_SIZE = values.sidebarCardSize || APPEARANCE_SPEC.sidebarCardSize.def;
    // 间距：grid 布局数学（列宽求解/行高估算）与侧栏档位宽都读这两个 config 键，
    // CSS 变量只是同一份值的落笔通道——三处必须同源，否则列宽按错的间距求解、轨宽溢出。
    // 主网格该值同时用于卡间 gap 与 #mainGrid 四边 padding（内外同距）
    config.CARD_GAP = values.cardGap;
    config.SIDEBAR_CARD_GAP = values.sidebarCardGap;
    config.CARD_SIZE_BAND_MIN = values.cardSizeBandMin / 100;
    config.CARD_SIZE_BAND_MAX = values.cardSizeBandMax / 100;
    config.OBSERVER_ROOT_MARGIN_SCREENS = values.observerRootMarginScreens;
    config.UNLOAD_ROOT_MARGIN_SCREENS = values.unloadRootMarginScreens;
    this.syncScrollBandPx();
    const root = document.documentElement.style;
    // 主网格卡宽（作品卡 / 作者卡；卡片宽高、auto-fill 兜底与 grid-layout 理想卡宽都
    // 读它）与侧栏独立卡宽分两个变量：侧栏卡宽不再跟随主网格实际落笔值
    root.setProperty("--dy-card-size", values.cardSize + "px");
    root.setProperty("--sb-card-size", config.SIDEBAR_CARD_SIZE + "px");
    // 主网格间距落笔：必须等于 grid 布局数学使用的 config.CARD_GAP——CSS 与数学一旦
    // 各写一份，列宽就会按错的间隙求解，轨宽逐列溢出（见 grid-layout 的亚像素守卫）。
    // 侧边作品栏间距不由这里写：Sidebar #applyCardMetrics 按档位写网格节点内联 --sb-card-gap
    root.setProperty("--dy-card-gap", config.CARD_GAP + "px");
  },
};

// ---------- services ----------
export const services = {
  // 全量加载分帧调度器：默认开关关闭时所有入口 no-op（见 config.EAGER_LOAD_SCHEDULER）
  _eagerLoad: new EagerLoadScheduler({ config }),
  // 网格渐进加载的全局代际计数：每次 loadDomainData 递增，作废所有在途分页循环
  _gridLoadSeq: 0,
  // 在途分页加载计数（并发加载各自 +1/-1，finally 保证必减）：STORE_CHANGED 增量收口
  // 的守卫输入——>0 时头插会与在途 fillSlots 的落点锚定交错（rAF 窗口内 start 基准
  // 过期），须整刷兜底（整刷重载本就会作废在途循环，口径最稳）
  _gridLoadCount: 0,
  // 首屏就绪条目（本域本次加载）：{ domain, groupId, promise, resolve, done, timer }。
  // 由 _armFirstScreen 注册、首页渲染落笔后兑现；分组计数/作者主键集等装饰性请求据此
  // 错峰，避免与 GET_* page-0 的 IDB 游标并发抢资源（3 万级实测把首页往返拖到 ~1s）
  _gridFirstScreen: null,

  bgMsg(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (res) => {
        if (chrome.runtime.lastError) {
          resolve({ error: chrome.runtime.lastError.message });
        } else {
          resolve(res || {});
        }
      });
    });
  },

  async findSecUid() {
    // 配置面板填写的本地 secUid 优先（两模式通用）：它是用户显式指定的本人身份，
    // 比任意打开的 /user/* 标签页更可靠（后者可能是他人主页，同步「我的关注」会命中 2096）。
    const { independentMode, secUid } = await chrome.storage.local.get(["independentMode", "secUid"]);
    if (secUid && secUid !== "self") return secUid;

    // 未显式填写时，tab 模式回退到已打开的 /user/* 页面 URL
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (tabs[0]?.url) {
      try {
        const m = new URL(tabs[0].url).pathname.match(config.SEC_UID_REGEX);
        if (m) return m[1];
      } catch (_) {}
    }
    const dt = await chrome.tabs.query({ url: "*://*.douyin.com/user/*" });
    for (const t of dt) {
      if (t.url?.includes("creator.douyin.com")) continue;
      try {
        const m2 = new URL(t.url).pathname.match(config.SEC_UID_REGEX);
        if (m2) return m2[1];
      } catch (_) {}
    }
    // 独立模式回退：background 经 uid cookie + im/user/info 兑换本人 sec_uid
    if (independentMode) {
      const res = await this.bgMsg({ type: "RESOLVE_SEC_UID" }).catch(() => {});
      if (res?.ok && res.secUid) return res.secUid;
    }
    return "";
  },

  // 作品域主键集（导航轨「校准」）：background 只读索引键、不物化记录。
  // order 为 { sort, direction, limit }：缺省走历史语义（该分组 groupId 索引原序、整组），
  // 传了则按当前网格排序序返回前 limit 条（校准批次选择跟随排序，见 sync.js）。
  // 返回 { ids, error }：error 由 background 业务码透传（如 AUTHOR_VIEW_INCOMPLETE），
  // 调用方据此给具体提示；空域/空分组 ids 为 []
  async loadWorkIds(groupId = "", order = null) {
    const message = { type: "GET_WORK_IDS", groupId: groupId || "" };
    if (order) Object.assign(message, order);
    const res = await this.bgMsg(message).catch(() => null);
    if (!res || !Array.isArray(res.ids)) {
      console.warn("[DDM] loadWorkIds failed:", res?.error);
      return { ids: [], error: res?.error || "LOAD_FAILED" };
    }
    return { ids: res.ids.map(String).filter(Boolean), error: null };
  },

  // 回顾域真实数据：background 按引用回源 hydration 后返回完整记录
  async loadReviewItems(groupId) {
    const res = await this.bgMsg({ type: "GET_REVIEW", groupId });
    if (res.error) throw new Error(res.error);
    state.reviewSourceDomain = res.sourceDomain || null;
    state.reviewKind = res.kind || "works";
    return { items: res.reviewItems || [], total: res.total || 0 };
  },

  // mode：replace 整批替换 / append 保留既有引用只追加
  async saveReviewBatch({ sourceDomain, sourceIds, groupId, mode = "replace" }) {
    return this.bgMsg({ type: "SAVE_REVIEW_BATCH", sourceDomain, sourceIds, groupId, mode });
  },

  async deleteReviewItems(sourceDomain, sourceIds) {
    return this.bgMsg({ type: "DELETE_REVIEW", sourceDomain, sourceIds });
  },

  async moveReviewItems(sourceDomain, sourceIds, targetGroupId) {
    return this.bgMsg({ type: "MOVE_REVIEW", sourceDomain, sourceIds, targetGroupId });
  },

  async loadAuthorRecords(domain, groupId) {
    const meta = config.DOMAINS_META[domain];
    const res = await this.bgMsg({ type: "GET_" + domain.toUpperCase(), groupId: groupId || state.currentGroupId });
    return (res[meta.itemKey] || []).filter((f) => f && f.uid);
  },

  // 按 uid 直取作者档案（关注/候选各一条，主键读取）：侧栏作者头在作品型三域
  // 只有作者摘要时补统计/成员资格，不物化作者域全量。失败返回 null 保持摘要降级
  async loadAuthorByUid(uid) {
    const res = await this.bgMsg({ type: "GET_AUTHOR_BY_UID", uid: String(uid) }).catch(() => null);
    if (!res || res.error) return null;
    return { followings: res.followings || null, candidates: res.candidates || null };
  },

  // 侧栏作者头：按 secUid 取平台精准作品数（background 双模只读查询，不落库）。
  // 失败返回 null，头部保留已存储摘要
  async loadAuthorStats(secUid) {
    const res = await this.bgMsg({ type: "RESOLVE_AUTHOR_STATS", secUid }).catch(() => null);
    if (!res || res.ok !== true) return null;
    return res;
  },

  // 作者域成员资格主键集（作品卡作者状态 chip）：作者域主键即 uid，background 用
  // getAllKeys 直取、不物化记录；两域并行一次取回。失败保持旧集合并返回 false
  //（调用方按「不显示 chip」降级，不阻塞网格加载）
  async loadAuthorUidSets() {
    const res = await this.bgMsg({ type: "GET_AUTHOR_UID_SETS" }).catch(() => null);
    if (!res || res.error || !Array.isArray(res.followings) || !Array.isArray(res.candidates)) return false;
    state.followedUids = new Set(res.followings.map(String));
    state.candidateUids = new Set(res.candidates.map(String));
    return true;
  },

  async loadGroups(domain) {
    const res = await this.bgMsg({ type: "GET_GROUPS", domain: domain || state.domain });
    return res.groups || [];
  },

  // 域切换/分组刷新用：一个 readonly 事务内同时返回分组表与各分组计数（原子快照）。
  // 不落缓存——每次调用都取最新值；分组栏由返回值一次渲染
  async loadDomainGroups(domain = state.domain) {
    const res = await this.bgMsg({ type: "GET_DOMAIN_GROUPS", domain });
    if (res.error) throw new Error(res.error);
    return { groups: res.groups || [], counts: res.counts || {}, total: res.total || 0 };
  },

  // 随机回顾抽样（background 主键抽样 + 批量取记录）：不等待网格分页加载，不物化整域。
  // P1 固定整个域（groupId=all）；返回 items/poolSize/eligible/remaining
  async pickRandomRecords({
    domain,
    groupId = "all",
    count = config.RANDOM_REVIEW_DEFAULT_COUNT,
    excludeIds = [],
  } = {}) {
    const res = await this.bgMsg({
      type: "GET_RANDOM_RECORDS",
      domain,
      groupId,
      count,
      excludeIds: excludeIds.slice(-config.RANDOM_REVIEW_MAX_EXCLUDE),
    });
    if (res.error) throw new Error(res.error);
    return res;
  },

  isGridLoading() {
    return this._gridLoadCount > 0;
  },

  // 滚动/输入/详情打开时提前结束当前深休息；不并发、不改页序。
  boostEagerLoad() {
    this._eagerLoad.boost();
  },

  // 首屏就绪等待（装饰性请求错峰用）：返回本域本次加载的首屏 Promise——首页渲染落笔
  // （state.gridSlots 被 renderCards 消费）+ 让出一次空闲期后兑现；无在途加载立即兑现。
  // 分组计数（GET_DOMAIN_GROUPS）与作者主键集（getAllKeys）在 3 万级库上与
  // page-0 的游标读并发，会把首页往返从 ~150ms 拖到 ~1s（切域实测），故一律延后到首屏之后
  whenFirstScreen(domain = state.domain, groupId = state.currentGroupId) {
    const entry = this._gridFirstScreen;
    if (!entry || entry.domain !== domain || entry.groupId !== groupId || entry.done) return Promise.resolve();
    // 外部等待者让出一个宏任务：loadDomainData 的续页请求同步于同一微任务先发出，
    // 装饰性请求（分组计数/主键集）后跟，不抢占首段续页
    return entry.promise.then(() => new Promise((resolve) => setTimeout(resolve, 0)));
  },

  // 注册本次加载的首屏就绪 Promise（loadDomainData 入口同步调用，供 whenFirstScreen 取用）。
  // 首页请求失败/迟迟不到时最多等 800ms 兑现，等待方不会永久挂住
  _armFirstScreen(domain, groupId) {
    const prev = this._gridFirstScreen;
    if (prev) prev.resolve(); // 上一笔加载的等待直接放行，避免悬挂
    const entry = { domain, groupId, done: false, timer: 0, promise: null, resolve: null };
    entry.promise = new Promise((resolve) => {
      entry.resolve = () => {
        if (entry.done) return;
        entry.done = true;
        clearTimeout(entry.timer);
        resolve();
      };
    });
    entry.timer = setTimeout(entry.resolve, 800);
    this._gridFirstScreen = entry;
    return entry;
  },

  // 首页数据落库（store.set）后调用：等 renderCards 消费掉 gridSlots（渲染已落笔）再
  // 让出一次空闲期（首屏填充先跑本轮）后兑现；等待期间域/分组已变则立即放行
  _fireFirstScreenOnRender(entry) {
    const step = () => {
      if (!entry || entry.done || this._gridFirstScreen !== entry) return;
      if (state.domain !== entry.domain || state.currentGroupId !== entry.groupId) {
        entry.resolve();
        return;
      }
      const rendered = !state.gridSlots || state.gridSlots.domain !== entry.domain;
      if (!rendered) {
        requestAnimationFrame(step);
        return;
      }
      window.requestIdleCallback(() => entry.resolve(), { timeout: 300 });
    };
    requestAnimationFrame(step);
  },

  // 独立模式开关：直接读 chrome.storage.local，不缓存——background/设置页可能随时改写
  async isIndependentMode() {
    const { independentMode } = await chrome.storage.local.get("independentMode");
    return independentMode === true;
  },

  // 域总量落库的统一收口：作者域/回顾域/作品域三个分支共用，避免 total 语义改一处漏两处。
  // gridSlots 只属于作品域分页占位，由调用方在 helper 之后额外设置。
  _applyGridTotal(domain, groupId, total) {
    state.gridTotals[`${domain}|${groupId}`] = total;
    state.gridTotal = { domain, groupId, total };
    state.gridPending = false; // 总量已到：K 开始按已加载条数计数
    store.notify("grid-total", { domain, groupId, total });
  },

  // 网格数据加载：作品型三域分页渐进（首页 store.set 即渲染，余量逐页 appendWorkRecord，
  // 消费方决定追加渲染或静默累积）；作者档案型两域记录小，维持单发全量。
  // 翻页协议：page=0 取首页，后续以 bg 回传的 nextCursor 续传——saved 排序是 keyset
  // 索引键，authorCount 是 background 作者视图 token；options 只按当前 pagingMode 透传。
  // _gridLoadSeq 为全局加载代际：任何新加载（切组/切域/STORE_CHANGED）作废在途旧循环；
  // 循环体内再校验当前域/分组，双保险防止旧页混入新视图。
  // ascending=true（「保存时间(升)」排序）：bg 从最旧一端按 next 方向分页，页内为升序块
  // （即视图序），首页落库前反转回域数组的 savedAt 降序；余页前插（prependWorkRecord）。
  // authorCount：页序即作者视图序，首页落库前按 savedAt 排序守 state[domain] 不变量，
  // 续页走 appendAuthorViewRecord（归并 + 维护 trusted 视图）
  async loadDomainData(paging) {
    const mode = paging || state.pagingMode;
    const { sort = "saved", direction = "desc", ascending = false } = mode;
    const groupId = state.currentGroupId;
    const domain = state.domain;
    this._gridLoadCount++;
    let seq = 0;
    try {
      if (config.AUTHOR_RECORD_DOMAINS.includes(domain)) {
        const data = await this.loadAuthorRecords(domain, groupId);
        if (state.currentGroupId !== groupId || state.domain !== domain) return;
        // 作者域单发全量：权威总量即记录数（同时写入缓存供下次切域占位）
        const total = data.length;
        this._applyGridTotal(domain, groupId, total);
        store.set(domain, data);
        return;
      }
      // 回顾域：引用已由 background 回源 hydration，单发全量（批次上限 500）
      if (domain === config.REVIEW_DOMAIN) {
        const data = await this.loadReviewItems(groupId);
        if (state.currentGroupId !== groupId || state.domain !== domain) return;
        const total = data.total;
        this._applyGridTotal(domain, groupId, total);
        store.set(domain, data.items);
        return;
      }
      const meta = config.DOMAINS_META[domain];
      seq = ++this._gridLoadSeq;
      const stale = () => seq !== this._gridLoadSeq || state.currentGroupId !== groupId || state.domain !== domain;
      const t0 = performance.now();
      // 首屏就绪 Promise：入口即注册，供分组计数/作者主键集等装饰性请求先等首屏（错峰）
      const firstScreen = this._armFirstScreen(domain, groupId);
      let res = await this.bgMsg({
        type: "GET_" + domain.toUpperCase(),
        groupId,
        page: 0,
        sort,
        direction,
        ascending,
      });
      if (res.error) {
        const err = new Error(res.error);
        err.code = res.code;
        throw err;
      }
      if (stale()) return;
      // 预铺额度：首页响应携带 total，render 按它一次铺满全量骨架（未到达页为占位卡）
      const total = res.total || 0;
      this._applyGridTotal(domain, groupId, total);
      state.gridSlots = { domain, groupId, total };
      const first = (res[meta.itemKey] || []).filter((w) => w && w.awemeId);
      // 域数组不变量 = savedAt 降序：saved 升序块反转；authorCount 页序是作者视图序，
      // 必须按 savedAt 重排后再落库（trusted 视图的展示序另存 authorViewOrder.items）
      const domainItems =
        sort === "authorCount"
          ? sortSavedAtDesc(first)
          : ascending
            ? [...first].reverse()
            : first;
      store.set(domain, domainItems);
      if (sort === "authorCount") {
        state.authorViewOrder = {
          domain,
          groupId,
          direction,
          items: first.slice(),
          counts: new Map(res.authorMeta || []),
          complete: !res.hasMore,
        };
      }
      // 全量分帧调度在 page0 落库后启动；page0 本身不经过调度器，首屏不等让出。
      this._eagerLoad.begin({ seq });
      // P1：authorCount 加载期只追加、不逐页归并；收尾在 finally flush 一次排序。
      // 必须在首屏等待前建立 pending，避免加载期本地删除把 order 置空后走进全量排序兜底。
      if (sort === "authorCount" && config.AUTHOR_COUNT_DEFER_MERGE) {
        store.beginAuthorLoad({
          loadSeq: seq,
          domain,
          groupId,
          direction,
          // 归并树 page0 run：authorCount 的 domainItems 已按 savedAt 排好序
          baseItems: domainItems,
        });
      } else {
        store.clearAuthorPending();
      }
      // 首屏错峰：等首页渲染落笔 + 首屏填充跑一轮后再启动余页串行拉取（见 _fireFirstScreenOnRender）
      this._fireFirstScreenOnRender(firstScreen);
      if (res.hasMore) await firstScreen.promise;
      if (stale()) return;
      let pages = 1;
      while (res.hasMore) {
        const pageStart = performance.now();
        res = await this.bgMsg({
          type: "GET_" + domain.toUpperCase(),
          groupId,
          cursor: res.nextCursor,
          sort,
          direction,
          ascending,
        });
        if (res.error) {
          const err = new Error(res.error);
          err.code = res.code;
          if (sort === "authorCount") {
            // authorCount 的错误必须上抛：VIEW_EXPIRED / AUTHOR_VIEW_INCOMPLETE 由
            // appShell 重试/降级；吞掉会让网格停在部分页且顺序口径失配
            throw err;
          }
          // saved 游标续页失败（SW 被强制重启等）：网格停在已加载部分，下次加载自愈；
          // 筛选态下逐页为静默累积、done 不会再来，必须补一次重渲
          console.warn("[DDM] grid load stopped:", res.error);
          store.notify(domain);
          break;
        }
        if (stale()) return;
        pages++;
        const pageItems = (res[meta.itemKey] || []).filter((w) => w && w.awemeId);
        if (sort === "authorCount") {
          store.appendAuthorViewRecord(domain, groupId, pageItems, !res.hasMore, direction, { loadSeq: seq });
        } else if (ascending) {
          store.prependWorkRecord(domain, groupId, pageItems, !res.hasMore);
        } else {
          store.appendWorkRecord(domain, groupId, pageItems, !res.hasMore);
        }
        // P0 单页预算只做观测：开关关闭时不产生额外日志，保持旧行为。
        if (config.EAGER_LOAD_SCHEDULER) {
          const pageMs = performance.now() - pageStart;
          if (pageMs >= config.EAGER_LOAD_PAGE_BUDGET_MS) {
            console.debug("[DDM] eager page over budget", {
              domain,
              groupId,
              page: pages,
              loaded: state[domain].length,
              total,
              ms: Math.round(pageMs),
            });
          }
        }
        if (res.hasMore) {
          await this._eagerLoad.afterPage({
            seq,
            page: pages,
            hasMore: true,
          });
        }
        if (stale()) return;
      }
      console.debug(
        `[DDM] grid load ${domain}/${groupId} (${sort}): ${pages} page(s) in ${Math.round(
          performance.now() - t0,
        )}ms`,
      );
    } finally {
      // P1 收尾必须先于 grid-load-idle：后者会触发 StoreSync 补应用，读到未排序 state 会错序。
      // 只收尾仍属于当前视图的加载：被切域/切组作废的旧 load 保留 pending，等新 load 的
      // page0 store.set 整体替换（或切作者域后 clearDomainSilent 清理）。不能只信 _gridLoadSeq——
      // 作者/回顾域加载在递增代际前就 return，切组的新 load 又要等 store.notify 的 rAF 才启动，
      // 旧循环的 finally 可能先到，把自己的 pending 误送进 domain/group mismatch 分支。
      try {
        if (
          seq &&
          seq === this._gridLoadSeq &&
          state.domain === domain &&
          state.currentGroupId === groupId
        ) {
          await store.flushAuthorPendingPages({ loadSeq: seq, reason: "load-finally" });
        }
      } catch (err) {
        // 保留 authorStatePending 标记：state 仍未排序，saved 视图防御性排序会兜底。
        console.error("[DDM] author pending flush failed:", err);
      }
      this._eagerLoad.end(seq);
      this._gridLoadCount--;
      // 全局无在途分页：通知增量收口管线补应用加载期间排队的变化（见 StoreSync.#applyStoreUpserts）
      if (this._gridLoadCount === 0) store.notify("grid-load-idle");
    }
  },

  async deleteAuthorRecords(domain, uids) {
    return this.bgMsg({ type: "DELETE_" + domain.toUpperCase(), uids });
  },

  async moveAuthorRecords(domain, uids, targetGroupId) {
    return this.bgMsg({ type: "MOVE_" + domain.toUpperCase(), uids, targetGroupId });
  },

  // 找/建「稍后删除」分组并把条目移入（五域通用；moveFn(groupId) 按域完成实际移动）。
  // 纯数据操作，不做任何网格刷新——UI 增量收口由调用方经 batch.applyTrashMoveLocal 承接；
  // 禁止退化为整域重载（万级域下单次移动会被全部分页拖成秒级迟滞）
  async moveToTrashGroup(domain, moveFn) {
    const groupsRes = await this.bgMsg({ type: "GET_GROUPS", domain });
    const groups = groupsRes.groups || [];
    let trashGroup = groups.find((g) => g.name === config.TRASH_GROUP_NAME);
    if (!trashGroup) {
      const addRes = await this.bgMsg({ type: "ADD_GROUP", domain, name: config.TRASH_GROUP_NAME });
      if (addRes.ok) trashGroup = addRes.group;
    }
    if (trashGroup) await moveFn(trashGroup.id);
    return trashGroup;
  },

  // 作品型三域通用删除/移动（DELETE_/MOVE_ + 域名大写）
  deleteWorkRecord(domain, awemeIds) {
    return this.bgMsg({ type: "DELETE_" + domain.toUpperCase(), awemeIds });
  },

  moveWorkRecord(domain, awemeIds, targetGroupId) {
    return this.bgMsg({ type: "MOVE_" + domain.toUpperCase(), awemeIds, targetGroupId });
  },
};
