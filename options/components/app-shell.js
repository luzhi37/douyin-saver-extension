// ---------- AppShell（应用壳：域切换 / 全局错误态 / 弹窗关闭入口 / 回顾域重载） ----------
import { config, dom, state, services, store, appearance } from '../core.js';
import { worksGrid, favoritesGrid, collectionsGrid, reviewWorksGrid } from '../grids/works-grid.js';
import { followingsGrid, candidatesGrid, reviewAuthorsGrid } from '../grids/author-grid.js';
import { noteProgrammaticScroll } from '../grids/virtual-grid.js';
import { batch } from '../data/batch.js';
import { groups } from '../data/groups.js';
import { detail } from './detail.js';
import { search } from './search-bar.js';
import { worksViewModel } from '../data/works-view-model.js';
import { sidebar } from './sidebar.js';
import { settings } from './settings.js';
import { dialog } from './dialog.js';
import { gridRegistry } from '../grids/grid-registry.js';

// 七网格清单（clearActiveGrid 的 abort/attach 两轮共用）。保持模块私有，避免
// SearchBar 反向 import app-shell 形成模块环
const ALL_GRIDS = [
  worksGrid,
  followingsGrid,
  candidatesGrid,
  favoritesGrid,
  collectionsGrid,
  reviewWorksGrid,
  reviewAuthorsGrid,
];

// ---------- 应用壳：域切换 / 全局错误态 / 弹窗关闭入口 ----------
class AppShell {
  // 域切换后待清理的旧作品型域；等新域首屏 + idle 再静默清数组，避开切换关键路径
  #previousWorkDomains = new Set();

  constructor() {
    this.#bindEvents();
  }

  updateDomainSlider(domain) {
    const btn = document.querySelector(`.ds-btn[data-domain="${domain}"]`);
    // 仅保留对域名字符串的防御（未知域查不到按钮）；dom 引用为静态模板元素恒存在
    if (!btn) return;
    // 导航轨在详情打开时整轨隐藏（无布局盒）：不测量、不落 0 几何，保留可见前状态；
    // 详情关闭后的正常切换会重测
    if (!dom.domainSwitch.offsetWidth) return;
    const parentRect = dom.domainSwitch.getBoundingClientRect();
    const btnRect = btn.getBoundingClientRect();
    // 纵向排列：滑块按 Y 位移 + 高度指示当前域
    const top = btnRect.top - parentRect.top;
    const height = btnRect.height;
    dom.dsSlider.style.transform = `translateY(${top}px)`;
    dom.dsSlider.style.height = `${height}px`;
  }

  // 分组/域切换共用的同步清场：中止所有网格未完成的渲染/拼装（防旧骨架卡在下一帧
  // 追加进共享容器）+ 清空共享容器。只清不铺，数据到达后由 render() 重建
  // （首屏同步铺骨架 + 余量拼装一次挂载 + 渐进按槽回填）。
  // 禁止改用「冻结-定格」变体：定格会被感知为卡顿，必须先清空再重建
  clearActiveGrid() {
    state.authorViewOrder = null;
    // 网格即将 wipe，旧域/旧筛选的视图缓存与 SearchBar 快照不再有 UI 对应；立即释放
    worksViewModel.resetCaches();
    search.resetRenderedView();
    for (const grid of ALL_GRIDS) grid.abortRender();
    // 万级子树的同步 innerHTML="" 拆卸是大→小切组「慢一拍」的主源（整树脱离 +
    // LayoutObject 销毁 100-300ms，GC 再补一拍）：先 O(1) 换空壳让画面立即清空，
    // 旧子树脱离渲染树后由 registry 分批销毁，拆卸与 GC 离开点击关键路径
    const stale = gridRegistry.replaceContainer();
    gridRegistry.destroyDetached(stale);
  }

  // 计数占位（三处共用：switchDomain / reloadCurrentDomain / currentGroupId 监听，见
  // SearchBar.syncCount）：首屏未到前 K 恒 0（有同源分组缓存显示 0，无缓存显示「…」），
  // 首页到达后由 loadDomainData 校正
  markGridPending(domain, groupId = "all") {
    const cachedTotal = state.gridTotals[`${domain}|${groupId}`];
    state.gridPending = true;
    state.gridTotal = cachedTotal != null ? { domain, groupId, total: cachedTotal } : null;
    dom.sbCount.textContent = cachedTotal != null ? "0" : "…";
  }

  // 空闲分批销毁已迁到 gridRegistry.destroyDetached，域切换与 render 共用同一实现
  switchDomain(domain) {
    if (domain === state.domain) return;
    const previousDomain = state.domain;

    this.clearActiveGrid();
    // 旧域分组名/顺序/计数立即清空；domain 监听随后用 GET_DOMAIN_GROUPS 快照一次重建
    groups.clearForDomainSwitch();
    // refresh=false：网格随后即清场重载，此处重渲纯属浪费
    search.resetSearchState(false);
    state.selectedIds.clear();
    store.set("batchMode", false);
    this.markGridPending(domain, "all");

    detail.closeDetail();
    // 域切换显式归零：尾部占位（#syncTailReserve）使 wipe clamp 不再触发（重渲任务内总高
    // 即恢复终值、旧偏移合法存留）。置于 closeDetail 之后，防其滚动恢复覆盖归零
    dom.mainGrid.scrollTop = 0;
    noteProgrammaticScroll();
    // 侧边作品栏自坞化布局（2026-12-08）起是贯穿全高的独立坞列，属跨域常驻工作区：切域
    // 既不再收起面板、也不清空作者上下文（`state.currentAuthorSecUid` / 面板内容与当前域
    // 无关，作者成员资格按钮按本地主键集自解，见 docs/07-options-ui.md「侧栏」）。旧实现的
    // 「切域归零宽度 + 落盘 0 + 清 currentAuthorSecUid」已按需求整体移除，不得重建——
    // 一旦清空作者上下文，常驻面板会退化为空面板，且侧栏分页/存量刷新失去代际基准。
    // `.sidebar-active` 高亮同样无需在此清理：旧域卡片随 clearActiveGrid 整树销毁，新域
    // 网格挂载的卡片本就不带该高亮（高亮只由 Sidebar.openSidebar 写入）。

    // 域样式经 data-domain 属性挂载（CSS 按属性选择器适配各域）
    document.body.dataset.domain = domain;

    document.querySelectorAll(".ds-btn").forEach((tab) => {
      tab.classList.toggle("active", tab.dataset.domain === domain);
    });
    this.updateDomainSlider(domain);

    if (config.WORK_RECORD_DOMAINS.includes(previousDomain)) {
      this.#previousWorkDomains.add(previousDomain);
    }
    store.set("domain", domain);
    state.currentGroupId = "all";
    // 面包屑立即切到新域/全部（分组快照稍后到达时由 renderGroupTabs 再校正分组名）
    groups.updateBreadcrumb();
    // 域切换后搜索态已重置为 saved；pagingMode 必须在加载前同步（否则会沿用上个域的
    // authorCount 分页口径）
    worksViewModel.syncPagingState();
  }

  // 新域首屏落笔 + 让出空闲后，静默清掉旧作品型域数组。快速 A→B→A 时当前域守卫
  // 会跳过 A；快速多次切换时批量清理所有非当前旧域。StoreSync 若仍有旧域延迟事件，
  // clearDomainSilent 只清非当前域，不影响当前视图；下一次加载会重新取数。
  #schedulePreviousDomainCleanup() {
    if (this.#previousWorkDomains.size === 0) return;
    const domains = [...this.#previousWorkDomains];
    this.#previousWorkDomains.clear();
    services.whenFirstScreen(state.domain, state.currentGroupId).then(() => {
      const run = () => {
        for (const domain of domains) {
          if (domain !== state.domain) store.clearDomainSilent(domain);
        }
      };
      if (window.requestIdleCallback) window.requestIdleCallback(run, { timeout: 500 });
      else setTimeout(run, 0);
    });
  }

  renderErrorState(msg, detailText) {
    dom.emptyState.classList.add("hidden");
    dom.mainContainer.classList.add("hidden");
    dom.errorState.querySelector("p").textContent = msg;
    const hint = dom.errorState.querySelector(".error-hint");
    hint.textContent = detailText || "请检查网络后重试";
    dom.errorState.classList.remove("hidden");
  }

  // 回顾域批次替换后的同域强制重载（switchDomain 同值会早退，不能复用）
  async reloadCurrentDomain() {
    const domain = state.domain;
    const groupId = state.currentGroupId;
    this.clearActiveGrid();
    // 整域重载 = 结果集重定义：选区与 Shift 锚点作废（批量模式保留）
    batch.resetSelection();
    this.markGridPending(domain, groupId);
    dom.mainGrid.scrollTop = 0;
    noteProgrammaticScroll();
    await this.loadDomainDataSafe();
    store.refreshGroups();
  }

  // 加载域数据的统一错误包装：捕获异常进入全局错误态（main.js 三处加载点共用）。
  // paging 缺省按当前搜索态计算；retry 防止 VIEW_EXPIRED / 降级路径无限重载。
  async loadDomainDataSafe({ paging = null, retry = false } = {}) {
    worksViewModel.syncPagingState();
    const mode = paging || state.pagingMode;
    try {
      await services.loadDomainData(mode);
      // 全部分页落定后的最终 K/N：页面级 store 事件可能在最后一页渲染前触发，
      // 详情打开期间再收口一次，避免 N 已到全量而 K 仍停在旧位次
      detail.syncNavCounter();
      // 回顾域作者批次需要作者卡布局；其他域清掉该属性，避免 CSS 残留
      document.body.dataset.reviewKind =
        state.domain === config.REVIEW_DOMAIN ? state.reviewKind || "" : "";
      // 成功取到新域数据后再清旧域，失败/重试期间旧数组暂留（功能优先）
      this.#schedulePreviousDomainCleanup();
    } catch (err) {
      const code = err?.code || err?.message;
      if (!retry && code === "VIEW_EXPIRED") {
        // 视图被写入/淘汰/SW 重启作废：清场后按同一分页模式整轮重来一次
        this.clearActiveGrid();
        batch.resetSelection();
        state.gridSlots = null;
        state.gridPending = false;
        state.authorViewOrder = null;
        return this.loadDomainDataSafe({ paging: mode, retry: true });
      }
      if (!retry && code === "AUTHOR_VIEW_INCOMPLETE") {
        // 历史数据未进索引：降级 saved 分页 + 本地 rank（搜索栏仍显示“作品数”），
        // 完成态整渲一次，等价于旧行为
        this.clearActiveGrid();
        batch.resetSelection();
        state.gridSlots = null;
        state.gridPending = false;
        state.authorViewOrder = null;
        return this.loadDomainDataSafe({ paging: worksViewModel.fetchSavedPaging(), retry: true });
      }
      console.error("[DY] load domain data failed:", err);
      this.renderErrorState("数据加载失败", err.message);
    }
  }

  // 外观/性能（卡片尺寸与间隙 + 滚动预载）变更后的统一生效入口：写 config/CSS 变量
  //（appearance.apply）→ 侧栏按新的独立卡宽/间隙重吸附档位（列数随固定卡宽变化、档位宽
  // 随间隙变化）→ 活动网格按新的主网格卡宽/间隙强制重落布局 → 按新观察圈距重建主网格与
  // 侧栏的 fill/unload IntersectionObserver。设置面板关闭保存确认有变化时调用
  //（appShell ↔ settings 的环由 live binding 在调用时消解）
  applyAppearance() {
    appearance.apply();
    sidebar.refreshCardSize();
    sidebar.refreshScrollBands();
  }

  // 视口高度变化后重算“屏 → px”：观察圈屏数是用户输入，但 IO 只吃 px。
  // 仅在换算结果实际变化时重建主网格/侧栏观察器，避免窗口拖拽期反复 disconnect。
  refreshScrollBands() {
    if (!appearance.syncScrollBandPx()) return;
    sidebar.refreshScrollBands();
  }

  // 探针队列的 budget / prefetchCap / maxQueue 在构造时捕获，设置保存或页面初始化
  // 读到持久化值后统一经这里热更新（不重建队列，保留在途任务与代际状态）。
  applyProbeLimits() {
    for (const grid of ALL_GRIDS) grid.refreshProbeLimits();
    sidebar.refreshProbeLimits();
  }

  // 性能设置变更后的生效入口：runtimeConfig.save 已把新值回写 config。
  // - 活动 DOM 上限变化：让活动网格按新硬上限收口；
  // - 探针配额已捕获在队列构造参数里，逐网格 setLimits 热更新；
  // - 其余参数下一次读取自然生效（侧栏内边距固定；主网格卡片间距是 config.CARD_GAP，
  //   侧栏卡片间距是 config.SIDEBAR_CARD_GAP，分别由 appearance.apply 写 --dy-card-gap、
  //   Sidebar #applyCardMetrics 写 --sb-card-gap，不在这里重落）
  applyGridPerformance(prevValues = {}) {
    const activeGrid = gridRegistry.forDomain();
    if (activeGrid && prevValues.gridMountMax !== config.GRID_MOUNT_MAX) {
      activeGrid.refreshMountLimits(prevValues.gridMountMax);
    }
    this.applyProbeLimits();
  }

  // 弹窗关闭请求统一入口：X 按钮与 Esc 共用（见 docs/07-options-ui.md），作用于顶层弹窗。
  // 短操作锁 preventDialogClose 期间不响应；长任务进度已迁到非模态任务坞，
  // 关闭弹窗不再广播全局取消信号（无 taskId 会误杀在途注册任务）
  async requestDialogClose() {
    if (state.preventDialogClose) return;
    const depthBefore = dialog.depth;
    if (state.activeDialog) state.activeDialog();
    // onClose 已自行关层（回退到父层）时不继续关闭，避免一次请求连关两层
    if (dialog.depth !== depthBefore) return;
    // 设置面板在关闭前保存运行参数；校验失败则保持打开 —— 仅基层弹窗关闭时触发
    if (dialog.isBase && !(await settings.saveBeforeClose())) return;
    dialog.closeDialog();
  }

  #bindEvents() {
    document.querySelectorAll(".ds-btn").forEach((tab) => {
      tab.addEventListener("click", () => this.switchDomain(tab.dataset.domain));
    });
    // resize 的全局布线在 main.js 组合根（rAF 节流单入口，同时重算域滑块与分组 tab）：
    // 本类只提供 updateDomainSlider，不再自挂第二个 window 监听
    // 重试当前域加载（统一走 loadDomainDataSafe，不再硬编码 works 域）
    dom.btnRetry.addEventListener("click", async () => {
      dom.errorState.classList.add("hidden");
      await this.loadDomainDataSafe();
    });
  }
}

export const appShell = new AppShell();
