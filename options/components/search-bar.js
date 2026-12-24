// ---------- SearchBar ----------
import { dom, state, services, utils } from '../core.js';
import { noteProgrammaticScroll } from '../grids/virtual-grid.js';
import { gridRegistry } from '../grids/grid-registry.js';
import { worksViewModel } from '../data/works-view-model.js';
import { batch } from '../data/batch.js';
import { SelectMenu } from './select-menu.js';

// ---------- 检索：搜索/排序（UI） ----------
// 数据层的过滤/排序/分页视图已迁至 data/works-view-model.js（WorksViewModel）；本类只负责
// 搜索控件、筛选态重置与网格重渲编排。state.works/followings 仍保持全量，网格与 Detail
// 统一从 WorksViewModel 取列表，VirtualGrid 按 id 解析点击，不受过滤影响。

class SearchBar {
  // 搜索态与数据层共享同一对象（WorksViewModel.filters）：筛选/排序控件直接读写，
  // 视图函数只读计算；字段变化由 WorksViewModel 的缓存签名负责失效
  #searchState = worksViewModel.filters;
  // 最近一次实际渲染的视图数组（恒等快速路径判据）：refreshGridView 是 renderCards/
  // renderAuthorCards 的唯一调用方，字段仅在其渲染分支写入，「DOM 与该数组一致」
  // 判据不会漂移；域/分组切换必经数据重载（dataVersion 自增 → 数组重建），不存在
  // 「DOM 已被清场但数组恒等」的假跳过
  #lastRenderedView = null;
  // 三个下拉的统一控制器（键盘/ARIA/开合/选中；DOM 结构由 options.html 提供）
  #selects = null;

  constructor() {
    this.#selects = this.#buildSelects();
    this.#bindEvents();
    worksViewModel.syncPagingState();
  }

  // 作品型三域（works/favorites/collections）共用作品视图，作者型两域走作者视图
  #isWorkRecordDomain() {
    return utils.isWorkRecordDomain();
  }

  // ---------- UI 同步 ----------
  // 域切换后搜索栏的域相关联动：筛选组显隐（作品型 vs 关注域各有排序维度）/占位符/下拉选中
  syncForDomain() {
    const isWorkRecord = this.#isWorkRecordDomain();
    dom.sbWorkFilters.classList.toggle("hidden", !isWorkRecord);
    dom.sbFollowFilters.classList.toggle("hidden", isWorkRecord);
    this.syncFilterUI();
    worksViewModel.syncCount();
  }

  // 域/分组清场时释放上一版渲染视图数组：网格已 wipe，旧视图不应继续被 SearchBar 持有；
  // 同时避免新视图恰与旧数组同引用时 refreshGridView 走“无变化”早退而漏渲。
  resetRenderedView() {
    this.#lastRenderedView = null;
  }

  // 筛选变化后的统一入口：重渲当前域网格 + 刷新结果数。
  // 视图全程只计算一次，同一结果贯穿渲染与计数（历史实现经 renderCards/syncCount 各算
  // 一遍，大库下重复付出整段过滤+排序成本）；结果数组与上次实际渲染恒等时跳过重渲
  // （切了不改变结果集的筛选、重复点击同段），只刷新计数。
  // resetScroll：用户重定义结果集（排序/关键词/类型/逆序/清除）时传 true——
  // 重渲后显式回顶。尾部占位（#syncTailReserve）使「wipe clamp 天然回顶」失效（重渲任务内
  // 总高即恢复终值、旧偏移合法存留），不显式归零会表现为「跟随锚点」停在深处
  refreshGridView(resetScroll = false) {
    // 锚点属旧视图：用户重定义结果集（排序/关键词/类型/逆序/清除）且视图确已变化时，
    // 选区与 Shift 锚点一并作废（批量模式保留）——重排后旧选区会散落到视口/挂载窗口外
    // 不可见却仍参与批量移动/删除；锚点同理且位置不可见，保留会让重排后的首次 Shift
    // 点击跨到任意位置、圈出大段区间（见 docs/07-options-ui.md「批量」）。
    // 跨域安全由 switchDomain 清选区+退出批量兜底
    const isWorkRecord = this.#isWorkRecordDomain();
    const view = isWorkRecord ? worksViewModel.getWorksView() : worksViewModel.getAuthorRecordsView();
    if (resetScroll && view !== this.#lastRenderedView) batch.resetSelection();
    if (view !== this.#lastRenderedView) {
      const grid = gridRegistry.forDomain();
      if (isWorkRecord) grid.renderCards(view);
      else grid.renderAuthorCards(view);
      this.#lastRenderedView = view;
      if (resetScroll) {
        dom.mainGrid.scrollTop = 0;
        noteProgrammaticScroll();
      }
    }
    worksViewModel.syncCount(view.length);
  }

  syncFilterUI() {
    // 下拉（类型/作品排序/作者域排序同构）：选中项常规字重 + 尾随勾选图标
    //（与 aria-selected 同步）；三个触发器都是纯图标，值文案写进 aria-label
    this.#selects.type.sync(this.#searchState.workType, "全部");
    // 类型触发器图标随选中类型换（全部=漏斗 / 视频=漏斗+播放卡 / 图集=漏斗+叠页）：
    // 三张 svg 常驻，显隐由 #sbType[data-work-type] 纯 CSS 驱动（见 options.css「顶栏图标下拉」）
    dom.sbType.dataset.workType = this.#searchState.workType;
    // 排序下拉：排序键与方向合并为单值（key-desc / key-asc），两域各自一套 token
    const dir = this.#searchState.reverse ? "asc" : "desc";
    this.#selects.sort.sync(`${this.#searchState.sort}-${dir}`, "保存时间(降)");
    this.#selects.followSort.sync(`${this.#searchState.followingsSort}-${dir}`, "保存时间(降)");
  }

  #closeAllSelectMenus() {
    for (const select of Object.values(this.#selects)) select.close();
  }

  // ---------- 重置 ----------
  // 搜索态全量重置（域切换用：重置筛选 + 收起下拉菜单）；搜索框常驻，不存在收起态。
  // refresh=false 时重置不做重渲——网格随域切换即清场重载
  resetSearchState(refresh = true) {
    this.clearSearchFilters(refresh);
    this.#closeAllSelectMenus();
  }

  // 显式搜索：输入不即时响应，回车（IME 组合中让位）或点击 🔍 才实施。
  applySearchInput() {
    this.#searchState.keyword = dom.searchInput.value;
    // 实施搜索后输入框失焦：光标不再滞留文本区，键盘焦点交还给页面（避免后续按键被输入框吞掉）
    dom.searchInput.blur();
    this.refreshGridView(true);
  }

  // ✕ 按钮：仅清除搜索输入文本（去掉关键词过滤），其余筛选（排序/类型）就地保留
  clearSearchInput() {
    dom.searchInput.value = "";
    if (!this.#searchState.keyword) return; // 无可去条件，无需重渲
    this.#searchState.keyword = "";
    this.refreshGridView(true);
  }

  clearSearchFilters(refresh = true) {
    // 无变化退出早退：状态已是默认（筛选从未激活、或改过又已回到默认）时网格无需任何
    // 处理——数据侧每次变化（分页/自动捕获/头插）都已有各自的增量同步通道，DOM 即默认
    // 视图的最新内容；此时若仍刷新，只会因视图缓存随 dataVersion 重建、数组身份失配而
    // 白闪一次（wipe + cap 1500 重挂，视口封面清空再回填）。判据须在重置状态前捕获
    const wasActive = worksViewModel.isFilterActive();
    const wasAuthorCount = this.#searchState.sort === "authorCount";
    worksViewModel.resetFilters();
    dom.searchInput.value = "";
    this.syncFilterUI();
    worksViewModel.syncPagingState();
    if (wasAuthorCount) state.authorViewOrder = null;
    if (wasActive && refresh) {
      // 离开 authorCount 且加载未完成：旧载页序与新 pagingMode 混合，整域重载；
      // 其余场景 state[domain] 已是 savedAt 序，本地重排即可
      if (wasAuthorCount && services.isGridLoading()) worksViewModel.reloadForPageOrder();
      else this.refreshGridView(true);
    }
  }

  // ---------- 下拉控制器 ----------
  // 三个下拉的差异只在「选中后写哪个状态」，开合/键盘/ARIA 统一由 SelectMenu 承担
  #buildSelects() {
    return {
      type: new SelectMenu(
        dom.sbType,
        (opt) => {
          this.#searchState.workType = opt.dataset.type;
          this.syncFilterUI();
          this.refreshGridView(true);
        },
        { optionAttr: "data-type", announceValue: true },
      ),
      sort: new SelectMenu(
        dom.sbSort,
        (opt) => {
          const raw = opt.dataset.sort;
          const sep = raw.lastIndexOf("-");
          const prevSort = this.#searchState.sort;
          this.#searchState.sort = raw.slice(0, sep);
          this.#searchState.reverse = raw.slice(sep + 1) === "asc";
          this.syncFilterUI();
          worksViewModel.syncPagingState();
          // 进入/离开 authorCount 或加载中途切排序：旧页序与新视图口径不一致，整域重载；
          // 其余本地可重排（authorCount → saved 时 state[domain] 已是 savedAt 序）
          if (
            this.#searchState.sort === "authorCount" ||
            prevSort === "authorCount" ||
            services.isGridLoading()
          ) {
            worksViewModel.reloadForPageOrder();
          } else {
            this.refreshGridView(true);
          }
        },
        { optionAttr: "data-sort", announceValue: true },
      ),
      followSort: new SelectMenu(
        dom.sbFollowSort,
        (opt) => {
          const raw = opt.dataset.fsort;
          const sep = raw.lastIndexOf("-");
          this.#searchState.followingsSort = raw.slice(0, sep);
          this.#searchState.reverse = raw.slice(sep + 1) === "asc";
          this.syncFilterUI();
          this.refreshGridView(true);
        },
        { optionAttr: "data-fsort", announceValue: true },
      ),
    };
  }

  // ---------- 事件绑定 ----------
  #bindEvents() {
    // 显式搜索：回车（IME 组合中让位）或点击 🔍 按钮
    dom.searchInput.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.isComposing) return;
      this.applySearchInput();
    });
    dom.btnSearchGo.addEventListener("click", () => this.applySearchInput());
    dom.btnClearInBar.addEventListener("click", () => this.clearSearchInput());
  }
}

export const search = new SearchBar();
