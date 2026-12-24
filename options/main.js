// ---------- 组合根：消息监听 / DOM 事件绑定 / store 订阅 / init ----------
// 所有类模块经 import 求值完成后（单例全部就绪）才执行本文件底部逻辑。

import { config, dom, state, store, services, runtimeConfig, appearance } from './core.js';
import { theme } from './theme.js';
import { search } from './components/search-bar.js';
import { dialog, buildConfirmMessage } from './components/dialog.js';
import { worksGrid } from './grids/works-grid.js';
import { groups } from './data/groups.js';
import { batch } from './data/batch.js';
import { importExport } from './data/import-export.js';
import { sidebar } from './components/sidebar.js';
import { taskDock } from './components/task-dock.js';
import { authorImport } from './sync/author-import.js';
import { sync } from './sync/sync.js';
import { domainScanSync } from './sync/domain-scan-sync.js';
import { settings } from './components/settings.js';
import { storeSync } from './data/store-sync.js';
import { worksViewModel } from './data/works-view-model.js';
import { gridRegistry } from './grids/grid-registry.js';
import { detail } from './components/detail.js';
import { appShell } from './components/app-shell.js';
import { toolMenu } from './components/tool-menu.js';
import { backupNotice } from './components/backup-notice.js';

// 主网格高度观察器：保持强引用，避免仅靠 observer 自身存活（GC 后“屏→px”不再跟随布局）
let gridBandObserver = null;

// ---------- 快捷键速查：'?' 打开静态内容弹窗 ----------
// 速查表内容为静态 HTML（options.html #shortcutHelpTemplate），运行时零生成
function showShortcutHelp() {
  dialog.showDialog(
    "快捷键",
    document.getElementById("shortcutHelpTemplate").content.cloneNode(true),
  );
}

// ---------- STORE_CHANGED 合并处理（StoreSync） ----------
// 合并/flush/头插/补拉管线已迁至 data/store-sync.js；组合根只保留消息转发与
// grid-load-idle / visibilitychange 的触发，具体机制见 StoreSync 类注释。

// ---------- 消息监听 ----------
chrome.runtime.onMessage.addListener((message) => {
  if (!message || !message.type) return;
  switch (message.type) {
    case "TASK_PROGRESS":
      taskDock.onProgress(message);
      break;
    case "TASK_QUEUE_CHANGED":
      taskDock.applyQueue(message.tasks);
      break;
    case "TASK_DONE":
      // 批量取消族先本地摘卡（或登记兜底刷新）再进任务坞：保证坞显示完成时网格已同步
      storeSync.onTaskDone(message);
      taskDock.onDone(message);
      break;
    case "STORE_CHANGED":
      // 合并/flush/头插/补拉全部交给 StoreSync；组合根只转发
      storeSync.onStoreChanged(message);
      break;
    // 自动备份状态：存快照（设置页状态行）+ 丢库提醒浮层显隐
    case "BACKUP_STATE":
      settings.onBackupState(message);
      backupNotice.apply(message);
      break;
  }
});

document.addEventListener("visibilitychange", () => {
  if (!document.hidden) storeSync.flushIfPending();
});

// ---------- 顶栏工具菜单入口的可用态：按域禁用不可用动作 ----------
// 「校准」「扫描」「清理」按当前域能力启用：校准 = works/favorites/collections/followings/candidates，
// 扫描 = favorites/collections/followings，清理 = favorites/collections/candidates，其余域禁用。
// 保留占位并 disabled 阻断点击，方法层的域守卫仍保留兜底。（「分组」入口已移至网格
// 视窗顶部组别条内，不再走工具菜单置灰）
// 菜单项为纯图标：语义只挂 aria-label，不提供 tooltip，
// 因此这里只切换 disabled（保留占位、阻断点击），方法层的域守卫仍保留兜底。
function setToolAction(btn, disabled) {
  if (!btn) throw new Error("setToolAction: missing button");
  btn.disabled = disabled;
}

function syncToolActions() {
  const meta = config.DOMAINS_META[state.domain] || {};
  setToolAction(dom.btnToolCalibrate, !meta.canCalibrate);
  setToolAction(dom.btnToolSync, !meta.canScan);
  setToolAction(dom.btnToolCleanup, !meta.canCleanup);
}

// 工具菜单「校准 / 扫描 / 清理」：按当前域路由到既有域操作，校准使用当前分组（默认「全部」）；
// 清理按当前域走对应比对（点赞/收藏 → 未关注作者作品，候选 → 已关注作者），自带确认弹窗与结果提示。
async function runToolDomainAction(action) {
  const domain = state.domain;
  const meta = config.DOMAINS_META[domain] || {};
  if (action === "calibrate" && !meta.canCalibrate) return;
  if (action === "scan" && !meta.canScan) return;
  if (action === "cleanup" && !meta.canCleanup) return;
  if (action === "cleanup") {
    try {
      await authorImport.runCleanup(domain);
    } catch (err) {
      dialog.showToast("操作失败：" + (err?.message || String(err)), "error");
    }
    return;
  }
  let started = false;
  try {
    if (action === "calibrate") {
      if (domain === "works" || domain === "favorites" || domain === "collections") {
        started = await sync.calibrateWorkDomain(domain, state.currentGroupId);
      } else if (domain === "followings" || domain === "candidates") {
        started = await sync.calibrateAuthors(domain, state.currentGroupId);
      }
    } else if (action === "scan" && domain === "followings") {
      if (backupNotice.isLost(domain) && !(await confirmScanOnLostDomain(domain))) return;
      started = await sync.syncFollowings();
    } else if (action === "scan" && (domain === "favorites" || domain === "collections")) {
      if (backupNotice.isLost(domain) && !(await confirmScanOnLostDomain(domain))) return;
      started = await domainScanSync.scanDomain(domain);
    }
  } catch (err) {
    dialog.showToast("操作失败：" + (err?.message || String(err)), "error");
    return;
  }
  if (started) dialog.showToast("任务已加入任务坞，可在右下角查看进度", "success");
}

// 丢库软提示：在疑似丢库的域上发起扫描前确认一次。不硬拦——空库扫描不会产出错误的
// 「已取关」结论（没有可比对的存量），但会给每条记录盖新的 savedAt，而导入时 savedAt
// 恒本地优先，先扫描再导入会让备份里原来的保存顺序永久失效（docs/08 §9）。
// Enter / 默认按钮落在「先去恢复」；关闭弹窗（X / Esc）同样视为不扫描
function confirmScanOnLostDomain(domain) {
  const label = config.DOMAINS_META[domain]?.label || domain;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (go) => {
      if (settled) return;
      settled = true;
      dialog.closeDialog();
      resolve(go);
    };
    dialog.showDialog(
      `先恢复${label}备份？`,
      buildConfirmMessage(
        `检测到${label}域数据异常，建议先导入备份再扫描。先扫描会让备份里原来的保存顺序失效。仍要现在扫描吗？`,
      ),
      [
        { text: "先去恢复", primary: true, callback: () => finish(false) },
        { text: "仍然扫描", ghost: true, callback: () => finish(true) },
      ],
      () => finish(false),
    );
  });
}

// ---------- DOM 事件绑定 ----------
// 弹窗关闭按钮：框架每层 ✕（.dy-dialog-close）+ 设置壳层自带 关闭/完成 钮，document 级委托
// 统一走关闭入口（作用于顶层；壳层钮 → saveBeforeClose 校验后关层，与 Esc 同一收口）
document.addEventListener("click", (e) => {
  if (e.target.closest?.(".dy-dialog-close, #settingsCloseBtn, #settingsDoneBtn")) {
    appShell.requestDialogClose();
  }
});

// Esc 单点收口（本监听是全页唯一 Esc 裁决者）：按层级「弹窗 → 详情 → 失焦」依次收口。
// 弹窗打开 → 关弹窗（顶层 ✕ 同入口）；否则详情打开 → 退出详情；
// 都无 → 让当前聚焦元素失焦（搜索框常驻；Esc 只退出输入聚焦）。批量模式不归
// Esc（由 B 键 / 「批量」按钮退出）。计数输入框内 Esc 走其自身监听（stopPropagation 还原
// 编辑、不关详情）；详情监听不得自管 Esc（同事件多监听串行，否则会连弹窗一并关掉）
document.addEventListener("keydown", (e) => {
  if (e.key !== "Escape") return;
  if (!dom.dialogOverlay.classList.contains("hidden")) {
    appShell.requestDialogClose();
    return;
  }
  if (!dom.detailOverlay.classList.contains("hidden")) {
    detail.closeDetail();
    return;
  }
  // 无覆盖层：仅让当前聚焦元素失焦，不改变任何层的开合状态
  const active = document.activeElement;
  if (active instanceof HTMLElement && active !== document.body) active.blur();
});

// 全局快捷键：? 速查、B 进入/退出批量模式、批量模式 Ctrl+A 全选 /
// Delete 删除 / M 移动到分组 / D 下载。输入框内一律不拦截；弹窗打开时跳过
// ?/B/Ctrl+A/Delete/M/D，避免与弹窗交互重叠
const isTypingTarget = (el) =>
  el instanceof HTMLElement && !!el.closest("input, textarea, select, [contenteditable]");
// 输入中或任一覆盖层开启时，批量快捷键让位
const overlayBlocked = (typing) =>
  typing ||
  !dom.dialogOverlay.classList.contains("hidden") ||
  !dom.detailOverlay.classList.contains("hidden");
document.addEventListener("keydown", (e) => {
  const typing = isTypingTarget(e.target);
  if (e.key === "?" && !e.ctrlKey && !e.metaKey && !e.altKey && !typing) {
    if (!dom.dialogOverlay.classList.contains("hidden")) return;
    e.preventDefault();
    showShortcutHelp();
    return;
  }
  if (state.batchMode && (e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a") {
    if (typing || !dom.dialogOverlay.classList.contains("hidden")) return;
    e.preventDefault();
    batch.handleBatchSelectAll();
  }
  // 批量态 Delete：已勾选条目时直开删除确认弹窗（与批量按钮组的删除按钮同入口，
  // Enter 随后命中 danger 主按钮）；详情打开时本分支跳过
  if (state.batchMode && e.key === "Delete") {
    if (overlayBlocked(typing)) return;
    if (state.selectedIds.size === 0) return;
    e.preventDefault();
    batch.handleBatchDelete();
  }
  // 批量态操作快捷键：M 移动到分组、D 下载已勾选。与 Delete 同款守卫（输入框/弹窗/
  // 详情打开时让位）；未勾选或不适用的域由各方法自身早退兜底（与对应按钮的可用态一致）
  if (state.batchMode && !e.ctrlKey && !e.metaKey && !e.altKey) {
    const actionKey = e.key.toLowerCase();
    if (actionKey === "m" || actionKey === "d") {
      if (overlayBlocked(typing)) return;
      e.preventDefault();
      if (actionKey === "m") batch.handleBatchMove();
      else batch.handleBatchDownload();
      return;
    }
  }
  // B 进入/退出批量模式（与「批量」按钮同入口，退出时同按钮语义清空选区）；弹窗/详情
  // 打开时不切换——避免在覆盖层背后改变底层网格的交互模式
  if ((e.key === "b" || e.key === "B") && !e.ctrlKey && !e.metaKey && !e.altKey) {
    if (overlayBlocked(typing)) return;
    e.preventDefault();
    batch.handleBatchToggle();
  }
});

dom.btnBatch.addEventListener("click", () => batch.handleBatchToggle());
// 批量模式禁选文本（Shift 快速多选不被浏览器选中高亮打断）：不走 CSS user-select——
// 该类规则随 body.batch-mode 翻转触发全网格级联重算，万级 DOM 实测数百 ms，是进入
// 批量模式卡顿主因；改为 mousedown preventDefault（O(1)）。排除 input：进度条拖拽
// 需要默认行为；限定主键，避免破坏中键滚轮
dom.mainGrid.addEventListener("mousedown", (e) => {
  if (!state.batchMode || e.button !== 0) return;
  if (e.target.closest("input, textarea")) return;
  e.preventDefault();
});
dom.batchSelectAll.addEventListener("click", () => batch.handleBatchSelectAll());
dom.batchDelete.addEventListener("click", () => batch.handleBatchDelete());
dom.batchMove.addEventListener("click", () => batch.handleBatchMove());
dom.batchDownload.addEventListener("click", () => batch.handleBatchDownload());
dom.btnBatchDone.addEventListener("click", () => {
  if (state.batchMode) batch.handleBatchToggle();
});

dom.btnGroupManage.addEventListener("click", () => groups.showGroupManage());
dom.btnToolCalibrate.addEventListener("click", () => runToolDomainAction("calibrate"));
dom.btnToolSync.addEventListener("click", () => runToolDomainAction("scan"));
dom.btnToolCleanup.addEventListener("click", () => runToolDomainAction("cleanup"));

dom.fileInput.addEventListener("change", (e) => importExport.handleImport(e));

dom.btnSettings.addEventListener("click", () => settings.openPanel());

dom.btnAuthorImport.addEventListener("click", () => authorImport.openDialog());

// 整域重载入口（排序切换 / 批量兜底 / 详情兜底）：SearchBar 不反向 import app-shell，
// 避免模块图新增环。默认先关闭详情防止 #currentId 悬空；详情删除的兜底重载传
// keepDetail，让覆盖层保留并在重载完成后重新锚定
worksViewModel.setReloadHandler((opts = {}) => {
  // 详情内删除走 keepDetail：重载在详情层背后完成，随后由 Detail 按新视图重新锚定
  // 下一件，避免「删当前作品 = 直接退出详情」的断崖体验
  if (!opts.keepDetail) detail.closeDetail();
  return appShell.reloadCurrentDomain();
});

// ---------- 旧版封面缓存清理 ----------
// 封面本地缓存机制已下线（`dy-cover-thumbs-v1`）：旧版本在 Cache Storage 里最多留 1200 条、
// 实测 400MB+ 的缩略/原图条目。删除幂等，无缓存时 ≈1ms；此处不再写新条目，删一次即永久为空。
function purgeLegacyCoverCache() {
  if (typeof caches === "undefined") return;
  caches.delete("dy-cover-thumbs-v1").catch(() => {});
}

// ---------- init IIFE ----------
(async function init() {
  // 构建标记：读取 manifest 版本，便于确认页面加载的是当前构建
  console.info(`[DDM] options build v${chrome.runtime.getManifest().version}`);
  purgeLegacyCoverCache();
  // 外观与侧边栏宽度必须先于首屏渲染：否则首个网格按默认列宽排版、再被二次重排
  theme.init();
  dom.mainContainer.classList.add("hidden");
  dom.emptyState.classList.add("hidden");
  // 预加载运行时配置
  await runtimeConfig.load();
  // 丢库提醒与备份状态不阻塞首屏：拉一次快照，之后靠 BACKUP_STATE 广播
  services
    .bgMsg({ type: "BACKUP_GET_STATE" })
    .then((snap) => {
      if (snap?.ok) {
        settings.onBackupState(snap);
        backupNotice.apply(snap);
      }
    })
    .catch(() => {});

  // 外观/性能偏好（卡片尺寸 + 滚动预载）先落到 config 与 CSS 变量：必须早于侧栏初始化与首屏渲染，
  // 否则首批网格会按样式表兜底卡宽排版、再被设置值二次重排
  appearance.apply();

  sidebar.initSidebar();
  detail.initDetailEvents();
  // 顶栏右端工具菜单（校准 / 扫描 / 清理 / 更多）：只绑开合与外点/Esc 收口，四枚按钮的动作在下方绑定
  toolMenu.init();

  // 离开扩展页面（切标签/最小化，页面转为隐藏）即暂停全部播放：
  // 卡片悬浮预览（含播放按钮直启）走 WorksGrid.stopAllMedia、侧栏悬停预览走
  // Sidebar.stopAllMedia、详情视频/图集音频走 Detail.pauseOnHidden
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) return;
    worksGrid.stopAllMedia();
    sidebar.stopAllMedia();
    detail.pauseOnHidden();
  });

  dom.groupTabs.addEventListener(
    "scroll",
    () => {
      groups.updateTabMask();
    },
    { passive: true },
  );
  // resize 滑块必须 no-anim 瞬移回 active tab（直接传函数引用会把 Event 对象当 animated 实参）。
  // 全局 resize 只保留这一个 rAF 节流入口（组合根统一布线，app-shell 不再自挂监听）：
  // 窗口拖拽期每帧最多一次域滑块 + 分组 tab 掩码重算 + 侧栏档位重吸附
  //（clampOpenWidth：按新容器宽度重解「N 列固定侧栏卡宽」档位，侧栏卡宽本身不变）
  let resizeRaf = 0;
  // 观察圈以“屏”存储、IO 只吃 px：视口高度变化后延迟到布局稳定再重算并重建观察器。
  // 不能每帧重建 IO——窗口拖拽会连续触发 resize；120ms 静默窗足够覆盖拖拽过程。
  let bandSyncTimer = 0;
  function scheduleScrollBandSync() {
    clearTimeout(bandSyncTimer);
    bandSyncTimer = setTimeout(() => {
      bandSyncTimer = 0;
      appShell.refreshScrollBands();
    }, 120);
  }
  window.addEventListener(
    "resize",
    () => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        appShell.updateDomainSlider(state.domain);
        groups.updateTabMask();
        groups.updateGroupSlider(false);
        sidebar.clampOpenWidth();
        scheduleScrollBandSync();
      });
    },
    { passive: true },
  );
  // 视口高度也可能因非 window resize 变化（顶栏换行、侧栏开合等）：监听主网格高度，
  // 首次布局落定后校正启动时用参考高度算出的 rootMargin。
  if (typeof ResizeObserver === "function" && dom.mainGrid) {
    gridBandObserver = new ResizeObserver(scheduleScrollBandSync);
    gridBandObserver.observe(dom.mainGrid);
    scheduleScrollBandSync();
  }

  store.on("domain", async () => {
    // 旧域的分组名/顺序/计数立即作废；新域快照到达后由 renderGroupTabs 一次落正确值
    groups.clearForDomainSwitch();
    syncToolActions();
    // 分组快照先发：GET_DOMAIN_GROUPS 用原生 count，通常在 page-0 的 600 条记录读取前
    // 返回，分组栏先于搜索栏 K 成型；两者仍并行，grid 不被分组查询阻塞
    const groupsLoad = groups.renderGroupTabs();
    const dataLoad = appShell.loadDomainDataSafe();
    // 搜索栏域联动是纯 UI 同步，无数据依赖
    search.syncForDomain();
    // 作品型三域的作品卡按作者域成员资格显示 chip：主键集延后到首屏渲染之后再取
    //（getAllKeys 与 page-0 游标并发会抢 IDB，实测首页往返被拖到 ~1s），到达后经
    // syncAuthorFlags 原地 patch 已挂载卡；失败降级为不显示 chip（作者域删除/移动
    // 不广播，切域刷新即兜底）
    const uidDomain = state.domain;
    const uidGroupId = state.currentGroupId;
    const uidSets = config.WORK_RECORD_DOMAINS.includes(uidDomain)
      ? storeSync.refreshAuthorUidSetsAfterFirstScreen(uidDomain, uidGroupId)
      : Promise.resolve();
    await Promise.all([groupsLoad, uidSets, dataLoad]);
    // 滚动已在 switchDomain 显式归零（尾部占位使 wipe clamp 不再触发）
  });

  // 五个数据域的订阅回调同构
  for (const domain of [...config.WORK_RECORD_DOMAINS, ...config.AUTHOR_RECORD_DOMAINS]) {
    store.on(domain, () => {
      if (state.domain !== domain) return;
      search.refreshGridView();
      // 详情打开期间域数据整替换（如入库新作品触发兜底重载）会改写网格顺序；
      // 网格渲染落笔后按新列表重锚定作品序号 K/N（外部侧栏导航源自行跳过）
      detail.syncNavCounter();
    });
  }
  store.on("groups", () => {
    groups.renderGroupTabs();
  });
  // 详情层关闭后组别条恢复可见：隐藏期间分组 tab 无布局盒（offsetWidth=0），分组刷新
  // 可能把滑块收成 0 宽；下一帧无动画重测滑块与遮罩（事件由 Detail.closeDetail 发出）
  store.on("detail-closed", () => {
    groups.refreshLayout();
  });
  // 网格视图序被任何入口改写（整渲 / 头插 / 位插 / 摘卡）：详情 K/N 以网格快照为准
  // 重锚定。store.notify 自带 rAF，晚于同帧的 slots/snapshot 写入
  store.on("grid-order-changed", () => {
    detail.syncNavCounter();
  });
  // 切换分组与域切换同序列：点击即清场（abortRender+wipe，只清不铺），数据到达后由
  // render() 首屏同步铺骨架、余量拼装一次挂载并按槽回填（点击→首屏空白由首页快取数
  // ~50ms + 全量预铺压到不可感知）
  store.on("currentGroupId", async () => {
    appShell.clearActiveGrid();
    // 计数占位：K 恒 0（有同源分组缓存显示 0，无缓存显示「…」，见 SearchBar.syncCount）
    appShell.markGridPending(state.domain, state.currentGroupId);
    // tab 集合未变，仅同步激活态 + 滑块动画（renderGroupTabs 会重建 tab、毁掉滑动起点）
    groups.syncActiveTabs();
    await appShell.loadDomainDataSafe();
  });
  // 分页渐进回填（作品型三域，loadDomainData 逐页发出）：页序与视图序单调一致时按视图
  // 下标续填（键前缀自锚定）+ 刷新计数，完成时摘除尾部未回填占位卡；不一致时（作品数
  // 排序依赖全库 rank，或加载中途切了排序/逆序导致取数方向失配）静默累积，加载完成一次性
  // 整渲。domain/groupId 双校验，防止切换瞬间在途旧页混入新网格
  store.on("work-record-appended", (event) => {
    const { domain, groupId, items, done } = event;
    if (state.domain !== domain || state.currentGroupId !== groupId) return;
    if (!worksViewModel.isPageAligned(event)) {
      // 页序与视图序不对齐：DOM 静默累积到加载完成再整渲；K 计数逐页刷新（避免 done
      // 时刻一次性跳变——用户按旧版直觉核对加载进度）。完成态整渲经节点复用重排，
      // 已渲染卡保留封面/文案，只有首次进榜的条目走新骨架填充
      worksViewModel.syncCount();
      if (done) search.refreshGridView();
      detail.syncNavCounter();
      return;
    }
    // 页序对齐：过滤后剩余条目保持页内顺序，即视图尾部的一段连续区间；起点 = 已知
    // 视图长度（含已受理但尚未进入 #viewItems 的 pending 队列），不再每页全量取视图
    const grid = gridRegistry.activeWorkRecordGrid();
    const pageView = worksViewModel.filterPageForView(items);
    const known = grid.getKnownViewLength();
    let refreshed = false;
    if (pageView.length) {
      // 首页视图为零命中时网格停在空态壳（容器 hidden、无槽位），按槽续填无可落点：
      // 直接整渲当前已加载视图，后续页再走续填（整渲自带尾部占位，收尾无需再 prune）
      if (known > 0) {
        grid.fillSlots(known, pageView);
      } else {
        search.refreshGridView();
        refreshed = true;
      }
    }
    if (done && !refreshed) grid.pruneEmptyTail();
    worksViewModel.syncCount(grid.getKnownViewLength());
    // 详情打开期间续页只增尾部，但 N 会变；按已落笔的导航列表同步 K/N（无顺序变化时
    // 仅更新总数，输入框编辑中由 Detail 内部跳过）
    detail.syncNavCounter();
  });
  store.on("batchMode", (v) => {
    document.body.classList.toggle("batch-mode", v);
    dom.btnBatch.setAttribute("aria-pressed", String(v));
    batch.syncSelectionUI();
  });
  // 分页收尾：补应用加载期间排队的点变化（见 applyStoreUpserts 的在途守卫）；
  // 若补应用走了重载，重载完成后的 appShell 收口会再同步一次 K/N
  store.on("grid-load-idle", () => {
    storeSync.flushDeferredUpserts();
    detail.syncNavCounter();
  });

  document.body.dataset.domain = "works";
  syncToolActions();
  appShell.updateDomainSlider("works");
  // 首屏同样并行：首页数据请求先发，分组 tab 与作者主键集不挡首帧；chip 主键集等首屏
  // 渲染后再取（避免与 page-0 抢 IDB），到达后原地 patch 已挂载卡
  const dataLoad = appShell.loadDomainDataSafe();
  const uidSets = storeSync.refreshAuthorUidSetsAfterFirstScreen("works", state.currentGroupId);
  await Promise.all([groups.renderGroupTabs(), uidSets, dataLoad]);
  // 任务寿命 = 发起页寿命：关页/刷新由控制端口断线触发取消，这里只提示，避免误关
  window.addEventListener("beforeunload", (e) => {
    if (!taskDock.hasOwnPending()) return;
    e.preventDefault();
    e.returnValue = "";
  });
  // 另一个 options 页可能在跑任务：只读接管进度展示（不绑端口、不显示取消）
  services
    .bgMsg({ type: "GET_TASK_STATE" })
    .then((res) => taskDock.applyQueue(res?.tasks || []))
    .catch(() => {});
  // 任务坞 FINISHING 行释放判据注入：本域 flush（整域重载）落笔才翻终态、出现
  // 「稍后删除/关闭」按钮——坞因关闭而消失时，网格刷新必已完成
  taskDock.setSettleWaiter((domain) => storeSync.waitDomainSettled(domain));
  // 批量取消本地摘卡后清理已删项勾选（注入回调避免 store-sync 反向依赖 batch）
  storeSync.setCancelSelectionCleaner((idSet) => batch.pruneRemovedSelection(idSet));
})();
