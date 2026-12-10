// ---------- SidebarWidth ----------
// 侧栏宽度子系统（自 Sidebar 迁出）：档位宽度、拖拽吸附、窗口钳制、被动收起恢复与本地
// 持久化。宿主只提供「停播 / 同步主网格宽度 / 点击分割条切换显隐 / 应用侧栏卡宽」四个
// 动作，宽度状态与 DOM 读写全部收敛在本类。
//
// 核心不变量（2026-12-04 修订）：侧栏作品卡宽 = 设置「外观 → 侧边栏卡片 → 卡片尺寸」的固定值
//（config.SIDEBAR_CARD_SIZE），不随主网格实际落笔卡宽/窗口宽度在容差带内浮动；原「侧栏
// 卡宽 ≡ 主网格卡宽」的联动已取消。侧栏卡片间距同为独立固定值 SIDEBAR_CARD_GAP=8，
// 与主网格 CARD_GAP 解耦。档位宽 = 整数个卡片列宽：
//     wN = N × sidebarCardW + (N+1) × SIDEBAR_CARD_GAP + 滚动条槽宽
//（内边距与卡片间距同值：原来的 (N−1) 列间距 + 左右 2 个内边距合并成 (N+1) 个间距）
// 列数由面板宽度按固定卡宽整除得出，拖拽在 N 列档之间吸附。可用上限只约束面板最大宽度
//（保证主网格至少保留两列最小卡宽），不参与侧栏卡宽求解。

import { config, dom } from "../core.js";

// 列数搜索上限（防御性）：实际可列数由可用宽度与卡宽算出，正常远小于此值
const MAX_SIDEBAR_COLS = 24;

export class SidebarWidth {
  static STORAGE_KEY = "douyin_sidebar_width";
  #host;
  #dragStartX = 0;
  #dragStartW = 0;
  #dragRaw = 0;
  #dragMoved = false;
  // 拖拽会话缓存的档位：拖拽期间档位表固定，不随每次移动重算
  #dragStops = [];
  // 滚动条槽宽缓存（-1 = 未测；0 = 平台用 overlay 滚动条不计宽）
  #sbGutter = -1;
  // 因窗口过窄被「被动收起」前的宽度：窗口回宽后按此恢复（0 = 无待恢复）。
  // 用户主动收起（落盘 0）时清空，避免把强制收起误判成用户意愿。
  #autoCollapsedWidth = 0;
  // 最近一次落笔的侧栏列数，以及落笔时的「侧栏收起基准宽」（available）：
  // 容器宽未变时窗口 resize/网格重落布局都不必重解档位，只有基准宽真的变了才重吸附
  #appliedCols = 0;
  #appliedAvailable = 0;
  #pendingStop = null;
  #pendingSidebarWidthDirty = false;
  #pendingSidebarWidthRafId = 0;

  constructor(host) {
    this.#host = host;
  }

  // 当前侧栏宽度（收起 = 0）：读 DOM 而非缓存，外部改宽也不会让求解基线漂移
  currentWidth() {
    return dom.sidebar.classList.contains("sidebar-zero")
      ? 0
      : dom.sidebar.getBoundingClientRect().width;
  }

  // 主网格容器内容宽（当前侧栏宽度下）。空态容器 display:none 时回退到主网格内容宽
  // （clientWidth − 左右内边距），保证首屏前恢复/求解宽度也拿得到基线。
  // 侧栏宽度只平移主网格容器宽（flex），因此「收起时容器宽 = 当前容器宽 + 当前侧栏宽」。
  #gridContainerWidth() {
    const el = dom.mainContainer;
    const w = el && el.isConnected ? el.clientWidth : 0;
    if (w > 0) return w;
    const grid = dom.mainGrid;
    if (!grid) return 0;
    const cs = getComputedStyle(grid);
    return Math.max(
      0,
      grid.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0),
    );
  }

  // 当前侧栏卡宽（外观设置即时值）：固定值，与主网格卡宽解耦
  #cardW() {
    return Math.max(1, Number(config.SIDEBAR_CARD_SIZE) || 220);
  }

  // 求解上下文：containerW = 当前侧栏宽度下的容器宽；available = 侧栏收起时的容器宽
  //（档位上限与窗口回宽恢复的基准）
  #context(baseWidth) {
    const containerW = this.#gridContainerWidth();
    return { containerW, available: containerW + baseWidth };
  }

  // 面板宽度 → 列数（至少 1）：内容宽 = 面板宽 − 左右内边距 − 滚动条槽；
  // 固定卡宽下 n 列需要 n×cardW + (n−1)×gap，反解即 floor((内容宽 + gap) / (cardW + gap))
  #columnsFor(width) {
    const contentW = width - 2 * config.SIDEBAR_CARD_GAP - this.#scrollbarGutter();
    const gap = config.SIDEBAR_CARD_GAP;
    return Math.max(1, Math.floor((contentW + gap) / (this.#cardW() + gap)));
  }

  // ---------- 档位求解 ----------
  // 全部可用档位（n 从小到大）：档位宽 = n 张固定卡宽 + 列间距 + 内边距 + 滚动条槽。
  // 可用上限 = 侧栏收起时的容器宽 − 主网格两列最小卡宽（面板最宽不得把主网格挤到
  // 两列最小卡宽以下）；卡宽本身不参与上下限浮动（2026-12-04 解耦）
  #stopList(available) {
    const cardW = this.#cardW();
    const gap = config.SIDEBAR_CARD_GAP;
    // 内边距 = 卡片间距（单一值，2026-12-08）
    const pad = gap;
    const gutter = this.#scrollbarGutter();
    // 可用上限中的「主网格两列最小卡宽」仍按主网格 CARD_GAP 计算，与侧栏间距无关
    const minGridW = 2 * config.CARD_SIZE_FALLBACK * config.CARD_SIZE_BAND_MIN + config.CARD_GAP;
    const availMax = Math.max(0, available - minGridW);
    const stops = [];
    for (let n = 1; n <= MAX_SIDEBAR_COLS; n++) {
      const width = n * cardW + (n - 1) * gap + 2 * pad + gutter;
      // 卡宽固定，n 再大只会更宽：首次越界即可停止
      if (width > availMax + 0.5) break;
      stops.push({ n, width, cardW });
    }
    return stops;
  }

  #nearestStop(raw, stops) {
    let best = null;
    for (const stop of stops) {
      if (!best || Math.abs(stop.width - raw) < Math.abs(best.width - raw)) best = stop;
    }
    return best;
  }

  #stopForColumns(n, stops) {
    return stops.find((stop) => stop.n === n) || null;
  }

  // ---------- 公开求解入口 ----------
  // 把目标宽度（历史保存值/拖拽落点）吸附到最近可用档位；窗口放不下任何档位时返回 null
  resolveStop(raw) {
    const ctx = this.#context(this.currentWidth());
    return this.#nearestStop(raw, this.#stopList(ctx.available));
  }

  // 展开档位：优先「外观 → 侧边栏卡片 → 默认展开列数」；窗口放不下时回退当前最大可用列数
  expandStop() {
    const ctx = this.#context(this.currentWidth());
    const stops = this.#stopList(ctx.available);
    if (!stops.length) return null;
    return this.#stopForColumns(config.SIDEBAR_DEFAULT_COLS, stops) || stops[stops.length - 1];
  }

  // ---------- 宽度落笔 ----------
  // stop 为 #stopList 求出的档位（含列数/卡宽）；外部直接按宽度设置时可省略，由面板
  // 宽度按固定卡宽反推列数。落笔后立刻同步侧栏卡宽/列数，避免侧栏内的卡片先按旧尺寸重排一帧。
  setWidth(w, stop = null) {
    document.documentElement.style.setProperty("--sidebar-live-width", w > 0 ? w + "px" : "0px");
    if (w === 0) {
      // 收起即视线离开列表：停掉悬停预览，避免面板不可见时音频继续
      this.#host.stopAllMedia();
      dom.sidebar.classList.add("sidebar-zero");
      dom.sidebar.style.width = "";
      this.#appliedCols = 0;
      this.#appliedAvailable = 0;
      // 分割条常驻（折叠态保留 6px 可点击条）：展开只经点击，无拖拽展开手势
      return;
    }
    dom.sidebar.classList.remove("sidebar-zero");
    dom.sidebar.style.width = w + "px";
    this.#syncCardMetrics(w, stop);
  }

  // 侧栏卡宽/列数落笔：卡宽取外观设置固定值，列数优先取档位解、缺省按面板宽度反推
  #syncCardMetrics(width, stop) {
    const containerW = this.#gridContainerWidth();
    if (!(containerW > 0)) return;
    const cols = stop?.n || this.#columnsFor(width);
    this.#appliedCols = cols;
    this.#appliedAvailable = containerW + width;
    this.#host.applyCardMetrics(this.#cardW(), cols);
  }

  // ---------- 拖拽 ----------
  #onResizeDown = (e) => {
    this.#dragStartX = e.clientX;
    this.#dragStartW = this.currentWidth();
    this.#dragRaw = this.#dragStartW;
    this.#dragMoved = false;
    // 收起态（#dragStartW = 0）拖拽不改宽度：折叠/展开只经分割条点击
    if (this.#dragStartW) {
      const ctx = this.#context(this.#dragStartW);
      this.#dragStops = this.#stopList(ctx.available);
    } else {
      this.#dragStops = [];
    }
    dom.sidebarResizeHandle.classList.add("active");
    document.addEventListener("mousemove", this.#onResizeMove);
    document.addEventListener("mouseup", this.#onResizeUp);
    e.preventDefault();
  };

  #onResizeMove = (e) => {
    if (!this.#dragMoved && Math.abs(e.clientX - this.#dragStartX) >= config.SIDEBAR_DRAG_THRESHOLD) {
      this.#dragMoved = true;
    }
    // 收起态拖拽不改宽度：折叠/展开只经分割条点击
    if (!this.#dragStartW) return;
    this.#dragRaw = this.#dragStartW - (e.clientX - this.#dragStartX);
    const stop = this.#nearestStop(this.#dragRaw, this.#dragStops);
    if (!stop) return;
    this.#pendingStop = stop;
    this.#pendingSidebarWidthDirty = true;
    if (this.#pendingSidebarWidthRafId) return;
    this.#pendingSidebarWidthRafId = requestAnimationFrame(() => {
      this.#pendingSidebarWidthRafId = 0;
      if (!this.#pendingSidebarWidthDirty) return;
      this.#pendingSidebarWidthDirty = false;
      const target = this.#pendingStop;
      this.#pendingStop = null;
      if (!target) return;
      this.setWidth(target.width, target);
      this.#host.syncGridWidth();
    });
  };

  #onResizeUp = () => {
    dom.sidebarResizeHandle.classList.remove("active");
    document.removeEventListener("mousemove", this.#onResizeMove);
    document.removeEventListener("mouseup", this.#onResizeUp);
    // 未越过拖拽位移阈值按点击处理：切换侧边栏显隐而非吸附宽度
    if (!this.#dragMoved) {
      this.#host.toggleSidebar();
      return;
    }
    // 收起态会话（拖拽不展开）：无宽度变更，直接结束
    if (!this.#dragStartW) return;
    const stop = this.#nearestStop(this.#dragRaw, this.#dragStops);
    if (!stop) return;
    // 拖拽释放吸附到最近可用档位；档位宽与卡宽同时落笔，再让主网格重落布局
    this.setWidth(stop.width, stop);
    this.saveWidth(stop.width);
    this.#host.syncGridWidth();
  };

  // ---------- 窗口缩放 / 外观变更 ----------
  // 窗口变化后重吸附：保持当前列数优先（不无故增减列），原列数放不下时回退最近档；
  // 连 1 列都放不下时被动收起到 0 并记住原宽，窗口回宽后自动恢复。
  // 用户主动收起会清掉该标记（见 saveWidth），不会自动弹开。
  clampOpenWidth() {
    if (dom.sidebar.classList.contains("sidebar-zero")) {
      if (!this.#autoCollapsedWidth) return;
      const stop = this.resolveStop(this.#autoCollapsedWidth);
      if (!stop) return;
      this.#autoCollapsedWidth = 0;
      this.setWidth(stop.width, stop);
      this.#host.syncGridWidth();
      return;
    }
    const current = this.currentWidth();
    const ctx = this.#context(current);
    // 基准宽没变：当前档位仍自洽（窗口只改高度 / 网格只是重落同宽布局），不做重解
    if (this.#appliedCols && Math.abs(ctx.available - this.#appliedAvailable) < 0.5) return;
    const stops = this.#stopList(ctx.available);
    if (!stops.length) {
      // 只记录「收到 0」的场景；3 列→1 列这类降档不参与回宽恢复
      this.#autoCollapsedWidth = current;
      this.setWidth(0);
      this.#host.syncGridWidth();
      return;
    }
    const keep = this.#appliedCols ? this.#stopForColumns(this.#appliedCols, stops) : null;
    const stop = keep || this.#nearestStop(current, stops);
    this.setWidth(stop.width, stop);
    // 宽度未变时网格 RO 也会重算；这里统一下发（syncContainerWidth 内部同宽早退）
    this.#host.syncGridWidth();
  }

  saveWidth(width) {
    // 主动收起（落盘 0）：清掉「被动收起」待恢复标记，窗口回宽不得自动弹开。
    // 域切换不再落盘 0（坞化后切域不收起侧栏），故不再是该标记的清除来源
    if (width === 0) this.#autoCollapsedWidth = 0;
    localStorage.setItem(SidebarWidth.STORAGE_KEY, String(width));
  }

  loadWidth() {
    // 档位宽为整数，但历史值可能带小数（旧版按 1/64px 卡宽求解）：parseFloat 后吸附
    return Number.parseFloat(localStorage.getItem(SidebarWidth.STORAGE_KEY)) || 0;
  }

  // ---------- 滚动条槽 ----------
  // sidebarBody 的 scrollbar-gutter: stable 常驻预留一条滚动条槽（Windows Chrome ≈15px），
  // 使内容区比面板宽度少一个槽宽。档位宽度必须把它算进去，否则 N 列档只放得下 N−1 列。
  // 桌面端无槽时返回 0
  #scrollbarGutter() {
    if (this.#sbGutter >= 0) return this.#sbGutter;
    const probe = document.createElement("div");
    probe.style.cssText = "position:absolute;top:-9999px;left:-9999px;width:100px;height:100px;overflow:scroll;";
    document.body.appendChild(probe);
    this.#sbGutter = Math.max(0, probe.offsetWidth - probe.clientWidth);
    probe.remove();
    return this.#sbGutter;
  }

  initResize() {
    dom.sidebarResizeHandle.addEventListener("mousedown", this.#onResizeDown);
  }
}
