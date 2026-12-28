// ---------- Sidebar ----------
import { config, dom, state, store, utils, services } from '../core.js';
import { createProbeQueue } from '../grids/probe-queue.js';
import { gridRegistry } from '../grids/grid-registry.js';
import { worksViewModel } from '../data/works-view-model.js';
import { mediaHealth } from './media-health.js';
import { detailOpener } from './detail-opener.js';
import { SidebarWidth } from './sidebar-width.js';
import { SidebarAuthorHead } from './sidebar-author-head.js';
import { dialog } from './dialog.js';
import { authorImport } from '../sync/author-import.js';
import { workReactionSync } from './work-reaction-sync.js';
import { normalizeAuthorCalibrateStatus, isInaccessibleAuthorCalibrateStatus } from '../../shared/author-status.js';

// ---------- Sidebar ----------
class Sidebar {
  #scrollRafPending = false;
  #width = new SidebarWidth({
    stopAllMedia: () => this.stopAllMedia(),
    syncGridWidth: () => this.#syncGridWidth(),
    toggleSidebar: () => this.toggleSidebar(),
    applyCardMetrics: (cardW, cols) => this.#applyCardMetrics(cardW, cols),
  });
  #authorHead = new SidebarAuthorHead({
    loadToken: () => this.#loadToken,
    syncDomainActions: (followed, isCandidate) => this.#syncAuthorDomainActions(followed, isCandidate),
    membershipRevision: () => this.#membershipRevision,
    listState: () => ({ listEnded: this.#listEnded, headerLoaded: this.#headerLoaded }),
    activeGrid: () => this.#activeGrid(),
  });

  // 侧栏条目的屏内判定集（IntersectionObserver，root=侧栏滚动容器）：滚动的热路径上
  // 不读 rect（逐条 rect 与封面提交交替会反复强制同步布局）；进入视口时唤醒休眠的封面队列
  #onScreen = this.#createOnScreen();
  // 换作者/清空列表时整体重建（disconnect 会释放全部已观察目标；旧 WeakSet 随闭包回收，
  // 否则 IO 强引用滞留上一作者的已摘除封面节点）
  #resetOnScreen() {
    this.#onScreen.disconnect();
    this.#onScreen = this.#createOnScreen();
  }
  #createOnScreen() {
    return utils.createOnScreenSet(dom.sidebarBody, () => {
      this.#probeQueue?.wake();
    });
  }
  // 封面分帧探针化（probe-queue 共用壳）：失败 URL 不落可见节点（与关注头像同一不变量），
  // 封面区未加载时保持透明、失败也不渲染占位；失败先按代际重试一次（优先 images[0] 次选、
  // 无次选则原 URL），仍失败仅留卡片底色；每次代际只计一次全局失败，避免重试放大熔断窗口
  #probeQueue = createProbeQueue({
    budget: config.SIDEBAR_IMG_PER_FRAME,
    // 侧栏滚动容器内的条目即可见目标；侧栏收起时交集为空，整列自然降为预取限流
    isVisible: (t) => this.#onScreen.has(t.cover),
    prefetchCap: config.PROBE_PREFETCH_INFLIGHT,
    maxQueue: config.PROBE_MAX_QUEUE,
    dequeueCheck: (t) => t.cover.isConnected && t.cover.dataset.gen === t.gen,
    alive: (t) => t.cover.isConnected && t.cover.dataset.gen === t.gen,
    commit: (t) => this.#commitCover(t.cover, t.url),
    fail: (t) => this.#onCoverProbeFail(t),
  });
  #sideFillObs = null;
  #sideUnloadObs = null;
  // 两个侧栏观察圈创建时的 rootMargin（外观改值后 refreshScrollBands 据此判断是否重建）
  #sideFillMargin = "";
  #sideUnloadMargin = "";
  #workMeta = new WeakMap();
  // 悬停预览：当前预览条目、起播延迟定时器、最近指针坐标（滚动重判保鲜）、重判 rAF
  #previewItem = null;
  #previewTimer = 0;
  #pointer = { x: 0, y: 0 };
  #hoverRecheckRaf = 0;
  // 入库/移除进行中的作品 id 集：防双击重入 + 滚动重建后按钮禁用态回填
  #pendingSaves = new Set();
  // 作者头双域动作（加入/移除关注、候选）进行中：防双击重入（两域共用单锁）
  #pendingAuthorAction = false;
  // 当前侧栏作者的已知成员资格（关注/候选）：侧栏是跨域常驻工作区，面板打开后作者域
  // 记录可能被删（本入口「移除候选域」或主网格批量删除），删完后 state.domain 不再代表
  // 成员资格、作者域本地主键集也可能未加载——chip/按钮只认这份缓存，档案回包与动作结果
  // 负责校正（见 #resolveAuthorMembership）
  #authorMembership = { uid: "", followed: false, candidate: false };
  // 成员资格动作代际：加入/移除/主网格删除推进后，早于动作发起的 GET_AUTHOR_BY_UID 回包
  // 不得再回写成员资格（否则移除后按钮会回弹成「移除候选域」）
  #membershipRevision = 0;
  // 作者头「导入作品域」发起短锁：只保护「解析 secUid → 登记入坞」窗口，任务入坞即释放；
  // 已在途的入库任务不再阻塞入口，同类型任务按任务坞队列排队（与工具弹窗入口语义一致）
  #importStarting = false;
  // 点赞/收藏进行中的 `${domain}:${awemeId}` 集：防双击重入 + 指示按钮禁用态回填
  #pendingReactions = new Set();
  // 侧栏分页代际：切换作者时自增，作废上一作者在途回包（不得写入已清空的列表）
  #loadToken = 0;
  // 作者头数据：当前作者摘要由 SidebarAuthorHead 持有；已加载作品数留在宿主供分页/对账
  #headerLoaded = 0;
  // 侧栏头部裁剪：loadedWorks 保留全部已加载作品（只存记录引用，不存 DOM），
  // headDropped 为已从 DOM 头部摘除的条数；上滚到阈值时按页重建
  #loadedWorks = [];
  #headDropped = 0;
  // 当前选中作品 id（字符串，空串 = 无）：蓝框选中态由它驱动，头部裁剪重建后按它恢复；
  // 换作者/重置列表清空，关闭详情保留作浏览位置标记
  #activeWorkId = "";
  // 当前侧栏列数（SidebarWidth → #applyCardMetrics 注入）。头部裁剪/重建必须按整行
  // 批量增减：删除/插入非整行数量的条目会让后续条目整体平移列位，整张网格重排、
  // 可见卡片横向「打转」（20 条重建在 3 列下就会错 2 列）
  #cardCols = 0;
  #pruneRaf = 0;
  #lastRebuildAt = 0;
  // 上滚重建保护线：重建后视口停在恢复页底部，若此时照常裁剪，会把刚补回的整页
  // 又摘掉、下一帧再重建同一页——同一页卡片反复「打转」、永远滚不上去。
  // 保护线 = 重建后 scrollTop + 一页高度；低于它（用户正在向上浏览刚补回的页）不裁剪，
  // 下滚越过保护线才恢复裁剪（留出一页缓冲，避免在页边界上反复摘/补）
  #pruneHoldPx = 0;
  #rebuildingHead = false;
  // 侧栏变宽后列数增加、内容可能不再溢出：没有滚动条就永远触发不了 scroll 触底加载，
  // 因此尺寸变化后主动补一次「未撑满则续页」检查。ResizeObserver 只观察滚动容器尺寸，
  // 不参与滚动热路径。
  #fillCheckRaf = 0;
  #fillObserver = null;

  // 分页是否已自然到终点（失败/异常置 null 不算）：到终点时实际加载条数即作品总数下界，
  // 供 #syncAuthorHeadMeta 对账 profile/other 滞后快照
  #listEnded = false;
  // 侧栏跨各域共用（关注/候选由作者卡打开，作品/点赞/收藏点击作者名打开）：
  // 展开/拖宽/锚点一律作用于当前域的活动网格
  #activeGrid() {
    return gridRegistry.forDomain();
  }
  // 作者主页 URL → secUid：历史/导入记录的 authorHomeUrl 不保证是合法 URL，
  // secUidFromUrl 内部 new URL 会抛异常；详情渲染路径与点击路径共用此安全版
  #secUidOf(url) {
    try {
      return utils.secUidFromUrl(url);
    } catch (_e) {
      return "";
    }
  }
  // 侧栏宽度落笔后主网格重落布局（侧栏宽度改变会平移主网格容器宽）；侧栏卡宽不随
  // 主网格布局变化，无需回读/同步
  #syncGridWidth() {
    const grid = this.#activeGrid();
    grid.syncContainerWidth();
    this.#scheduleFillCheck();
  }

  // 点击分割条：收起（落盘 0，与拖拽收起语义一致）；展开恢复上次保存的宽度。
  // 开关都会改变主网格列数（卡片跨列阈值时跳位），锚点补偿由网格 RO 回调负责，
  // 开关前后把视口内最上方卡拉回原 Y，避免用户丢失视觉参考
  toggleSidebar() {
    if (dom.sidebar.classList.contains("sidebar-zero")) {
      // 侧栏内容恒绑定作者上下文：无作者时展开只会得到一个空面板，改为提示入口
      // （详情打开不参与作者选择，展开沿用当前作者上下文）
      if (!state.currentAuthorSecUid) {
        dialog.showToast(
          utils.isAuthorRecordDomain()
            ? "先点击一张作者卡，再展开作品栏"
            : "先点击作品的作者名，再展开作品栏",
        );
        return;
      }
      const stop = this.#width.expandStop();
      if (!stop) return; // 窗口放不下任何可用档位（须给主网格留两列）
      this.#width.setWidth(stop.width, stop);
      this.#width.saveWidth(stop.width);
    } else {
      this.#width.setWidth(0);
      this.#width.saveWidth(0);
    }
    this.#syncGridWidth();
  }

  // 侧栏作品卡宽/列数落笔：卡宽取「外观 → 侧边栏卡片 → 卡片尺寸」固定值
  //（config.SIDEBAR_CARD_SIZE），与主网格卡宽解耦；列轨用显式 repeat(N, 卡宽) 固定——
  // auto-fill 在出现余量时会多留空白/掉列，显式列数保证档位宽与卡宽严格对应（取整余量
  // 由居中吸收）。间距独立于主网格且内外同值：SIDEBAR_CARD_GAP（外观「侧边栏卡片 → 间距与
  // 边距」可改）写 --sb-card-gap，网格的 gap 与 padding 同读它，档位宽公式同源
  #applyCardMetrics(cardW, cols) {
    if (!(cardW > 0) || !(cols > 0)) return;
    this.#cardCols = cols;
    const gridStyle = dom.sidebarWorksGrid.style;
    gridStyle.setProperty("--sb-card-size", cardW + "px");
    gridStyle.setProperty("--sb-card-gap", config.SIDEBAR_CARD_GAP + "px");
    // 内边距不单独落笔：CSS 的 padding 直接读 --sb-card-gap，与卡片间距同值（2026-12-08）
    gridStyle.gridTemplateColumns = `repeat(${cols}, ${cardW}px)`;
  }

  // 外观设置变更后：按新的侧栏卡宽/间隙重解档位（列数随固定卡宽变化、档位宽随间隙变化），
  // 再让活动网格按新的主网格卡宽/间隙强制重落布局。侧栏收起时也走一次 clamp：若此前因
  // 卡宽放不下被动收起，缩小侧栏卡宽后可在本次保存后自动恢复
  refreshCardSize() {
    if (!dom.sidebar.classList.contains("sidebar-zero")) {
      const stop = this.#width.resolveStop(this.#width.currentWidth());
      if (stop) this.#width.setWidth(stop.width, stop);
      else this.#width.setWidth(0);
    } else {
      this.#width.clampOpenWidth();
    }
    const grid = this.#activeGrid();
    grid.refreshLayout();
    this.#scheduleFillCheck();
  }

  // 「性能 → 滚动缓冲」变更后重建观察圈：主网格与侧栏各自持有 IO，rootMargin 只在
  // 构造时生效。主网格交 VirtualGrid.refreshScrollBands（内部按 margin 变化判定，
  // 未变即早退）；侧栏已完整条目交卸载圈、其余交填充圈（live 标记由
  // #promoteItem/#demoteItem 维护），避免把已出圈但仍有封面的条目全部打回空白重探。
  refreshScrollBands() {
    const grid = this.#activeGrid();
    if (grid) grid.refreshScrollBands();
    if (!this.#sideFillObs && !this.#sideUnloadObs) return;
    if (
      this.#sideFillMargin === config.OBSERVER_ROOT_MARGIN &&
      this.#sideUnloadMargin === config.UNLOAD_ROOT_MARGIN
    ) {
      return;
    }
    this.#sideFillObs?.disconnect();
    this.#sideUnloadObs?.disconnect();
    this.#sideFillObs = null;
    this.#sideUnloadObs = null;
    this.#ensureSideObservers();
    if (!this.#sideFillObs || !this.#sideUnloadObs) return;
    for (const item of dom.sidebarWorksGrid.children) {
      if (!item.classList.contains("sidebar-work-item")) continue;
      if (item.dataset.sidebarLive === "1") this.#sideUnloadObs.observe(item);
      else this.#sideFillObs.observe(item);
    }
  }

  initSidebar() {
    // 保存宽度（含历史值）吸附到最近可用档恢复；窗口放不下任何档位时归 0 收起。
    // 侧栏内容恒绑定作者上下文：作品型三域启动不恢复宽度（此时无作者，展开只会是空面板）。
    // 注意这只是「冷启动」口径——坞化后域切换不再收起/清空面板，会话内切域保留宽度与
    // 作者上下文（见 AppShell.switchDomain）
    const savedWidth = utils.isAuthorRecordDomain() ? this.#width.loadWidth() : 0;
    const stop = savedWidth > 0 ? this.#width.resolveStop(savedWidth) : null;
    this.#width.setWidth(stop ? stop.width : 0, stop);
    // 启动即展开时容器宽可能尚未就绪（setWidth 内卡宽注入被跳过）：布局稳定后补一次
    // 主网格落笔 + 侧栏列数注入，保证侧栏首屏卡宽按外观设置落位
    if (stop) this.#syncGridWidth();
    this.#width.initResize();
    // 主网格每次重落布局后兜底重解侧栏档位：容器基准宽可能来自详情开合/顶栏折行等
    // 非 window resize 路径；侧栏卡宽与主网格解耦，不再回读/同步主网格卡宽
    store.on("grid-layout-changed", () => {
      if (dom.sidebar.classList.contains("sidebar-zero")) return;
      this.#width.clampOpenWidth();
    });
    // 作者域记录删除（侧栏「移除候选域」或主网格批量删除）后回正作者头：侧栏是跨域
    // 常驻工作区，当前作者被删不能等下次打开才更新 chip / 双域按钮
    store.on("author-records-removed", (event) => this.#onAuthorRecordsRemoved(event));
    // 主键集整体刷新/清空（loadAuthorUidSets、作者域导入/重置、后台 STORE_CHANGED 节流刷新）：
    // 侧栏跨域常驻，作者不变时也要同步成员 chip 与候选按钮态
    store.on("author-uid-sets-changed", () => this.#onAuthorUidSetsChanged());
    if (typeof ResizeObserver === "function") {
      this.#fillObserver = new ResizeObserver(() => this.#scheduleFillCheck());
      this.#fillObserver.observe(dom.sidebarBody);
    }
    dom.sidebarAuthorClose.addEventListener("click", () => {
      if (!dom.sidebar.classList.contains("sidebar-zero")) this.toggleSidebar();
    });
    dom.sidebarAuthorImportWorks.addEventListener("click", () => this.#importAuthorWorks());
    dom.sidebarAuthorToggleCandidate.addEventListener("click", () => this.#toggleCandidateAction());
    dom.sidebarBody.addEventListener("scroll", () => {
      if (this.#scrollRafPending) return;
      this.#scrollRafPending = true;
      requestAnimationFrame(() => {
        this.#scrollRafPending = false;
        const threshold = Math.max(1, Number(config.SIDEBAR_REBUILD_THRESHOLD) || 120);
        if (dom.sidebarBody.scrollTop < threshold) void this.#maybeRebuildHead();
        if (
          dom.sidebarBody.scrollTop + dom.sidebarBody.clientHeight >=
          dom.sidebarBody.scrollHeight - config.SIDEBAR_SCROLL_THRESHOLD
        ) {
          this.#loadMoreWorks();
        }
        this.#maybePruneHead();
      });
    }, { passive: true });
    // 存入/点赞/收藏按钮：容器级委托（一次绑定跨整个会话；卡片节点增删不重绑）。
    // 信息条在 .sidebar-work-link 之外，命中即吞事件，绝不触发外链跳转
    dom.sidebarWorksGrid.addEventListener("click", (e) => {
      const saveBtn = e.target.closest(".sidebar-work-save");
      if (saveBtn) {
        e.stopPropagation();
        e.preventDefault();
        this.#toggleSaveWork(saveBtn);
        return;
      }
      const reactionBtn = e.target.closest(".sidebar-presence");
      if (reactionBtn) {
        e.stopPropagation();
        e.preventDefault();
        this.#setReaction(reactionBtn);
        return;
      }
      // 封面点击：预览立即停（详情/新标签页打开时指针不一定移出，不能依赖 pointerout）。
      // Ctrl/Cmd+点击 = 外链新标签打开作品页（<a target="_blank"> 默认行为，不拦截）；
      // 普通点击 = 进详情模式播放（不再跳转作品链接）
      const workLink = e.target.closest(".sidebar-work-link");
      if (workLink) {
        const item = workLink.closest(".sidebar-work-item");
        this.#stopPreview(item);
        if (e.ctrlKey || e.metaKey) return;
        e.preventDefault();
        this.#openWorkDetail(item);
      }
    });

    // 详情层右缘三钮动作成功后回流：同一作品的已挂载卡原地翻转对应按钮（详情与侧栏
    // 瓜分同屏时两处状态必须一致）。只改本地按钮态，不再发请求——动作方已完成远端
    // 设置与落库/删库，见 work-reaction-sync.js
    workReactionSync.subscribe((awemeId, domain, active) => {
      this.#applyExternalReaction(awemeId, domain, active);
    });

    // 悬停预览委托：pointerenter/leave 不冒泡，用冒泡的 pointerover/out + relatedTarget
    // 判「跨界只触发一次」；pointermove 保鲜指针坐标、sidebarBody 滚动后按最新坐标重判，
    // 补「滚动把条目从指针下移走、浏览器不补发 pointerout」的停播收口（同作品卡悬停预览）
    dom.sidebarWorksGrid.addEventListener("pointerover", (e) => {
      this.#pointer.x = e.clientX;
      this.#pointer.y = e.clientY;
      const link = e.target.closest?.(".sidebar-work-link");
      if (!link) return;
      if (e.relatedTarget && link.contains(e.relatedTarget)) return;
      const item = link.closest(".sidebar-work-item");
      if (!item || item === this.#previewItem) return;
      // 先停上一张再判守卫：弹窗/详情命中时也必须停掉旧预览，否则旧预览成音频残留
      if (this.#previewItem) this.#stopPreview(this.#previewItem);
      if (!dom.dialogOverlay.classList.contains("hidden")) return;
      // 详情层打开（瓜分态侧栏可交互）且详情媒体在播：预览不起播，避免两路同时出声。
      // 详情已暂停（视频暂停/图集轮播关闭）时允许预览——互斥按播放态判定，不再「详情
      // 打开即全禁」；详情恢复播放会经 Detail 侧反向 stopAllMedia 停掉预览（2026-12-01）
      if (this.#detailMediaPlaying()) return;
      // 熔断只抑制重试，不再阻断首播（同作品卡）：正常条目仍可起播并 markMediaOk 复位
      const meta = this.#workMeta.get(item);
      if (!meta || !meta.videoUrl) return;
      this.#previewItem = item;
      clearTimeout(this.#previewTimer);
      this.#previewTimer = setTimeout(() => this.#startPreview(item), config.HOVER_PREVIEW_DELAY);
    });
    dom.sidebarWorksGrid.addEventListener("pointerout", (e) => {
      this.#pointer.x = e.clientX;
      this.#pointer.y = e.clientY;
      const link = e.target.closest?.(".sidebar-work-link");
      if (!link) return;
      if (e.relatedTarget && link.contains(e.relatedTarget)) return;
      const item = link.closest(".sidebar-work-item");
      if (!item || item !== this.#previewItem) return;
      this.#stopPreview(item);
    });
    dom.sidebarWorksGrid.addEventListener(
      "pointermove",
      (e) => {
        this.#pointer.x = e.clientX;
        this.#pointer.y = e.clientY;
      },
      { passive: true },
    );
    dom.sidebarBody.addEventListener("scroll", () => this.#scheduleHoverRecheck(), { passive: true });
  }

  clampOpenWidth() {
    this.#width.clampOpenWidth();
  }

  clearSidebarActive() {
    for (const active of dom.mainContainer.querySelectorAll(".sidebar-active")) {
      active.classList.remove("sidebar-active");
    }
  }

  // 侧边作品栏选中态（蓝框）：awemeId 为空清空；只翻已挂载条目 class/aria，不读写几何。
  // 与主网格源卡 .sidebar-active 蓝框互斥：点亮侧栏选中卡时先清主网格蓝框，全页至多一处点亮；
  // 反向由 openSidebar → #resetSidebarGrid 清空 #activeWorkId 保证。
  setActiveWork(awemeId) {
    this.#activeWorkId = awemeId == null ? "" : String(awemeId);
    if (this.#activeWorkId) this.clearSidebarActive();
    for (const item of dom.sidebarWorksGrid.children) this.#applyActiveToItem(item);
  }

  #applyActiveToItem(item) {
    if (!item?.dataset) return;
    const on = Boolean(this.#activeWorkId) && item.dataset.awemeId === this.#activeWorkId;
    item.classList.toggle("active", on);
    if (on) item.setAttribute("aria-current", "true");
    else item.removeAttribute("aria-current");
  }

  // 打开作品栏：author = { uid, nickname, profileUrl }（作者域传 Following 记录，作品型三域
  // 传 Work 归一化的作者摘要）；sourceCard 为点击源卡（作品卡传入；作者域可省略，按 uid 查卡）
  openSidebar(author, sourceCard = null) {
    const secUid = this.#secUidOf(author.profileUrl);
    if (!secUid) {
      dialog.showToast("该作者缺少主页标识，无法打开作品栏", "error");
      return;
    }
    this.clearSidebarActive();
    const card = sourceCard?.isConnected
      ? sourceCard
      : dom.mainContainer.querySelector(`[data-uid="${author.uid}"]`);
    if (card) card.classList.add("sidebar-active");

    // 分页代际自增：作废上一作者在途回包（其结果不得写入已清空的列表）
    this.#loadToken++;
    state.currentAuthorSecUid = secUid;
    state.sidebarCursor = null;
    state.sidebarLoading = false;
    this.#headerLoaded = 0;
    this.#listEnded = false;
    // 每次打开（含同作者重开）都重新播种成员资格，并作废此前在途的档案回包成员写入；
    // 打开后的 render/切域不重算，仍走面板缓存（见 #resolveAuthorMembership）
    this.#membershipRevision++;
    this.#authorMembership = { uid: "", followed: false, candidate: false };
    this.#authorHead.apply(author);
    // 作品型三域的摘要没有统计；已打开作者域也可能缺少档案字段——都由后台补一次；
    // 旧作品 uid 可能为空，同时带上已从 profileUrl 解析出的 secUid 供后台兜底定位
    this.#authorHead.hydrate(author.uid, secUid);

    const needsExpand = dom.sidebar.classList.contains("sidebar-zero");
    if (needsExpand) {
      const stop = this.#width.expandStop();
      if (stop) {
        // 锚定被点击卡片：展开使网格减列、该卡下移，补偿后保持在原视口 Y 供用户定位参考
        this.#preserveAnchor(card, () => {
          this.#width.setWidth(stop.width, stop);
          this.#width.saveWidth(stop.width);
        });
      }
    }

    this.#resetSidebarGrid();
    // 入口域快照：统计/校准口径跟随「打开面板时的域」，不随切域漂移（面板坞化后切域不
    // 再收起侧栏、也不再清 currentAuthorSecUid，见 AppShell.switchDomain 注释）
    const domain = state.domain;
    this.loadSidebarWorks(state.currentAuthorSecUid, null, true, (firstPage) => {
      // 统计/校准必须等首屏落定（成功或失败）后再发：两者与首屏共用 background 单车道，
      // 同 tick 齐发会让首页多等一个 profile/other 往返（独立模式最明显；Tab 模式首屏
      // 不过闸门，故只受轻微影响）。晚到只更新头部，不影响列表。
      // 作者域已由侧栏校准回写精准作品数（校准只对作者域记录有效）；其余域（作品型三域）
      // 取 profile 作品数补头。回调内部已做 #loadToken 代际校验，这里再挡一次作者切换
      //（首屏在途期间用户点开了另一位作者，旧作者的回包不得补头）
      if (state.currentAuthorSecUid !== secUid) return;
      if (config.AUTHOR_RECORD_DOMAINS.includes(domain)) {
        this.#calibrateFollowing(author, firstPage.latestCreateTime);
      } else {
        // 首屏 max(create_time) 一并交给作者头：作品数/最近更新一起回写关注/候选两域
        this.#authorHead.hydrateStats(secUid, firstPage.latestCreateTime);
      }
    });
  }

  // 作者头成员资格（关注/候选两域各自独立）：面板内唯一事实源是 #authorMembership 缓存。
  // 每次 openSidebar 先清空缓存 uid（上方已做），此处按「打开入口域 + 当前主键集」播种——
  // 点击哪一域的卡，state.domain 就是那次的入口域；打开后的 render / 切域不再按 state.domain
  // 现算，只由 GET_AUTHOR_BY_UID 回包、主键集整体刷新与加入/移除/删除收口校正
  #resolveAuthorMembership(followed = null, isCandidate = null) {
    const info = this.#authorHead.author;
    const uid = info?.uid != null ? String(info.uid) : "";
    if (this.#authorMembership.uid !== uid) {
      this.#authorMembership = {
        uid,
        followed: state.domain === "followings" || state.followedUids.has(uid),
        candidate: state.domain === "candidates" || state.candidateUids.has(uid),
      };
    }
    if (followed !== null || isCandidate !== null) {
      // 只覆盖传入的域，另一域保留面板已知值（作者域主键集可能未加载，不能整包重算）。
      // 不做主键集并集：集合可能是外部清理前的旧快照，并集会让已删除的域一直显示为成员；
      // 在途旧回包由 #membershipRevision 拦截（见 SidebarAuthorHead.hydrate）
      this.#authorMembership = {
        uid,
        followed: followed !== null ? Boolean(followed) : this.#authorMembership.followed,
        candidate: isCandidate !== null ? Boolean(isCandidate) : this.#authorMembership.candidate,
      };
    }
    return { followed: this.#authorMembership.followed, candidate: this.#authorMembership.candidate };
  }

  // 作者域记录被删除（本入口「移除候选域」或主网格批量删除）后的头部收口：
  // 只摘被删那一域的成员资格，另一域保留面板已知值——删完后 state.domain 不再代表
  // 成员资格，作者域本地主键集也可能未加载，不能按域/集合重算
  #onAuthorRecordsRemoved({ domain, uids } = {}) {
    if (domain !== "followings" && domain !== "candidates") return;
    const removed = new Set((uids || []).map(String));
    const info = this.#authorHead.author;
    if (!info?.uid || !removed.has(String(info.uid))) return;
    const member = this.#resolveAuthorMembership();
    this.#membershipRevision++;
    this.#authorMembership = {
      uid: String(info.uid),
      followed: domain === "followings" ? false : member.followed,
      candidate: domain === "candidates" ? false : member.candidate,
    };
    this.#syncAuthorDomainActions();
  }

  // 主键集整体刷新后的头部收口：按最新主键集重算当前作者两域成员资格（只读集合，不按
  // state.domain 推断），推进成员代际拦截更早发起的 GET_AUTHOR_BY_UID 旧回包
  #onAuthorUidSetsChanged() {
    const info = this.#authorHead.author;
    const uid = info?.uid != null ? String(info.uid) : "";
    if (!uid) return;
    this.#membershipRevision++;
    this.#authorMembership = {
      uid,
      followed: state.followedUids.has(uid),
      candidate: state.candidateUids.has(uid),
    };
    this.#syncAuthorDomainActions();
  }

  // 作者头候选域动作按钮 + 成员域 chip（「关注」「候选」两个独立 chip，命中才显示、均非成员
  // 隐藏；候选按钮按成员资格适配——非成员显示「加入」，成员显示「移除」，关注无动作入口）
  #syncAuthorDomainActions(followed = null, isCandidate = null) {
    const candidateBtn = dom.sidebarAuthorToggleCandidate;
    const followingFlag = dom.sidebarAuthorFollowingFlag;
    const candidateFlag = dom.sidebarAuthorCandidateFlag;
    if (!candidateBtn) return;
    const info = this.#authorHead.author;
    const hasUid = Boolean(info?.uid);
    candidateBtn.classList.toggle("hidden", !hasUid);
    if (!hasUid) {
      followingFlag?.classList.add("hidden");
      candidateFlag?.classList.add("hidden");
      return;
    }
    const member = this.#resolveAuthorMembership(followed, isCandidate);
    this.#applyDomainToggle(candidateBtn, member.candidate, "候选域");
    followingFlag?.classList.toggle("hidden", !member.followed);
    candidateFlag?.classList.toggle("hidden", !member.candidate);
  }

  // 单个域按钮自适应：图标 + aria 按成员资格切换
  #applyDomainToggle(btn, isMember, domainLabel) {
    const useEl = btn.querySelector("use");
    if (useEl) useEl.setAttribute("href", isMember ? "#icon-user-minus" : "#icon-user-plus");
    btn.setAttribute("aria-label", (isMember ? "将该作者从" : "将该作者加入") + domainLabel);
  }

  // header 候选域切换入口：按当前成员资格分流「加入」（快捷收录）或「移除」（确认弹窗）
  #toggleCandidateAction() {
    if (!this.#authorHead.author?.uid || this.#pendingAuthorAction) return;
    if (this.#resolveAuthorMembership().candidate) this.#removeAuthorFromCandidates();
    else this.#addAuthorToCandidates();
  }

  // header 快捷收录：IMPORT_CANDIDATE 单请求（与工具弹窗候选入库同一条链路）。
  // 成功后同步本地候选主键集与网格作者 chip 并刷新按钮态；added=0（已在候选域）同样收口
  async #addAuthorToCandidates() {
    const btn = dom.sidebarAuthorToggleCandidate;
    const secUid = state.currentAuthorSecUid;
    const info = this.#authorHead.author;
    if (!btn || !secUid || !info?.uid || this.#pendingAuthorAction) return;
    const uid = String(info.uid);
    this.#pendingAuthorAction = true;
    btn.disabled = true;
    try {
      const res = await services.bgMsg({ type: "IMPORT_CANDIDATE", secUid });
      if (!res || res.ok !== true) {
        const msg = res?.error || "未知错误";
        if (msg === "NO_SIGNATURE") {
          dialog.showNoSignatureDialog(config.URL_BASE + "/user/" + secUid, "作品", "加入候选域");
          return;
        }
        dialog.showToast(msg.includes("2096") ? "该账号因隐私设置不可见" : "加入候选域失败: " + msg, "error");
        return;
      }
      state.candidateUids.add(uid);
      const nick = res.candidate?.nickname || info.nickname || "未知";
      // 兜底文案与 shared/domains.js DEFAULT_GROUPS 的「未分组」保持一致
      const groupName = res.groupName || "未分组";
      dialog.showToast(
        res.added > 0
          ? `已加入候选域：${nick}（入「${groupName}」）`
          : `作者已在候选域：${nick}（分组「${groupName}」）`,
        "success",
      );
      if (config.WORK_RECORD_DOMAINS.includes(state.domain)) {
        gridRegistry.activeWorkRecordGrid().syncAuthorFlags();
      }
      // 等待期间已切换作者：不改当前头（入口态由新作者的同步流程决定）
      if (state.currentAuthorSecUid === secUid) {
        this.#membershipRevision++;
        this.#syncAuthorDomainActions(null, true);
      }
    } finally {
      this.#pendingAuthorAction = false;
      btn.disabled = false;
    }
  }

  // header「从候选域移除」：候选域无账号扫描源，删本地记录即终态（DELETE_CANDIDATES），
  // 不可撤销故先确认；成功后本地主键集/网格/作者 chip 一并收口（作者域删除不广播）
  #removeAuthorFromCandidates() {
    const info = this.#authorHead.author;
    if (!info?.uid || this.#pendingAuthorAction) return;
    const uid = String(info.uid);
    const name = info.nickname || "未知作者";
    dialog.confirmTask({
      title: "确认移除",
      message: `确定从候选域移除「${name}」？此操作不可撤销。`,
      progressTitle: "正在移除…",
      progressHtml: `<p>正在移除「${name}」…</p>`,
      task: () => this.#deleteCandidateRecord(uid),
      successText: `已从候选域移除「${name}」`,
    });
  }

  async #deleteCandidateRecord(uid) {
    const res = await services.deleteAuthorRecords("candidates", [uid]);
    if (!res || res.ok !== true) throw new Error(res?.error || "移除失败");
    store.dropAuthorUids("candidates", [uid]);
    store.removeAuthorRecordsSilent("candidates", new Set([uid]));
    if (state.domain === "candidates") {
      this.#activeGrid().removeItems(new Set([uid]));
      store.refreshGroups();
      worksViewModel.syncCount();
    }
    if (config.WORK_RECORD_DOMAINS.includes(state.domain)) {
      gridRegistry.activeWorkRecordGrid().syncAuthorFlags();
    }
    // 头部立即收口：只摘候选域成员资格，关注域保留面板已知值（不能按当前域重算）
    this.#onAuthorRecordsRemoved({ domain: "candidates", uids: [uid] });
  }

  // header「导入作品域」：复用工具弹窗同一条任务坞长任务。短锁只覆盖「登记入坞」窗口
  // （startWorksImportFor 的异步 ack），入坞后按钮立即恢复可点——任务坞队列允许同类型
  // 任务继续排队；presence 按各任务自己的 TASK_DONE 收口，且只作用于当前仍显示的作者
  async #importAuthorWorks() {
    const btn = dom.sidebarAuthorImportWorks;
    const secUid = state.currentAuthorSecUid;
    if (!btn || !secUid || this.#importStarting) return;
    this.#importStarting = true;
    btn.disabled = true;
    try {
      await authorImport.startWorksImportFor(secUid, {
        hint: secUid.slice(-12),
        onDone: async () => {
          if (state.currentAuthorSecUid === secUid) await this.#refreshPresence();
        },
      });
    } finally {
      this.#importStarting = false;
      btn.disabled = false;
    }
  }

  // 打开侧边栏即顺带校准该用户的权威作品数与档案字段（profile/other + 作品第一页取最近更新日期）：
  // 成功或失败（私密/注销/作品不可见/请求失败）都会回包 calibrateStatus 等字段并同步到 state、
  // 可见卡片与作者头，让「无法获取状态」立即可见；回包缺状态字段的旧形态仍忽略。
  // latestCreateTime：侧栏首屏已经取过同一 aweme/post 第一页，把 max(create_time) 直接带给校准，
  // 让后台跳过第二次分页请求（同端点同参数的重复取数，2026-11-29）；单位为毫秒（lastUpdateAt 口径）
  async #calibrateFollowing(following, latestCreateTime = 0) {
    const secUid = state.currentAuthorSecUid;
    if (!secUid || !following?.uid) return;
    // 捕获发起时的作者域与网格：await 期间用户可能已切域，回调不得写错域数组/卡片
    const domain = state.domain;
    const grid = this.#activeGrid();
    const res = await services.bgMsg({
      type: domain === "candidates" ? "CALIBRATE_CANDIDATE" : "CALIBRATE_FOLLOWING",
      uid: following.uid,
      secUid,
      latestCreateTime: Number.isFinite(latestCreateTime) && latestCreateTime > 0 ? latestCreateTime : 0,
    });
    const status = normalizeAuthorCalibrateStatus(res?.calibrateStatus);
    if (!res || (!res.ok && !status)) return;
    const statusFields = status
      ? {
          calibrateStatus: status,
          calibrateDetail: res.calibrateDetail || "",
          calibratedAt: Number(res.calibratedAt) || 0,
        }
      : {};
    // 账号级不可见（私密/注销/作品不可见）：作品数与更新时间与后台落库口径一致清零，
    // 让卡片/排序/侧栏头立刻按特殊状态展示（error 临时失败仍保留旧值）
    const inaccessible = isInaccessibleAuthorCalibrateStatus(status);
    // 整对象替换（而非原地改写）：与 StoreSync 同一口径——记录变更一律换新对象，网格按
    // 「同键且同对象」判断已填充卡能否原样搬运，换新对象即让旧内容自然失效。
    // 同时 dataVersion++ 计入数据版本——绕过 store 封装的写入必须自增（视图缓存失效判据）
    const list = state[domain];
    const idx = list.findIndex((f) => String(f.uid) === String(following.uid));
    let entry = null;
    if (idx >= 0) {
      const old = list[idx];
      if (res.ok) {
        const { nickname, avatarLarger } = res;
        entry = {
          ...old,
          // 计数 0 值保护（红线 12）：部分账号 profile/other 的 aweme_count 恒为 0/偶发 0，
          // 不得清掉已校准值与侧栏对账回写值（store 侧 calibrateOne 同口径）；账号级不可见除外
          awemeCount: inaccessible ? 0 : res.awemeCount > 0 ? res.awemeCount : old.awemeCount || 0,
          // 档案字段（昵称/头像）同 profile 权威值：仅在取到非空值时覆盖，空值保留旧值（见 docs/05-independent-mode.md）
          nickname: nickname || old.nickname,
          avatarLarger: avatarLarger || old.avatarLarger,
          lastUpdateAt: inaccessible ? 0 : res.lastUpdateAt > 0 ? res.lastUpdateAt : old.lastUpdateAt || 0,
          ...statusFields,
        };
      } else {
        // 失败：账号级不可见清零作品数/日期，其它失败保留旧值；只落校准状态供卡片与作者头标出异常
        entry = {
          ...old,
          ...statusFields,
          ...(inaccessible ? { awemeCount: 0, lastUpdateAt: 0 } : {}),
        };
      }
      list[idx] = entry;
      state.dataVersion++;
    }
    // 切域后不再回写 DOM：当前容器里的同名卡片属于另一作者域，不能被旧域校准结果重填
    if (entry && state.domain === domain) {
      const card = dom.mainContainer.querySelector(`[data-uid="${following.uid}"]`);
      // 卡片走网格填充原语整体重填：昵称/头像/计数/最近更新一并刷新（头像经探针管线、代际作废
      // 在途旧探针），无需在此逐节点打补丁
      if (card && !card.classList.contains(grid.skeletonClass)) {
        grid.fillCard(card, entry);
      }
      if (state.currentAuthorSecUid === secUid) {
        const prev = this.#authorHead.author || {};
        this.#authorHead.author = {
          ...prev,
          ...entry,
          // 校准响应缺失字段时保留头上一次的值，避免头文案退化
          nickname: entry.nickname || prev.nickname,
          awemeCount: entry.awemeCount ?? prev.awemeCount,
          lastUpdateAt: entry.lastUpdateAt ?? prev.lastUpdateAt,
        };
        this.#authorHead.render();
      }
    }
  }

  // 重开作者前整体复位：在途探针作废、观察器断开重建，防止上一作者的条目观察残留
  #resetSidebarGrid() {
    this.stopAllMedia();
    this.#probeQueue.clear();
    this.#resetOnScreen();
    this.#loadedWorks.length = 0;
    this.#activeWorkId = "";
    this.#headDropped = 0;
    this.#lastRebuildAt = 0;
    this.#pruneHoldPx = 0;
    if (this.#pruneRaf) {
      cancelAnimationFrame(this.#pruneRaf);
      this.#pruneRaf = 0;
    }
    if (this.#sideFillObs) {
      this.#sideFillObs.disconnect();
      this.#sideFillObs = null;
    }
    if (this.#sideUnloadObs) {
      this.#sideUnloadObs.disconnect();
      this.#sideUnloadObs = null;
    }
    this.#sideFillMargin = "";
    this.#sideUnloadMargin = "";
    dom.sidebarWorksGrid.innerHTML = "";
    // 上一作者的「已全部加载」提示随之复位（新作者数据到达后在加载收尾重判）
    dom.sidebarEndNotice.classList.add("hidden");
  }

  // 侧栏头部裁剪：条目只清内容不摘节点时 DOM 会随滚动线性增长；超过保留上限且头部
  // 已滚出视口时，按批摘除最上方条目（先 unobserve，防观察器持有已卸载节点）。
  // 摘除后以视口内第一条为锚点补偿 scrollTop，避免内容整体上跳。
  #maybePruneHead() {
    if (this.#pruneRaf) {
      cancelAnimationFrame(this.#pruneRaf);
      this.#pruneRaf = 0;
    }
    const keep = Number(config.SIDEBAR_KEEP_ITEMS) || 0;
    if (keep <= 0) return;
    // 重建在途时不动头部：重建按 await 前的 headDropped 切片，期间摘除会让补回的页
    // 与现有 DOM 之间出现缺口/重叠（presence 回包后再拼就晚了）
    if (this.#rebuildingHead) return;
    // 上滚重建后的锚点补偿会触发一次 scroll；给刚补回的头部一个短保护窗，
    // 防止同一位置立刻又把它判成「视口外」摘掉，形成「补一页、摘一页」抖动
    if (Date.now() - this.#lastRebuildAt < config.SIDEBAR_REBUILD_GUARD_MS) return;
    if (this.#loadedWorks.length - this.#headDropped <= keep) return;

    const body = dom.sidebarBody;
    const grid = dom.sidebarWorksGrid;
    const scrollTop = body.scrollTop;
    // 上滚重建保护（见 #pruneHoldPx）：保护线在恢复页底部以下一页，用户向上浏览
    // 刚补回的页时 scrollTop 全程低于它，直接跳过；下滚越过保护线才清零、恢复裁剪
    if (this.#pruneHoldPx) {
      if (scrollTop < this.#pruneHoldPx) return;
      this.#pruneHoldPx = 0;
    }
    // 卡片等高：所有摘除/补页按整行口径取整，避免非整行搬运导致列位平移。
    // 摘除量必须在移除前按「视口内第一条之前的条目数」一次算好。移除会让后续条目
    // 立刻回填到网格头部（offsetTop 归零），循环里继续拿 offsetTop 与旧 scrollTop
    // 比较会把可见条目也判成「已滚出视口」——一次摘满一批，锚点被连带摘掉后
    // anchor.isConnected 为假、补偿失效，视口整体前跳（上滚到头部附近时表现为
    // 卡片反复「打转」、出现原本该在视窗底部的卡片）
    let anchor = null;
    let aboveCount = 0;
    for (const el of grid.children) {
      if (el.offsetTop + el.offsetHeight > scrollTop) {
        anchor = el;
        break;
      }
      aboveCount++;
    }
    if (!anchor) return; // 视口越出内容底部（尾部越界等）：没有可靠锚点，本轮不摘
    const anchorTop = anchor.getBoundingClientRect().top;

    // 只摘 anchor 之前的整行条目（limit ≤ aboveCount ⇒ anchor 恒保留），补偿恒有效；
    // 滚动停在锚点附近时 aboveCount 很小，不会再误摘可见卡
    // 批量同时按「整行」取整：非整行摘除会让后续条目整体平移列位、整张网格重排
    //（可见卡片横向闪跳），与重建页的整行口径一致
    const cols = Math.max(1, this.#cardCols || 1);
    const batch = Math.max(1, (Number(config.SIDEBAR_REBUILD_PAGE) || 20) * 2);
    const batchRows = Math.max(1, Math.floor(batch / cols));
    // 视口上方至少留 1 整行：否则补偿会把 scrollTop 压回重建阈值以内，下一帧又触发
    // 上滚重建（摘一页→补同一页），形成抖动
    const reserveRows = 1;
    const aboveRows = Math.floor(aboveCount / cols);
    const maxRemovable = Math.max(0, aboveRows - reserveRows) * cols;
    let limit = Math.min(batchRows * cols, aboveRows * cols, maxRemovable);
    // 悬停预览节点不摘：若它落在待摘区，只摘它之前的整行（摘一半会破坏整行口径）
    if (this.#previewItem && this.#previewItem.parentElement === grid) {
      let previewIndex = 0;
      for (const el of grid.children) {
        if (el === this.#previewItem) break;
        previewIndex++;
      }
      if (previewIndex < limit) limit = Math.floor(previewIndex / cols) * cols;
    }
    let removed = 0;
    while (removed < limit) {
      const first = grid.firstElementChild;
      if (!first) break;
      if (first === this.#previewItem) break; // 悬停预览中不摘
      const meta = this.#workMeta.get(first);
      if (meta?.cover) this.#onScreen.unobserve(meta.cover);
      this.#sideFillObs?.unobserve(first);
      this.#sideUnloadObs?.unobserve(first);
      first.remove();
      removed++;
    }
    if (removed === 0) return;

    this.#headDropped += removed;
    if (anchor.isConnected) {
      body.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
    }
    // 一次滚动跳到底部时头部会积压成百上千条；每帧只摘一批，余量续帧处理，
    // 既不在滚动热路径做 O(n) 拆卸，也不会因单次调用停在远离上限的位置
    if (this.#loadedWorks.length - this.#headDropped > keep) {
      this.#pruneRaf = requestAnimationFrame(() => this.#maybePruneHead());
    }
  }

  // 上滚重建：只重建已摘除区间的最后一页（按当前列数凑满整行，默认约 20 条），
  // 重新查 presence 后 prepend；await 期间若切作者或用户已滚远则放弃，避免把旧页
  // 插到错误位置。
  async #maybeRebuildHead() {
    if (this.#headDropped === 0 || this.#rebuildingHead) return;
    const threshold = Math.max(1, Number(config.SIDEBAR_REBUILD_THRESHOLD) || 120);
    if (dom.sidebarBody.scrollTop > threshold) return;
    // 上滚意图优先：取消底部跳转遗留的续帧裁剪，避免刚补回的头部又被下一帧摘掉
    if (this.#pruneRaf) {
      cancelAnimationFrame(this.#pruneRaf);
      this.#pruneRaf = 0;
    }

    this.#rebuildingHead = true;
    const token = this.#loadToken;
    try {
      // 重建页同样按整行取整（向上凑满一行）：prepend 非整行数量会让所有既有条目
      // 平移列位，锚点只钉住行高、钉不住列——上滚时表现为可见行整排「打转」、
      // 下方卡片横向涌入（3 列下重建 20 条即错 2 列）。headDropped 由整行裁剪维护，
      // 正常恒为列数倍数；窗口改宽改列数后到顶的最后一批允许非整行（真实列表头部）
      const cols = Math.max(1, this.#cardCols || 1);
      const pageRows = Math.max(
        1,
        Math.ceil((Number(config.SIDEBAR_REBUILD_PAGE) || 20) / cols),
      );
      const page = Math.min(pageRows * cols, this.#headDropped);
      const start = this.#headDropped - page;
      const works = this.#loadedWorks.slice(start, this.#headDropped);
      if (works.length === 0) return;
      const presence = await this.#fetchPresence(works.map((w) => String(w.awemeId)));
      if (token !== this.#loadToken) return;
      if (dom.sidebarBody.scrollTop > threshold * 2) return;

      const anchor = dom.sidebarWorksGrid.firstElementChild;
      const anchorTop = anchor?.getBoundingClientRect().top ?? 0;
      const beforeTop = dom.sidebarBody.scrollTop;
      const fragment = document.createDocumentFragment();
      const items = [];
      for (const work of works) {
        const item = this.#createWorkItem(work, presence);
        fragment.appendChild(item);
        items.push(item);
      }
      dom.sidebarWorksGrid.prepend(fragment);
      this.#headDropped -= works.length;

      this.#ensureSideObservers();
      for (const item of items) this.#sideFillObs.observe(item);
      if (anchor?.isConnected) {
        dom.sidebarBody.scrollTop += anchor.getBoundingClientRect().top - anchorTop;
      }
      // 视口现停在恢复页底部：以「一页高度」为缓冲设保护线，向上浏览刚补回的页
      // 期间不裁剪（否则会把这一页又整段摘掉、再重建同一页，同一页卡片反复打转）；
      // 下滚越过一页后才回收，避免在页边界上反复摘/补
      const rowH =
        (anchor?.offsetHeight || 1) + (Number(config.SIDEBAR_CARD_GAP) || 0);
      const pageH = Math.max(rowH, dom.sidebarBody.scrollTop - beforeTop);
      this.#pruneHoldPx = dom.sidebarBody.scrollTop + pageH;
      this.#lastRebuildAt = Date.now();
    } finally {
      this.#rebuildingHead = false;
    }
  }

  // 加载失败文案：spinner 隐藏、错误写入静态文案 span（loader 容器保持可见态承载原因）
  #showLoaderError(text) {
    dom.sidebarLoader.querySelector(".spinner")?.classList.add("hidden");
    const loaderText = dom.sidebarLoader.querySelector(".sidebar-loader-text");
    if (loaderText) {
      loaderText.textContent = text;
      loaderText.classList.remove("hidden");
    }
  }

  async loadSidebarWorks(secUid, cursor, reset, onSettled = null) {
    if (state.sidebarLoading) return;
    state.sidebarLoading = true;
    // 代际快照：切换作者后 #loadToken 自增，本轮回包整体作废（不写列表/不自减 loading）
    const token = this.#loadToken;
    // 失败态兜底文案在上一轮曾被填入 loader：开新加载前还原纯 spinner
    //（文案写独立 span、spinner 为静态节点，不再覆写容器 textContent 导致 spinner 重建）
    dom.sidebarLoader.querySelector(".spinner")?.classList.remove("hidden");
    const loaderText = dom.sidebarLoader.querySelector(".sidebar-loader-text");
    if (loaderText) {
      loaderText.textContent = "";
      loaderText.classList.add("hidden");
    }
    dom.sidebarLoader.classList.remove("hidden");
    // 触底加载触发时列表末端正处视口底部，先收起上一次的「已全部加载」提示（有新页则在收尾重判）
    dom.sidebarEndNotice.classList.add("hidden");

    let failed = false;
    let ok = false;
    let latestCreateTime = 0;
    try {
      const res = await services.bgMsg({
        type: "FETCH_WORKS_PAGE",
        secUid,
        cursor: cursor || "",
      });
      if (token !== this.#loadToken) return;

      if (reset) {
        this.stopAllMedia();
        this.#resetOnScreen();
        dom.sidebarWorksGrid.innerHTML = "";
        this.#loadedWorks.length = 0;
        this.#activeWorkId = "";
        this.#headDropped = 0;
        this.#lastRebuildAt = 0;
        this.#pruneHoldPx = 0;
        if (this.#pruneRaf) {
          cancelAnimationFrame(this.#pruneRaf);
          this.#pruneRaf = 0;
        }
      }

      if (res.ok && res.works) {
        ok = true;
        // 首屏 max(create_time)（秒）供作者域校准复用：与 #fetchLatestWorkTime 的取数口径
        // 完全一致（同端点、同 count=CONFIG.PAGE.POST 的第一页）；回传时转毫秒（lastUpdateAt 口径）
        for (const w of res.works) {
          const ct = Number(w.createTime);
          if (ct > latestCreateTime) latestCreateTime = ct;
        }
        // 三域存在性判据（逐作品）：GET_WORK_PRESENCE 单条消息批量主键直取当前页 id
        //（后台单只读事务跨 works/favorites/collections 三表）→ 命中即在该域；失败降级为空集
        //（按不存在保守展示，用户点存入时服务端合并去重兜底）
        const ids = res.works.map((w) => String(w.awemeId));
        const presence = await this.#fetchPresence(ids);
        if (token !== this.#loadToken) return;
        const fragment = document.createDocumentFragment();
        const items = [];
        for (const w of res.works) {
          const item = this.#createWorkItem(w, presence);
          fragment.appendChild(item);
          items.push(item);
        }
        dom.sidebarWorksGrid.appendChild(fragment);
        state.sidebarCursor = res.hasMore ? res.maxCursor || "" : null;
        // 终点标记只在成功分支更新：失败/异常路径置 cursor=null 是「终止续页」，不是自然到终点
        this.#listEnded = !state.sidebarCursor;
        this.#headerLoaded += res.works.length;
        this.#authorHead.syncMeta();
        // 新条目只进"观察圈"：进入视口才升级（发探针+绘制），滚出远圈后降级回空白态
        this.#ensureSideObservers();
        for (const el of items) this.#sideFillObs.observe(el);
        this.#loadedWorks.push(...res.works);
        this.#maybePruneHead();
      } else {
        // 失败/空响应：终结算尽；错误态让 loader 留在可见态显示原因（正常空响应仍收起）
        state.sidebarCursor = null;
        if (!res.ok) {
          failed = true;
          this.#showLoaderError("加载失败" + (res.error ? ": " + res.error : ""));
        }
      }
    } catch (_e) {
      if (token !== this.#loadToken) return;
      console.error("[DY] sidebar load failed:", _e);
      failed = true;
      this.#showLoaderError("加载失败" + (_e.message ? ": " + _e.message : ""));
      state.sidebarCursor = null;
    } finally {
      // 成功/空响应/取消收起加载圈；失败保留可见态承载错误文案（下一轮开头会还原 spinner）
      //（旧代回包的 finally 不得收起新代刚打开的加载圈）
      if (token === this.#loadToken && !failed) dom.sidebarLoader.classList.add("hidden");
    }
    if (token !== this.#loadToken) return;
    // 首屏落定（成功或失败）后再放行统计/校准：两者与首页共用 background 单车道，
    // 同 tick 齐发会让首页多等一个 profile/other 往返（独立模式尤其明显，2026-11-29）。
    // 失败也放行：作者头至少能拿到 profile 作品数；空响应 latestCreateTime=0 时校准自取
    if (reset && typeof onSettled === "function") {
      onSettled({ ok, latestCreateTime: latestCreateTime > 0 ? latestCreateTime * 1000 : 0 });
    }
    if (failed) {
      state.sidebarLoading = false;
      return;
    }

    state.sidebarLoading = false;
    // 「已全部加载」提示：全部页取完（无更多游标）且确有成列内容时驻底显示
    dom.sidebarEndNotice.classList.toggle("hidden", !(!state.sidebarCursor && dom.sidebarWorksGrid.children.length > 0));

    if (state.sidebarCursor) this.#maybeFillSidebar();
  }

  // 指定锚点的改宽入口：先登记到网格、再执行 mutate（会改主网格列数的布局变更）。
  // 位移补偿整体挪到网格的 RO 回调里（布局洁净时机测量、改宽后一次补偿），mutate 内
  // 没有任何 getBoundingClientRect——原实现「测前→mutate→测后」会在改宽前强制
  // 一次 O(已挂载卡) 重排。调用方若需读壳层 rect（如 #expandWidth 的可用上限），须在
  // 本方法之前完成（壳层无网格级失效挂起，一次 flush 不构成双布局）。
  // 未登记锚点的调用方由网格回退「视口最上方卡」，等效
  #preserveAnchor(anchorEl, mutate) {
    if (anchorEl && anchorEl.isConnected) this.#activeGrid().setResizeAnchor(anchorEl);
    const result = mutate();
    this.#syncGridWidth();
    return result;
  }


  // 侧栏尺寸变化后的补载：宽档位增加会让每行容纳更多卡、内容变矮；若因此不再溢出，
  // 用户没有滚动条可拖，scroll 监听永远等不到触底。这里在布局稳定后检查一次，
  // 未撑满滚动区就继续取下一页，直到出现可滚动余量或自然到终点。
  #maybeFillSidebar() {
    if (state.sidebarLoading || !state.sidebarCursor || !state.currentAuthorSecUid) return;
    if (dom.sidebar.classList.contains("sidebar-zero")) return;
    if (
      dom.sidebarBody.scrollHeight <=
      dom.sidebarBody.clientHeight + config.SIDEBAR_FILL_THRESHOLD
    ) {
      this.#loadMoreWorks();
    }
  }

  #scheduleFillCheck() {
    if (this.#fillCheckRaf) return;
    this.#fillCheckRaf = requestAnimationFrame(() => {
      this.#fillCheckRaf = 0;
      this.#maybeFillSidebar();
    });
  }

  #loadMoreWorks() {
    if (state.sidebarLoading || !state.sidebarCursor || !state.currentAuthorSecUid) return;
    this.loadSidebarWorks(state.currentAuthorSecUid, state.sidebarCursor, false);
  }

  // 侧边栏双向虚拟化：与 VirtualGrid 同一不变量——根节点不换，只在空白态/完整态间原地切换。
  // 观察圈以 sidebarBody 为 root（rootMargin 相对滚动容器自身矩形展开，不受祖先裁剪抵消）
  #ensureSideObservers() {
    if (this.#sideFillObs) return;
    this.#sideFillObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          this.#sideFillObs.unobserve(entry.target);
          this.#promoteItem(entry.target);
        }
      },
      { root: dom.sidebarBody, rootMargin: config.OBSERVER_ROOT_MARGIN },
    );
    this.#sideUnloadObs = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) this.#demoteItem(entry.target);
        }
      },
      { root: dom.sidebarBody, rootMargin: config.UNLOAD_ROOT_MARGIN },
    );
    this.#sideFillMargin = config.OBSERVER_ROOT_MARGIN;
    this.#sideUnloadMargin = config.UNLOAD_ROOT_MARGIN;
  }

  #promoteItem(item) {
    const meta = this.#workMeta.get(item);
    if (!meta) return;
    // 无任何封面 URL：封面区保持空白，不发探针也不渲染占位
    if (!meta.urls.length) return;
    item.dataset.sidebarLive = "1";
    this.#enqueueCover(meta);
    this.#sideUnloadObs.observe(item);
  }

  // 原 URL 失败后按代际重试一次：优先切 work.images[0] 次选（note 常见），
  // 无次选时同 URL 再试一次吸收瞬时 CDN 抖动；第二次仍失败只留空白封面区，不落占位元素
  #onCoverProbeFail(t) {
    if (!t.cover.isConnected || t.cover.dataset.gen !== t.gen) return;
    if (!t.counted) {
      t.counted = true;
      mediaHealth.markMediaFail();
    }
    const nextUrl = t.urls[t.attempt + 1];
    if (!nextUrl) {
      this.#markCoverFailed(t);
      return;
    }
    t.attempt++;
    clearTimeout(t.cover._coverRetryTimer);
    t.cover._coverRetryTimer = setTimeout(() => {
      t.cover._coverRetryTimer = 0;
      if (!t.cover.isConnected || t.cover.dataset.gen !== t.gen) return;
      this.#probeQueue.enqueue({ ...t, url: nextUrl });
    }, config.SIDEBAR_COVER_RETRY_DELAY);
  }

  // 终止态：不渲染任何占位内容，只记录失败标记；已有背景图（同代已提交过）不覆盖，
  // 防止重试失败把已显示封面清掉。封面区保持卡片底色，等下一次降级/重升级再试
  #markCoverFailed(t) {
    if (!t.cover.isConnected) return;
    if (t.cover.dataset.gen && t.gen && t.cover.dataset.gen !== t.gen) return;
    t.cover.dataset.coverFailed = t.gen || t.cover.dataset.gen || "";
  }

  // 封面提交：dataset.coverUrl 记远端地址（详情首帧种子与去重都按它取）
  #commitCover(cover, url) {
    clearTimeout(cover._coverRetryTimer);
    cover._coverRetryTimer = 0;
    delete cover.dataset.coverFailed;
    cover.dataset.coverUrl = url;
    mediaHealth.markMediaOk();
    cover.style.backgroundImage = utils.cssUrl(url);
  }

  #enqueueCover(meta) {
    const primary = meta.urls[0];
    if (!primary) return;
    // 同一封面已在显示时不必重探（滚动重升级会复用同一节点）
    if (meta.cover.dataset.coverUrl === primary) return;
    this.#onScreen.observe(meta.cover);
    const gen = String((Number(meta.cover.dataset.gen) || 0) + 1);
    meta.cover.dataset.gen = gen;
    clearTimeout(meta.cover._coverRetryTimer);
    meta.cover._coverRetryTimer = 0;
    // 次选只取一个：primary 失败后换 fallback；没有 fallback 时同 URL 再试一次
    const fallback = meta.urls[1] || primary;
    const urls = primary === fallback ? [primary, primary] : [primary, fallback];
    this.#probeQueue.enqueue({
      cover: meta.cover,
      urls,
      attempt: 0,
      url: primary,
      gen,
      counted: false,
    });
  }

  // 原地降级：清背景图、不渲染占位，尺寸由 aspect-ratio 保持；
  // 代际自增作废在途探针（重升级会再次入队，旧回调不得回填）
  #demoteItem(item) {
    const meta = this.#workMeta.get(item);
    if (!meta) return;
    // 降级即离开视口：先停预览并释放解码缓冲（重新升级/悬停才再赋 src）
    this.#stopPreview(item);
    if (meta.player) {
      meta.player.removeAttribute("src");
      meta.player.load();
    }
    clearTimeout(meta.cover._coverRetryTimer);
    meta.cover._coverRetryTimer = 0;
    meta.cover.dataset.gen = String((Number(meta.cover.dataset.gen) || 0) + 1);
    delete meta.cover.dataset.coverFailed;
    delete meta.cover.dataset.coverUrl;
    meta.cover.style.backgroundImage = "";
    delete item.dataset.sidebarLive;
    this.#sideUnloadObs.unobserve(item);
    if (meta.urls.length) this.#sideFillObs.observe(item);
  }

  // ---------- 悬停预览播放 ----------
  // 详情/侧栏瓜分同屏的播放互斥：详情层打开且详情媒体在播时，侧栏预览不起播。
  // 详情暂停（视频暂停、图集轮播关闭）时预览照常起播；详情恢复播放由 Detail 侧
  // 反向 stopAllMedia 停掉预览（见 detail.js 视频 play 监听与 DetailNote.onMediaPlay）
  #detailMediaPlaying() {
    return (
      !dom.detailOverlay.classList.contains("hidden") &&
      Boolean(detailOpener.isMediaPlaying?.())
    );
  }

  // 起播：侧栏列表是 API 即时产物，video 多为长效 playApi / video_id 链（videoExpireAt=0），
  // 直接按 utils.getVideoUrl 取 src；canplay 只决定首帧就绪后开播，不提前上屏
  #startPreview(item) {
    const meta = this.#workMeta.get(item);
    const video = meta && meta.player;
    if (!video || !meta.videoUrl || !item.isConnected) return;
    // 起播前复核互斥：hover 延迟窗口内详情可能已开始播放（自动续播/用户点播放），
    // 放弃起播并复位预览态，避免两路同时出声
    if (this.#detailMediaPlaying()) {
      this.#stopPreview(item);
      return;
    }
    delete video.dataset.retries;
    video.dataset.hovered = "1";
    video.src = meta.videoUrl;
    video.currentTime = 0;
    video.muted = state.mediaMuted;
    video.load();
    const onCanPlay = () => {
      if (!video.dataset.hovered) return;
      video.play().catch(() => {});
    };
    video.addEventListener("canplay", onCanPlay, { once: true });
    video._hoverTimeout = setTimeout(() => {
      video.removeEventListener("canplay", onCanPlay);
    }, config.VIDEO_FALLBACK_TIMEOUT);
  }

  // 首帧可用即提交（play 事件直绑每播放器）：视频提亮 + 封面透明，零空档同作品卡；
  // 真实成功复位全局媒体熔断（错误路径由 detail.handleVideoError 计数）
  #commitPreview(item) {
    const meta = item && this.#workMeta.get(item);
    const video = meta && meta.player;
    if (!video || !meta.videoUrl || !video.dataset.hovered) return;
    mediaHealth.markMediaOk();
    video.classList.add("video-ready");
    meta.cover.classList.add("video-hidden");
  }

  // 停播并复位：指针移出、降级、切作者、收起、页面隐藏、外链点击均走这里。
  // 条目脱离 DOM / 面板收起后 pointerout 不再补发，漏停会留下「画面已消失但音频继续」的游离 video
  #stopPreview(item) {
    const meta = item && this.#workMeta.get(item);
    if (!meta) return;
    clearTimeout(this.#previewTimer);
    const video = meta.player;
    if (video) {
      clearTimeout(video._retryTimer);
      clearTimeout(video._hoverTimeout);
      delete video.dataset.hovered;
      video.pause();
      video.classList.remove("video-ready");
    }
    meta.cover.classList.remove("video-hidden");
    if (this.#previewItem === item) this.#previewItem = null;
  }

  // 滚动/布局变化后按最新指针坐标重判：指针仍在该条目封面框内则保留预览，否则停播
  //（滚动把条目从指针下移走时浏览器不重算 hover、不补发 pointerout，这里是唯一收口）
  #scheduleHoverRecheck() {
    if (this.#hoverRecheckRaf || !this.#previewItem) return;
    this.#hoverRecheckRaf = requestAnimationFrame(() => {
      this.#hoverRecheckRaf = 0;
      const item = this.#previewItem;
      if (!item) return;
      const link = item.querySelector(".sidebar-work-link");
      const r = link?.getBoundingClientRect();
      const { x, y } = this.#pointer;
      if (r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return;
      this.#stopPreview(item);
    });
  }

  // 全页静音偏好施加到侧栏预览（静音按钮只在网格/详情，切换后由 WorksGrid.syncMediaMute 调用）
  syncMediaMute() {
    for (const video of dom.sidebarWorksGrid.querySelectorAll(".sidebar-work-player")) {
      video.muted = state.mediaMuted;
    }
  }

  // 统一停播：页面隐藏（main.js visibilitychange）、收起、切作者、列表重置均调；
  // 不依赖 pointerout（面板隐藏/节点摘除后该事件不再补发）
  stopAllMedia() {
    if (this.#previewItem) this.#stopPreview(this.#previewItem);
    for (const video of dom.sidebarWorksGrid.querySelectorAll(".sidebar-work-player")) {
      clearTimeout(video._retryTimer);
      clearTimeout(video._hoverTimeout);
      delete video.dataset.hovered;
      video.pause();
      video.classList.remove("video-ready");
    }
    for (const cover of dom.sidebarWorksGrid.querySelectorAll(".sidebar-work-cover")) {
      clearTimeout(cover._coverRetryTimer);
      cover._coverRetryTimer = 0;
    }
    for (const cover of dom.sidebarWorksGrid.querySelectorAll(".sidebar-work-cover.video-hidden")) {
      cover.classList.remove("video-hidden");
    }
    this.#previewItem = null;
  }

  #createWorkItem(work, presence) {
    const item = dom.sidebarWorkTemplate.content.cloneNode(true).firstElementChild;
    const link = item.querySelector(".sidebar-work-link");
    const isNote = work.type === "note";
    const type = isNote ? "note" : "video";
    // 类型标记（video/note）：仅图集条目启用封面悬浮放大（CSS 按 data-type 选取）
    item.dataset.type = type;
    item.dataset.awemeId = String(work.awemeId);
    link.href = `${config.URL_BASE}/${type}/${work.awemeId}`;

    const badge = link.querySelector(".work-type-badge");
    if (badge) badge.classList.toggle("hidden", !isNote);

    const img = link.querySelector(".sidebar-work-cover");
    // 封面候选链：pickCardCover 主选（图集按档位取轻）→ work.cover → 首图。
    // 主选为空（如视频封面缺失）时也要落到首图，不再直接进入永久空态
    const coverUrls = [];
    const pushCoverUrl = (raw) => {
      const candidate = utils.pickHttpsUrl(raw || "");
      if (candidate && !coverUrls.includes(candidate)) coverUrls.push(candidate);
    };
    const primaryCover = utils.pickCardCover(work);
    pushCoverUrl(primaryCover);
    pushCoverUrl(work.cover);
    pushCoverUrl(work.images?.[0]);
    if (!coverUrls.length) img.style.display = "none";

    // 悬停预览媒体：仅视频作品保留播放器，图集（note）无主视频直接移除节点（同作品卡）。
    // play/error 不冒泡，直绑元素；error 仅预览态（hovered）计入全局熔断与重试
    const videoUrl = isNote ? "" : utils.getVideoUrl(work);
    const player = link.querySelector(".sidebar-work-player");
    if (!videoUrl) {
      player?.remove();
    } else if (player) {
      player.addEventListener("play", () => this.#commitPreview(item));
      player.addEventListener("error", () => {
        if (!player.dataset.hovered) return;
        mediaHealth.handleVideoError(player, {
          // 重试耗尽：整体停播复位（封面恢复，不留黑帧/透明空壳）
          onMax: () => this.#stopPreview(item),
          onRetry: () => {},
        });
      });
    }

    // 三域存在性指示（点赞♥ / 收藏★ / 入库书签）：三者都是两态常显的切换按钮——存在 = 高亮
    //（.on / .in-works），不存在 = 暗色，点击即增删对应域（见 #syncPresenceState / #syncSaveState）。
    // 元素引用挂元数据供点击回查；探针推迟到条目进入视口（#promoteItem）才发，不再创建即全量急切加载
    const id = String(work.awemeId);
    const dateEl = item.querySelector(".sidebar-work-date");
    dateEl.textContent = utils.formatPublishDate(work.createTime) || "-";

    this.#workMeta.set(item, {
      urls: coverUrls,
      cover: img,
      work,
      player: videoUrl ? player : null,
      videoUrl,
      saveBtn: item.querySelector(".sidebar-work-save"),
      inWorks: presence.works.has(id),
      likeEl: item.querySelector(".sidebar-presence-like"),
      collectEl: item.querySelector(".sidebar-presence-collect"),
      presence: {
        favorites: presence.favorites.has(id),
        collections: presence.collections.has(id),
      },
    });
    this.#syncSaveState(item);
    this.#syncPresenceState(item, "favorites");
    this.#syncPresenceState(item, "collections");
    this.#applyActiveToItem(item);
    return item;
  }

  // ♥/★ 两态常显 + 点击切换：存在 = .on 高亮、不存在暗色；请求在途禁用并提示。
  // 按钮只剩图标（无可见文案），语义只挂 aria-label（项目内不提供 tooltip）
  #syncPresenceState(item, domain) {
    const meta = this.#workMeta.get(item);
    if (!meta || !meta.work) return;
    const el = domain === "favorites" ? meta.likeEl : meta.collectEl;
    if (!el) return;
    const active = Boolean(meta.presence[domain]);
    const pending = this.#pendingReactions.has(domain + ":" + String(meta.work.awemeId));
    const label = config.DOMAINS_META[domain].label;
    const ariaLabel = pending ? "处理中…" : active ? `取消${label}并移出${label}域` : `${label}并加入${label}域`;
    el.classList.toggle("on", active);
    el.classList.toggle("pending", pending);
    el.disabled = pending;
    el.setAttribute("aria-label", ariaLabel);
    el.setAttribute("aria-pressed", String(active));
  }

  // 「入库」按钮两态（图标按钮，动作 + 状态同体）：未入库 = 可点入库；已入库 = 高亮 .in-works，
  // 再点移出作品域（与 ♥/★ 同款 toggle）。请求在途禁用；重入靠 #pendingSaves 双保险
  #syncSaveState(item) {
    const meta = this.#workMeta.get(item);
    if (!meta || !meta.work) return;
    const btn = meta.saveBtn;
    if (!btn) return;
    const inWorks = Boolean(meta.inWorks);
    const pending = this.#pendingSaves.has(String(meta.work.awemeId));
    btn.disabled = pending;
    btn.classList.toggle("in-works", inWorks);
    // 只剩图标：语义只挂 aria-label（项目内不提供 tooltip）
    const label = pending ? "处理中…" : inWorks ? "移出作品域" : "存入作品域";
    btn.setAttribute("aria-label", label);
    btn.setAttribute("aria-pressed", String(inWorks));
  }

  // 三个作品型域的存在性批量判定（按 awemeId 主键直取）：GET_WORK_PRESENCE 单条消息，
  // 后台单只读事务跨 works/favorites/collections 三表 getKey 并行；失败按空集降级
  //（保守按不存在展示）
  async #fetchPresence(ids) {
    if (!ids.length) return { works: new Set(), favorites: new Set(), collections: new Set() };
    return services.fetchWorkPresence(ids);
  }

  // 已挂载条目的存在性重判：批量主键直取后只改按钮态，不重建卡片（导入完成后新入库条目
  // 由「存入」即时转「已入库」）
  async #refreshPresence() {
    const items = Array.from(dom.sidebarWorksGrid.children);
    const metas = items.map((item) => this.#workMeta.get(item)).filter(Boolean);
    if (!metas.length) return;
    const ids = metas.map((meta) => String(meta.work.awemeId));
    const presence = await this.#fetchPresence(ids);
    for (const item of items) {
      const meta = this.#workMeta.get(item);
      if (!meta) continue;
      const id = String(meta.work.awemeId);
      meta.inWorks = presence.works.has(id);
      meta.presence.favorites = presence.favorites.has(id);
      meta.presence.collections = presence.collections.has(id);
      this.#syncSaveState(item);
      this.#syncPresenceState(item, "favorites");
      this.#syncPresenceState(item, "collections");
    }
    // 入库任务完成后作品域分组分布随之变化：头部第二段同步重取（失败隐藏，不谎报 0）
    await this.#authorHead.refreshWorksGroups();
  }

  // 详情层动作结果回流（workReactionSync）：按 awemeId 命中已挂载卡，只翻转按钮态。
  // 侧栏列表是作者页 API 即时产物、不在 state 域数据里，不参与主网格收口
  #applyExternalReaction(awemeId, domain, active) {
    let worksChanged = false;
    for (const item of Array.from(dom.sidebarWorksGrid.children)) {
      const meta = this.#workMeta.get(item);
      if (!meta || !meta.work || String(meta.work.awemeId) !== awemeId) continue;
      if (domain === "works") {
        meta.inWorks = active;
        this.#syncSaveState(item);
        worksChanged = true;
        continue;
      }
      meta.presence[domain] = active;
      this.#syncPresenceState(item, domain);
    }
    // 详情层/其它入口改了当前作者的入库状态：头部第二段同步重取分布
    if (worksChanged) void this.#authorHead.refreshWorksGroups();
  }

  // 普通点击进详情模式：侧栏作品是作者页 API 即时产物，未必在主网格视图中，走详情
  // 外部导航源 openDetailExternal——导航列表 = 侧栏已加载条目快照（children 与列表同序，
  // 续页只追加），↑/↓ 与 K/N 在作者作品范围内推进
  #openWorkDetail(item) {
    const meta = item && this.#workMeta.get(item);
    if (!meta || !meta.work) return;
    const works = Array.from(dom.sidebarWorksGrid.children)
      .map((el) => this.#workMeta.get(el)?.work)
      .filter(Boolean);
    // 卡片封面已提交（dataset.coverUrl 非空）才作种子：命中同一图片缓存，详情首帧即有背景；
    // 未提交时不传，交给详情探针按候选链加载
    const seedBgUrl = meta.cover.style.backgroundImage ? meta.cover.dataset.coverUrl || "" : "";
    detailOpener.open(meta.work, works, seedBgUrl);
  }

  // 单作品入库/移除切换（静默短操作，无进度弹窗，toast 反馈 + 卡片原地更新）：
  // 未入库 → SAVE_WORKS 落库；已入库 → DELETE_WORKS 删本地记录（该消息不广播 STORE_CHANGED，
  // 当前作品域网格的摘卡由 #dropWorkFromGrid 本地收口）。失败保持原态
  async #toggleSaveWork(btn) {
    const item = btn.closest(".sidebar-work-item");
    const meta = item && this.#workMeta.get(item);
    if (!meta || !meta.work) return;
    const awemeId = String(meta.work.awemeId);
    if (this.#pendingSaves.has(awemeId)) return;
    const removing = Boolean(meta.inWorks);
    this.#pendingSaves.add(awemeId);
    this.#syncSaveState(item);
    try {
      if (removing) {
        const res = await services.deleteWorkRecord("works", [awemeId]);
        if (!res || res.ok !== true) {
          dialog.showToast("移出作品域失败: " + (res?.error || "未知错误"), "error");
          return;
        }
        meta.inWorks = false;
        this.#dropWorkFromGrid(awemeId);
        workReactionSync.publish(awemeId, "works", false);
        dialog.showToast("已移出作品域", "success");
      } else {
        // 防御性剥离：当前 FETCH_WORKS_PAGE → formatWork/normalizeWork 不产出 groupId/savedAt；
        // 若未来改为从域记录播种，剥离后回默认分组、按本次入库时刻排到最前；已有作品由
        // mergeWork 保护
        const target = { ...meta.work };
        delete target.groupId;
        delete target.savedAt;
        const res = await services.bgMsg({ type: "SAVE_WORKS", works: [target] });
        if (!res || res.ok !== true) {
          dialog.showToast("存入作品域失败: " + (res?.error || "未知错误"), "error");
          return;
        }
        meta.inWorks = true;
        workReactionSync.publish(awemeId, "works", true);
        dialog.showToast(`已存入作品域（新增 ${res.added ?? 0} · 更新 ${res.updated ?? 0}）`, "success");
      }
    } finally {
      this.#pendingSaves.delete(awemeId);
      this.#syncSaveState(item);
    }
  }

  // 移出作品域后的本地收口：DELETE_WORKS 不广播 STORE_CHANGED（批量删除由 Batch 自行摘卡），
  // 当前域就是作品域时同步摘卡并重算分组计数/结果数
  #dropWorkFromGrid(awemeId) {
    if (state.domain !== "works") return;
    const idSet = new Set([awemeId]);
    const authorOrderActive = worksViewModel.isAuthorOrderActive();
    const patchable = authorOrderActive && worksViewModel.isAuthorViewPatchable();
    store.removeWorkRecordSilent("works", idSet, { preserveAuthorOrder: patchable });
    gridRegistry.forDomain("works").removeItems(idSet);
    store.refreshGroups();
    worksViewModel.syncCount();
    if (authorOrderActive && !patchable) worksViewModel.reloadForPageOrder();
    // 详情若仍停在被删作品上：网格导航源按移除前下标顺延，外部侧栏源保持播放
    store.notify("work-removed-locally", { domain: "works", awemeId });
  }

  // 单作品点赞/收藏状态切换：远端设置成功后本地域同步（添加经 background mergeAndSave
  // 落库、取消删本地记录），卡片原地更新；失败保持原态。点赞独立模式走 tg 签名材料
  //（favorite-guard），收藏走 collect 端点，双模均通
  async #setReaction(btn) {
    const item = btn.closest(".sidebar-work-item");
    const meta = item && this.#workMeta.get(item);
    if (!meta || !meta.work) return;
    const domain = btn.classList.contains("sidebar-presence-like") ? "favorites" : "collections";
    const awemeId = String(meta.work.awemeId);
    const key = domain + ":" + awemeId;
    if (this.#pendingReactions.has(key)) return;
    const active = !meta.presence[domain];
    const label = config.DOMAINS_META[domain].label;
    this.#pendingReactions.add(key);
    this.#syncPresenceState(item, domain);
    try {
      const message = {
        type: domain === "favorites" ? "SET_FAVORITES" : "SET_COLLECTION",
        awemeId,
        active,
      };
      if (active) {
        // 当前 work 来自平台作品列表（无 groupId/savedAt）；若数据源改为域记录，需与详情
        // #toggleReaction 一样按目标域剥离 groupId
        message.work = meta.work;
      }
      const res = await services.bgMsg(message);
      if (!res || res.ok !== true) {
        const error = res?.error || "未知错误";
        if (res?.hint) {
          dialog.showToast(res.hint, "error");
        } else if (error === "NO_FAVORITE_GUARD") {
          dialog.showToast(
            "独立模式缺少 ticket-guard 缓存，请在设置 → 独立模式 → 凭据缓存中点击「刷新全部」",
            "error",
          );
        } else {
          dialog.showToast(`${active ? label : "取消" + label}失败: ${error}`, "error");
        }
        return;
      }
      meta.presence[domain] = active;
      // 同屏详情层右缘同一作品的按钮同步翻转（动作已落库，不再重复判定）
      workReactionSync.publish(awemeId, domain, active);
      dialog.showToast(active ? `已${label}并加入${label}域` : `已取消${label}并移出${label}域`, "success");
    } finally {
      this.#pendingReactions.delete(key);
      this.#syncPresenceState(item, domain);
    }
  }
}

export const sidebar = new Sidebar();
