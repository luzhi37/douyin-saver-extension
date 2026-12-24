// ---------- VirtualGrid（抽象基类，仅导出 class 不实例化） ----------
import { config, dom, store } from '../core.js';
import { computeGridLayout } from './grid-layout.js';

// ---------- 程序化滚动标记 ----------
// 代码写 scrollTop（锚点补偿 / 头部占位补偿 / 回顶）不是用户快滚意图，不能被快滚判定
// 当成拖拽滚动（否则会冻结填充、并把 STORE_CHANGED 头插打到 isScrollFrozen 兜底）。
// scroll 事件异步到达，且五个网格实例共享同一个 #mainGrid —— 一次性布尔会被第一个实例
// 吞掉，因此记录「回写后的实际 scrollTop + 时刻」：窗口内落到同值的事件按程序化处理。
// 超时或值被后续布局 clamp 掉时退回常规判定（停稳收口会转出快滚态，不会卡死）
// 窗口长度固定 150ms（config.PROGRAMMATIC_SCROLL_WINDOW_MS，2026-12-03 移出设置）。
let programmaticScroll = null; // { value, at }

// 调用方在写 dom.mainGrid.scrollTop 之后调用（读回实际值，含浏览器 clamp）
export function noteProgrammaticScroll() {
  programmaticScroll = { value: dom.mainGrid.scrollTop, at: performance.now() };
}

// ---------- VirtualGrid ----------
export class VirtualGrid {
  // 填充观察圈创建时的 rootMargin（性能改值后 refreshScrollBands 据此判断是否需要重建；
  // IO 的 rootMargin 只在构造时读取，改 config 不会影响已建实例）
  #observer = null;
  #observerMargin = "";
  #fillQueue = [];
  #drainRafId = 0;
  #pendingAppends = [];
  #pendingFills = [];
  #pendingInserts = [];
  // 预铺槽位表：render 按文档序持有的全部卡节点（真数据卡 + 未回填占位卡），
  // 渐进页经 fillSlots 以键前缀自锚定回填。与域数组同步收缩（removeItems filter
  // 一次性重建 + #totalSlots 同步递减），对齐不变
  #slots = [];
  // 已知总量（首页响应 total）：与视图快照长度取小即「已加载条目数」，是滚动空间的上界
  #totalSlots = 0;
  // 视图快照：render 入参条目的浅拷贝，窗口重挂的取数源。头插/移除
  // 经 insertItems/removeItems 原地维护本表；拷贝隔离保证不反噬调用方持有的数组
  #viewItems = null;
  #itemMap = new Map();
  // 卡片节点 → 已填充条目对象（render 节点复用判据）：同键且同对象才搬运，防复用陈旧内容
  #cardItem = new WeakMap();
  #chunkRaf = 0;
  #scrollRafId = 0;
  #boundClickHandler = null;
  #container = null;
  // 快滚态（scroll 事件帧间差判定，见 #onGridScroll）：冻结填充，只在视口完全出窗时重挂；
  // 转出与停稳收口统一由 #scheduleSettleCheck 的 epoch 轮询负责（rAF 读取者不推进判定基准）
  #lastScrollTop = 0;
  #scrollFast = false;
  #scrollEpoch = 0;
  #settleRaf = 0;
  #settleLastEpoch = 0;
  // 尾部占位：以容器 padding-bottom 预留「已加载未挂载余量行」的高度，滚动条总长随页到达
  // 即收敛——纯 style 写入、零卡片追加，滚动中内容零增长、滑块无回退；余量行滚近时由
  // 整窗重挂铺卡，占位同步收缩（净高恒定）
  #tailReserve = 0;
  // 占位高度用到的行高：按「列数×卡宽×间距」实测一次后缓存（键见 #reserveKey）
  #reserveRowH = 0;
  // 活动 DOM 窗口：槽位 0 对应的视图下标（换窗时平移）与头部占位行数/高度。
  // 窗口外的条目由 padding-top 代表，卡片脱 DOM——改一次卡宽只重排窗口内的卡
  // （实测每卡约 60µs，窗口恒定后折叠侧栏成本与总条目数解耦）
  #headTrim = 0;
  #headRows = 0;
  #headPad = 0;
  // 重挂防重入（重挂同步完成，仅防观察回调在换树窗口内回调）
  #remounting = false;
  #skeletonClass = "";
  #itemClass = "";
  #itemKey = "";
  #emptyMsg = "";
  #emptyHint = "";
  // 自适应卡宽布局结果（#applyLayout 落笔）：窗口容量 / 头尾占位与 getGridLayout 消费方共用
  #layoutCols = 0;
  #layoutCardW = 0;
  // 上次落笔的容器宽：RO 回调只认宽度变化（本类写入只改高度不改宽度），自身写入
  // 触发的回读通知据此截断，避免 RO 自持循环（ResizeObserver loop 报错）
  #lastLayoutW = 0;
  // 改宽锚点（调用方在会改列数的 mutate 前登记，如 Sidebar 打开作者侧栏用被点击卡）：
  // 位移补偿整体挪进 RO 回调——点击任务零几何读取，测量发生在布局洁净的 RO 时机
  #resizeAnchor = null;
  // 改宽当帧跳过窗口重挂：锚点补偿已把视口钉回原位，行号重算留到下一次滚动/停稳
  #skipWindowOnce = false;
  // 尾部占位几何缓存键（列数×卡宽）：同一布局下只实测一次，滚动帧零测量
  #reserveKey = "";
  // 容器宽度观察（窗口缩放等被动路径）：RO 回调内只登记、不写，落笔推迟一帧
  #resizeObserver = null;
  #resizeRafId = 0;

  constructor({
    container,
    itemClass,
    skeletonClass,
    itemKey,
    emptyMsg,
    emptyHint,
  }) {
    this.#container = container;
    this.#itemClass = itemClass;
    this.#skeletonClass = skeletonClass;
    this.#itemKey = itemKey;
    this.#emptyMsg = emptyMsg || "";
    this.#emptyHint = emptyHint || "";
    this.#boundClickHandler = this.#activate.bind(this);
    // 点击委托与 scroll 监听绑在 #mainGrid（滚动容器）上：五个网格实例共用同一个容器，
    // 委托集中在滚动容器一处，不随容器内容的清空重建走
    dom.mainGrid.addEventListener("click", this.#boundClickHandler);
    dom.mainGrid.addEventListener("scroll", () => this.#onGridScroll(), { passive: true });
    // RO 观察 #mainGrid（稳定节点）而不是 #mainContainer：容器是本类唯一会写尺寸的对象
    //（轨宽/上下占位/铺卡都改它的高度），观察它会让「回调内写入 → 同帧回读通知」
    // 触发浏览器的 ResizeObserver loop 告警（undelivered notifications）。#mainGrid 的
    // 尺寸只由父级布局（侧栏折叠/窗口缩放）决定，宽度语义与之等价（容器宽 = 其内容宽）。
    // 初次 observe 会立即回调一次：此时实例未活跃，被 #onContainerResize 门控跳过
    this.#resizeObserver = new ResizeObserver(() => this.#onContainerResize());
    this.#resizeObserver.observe(dom.mainGrid);
  }

  get skeletonClass() {
    return this.#skeletonClass;
  }

  // 空态文案只读暴露：基类单份持有（#showEmpty / pruneEmptyTail / removeItems 复用），
  // 子类组合默认文案经此取，不再自存第二份
  get emptyText() {
    return this.#emptyMsg;
  }

  get emptyHintText() {
    return this.#emptyHint;
  }

  // 自适应布局结果只读暴露：子类滚动估算兜底（works-grid scrollTo 未建卡分支）复用；
  // 未落笔（#resetRenderState 清零）时返回 null，调用方回退 CSS 变量旧估算
  getGridLayout() {
    return this.#layoutCols ? { cols: this.#layoutCols, cardW: this.#layoutCardW } : null;
  }

  // 行高解析钩子（子类按卡结构覆写）：返回 0 = 行高与卡宽无关、用实测缓存。
  // 改宽当帧头部占位要与新行高同步落笔，实测会多逼一次重排，解析式可零读取
  rowHeightFor(cardW) {
    return 0;
  }

  // 卡宽容差带（占理想卡宽比例，下/上限）：主网格全域共用一套（config.CARD_SIZE_BAND_*，
  // 作品卡 / 作者卡一致；侧边作品栏另有固定卡宽设置，不参与容差带）。每次布局现取、
  // 不在构造时快照——「外观」设置改卡宽/百分比后经 refreshLayout() 重落布局即生效
  sizeBand() {
    return { min: config.CARD_SIZE_BAND_MIN, max: config.CARD_SIZE_BAND_MAX };
  }

  // 理想卡宽（主网格单一 CSS 变量 --dy-card-size，由「外观」设置注入；作品卡/作者卡
  // 同一套尺寸；侧边作品栏读自己的 --sb-card-size）：只读、无缓存——设置保存后下一次
  // 布局立即读到新值
  idealCardWidth() {
    return (
      parseInt(getComputedStyle(document.documentElement).getPropertyValue("--dy-card-size")) ||
      config.CARD_SIZE_FALLBACK
    );
  }

  // 纯计算布局（无 DOM 写入）：给定容器内容宽返回 { cols, cardW }。仅供本类与外部只读
  // 估算使用（侧栏卡宽已解耦，不再复用本函数求解档位）
  layoutFor(containerW) {
    return computeGridLayout(containerW, this.idealCardWidth(), this.sizeBand(), config.CARD_GAP);
  }

  // 只读容器（子类局部更新卡片时按 data-* 查节点；不要暴露给外部改写）
  get containerEl() {
    return this.#container;
  }

  // 改宽锚点登记（可选）：调用方在会改列数的 mutate（侧栏折叠/展开/拖宽落点）之前调用，
  // 补偿由紧随的 RO 回调消费。未登记时 #onContainerResize 回退「视口最上方卡」——
  // 对折叠/展开/窗口缩放与登记同效，登记只用于「指定某张卡保持不动」（打开作者侧栏）
  setResizeAnchor(el) {
    this.#resizeAnchor = el && el.isConnected ? el : null;
  }

  render(items, emptyMsg, emptyHint, totalSlots = 0) {
    cancelAnimationFrame(this.#chunkRaf);
    this.#chunkRaf = 0;
    // wipe 前先停媒体：卡片摘除后 pointerout 永不触发，游离的播放中 video 会继续出声
    this.stopAllMedia();
    // 节点复用重排：wipe 前按 key 收集旧窗口卡（见 #collectReusableNodes），新视图同键
    // 槽位直接搬运原节点——已填充卡的封面/文案/媒体状态原样保留，不重探不重建，消除
    // 「整屏回灰骨架再回填」的二次刷屏。itemMap 与随后重置共用同一次键扫描
    // 单循环建索引：避免 items.map 先产出一份 40k/100k 的临时 pair 数组
    const itemMap = new Map();
    for (const item of items) itemMap.set(item[this.#itemKey], item);
    const reusable = this.#collectReusableNodes(itemMap);
    // 旧窗口快照：渲染收尾时据此清点未复用的已脱离卡（见 #releaseDetachedSlots）
    const oldSlots = this.#slots;
    // 同步清空容器。活动 DOM 已被窗口容量压到几百张，innerHTML 清空的代价与总条目数
    // 无关；换壳 + 空闲分批销毁实测并不更快（见 docs/07-options-ui.md 5.4）。
    // 复用节点在清空前已持有 JS 引用，不受影响
    this.#container.className = "main-container";
    this.#container.innerHTML = "";
    dom.emptyState.classList.add("hidden");
    dom.errorState.classList.add("hidden");

    // 先完全重置实例状态（含空列表分支），避免残留 observer/队列影响后续渲染
    this.#resetRenderState(itemMap);
    // 视图快照（窗口重挂取数源）：浅拷贝隔离，头插/移除的原地维护不反噬调用方数组
    this.#viewItems = items.slice();
    // 视图序已整表替换：通知详情等导航消费者重算 K/N（网格导航源 = #viewItems）
    store.notify("grid-order-changed");

    // 重置后落自适应卡宽（列数/轨宽；resetRenderState 清布局字段，必须在其后落笔）：
    // 后续骨架卡直接铺进正确网格轨，避免「先按旧轨宽成行、落笔后再重排」的一帧错排
    this.#applyLayout();

    if (items.length === 0) {
      this.#showEmpty(emptyMsg, emptyHint);
      this.#releaseDetachedSlots(oldSlots);
      return;
    }

    this.#container.classList.remove("hidden");
    this.#ensureFillObserver();

    const skelTmpl = this.#getSkeletonTemplate();
    // 预铺数上限：当前布局窗口容量（视口 + 上下余量）× 列数，活动 DOM 硬上限在
    // #windowCapacity 内再封一次；不再接受调用方的第二个预铺上限。
    // 已加载条目不「全量铺」：切组拆卸、布局、绘制的 O(N) 成本以 N=已挂载数为分母，
    // 而改一次卡宽要对每张已挂载卡重排内部子树（实测约 60µs/张），这是侧栏折叠/窗口
    // 缩放的卡顿来源。未挂载部分滚近由整窗重挂（#syncWindow）铺真卡；余量行高由
    // **尾部占位**（#syncTailReserve：容器 padding-bottom 预留，style 写入零追加）
    // 在渲染首帧把滚动条总长收敛为已知条目终值——滚动中内容零增长，滑块不被按比例打回
    this.#totalSlots = Math.max(totalSlots, items.length);
    let slotCount = Math.min(this.#totalSlots, this.#windowCapacity());

    // 两段式铺设：首段同步挂载（数据到达即出画面）；余量在游离 fragment 内按时间预算
    // 分帧拼装（脱 DOM 不触发布局），拼完一次挂载。容器全程只经历 2 次插入，数百张卡
    // 从「逐帧向容器追加、每帧触发全容器 grid 重排（总成本 O(N²/块)）」收敛为收尾
    // 1 次 O(N) 布局
    const firstCount = Math.min(config.CHUNK_SIZE, slotCount);
    const firstFragment = document.createDocumentFragment();
    const firstSkeletons = [];
    for (let i = 0; i < firstCount; i++) {
      let card;
      if (i < items.length) {
        const key = String(items[i][this.#itemKey]);
        card = reusable.get(key);
        if (card) reusable.delete(key); // 已复用：余量拼装不再重复取用
        else card = this.#cloneSkeleton(skelTmpl, items[i]);
        // 入场动画只限定首段卡：筛选切换时数百张卡不再同帧起 350ms opacity 动画
        //（屏外卡同样参与动画 tick），滚入/回填的卡直接呈现。复用节点属性已在、不重播
        card.dataset.fade = "1";
      } else {
        card = this.#clonePlaceholder(skelTmpl);
      }
      if (card.classList.contains(this.#skeletonClass)) firstSkeletons.push(card);
      this.#slots.push(card);
      firstFragment.appendChild(card);
    }
    this.#container.appendChild(firstFragment);
    // 骨架/占位卡走填充观察；复用命中的已填充卡内容仍在，无需观察
    this.#observeNewSkeletons(firstSkeletons);
    // 首段已进 DOM：作者域此时才量得到行高，按真实窗口容量收口后再继续分帧拼装。
    // 容量下限取 firstCount，只裁掉尚未拼装的余量，不回退已上屏的首段卡。
    if (firstCount < slotCount) {
      const capacity = this.#resolveWindowCapacity();
      if (capacity > 0 && capacity < slotCount) slotCount = Math.max(firstCount, capacity);
    }
    if (firstCount >= slotCount) {
      this.#finishRender();
      this.#releaseDetachedSlots(oldSlots);
      this.#chunkRaf = 0;
      this.#drainPendingInserts();
      this.#drainPendingAppends();
      return;
    }

    let index = firstCount;
    let mounted = firstCount;
    const restNodes = [];

    const buildChunk = () => {
      const deadline = performance.now() + config.FRAME_BUDGET_MS;
      while (mounted < slotCount && performance.now() < deadline) {
        let card;
        if (index < items.length) {
          // removeItems 可能落在拼装窗口内：已删条目不占槽（#slots 与域数组同步收缩，
          // 槽位对齐关系保持）；占位卡补足 total 缺口
          const item = items[index++];
          if (!this.#itemMap.has(item[this.#itemKey])) continue;
          const key = String(item[this.#itemKey]);
          card = reusable.get(key);
          if (card) reusable.delete(key);
          else card = this.#cloneSkeleton(skelTmpl, item);
        } else {
          card = this.#clonePlaceholder(skelTmpl);
        }
        mounted++;
        restNodes.push(card);
      }
      if (mounted < slotCount) {
        this.#chunkRaf = requestAnimationFrame(buildChunk);
        return;
      }
      // 挂载前对账：拼装窗口内被 removeItems 删除的条目（键已出 itemMap）不挂载不占槽
      // ——挂出即成无主骨架，#doFill 查不到 itemMap 条目、永远停在灰卡态。
      // 余量在游离态按时间预算分帧拼装（脱 DOM 不触发布局），此处一次挂载：
      // 容器全程只经历 2 次插入。必须先挂载再交接观察：未连接节点进 IO 不会相交
      const mountFragment = document.createDocumentFragment();
      const aliveNodes = [];
      for (const node of restNodes) {
        const key = node.dataset[this.#itemKey];
        if (key && !this.#itemMap.has(key)) continue;
        aliveNodes.push(node);
        this.#slots.push(node);
        mountFragment.appendChild(node);
      }
      this.#container.appendChild(mountFragment);
      // 复用命中的已填充卡不进填充圈（与首段同口径），只观察骨架/占位卡
      this.#observeNewSkeletons(
        aliveNodes.filter((node) => node.classList.contains(this.#skeletonClass)),
      );
      this.#finishRender();
      this.#releaseDetachedSlots(oldSlots);
      this.#chunkRaf = 0;
      this.#drainPendingInserts();
      this.#drainPendingFills();
      this.#drainPendingAppends();
    };
    buildChunk();
  }

  // 渲染收尾清点旧窗口卡：未随本次渲染复用的卡已永久脱离 DOM，交给子类做摘除收尾
  //（stopCardMedia：停媒体 + 作品网格注销封面屏内判定，防 IO 强引用滞留旧节点）
  #releaseDetachedSlots(oldSlots) {
    for (const card of oldSlots) {
      if (!card.isConnected) this.stopCardMedia(card);
    }
  }

  // 节点复用重排（render wipe 前收集）：按 key 索引旧窗口卡，供新视图同键槽位原样搬运。
  // 仅复用两类节点：①骨架/占位（内容为空，回填管线会重建）②已填充且条目对象恒等
  // （封面/文案/媒体状态有效，搬运即零探针）。同键但对象已被替换（STORE_CHANGED
  // upsert/重载）不复用——旧内容可能过期，交给骨架重建走完整填充。无键占位卡不可复用
  #collectReusableNodes(itemMap) {
    const reusable = new Map();
    for (const card of this.#slots) {
      const key = card.dataset[this.#itemKey];
      if (!key) continue;
      if (card.classList.contains(this.#skeletonClass) || this.#cardItem.get(card) === itemMap.get(key)) {
        reusable.set(key, card);
      }
    }
    return reusable;
  }

  // 分页渐进加载追加（loadDomainData → main.js 按筛选态分流后调用）：新页骨架接在
  // 已渲染网格尾部，页序 savedAt 降序与既有排列单调一致。复用两段式铺设约束：
  // 游离 fragment 拼装、一次挂载、挂载后再交接填充观察。首屏 buildChunk 未完成时
  // 排队，完成后 drain。已挂载数达到当前窗口容量后只登记不挂载——活动 DOM
  // 规模由窗口维护（#syncWindow）决定，不再被自动翻页推满
  appendItems(items) {
    if (!items.length) return;
    if (this.#chunkRaf) {
      this.#pendingAppends.push(items);
      return;
    }
    this.#mountAppend(items);
  }

  #mountAppend(items) {
    const skelTmpl = this.#getSkeletonTemplate();
    const fragment = document.createDocumentFragment();
    const nodes = [];
    // 窗口容量按当前布局算一次：循环内不再读行高/视口
    const capacity = this.#windowCapacity();
    for (const item of items) {
      const key = item[this.#itemKey];
      if (this.#itemMap.has(key)) continue; // 页间边界重复去重
      this.#trackViewItem(item);
      this.#itemMap.set(key, item);
      // 活动 DOM 上限：超出窗口容量的已加载条目只登记不挂载（数据仍在 #viewItems /
      // #itemMap，滚近由整窗重挂铺真卡）。自动翻页会把整域条目全部挂进 DOM——
      // 2 万条时改一次卡宽就是全量重排（实测约 900ms），是折叠侧栏卡顿的根因
      if (this.#slots.length + nodes.length >= capacity) continue;
      const card = this.#cloneSkeleton(skelTmpl, item);
      nodes.push(card);
      fragment.appendChild(card);
    }
    // 有「已登记未挂载」条目：尾部占位须随 known 增长（滚动条总长跟加载进度走），
    // 合并到下一帧 catchUp 统一重算——逐页写 padding 会多付逐页布局
    if (nodes.length < items.length) this.#scheduleCatchUp();
    if (!nodes.length) return;
    this.#container.appendChild(fragment);
    for (const node of nodes) this.#slots.push(node);
    this.#observeNewSkeletons(nodes);
  }

  // 视图快照登记（按 key 去重）：页序单调，push 即与视图同序。
  // 同时抬高预铺目标下界到「已加载条目数」——对齐模式的筛选视图总量要等全量到达才可知，
  // totalSlots 不能停在首页渲染时的快照长度，否则尾部占位不随页增长、后到条目滚不到。
  // 登记与 itemMap 写入成对出现，itemMap 即去重判据
  #trackViewItem(item) {
    if (!this.#viewItems) return;
    const key = item[this.#itemKey];
    if (this.#itemMap.has(key)) return;
    this.#viewItems.push(item);
    if (this.#viewItems.length > this.#totalSlots) this.#totalSlots = this.#viewItems.length;
  }

  #drainPendingAppends() {
    if (!this.#pendingAppends.length) return;
    const queue = this.#pendingAppends;
    this.#pendingAppends = [];
    for (const items of queue) this.#mountAppend(items);
  }

  // 渐进分页按槽回填：数据页与预铺骨架同为 savedAt 降序，页内条目对号入座——写真实键
  // + 登记 itemMap，零 DOM 增删（无布局开销）。落点由 #applyFill 以网格键前缀自锚定
  // （传入下标与首个无键槽取小者）：删除会让 #slots 相对页序收缩，固定下标会整页写偏。
  // 预铺 buildChunk 未完成时排队（此时槽位尚不存在，直接回填会误走追加造成双卡），
  // 拼装完成后 drain。视口带内的占位卡直接入填充队列（IO 对已相交目标不会重复回调），
  // 带外的保持观察、滚近自然触发。槽位越界/已占键的条目经 appendItems 登记（活动 DOM
  // 到上限后只进快照不挂载，滚近由整窗重挂铺真卡）
  fillSlots(startIndex, items) {
    if (!items.length) return;
    if (this.#chunkRaf) {
      this.#pendingFills.push({ startIndex, items });
      return;
    }
    this.#applyFill(startIndex, items);
  }

  #applyFill(startIndex, items) {
    // 快照补登 + itemMap 全量登记：槽位回填不经过 #mountAppend，不补登会让 #viewItems
    // 缺口页——窗口重挂（尤其「已加载未挂载」的尾部）的取数序会整体错位。
    // itemMap 必须覆盖本页**全部**条目（不只是能填进当前窗口的那些）：窗口缩小后页尾
    // 常落在挂载区之外，整窗重挂按 itemMap 命中与否决定铺真卡还是占位卡，漏登会留永久灰卡。
    for (const item of items) {
      this.#trackViewItem(item);
      this.#itemMap.set(item[this.#itemKey], item);
    }
    // 完全落在窗口上方（已回收区）：无槽可填，登记完即返回
    if (startIndex + items.length <= this.#headTrim) return;
    // 视图下标 → 槽位下标（窗口起点 headTrim），本页跨窗口上界时由此得到负落点
    const slotStart = startIndex - this.#headTrim;
    // 页起点越过当前挂载窗口末端：不向窗口尾部追加。窗口与页之间若隔着一整段未挂载条目，
    // 直接追加会在 DOM 里留下空档——槽位序从此与快照下标错位，Shift 区间按错位下标圈选
    // 会从小段突然变成整页级大段（100+ → 1000+）。滚近时由整窗重挂按快照下标铺真卡，不占窗口
    if (slotStart > this.#slots.length) return;
    // 落点自锚定：以首个无键占位卡为基准、与窗口内落点取小者。删除会使 #slots 相对
    // 页序收缩（拼装窗口内的在途删除、push→回填 rAF 间隙的删除），传入 start 按删除
    // 前状态长度计算，直接对号会整页写偏、留下永久无键灰卡；网格的键前缀是唯一
    // 可信对齐基准。无删除时两者相等，行为不变
    let start = this.#slots.length;
    for (let i = 0; i < this.#slots.length; i++) {
      if (!this.#slots[i].dataset[this.#itemKey]) {
        start = i;
        break;
      }
    }
    if (slotStart < start) start = slotStart;
    // 负落点 = 本页起始条目在窗口上方：跳过对应条目，从窗口首槽继续
    let offset = 0;
    if (start < 0) {
      offset = -start;
      start = 0;
    }
    const gridRect = dom.mainGrid.getBoundingClientRect();
    const margin = parseFloat(config.OBSERVER_ROOT_MARGIN) || 0;
    const bandTop = gridRect.top - margin;
    const bandBottom = gridRect.bottom + margin;
    const misses = [];
    for (let i = offset; i < items.length; i++) {
      const item = items[i];
      const card = this.#slots[start + i - offset];
      if (card && card.isConnected && !card.dataset[this.#itemKey]) {
        card.dataset[this.#itemKey] = item[this.#itemKey];
        // 逐卡实测判带内外：窗口里只有一两百张，连续读取不触发重排
        const rect = card.getBoundingClientRect();
        if (rect.bottom >= bandTop && rect.top <= bandBottom) {
          // 带内：主动入队并摘除填充观察（已入队必填，不必再等 IO 触发）
          if (this.#observer) this.#observer.unobserve(card);
          this.#enqueueFill(card);
        }
      } else {
        misses.push(item);
      }
    }
    if (misses.length) this.appendItems(misses);
  }

  #drainPendingFills() {
    if (!this.#pendingFills.length) return;
    const queue = this.#pendingFills;
    this.#pendingFills = [];
    for (const { startIndex, items } of queue) this.#applyFill(startIndex, items);
  }

  // 已渲染顺序快照（与挂载卡 DOM 一一对应的唯一权威顺序）：Batch 的 Shift 区间按它取序，
  // 保证「所见即所选」。不得改用 SearchBar 视图函数现算——排序/筛选后视图可能已随数据
  // 重算（作者作品数 rank 重排、渐进加载静默累积），DOM 却仍是上一版渲染顺序，按视图
  // 下标圈选会把区间落到视口/挂载窗口之外（见 docs/07-options-ui.md「批量」）。render 前/abort
  // 后为 null，调用方回退视图函数。返回共享数组，调用方只读
  renderedItems() {
    return this.#viewItems;
  }

  // 当前挂载卡的 key 顺序（窗口内所见顺序；无键占位卡为 null）。Shift 连选在锚点/
  // 目标都挂载于窗口内时以此为准：快照与 DOM 理论同序，一旦维护口径失配，用户看到
  // 的卡序才是「所见即所选」的权威顺序（#slots 即容器子节点同序）。只读，返回新数组。
  mountedItemKeys() {
    return this.#slots.map((card) => card.dataset[this.#itemKey] || null);
  }
  // 已受理但尚未进入 #viewItems 的条目也算“已知视图长度”，供页对齐续填取起点/K。
  // 首屏分块未完成时 fillSlots 会进 #pendingFills；appendItems/insertItems 也会在
  // chunk 窗口内排队。三者都是已受理条目，只按长度累加，不求下标。
  // 注意：#pendingAppends 若来自 #applyFill 已先 #trackViewItem 的 misses，会被重复计数；
  // 当前 #applyFill 仅在 #chunkRaf===0 时执行且同步 #mountAppend，不会产生这种队列。
  getKnownViewLength() {
    let n = this.#viewItems?.length || 0;
    for (const f of this.#pendingFills) n += f.items.length;
    for (const p of this.#pendingAppends) n += p.length;
    for (const p of this.#pendingInserts) n += p.items.length;
    return n;
  }

  // ---------- 头插原语（STORE_CHANGED 增量收口） ----------
  // 快滚冻结态暴露：增量收口期间与填充同一冻结纪律（冻结期不做任何 DOM 变更），
  // 调用方据它降级整刷兜底
  isScrollFrozen() {
    return this.#scrollFast;
  }

  // 位插：调用方（StoreSync 增量收口管线）已把条目按视图序同步 splice 进 state 的同一位置，
  // 本方法在 #slots 对位 splice + 挂载骨架卡（内容由既有 IO 填充管线补齐），维持
  // 「slots[i] ↔ state[i]」键前缀对齐不变量——removeItems 的对偶操作。items 须已按
  // 视图序排好且落点连续（合批由调用方负责）。返回 false = 口径意外（重复键/落点
  // 越界，此时可能已部分挂载），调用方须整域整刷自愈
  insertItems(index, items) {
    if (!items.length) return true;
    if (this.#chunkRaf) {
      // 预铺拼装窗口内排队；收尾 drain 先于 fills/appends（state 已 splice，先恢复
      // slots 对齐再应用既有排队回填，两者落点基准才一致）
      this.#pendingInserts.push({ index, items });
      return true;
    }
    const ok = this.#insertAt(index, items);
    if (ok) store.notify("grid-order-changed");
    return ok;
  }

  // 视图下标分派：落在已回收头部的只登记快照（窗口外由 padding 代表，不挂卡）；
  // 其余换算窗口槽位下标后位插
  #insertAt(index, items) {
    if (index < this.#headTrim) return this.#insertAboveWindow(index, items);
    return this.#mountInsert(index - this.#headTrim, items);
  }

  // 视图快照位插：调用方按批上限 1500 条（导入/批量收口），一次 splice 即可，
  // 不再为不存在的数千级单批保留逐条倒插分支
  #spliceViewItems(at, items) {
    this.#viewItems.splice(at, 0, ...items);
  }

  // 头插落点已回收：快照位插 + itemMap 登记，窗口起点后移 items.length，不产生 DOM
  #insertAboveWindow(index, items) {
    if (this.#viewItems) {
      const at = Math.min(index, this.#viewItems.length);
      // 批量一次 splice：1500 条逐条位插在 10 万级快照上是 O(n×m) 的主线程尖峰
      this.#spliceViewItems(at, items);
    }
    for (const item of items) this.#itemMap.set(item[this.#itemKey], item);
    this.#headTrim += items.length;
    this.#totalSlots += items.length;
    const padBefore = this.#headPad;
    this.#syncHeadPad();
    // 回收区上方插入：padding-top 随 #headTrim 上抬、内容整体下移，不补偿会把视口推向
    // 头部占位空白（单条约一行跳动、同批可致整屏空白）——与 #mountInsert 的「落点在视口
    // 上方按实测位移补偿 scrollTop」同口径；#headTrim 非行对齐时 ceil 不变、Δ=0 自动 no-op
    if (this.#headPad > padBefore) {
      dom.mainGrid.scrollTop += this.#headPad - padBefore;
      noteProgrammaticScroll();
    }
    this.#syncTailReserve();
    return true;
  }

  #mountInsert(index, items) {
    if (index > this.#slots.length) return false;
    const skelTmpl = this.#getSkeletonTemplate();
    // 先全量校验再提交，避免中途撞重复键留下半套 mutation（false 路径靠整刷自愈）
    for (const item of items) {
      if (this.#itemMap.has(item[this.#itemKey])) return false;
    }
    // 滚动锚定：落点处原首卡（被推下的第一张）在视口上沿之上 = 插入块整体在视口外
    // 上方，插后按其实测位移补偿 scrollTop，视口内容纹丝不动；落点在视口内不补偿
    //（新卡出现正是要让用户看见）。空网格无锚点不补偿
    const grid = dom.mainGrid;
    const anchorNode = this.#slots[index] || null;
    const useAnchor = Boolean(anchorNode && anchorNode.isConnected);
    let anchorTopBefore = 0;
    if (useAnchor) anchorTopBefore = anchorNode.getBoundingClientRect().top;
    const compensate = useAnchor && anchorTopBefore < grid.getBoundingClientRect().top;
    // 空网格首条：接管 emptyState 显隐（#showEmpty 的对偶）。挂卡前补一次布局落笔：
    // 空视图（render([]) 在 #ensureFillObserver 前早退）与 abortRender 后 #observer 为
    // null，#onContainerResize/syncContainerWidth 的活跃链门控会把此间的容器变宽整条
    // 丢弃，容器上残留按旧宽度落笔的轨宽——新卡挂进过期轨宽会被样式表
    // justify-content:center 居中出大段左空白（实测路径：抖音标签页保存 → STORE_CHANGED
    // 头插进空的「未分组」）。#applyLayout 自带 W<=0 早退与列数/卡宽未变 no-op 守卫
    if (!this.#slots.length) {
      dom.emptyState.classList.add("hidden");
      this.#container.classList.remove("hidden");
      this.#applyLayout();
    }
    const nodes = [];
    for (const item of items) {
      const key = item[this.#itemKey];
      this.#itemMap.set(key, item);
      nodes.push(this.#cloneSkeleton(skelTmpl, item));
    }
    this.#slots.splice(index, 0, ...nodes);
    // 视图快照同步位插：#slots 是窗口系（槽位 0 ↔ 视图下标 #headTrim），#viewItems 是
    // 视图系全量快照——落点必须换算回视图下标，否则窗口态（#headTrim > 0）下快照会整体
    // 错位 headTrim 条，窗口重挂据此取到错误条目。快照短于落点（渐进态旧快照）时钳到
    // 尾部追加，保持快照内有序
    if (this.#viewItems) {
      const at = Math.min(this.#headTrim + index, this.#viewItems.length);
      this.#spliceViewItems(at, items);
    }
    const fragment = document.createDocumentFragment();
    for (const node of nodes) fragment.appendChild(node);
    this.#container.insertBefore(fragment, useAnchor ? anchorNode : null);
    this.#totalSlots += nodes.length;
    // 一次性观察头插区骨架（不再走分圈队列；当前窗口规模下无需哨兵续接）
    this.#observeNewSkeletons(nodes);
    if (compensate) {
      const delta = anchorNode.getBoundingClientRect().top - anchorTopBefore;
      if (delta > 0) {
        grid.scrollTop += delta;
        noteProgrammaticScroll();
      }
    }
    return true;
  }

  #drainPendingInserts() {
    if (!this.#pendingInserts.length) return;
    const queue = this.#pendingInserts;
    this.#pendingInserts = [];
    for (const { index, items } of queue) {
      if (!this.#insertAt(index, items)) {
        // 排队窗口内撞口径意外：无法原地自愈，告警并留待下一次全量渲染收口
        console.warn("[DDM] queued insert mismatch, waiting for next full render");
      }
    }
    store.notify("grid-order-changed");
  }

  // 加载收尾：尾部仍无键的占位卡 = 预铺数超出实际条目的兜底残余（page-0 total 与到
  // 达页差额、删除收敛残余；removeItems 已同步收缩 #totalSlots，常态下应为空表），
  // 摘除之，避免文档尾部留永久灰卡
  pruneEmptyTail() {
    let pruned = false;
    while (this.#slots.length) {
      const card = this.#slots[this.#slots.length - 1];
      if (card.dataset[this.#itemKey]) break;
      this.#slots.pop();
      this.#detachSlot(card);
      pruned = true;
    }
    // 收敛到「已加载条目数」（预铺/页差额的兜底残余被摘除），而不是已挂载数：已加载
    // 未挂载的条目仍由尾部占位 + 整窗重挂可达，收缩到 slots 会让它们永远滚不到
    this.#totalSlots = Math.max(this.#slots.length, this.#viewItems ? this.#viewItems.length : 0);
    this.#syncTailReserve();
    if (pruned && !this.#slots.length) this.#showEmpty(this.#emptyMsg, this.#emptyHint);
  }

  // 清除容器内全部勾选态（跨域保存后调用；不触碰 state.selectedIds）
  clearSelectionUI() {
    this.#container.querySelectorAll(".work-checkbox.checked, .following-checkbox.checked").forEach((el) => {
      el.classList.remove("checked");
      el.textContent = "";
      el.setAttribute("aria-checked", "false");
    });
  }

  removeItems(idSet) {
    let removed = 0;
    // 视图快照同步收缩（filter 产出新表，不反噬调用方数组）：窗口重挂的取数序保持，
    // 防止已删条目被重挂复活成灰卡；删除落在已回收头部时窗口起点随视图同步前移
    if (this.#viewItems && idSet.size) {
      const trimmed = this.#headTrim;
      let headHits = 0;
      let i = 0;
      const kept = [];
      for (const w of this.#viewItems) {
        if (idSet.has(w[this.#itemKey])) {
          if (i < trimmed) headHits++;
        } else {
          kept.push(w);
        }
        i++;
      }
      this.#viewItems = kept;
      if (headHits) {
        this.#headTrim = Math.max(0, this.#headTrim - headHits);
        const padBefore = this.#headPad;
        this.#syncHeadPad();
        // 回收区删除是 #insertAboveWindow 的对偶：padding-top 随 #headTrim 收缩、窗口内容
        // 整体上移，不补偿会把视口推向下方（整屏跳走）。浏览器滚动锚定只对节点级增删生效，
        // padding 收缩不触发补偿（实测 scrollTop 原样保留）；按占位差值反补，保持视口内
        // 同一批卡原位（未跨行时 Δ=0 自动 no-op）
        const padShrink = padBefore - this.#headPad;
        if (padShrink > 0) {
          dom.mainGrid.scrollTop = Math.max(0, dom.mainGrid.scrollTop - padShrink);
          noteProgrammaticScroll();
        }
      }
    }
    if (idSet.size) {
      // 单遍化批量删除：先摘 itemMap 记 known 集，再单遍 #slots 收集命中卡——替代
      // per-id querySelector + slots.indexOf 的 O(id数×(挂载数+槽位数)) 双重扫描
      //（万级批量删除的主线程成本集中于此）。#slots 与容器子节点同构（各挂载路径
      // 均同步 push），单遍扫描即可覆盖全部已挂卡
      const knownIds = new Set();
      for (const id of idSet) {
        if (this.#itemMap.delete(id)) knownIds.add(id);
      }
      const hitCards = [];
      for (const card of this.#slots) {
        if (idSet.has(card.dataset[this.#itemKey])) hitCards.push(card);
      }
      // 槽位表一次性重建（替代逐卡 indexOf+splice）：与域数组同步收缩，预铺回填的
      // 对齐关系依赖两侧同构
      if (hitCards.length) {
        this.#slots = this.#slots.filter((card) => !idSet.has(card.dataset[this.#itemKey]));
      }
      for (const card of hitCards) {
        this.#detachSlot(card);
        removed++;
      }
      // known 但无连接卡的 id（拼装窗口内被对账丢弃、永不占槽）同样计入：
      // #totalSlots 必须随真实条目数一起收缩，已知总量不得大于数据规模
      const hitIds = new Set(hitCards.map((card) => card.dataset[this.#itemKey]));
      for (const id of knownIds) {
        if (!hitIds.has(id)) removed++;
      }
    }
    // 预铺目标与 #slots 同步收缩：下界取**视图系剩余条目数**，不是窗口系 #slots.length
    //（#slots.length ≤ 窗口容量/硬上限，窗口态下会减穿制造「已窗口化却报非窗口化」的错位）
    if (removed) {
      const remaining = this.#viewItems ? this.#viewItems.length : 0;
      this.#totalSlots = Math.max(remaining, this.#totalSlots - removed);
    }
    // 删除使余量行变化：尾部占位同步重算（封闭视图）
    if (removed) this.#syncTailReserve();
    const known = Math.min(this.#totalSlots, this.#viewItems ? this.#viewItems.length : 0);
    const capacity = this.#windowCapacity();
    // 窗口与剩余规模失配：即时重挂，不依赖滚动事件（容器可能已无高度、事件收不到）。
    // 预铺拼装进行中（#chunkRaf）不重挂——与 buildChunk 双写 #slots 会交错，交给收尾
    // #finishRender → #scheduleCatchUp → #syncWindow 的同款不变量收口
    if (removed && known > 0 && !this.#chunkRaf) {
      if (known <= capacity) {
        // 剩余缩到非窗口化规模：窗口必须归零（#headTrim===0）并从顶部铺满，
        // 否则头部回收区只剩 padding-top，上滚即整屏空白（无卡无骨架）
        if (this.#headTrim > 0) this.#remountWindow(0);
      } else if (this.#slots.length === 0) {
        // 窗口被批量掏空（剩余仍超上限）：按当前视口行重挂
        const cols = this.#layoutCols;
        const rowH = this.#rowH();
        if (cols && rowH > 0) {
          const viewRows = Math.max(1, Math.ceil(dom.mainGrid.clientHeight / rowH));
          const vr = Math.max(0, Math.floor(dom.mainGrid.scrollTop / rowH));
          this.#remountWindow(
            Math.max(0, vr - this.#windowMarginRows(viewRows)),
          );
        }
      }
    }
    // 空态按数据口径判定：窗口态下「窗口掏空」≠ 网格为空（原 children.length===0 会误报）
    if (known === 0 && this.#viewItems) {
      this.#showEmpty(this.#emptyMsg, this.#emptyHint);
    }
    // 删除会让内容整体上移、视口落到另一批行上（批量移动/删除后无滚动事件、浏览器对
    // padding 收缩也不锚定补位的实测场景）：变更完成后下一帧统一收口窗口与占位
    if (removed && !this.#chunkRaf) this.#scheduleCatchUp();
    if (removed) store.notify("grid-order-changed");
  }

  // 中止未完成的分块渲染（域切换时调用，防止旧域骨架卡/observer 残留到共享容器）
  abortRender() {
    this.stopAllMedia();
    cancelAnimationFrame(this.#chunkRaf);
    this.#chunkRaf = 0;
    this.#resetRenderState(new Map());
  }

  // 渲染/中止共用的状态重置：断开填充观察器、清空填充队列/分帧 id
  #resetRenderState(itemMap) {
    if (this.#observer) {
      this.#observer.disconnect();
      this.#observer = null;
    }
    this.#observerMargin = "";
    this.#pendingAppends = [];
    this.#pendingFills = [];
    this.#pendingInserts = [];
    cancelAnimationFrame(this.#settleRaf);
    this.#settleRaf = 0;
    this.#settleLastEpoch = 0;
    cancelAnimationFrame(this.#resizeRafId);
    this.#resizeRafId = 0;
    // 尾部占位随 wipe 清除（inline style 不随 innerHTML 重置，必须显式还原）
    this.#tailReserve = 0;
    this.#reserveRowH = 0;
    this.#reserveKey = "";
    this.#resizeAnchor = null;
    this.#skipWindowOnce = false;
    this.#headTrim = 0;
    this.#headRows = 0;
    this.#headPad = 0;
    this.#remounting = false;
    this.#layoutCols = 0;
    this.#layoutCardW = 0;
    this.#container.style.paddingBottom = "";
    this.#container.style.paddingTop = "";
    this.#slots = [];
    this.#totalSlots = 0;
    this.#viewItems = null;
    this.#itemMap = itemMap;
    cancelAnimationFrame(this.#drainRafId);
    this.#drainRafId = 0;
    this.#fillQueue = [];
    // 整表重置后快滚冻结态作废：冻结的前提（在途的滚动窗口、积压的填充）已随重置消失，
    // 留着会让重渲后的首屏填充被一个再没人解除的标志挡住
    this.#scrollFast = false;
  }

  #showEmpty(msg, hint) {
    dom.emptyState.classList.remove("hidden");
    dom.emptyState.querySelector("p").textContent = msg;
    dom.emptyState.querySelector(".empty-hint").textContent = hint;
    this.#container.classList.add("hidden");
  }

  #getSkeletonTemplate() {
    return document.getElementById(
      this.#skeletonClass.replace(/-([a-z])/g, (_, c) => c.toUpperCase()) + "Template",
    );
  }

  #clonePlaceholder(skelTmpl) {
    return skelTmpl.content.cloneNode(true).firstElementChild;
  }

  #cloneSkeleton(skelTmpl, item) {
    const card = this.#clonePlaceholder(skelTmpl);
    card.dataset[this.#itemKey] = item[this.#itemKey];
    return card;
  }

  // 填充圈：活动窗口最多几百张，全量 observe 的 computeIntersections 成本可接受；
  // 不再用哨兵分圈——那套是为“上万骨架”准备的，当前窗口下 A/B 无差异。
  // 观察器非空同时是「实例活跃」的判据（改宽落笔、停稳收口、快滚判定都据此门控，
  // abortRender 断开）：render 对非空视图总是先建好它，不能等到有骨架入队——整屏都是
  // 复用的已填充卡时没有骨架，观察器会一直缺位
  #ensureFillObserver() {
    if (this.#observer) return;
    this.#observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const card = entry.target;
          // 占位卡（预铺未回填）保持观察不摘除：回填后带内由 fillSlots 主动入队、
          // 滚近再入带时由此处正常触发填充；若在此 unobserve 将永不填充
          const key = card.dataset[this.#itemKey];
          if (!key || !this.#itemMap.has(key)) continue;
          this.#observer.unobserve(card);
          this.#enqueueFill(card);
        }
      },
      // root 必须显式传 #mainGrid（滚动容器）：预填带（OBSERVER_ROOT_MARGIN）必须相对滚动口
      // 自身矩形展开——隐式根=文档视口时，rootMargin 会被 #mainGrid 作为祖先滚动容器的裁剪盒
      // 抵消，预填带塌缩到滚动口边缘，卡片入画前不预填（sidebar 同款规则见 sidebar.js）
      { root: dom.mainGrid, rootMargin: config.OBSERVER_ROOT_MARGIN },
    );
    this.#observerMargin = config.OBSERVER_ROOT_MARGIN;
  }

  // 填充圈观察：活动窗口最多几百张，一次性把本批骨架交给 IO；不再按 50 个一圈
  // 用哨兵续接——那是为“上万骨架”准备的，当前窗口下实测无收益。
  #observeNewSkeletons(nodes) {
    if (!nodes.length) return;
    this.#ensureFillObserver();
    for (const node of nodes) this.#observer.observe(node);
  }

  // 快滚判定与停稳基准：判定必须在 scroll 事件时刻完成（本帧 vs 上帧 scrollTop）——
  // rAF 侧的读取者（catchUp / 停稳轮询 / 填充 drain）一律不推进基准，否则一帧内的第二位
  // 读者必得 delta 0 而逐帧误判停稳：快滚冻结被打断、#refillBand 每帧空转、积压卡被反复丢弃。
  // 程序化写入（noteProgrammaticScroll 标记内）不参与判定，也不打断既有快滚态——用户
  // 正在拖拽时的占位补偿不应释放冻结；基准 #lastScrollTop 仍照常推进
  #onGridScroll() {
    const st = dom.mainGrid.scrollTop;
    const prog = programmaticScroll;
    const programmatic =
      Boolean(prog) &&
      performance.now() - prog.at <= config.PROGRAMMATIC_SCROLL_WINDOW_MS &&
      Math.abs(st - prog.value) <= 1;
    if (!programmatic) {
      // 仅活跃网格（有填充观察器）判定快滚：非活跃实例没有可冻结的填充，也不应带着冻结标志
      this.#scrollFast =
        Boolean(this.#observer) &&
        Math.abs(st - this.#lastScrollTop) > config.FAST_SCROLL_THRESHOLD;
    }
    this.#lastScrollTop = st;
    this.#scrollEpoch++;
    this.#scheduleSettleCheck();
    this.#scheduleCatchUp();
  }

  // 停稳收口（任意滚动，唯一通道）：每次 scroll 事件登记一帧轮询；某一帧内没有新的
  // scroll 事件即为停稳——转出快滚态、丢弃沿路积压并对视口带区直填，再收口窗口。
  // 快滚（拖拽滚动条）与滚轮平滑滚动走同一条路：后者帧间位移达不到快滚阈值，
  // #scrollFast 恒 false，但积压丢弃与带区直填同样需要
  #scheduleSettleCheck() {
    if (!this.#observer) return; // 非活跃网格（abortRender 后）无需收口
    if (this.#settleRaf) return;
    this.#settleRaf = requestAnimationFrame(() => {
      this.#settleRaf = 0;
      if (this.#settleLastEpoch !== this.#scrollEpoch) {
        // 本帧仍有新滚动事件：推进静默基准续等
        this.#settleLastEpoch = this.#scrollEpoch;
        this.#scheduleSettleCheck();
        return;
      }
      this.#scrollFast = false;
      this.#refillBand();
      this.#syncWindow();
      // 冻结期间填充 drain 只让路不轮询（见 #scheduleDrain），停稳后在这里直接起跑
      this.#drainFills();
    });
  }

  // 滚动帧收口：尾部占位与窗口维护按序收在同一个 rAF 里
  #scheduleCatchUp() {
    if (this.#scrollRafId) return;
    this.#scrollRafId = requestAnimationFrame(() => {
      this.#scrollRafId = 0;
      // 尾部占位随滚动重判（容器宽度变化——折叠侧栏/窗口拖宽——会改列数，占位高度须跟上；
      // 列数/行高/条数都没变时零测量零写入），再做窗口维护：换窗内部会按新窗口重算占位
      // 并平移 scrollTop，活动 DOM 恒定
      this.#syncTailReserve();
      this.#syncWindow();
    });
  }

  // ---------- 自适应卡宽（容差带布局） ----------
  // 列数不再由「理想卡宽 floor 取整」决定（右缘余量恒 < 一列宽，只能 justify-content
  // 均分），改为容差带内搜索：候选列数 c 的填满卡宽 w(c) = (W − (c−1)·gap) / c 随 c
  // 单调递减，可行域 w(c) ∈ [ideal×BAND_MIN, ideal×BAND_MAX]（c ∈ [lo, hi]，两端由
  // 带宽直接解出）；带内各候选均零空白，取 |w(c) − ideal| 最小者——w 恰等于 ideal 的
  // c 就是旧 floor 值，故列数相对旧值只增不减（密度不回退）。可行域外（相邻列宽差
  // 跨过整个带宽）：容差带按硬约束处理——取 hi 列并把卡宽钳到 maxW，余量交给
  // justify-content: center 均分，绝不向下破下限（破下限会让卡片小到不可读）。结果以
  // inline style 写容器：gridTemplateColumns 定列（替代样式表 auto-fill 兜底）、
  // --dy-card-actual 供 .work-card 宽高联动；容器擦除不清 inline style，跨域重渲由下一次
  // #applyLayout 以理想卡宽覆盖（--dy-card-size，当前值由「外观」设置注入；作品卡 /
  // 作者卡同一套；容差带经 sizeBand() 现取）。列数/卡宽数学只在 grid-layout.js 的
  // computeGridLayout 一份；侧边作品栏使用独立的固定卡宽设置，不再复用本布局
  #applyLayout() {
    const W = this.#container.clientWidth;
    if (W <= 0) return; // 空态隐藏：不落笔，样式表兜底继续生效
    this.#lastLayoutW = W;
    const layout = this.layoutFor(W);
    if (!layout) return;
    const { cols, cardW } = layout;
    // 列数与卡宽都没变（亚像素级改宽/重复通知）：不落笔——重写轨宽/--dy-card-actual
    // 会让整棵已挂载子树重新解析样式与布局，纯属白付
    if (cols === this.#layoutCols && cardW === this.#layoutCardW) return;
    this.#layoutCols = cols;
    this.#layoutCardW = cardW;
    const style = this.#container.style;
    style.gridTemplateColumns = `repeat(${cols}, ${cardW}px)`;
    style.setProperty("--dy-card-actual", cardW + "px");
    // 布局落笔后广播：侧边作品栏据此在容器基准宽变化时重解面板宽度（卡宽已解耦，
    // 事件载荷只保留实际卡宽供其他只读消费方）
    store.notify("grid-layout-changed", { cardW });
  }

  // 容器宽度变化入口（RO 回调）：窗口缩放/作者侧边栏拖宽。按活跃实例门控
  // ——各网格单例共享同一 #mainContainer、各自 RO 都会触发，#observer/#chunkRaf 仅活跃
  // 网格非空（render 建链、abortRender 断链），据此互斥落笔。列数变化会重排全部行：
  // 尾部占位与视口带区估算同步失效，rAF 后（新轨宽生效）统一补齐
  #onContainerResize() {
    if (!this.#observer && !this.#chunkRaf) return;
    // 只认宽度变化：本类对容器的全部写入（轨宽/上下占位/铺卡）只改高度不改宽度，
    // 自身写入的回读通知在此截断。但**本回调内一律不写**——写会改变容器尺寸，
    // 浏览器对同帧未送完的观察报「ResizeObserver loop completed with undelivered
    // notifications」；改宽落笔统一挪到下一帧 rAF（窗口缩放容忍一帧延迟，侧栏
    // 折叠/展开走 syncContainerWidth 同步路径，见 Sidebar 调用点）
    const W = this.#container.clientWidth;
    if (W <= 0 || W === this.#lastLayoutW) return;
    if (this.#resizeRafId) return;
    this.#resizeRafId = requestAnimationFrame(() => {
      this.#resizeRafId = 0;
      this.syncContainerWidth();
    });
  }

  // 容器改宽落笔（同步）：侧栏折叠/展开/拖宽等调用方在 mutate 之后直接调用，点击
  // 任务内完成「读新宽 → 落轨宽 → 补偿锚点」，避免 RO 回调内写入触发 loop 告警。
  // 锚点补偿：改宽前首测（布局已随 mutate 更新、免费）→ 落笔 → 次测即绘制前必然
  // 发生的那次重排，总重排次数不增
  syncContainerWidth() {
    if (!this.#observer && !this.#chunkRaf) return;
    const W = this.#container.clientWidth;
    if (W <= 0 || W === this.#lastLayoutW) return;
    const anchor = this.#resizeAnchor?.isConnected ? this.#resizeAnchor : this.#topVisibleCard();
    this.#resizeAnchor = null;
    const before = anchor ? anchor.getBoundingClientRect().top : 0;
    this.#applyLayout();
    // 行高随卡宽变了：头部占位先按新行高落笔（解析式，零几何读取），锚点位移
    // 由紧随的二次测量一并吸收
    this.#syncHeadPad();
    if (anchor) {
      const delta = anchor.getBoundingClientRect().top - before;
      if (Math.abs(delta) > 1) {
        dom.mainGrid.scrollTop += delta;
        noteProgrammaticScroll();
      }
    }
    // 改宽当帧不做窗口重挂：锚点补偿已把视口钉回原位，行号重算留到下一次滚动/停稳；
    // 尾部占位在紧随的 rAF 里按新列数/行高重算（写操作收在帧尾）
    this.#skipWindowOnce = true;
    this.#scheduleCatchUp();
  }

  // 外观（理想卡宽/容差带/卡片间隙）变更后强制重落布局：容器宽没变时 syncContainerWidth
  // 会被「上次落笔宽」守卫挡掉，这里先清守卫再走同一条锚点补偿路径；未活跃网格
  // （无 observer/渲染链）照旧早退，下次 render 自会按新值重算。
  // 行高 = 卡高 + 间距：改间距时列数/卡宽可能一格没变（#applyLayout 早退），而实测行高
  // 缓存按「列数×卡宽」记，必须在这里一并作废，否则滚动条总长仍按旧间距预留。
  // 作品族行高有解析式（rowHeightFor 含 CARD_GAP），作者族只能实测：先在同步路径补测
  // 一次再重落头部占位（一次性强制重排，只发生在外观保存时，不进滚动帧）
  refreshLayout() {
    this.#lastLayoutW = 0;
    this.#reserveKey = "";
    this.#reserveRowH = 0;
    this.syncContainerWidth();
    if (this.#headTrim > 0 && this.#layoutCols && this.#rowH() <= 0) {
      this.#reserveRowH = this.#measureRowH();
      this.#reserveKey = this.#layoutCols + "x" + this.#layoutCardW + "x" + config.CARD_GAP;
      this.#syncHeadPad();
    }
    this.#scheduleCatchUp();
  }

  // 「性能 → 加载」改活动 DOM 硬上限后的收口：窗口容量随之上调或下调，已挂载数可能与新
  // 容量失配（撑过容量 / 没铺满 / 已加载数落入非窗口化区间）。判定与重挂全部交给
  // #syncWindow，这里只负责触发
  refreshMountLimits(prevMountMax) {
    if (prevMountMax != null && prevMountMax === config.GRID_MOUNT_MAX) return;
    // 预铺拼装进行中 #syncWindow 自己会让路，收尾由 #finishRender 的 catch-up 统一收口
    this.#syncWindow();
    // 快滚期只做「视口出窗」的重挂、改宽当帧整体让出：补一次 catch-up，下一帧继续收口
    if (this.#skipWindowOnce || this.#scrollFast) this.#scheduleCatchUp();
  }

  // 「性能 → 滚动缓冲」变更后重建填充观察圈：IO 的 rootMargin 只在构造时读取，已建实例
  // 必须断开重建，对现有骨架一次性重观察
  refreshScrollBands() {
    if (!this.#observer || this.#observerMargin === config.OBSERVER_ROOT_MARGIN) return;
    this.#observer.disconnect();
    this.#observer = null;
    this.#observerMargin = "";
    const skeletons = [];
    for (const card of this.#container.children) {
      if (card.classList.contains(this.#skeletonClass)) skeletons.push(card);
    }
    this.#ensureFillObserver();
    this.#observeNewSkeletons(skeletons);
    this.#scheduleCatchUp();
  }

  // 当前行高（改宽后也有效）：优先解析式（works 族），其次实测缓存（行高与卡宽无关
  // 的域，followings）——全量已挂载时尾部占位关闭，但窗口重挂仍需要行高
  #rowH() {
    return this.rowHeightFor(this.#layoutCardW) || this.#reserveRowH;
  }

  // 当前窗口容量（卡数）：视口行数 + 上下各 GRID_WINDOW_SCREENS 屏，再乘列数，
  // 最后以 GRID_MOUNT_MAX 硬封顶。行高/列数未就绪（空态）时回退硬上限，
  // 保持「非窗口化」旧行为；作者域首段进 DOM 后由 #resolveWindowCapacity 收到真实容量。
  #windowCapacity() {
    const cols = this.#layoutCols;
    const rowH = this.#rowH();
    if (!cols || rowH <= 0) return config.GRID_MOUNT_MAX;
    // 主网格隐藏/首帧无高度时按 900 参考视口算，避免容量塌成 1 行
    const viewportH = dom.mainGrid.clientHeight || 900;
    const viewRows = Math.max(1, Math.ceil(viewportH / rowH));
    const rows = this.#windowMarginRows(viewRows) * 2 + viewRows;
    return Math.min(config.GRID_MOUNT_MAX, rows * cols);
  }

  // 首段卡已进 DOM、行高可测时解析一次真实窗口容量：作者域 rowHeightFor 返回 0，
  // 必须等首批卡落笔后才能量；works 族解析式已有值，此处不会改变结果。
  // 量到后写回 #reserveRowH/#reserveKey，后续尾部占位与重挂共用同一行高。
  #resolveWindowCapacity() {
    if (this.#rowH() <= 0) {
      const measured = this.#measureRowH();
      if (measured > 0) {
        this.#reserveRowH = measured;
        this.#reserveKey = this.#layoutCols + "x" + this.#layoutCardW + "x" + config.CARD_GAP;
      }
    }
    return this.#windowCapacity();
  }

  // 头部占位落笔：行数按当前列数重算（窗口起点可能不在新列数的行边界上，向上取整），
  // 行高取自 #rowH——全程零几何读取，改宽当帧不新增重排
  #syncHeadPad() {
    if (this.#headTrim <= 0) {
      this.#headRows = 0;
      if (this.#headPad !== 0) {
        this.#headPad = 0;
        this.#container.style.paddingTop = "";
      }
      return;
    }
    const cols = this.#layoutCols;
    if (!cols) return;
    const rowH = this.#rowH();
    if (rowH <= 0) return;
    const rows = Math.ceil(this.#headTrim / cols);
    const pad = Math.round(rows * rowH);
    this.#headRows = rows;
    if (pad !== this.#headPad) {
      this.#headPad = pad;
      this.#container.style.paddingTop = pad + "px";
    }
  }

  // 改宽锚点兜底：视口内最上方卡片。子节点按行序纵向单调（骨架/完整卡同格同高），
  // 二分定位后取第一张。只在 RO 回调内调用——彼时布局洁净，读取不触发强制重排
  #topVisibleCard() {
    const children = this.#container.children;
    if (!children.length) return null;
    const bandTop = dom.mainGrid.getBoundingClientRect().top;
    let lo = 0;
    let hi = children.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (children[mid].getBoundingClientRect().bottom <= bandTop + 4) lo = mid + 1;
      else hi = mid;
    }
    return children[lo] || null;
  }

  // 实测行高（列数/卡宽/间距任一变化后唯一可靠来源）：优先取首行与第二行首卡的 top 差，
  // 单行未满时退回「首卡高 + rowGap」（CSS 变量兜底到 config.CARD_GAP）。
  // 调用方须在布局洁净时调用（RO 回调之后、或设置保存的一次性强制重排），避免额外重排
  #measureRowH() {
    const children = this.#container.children;
    const cols = this.#layoutCols;
    if (!cols || !children.length) return 0;
    const first = children[0];
    const firstTop = first.getBoundingClientRect().top;
    let rowH = 0;
    if (children.length > cols) rowH = children[cols].getBoundingClientRect().top - firstTop;
    if (rowH <= 0) {
      const gap = parseFloat(getComputedStyle(this.#container).rowGap) || config.CARD_GAP;
      rowH = first.getBoundingClientRect().height + gap;
    }
    return rowH;
  }

  // 尾部占位同步：按「已加载行数 − 已挂行数」写容器 padding-bottom——纯 style 写入、
  // 零卡片追加（大 M 下每次容器追加都是全网格重排，实测单次可达数百 ms，禁用
  // 「预挂余量」路线）。重挂铺卡后占位等量收缩，净高恒定。占位只覆盖**已加载**条目
  // （known = min(总数, 快照长度)）：未加载的尾部保持滚动不可达，杜绝「远跳落进空白」；
  // 已加载未挂载的条目滚近由整窗重挂铺真卡。渐进加载期 known 随页到达增长，滚动条
  // 总长与旧「边加载边追加」一致、done 时不跳变。列数取 #applyLayout 落笔值、行高
  // 跨行实测一次并按「列数×卡宽×间距」缓存（域无关，兼容两域卡尺寸）；单行未满不预留
  #syncTailReserve() {
    const container = this.#container;
    const slots = this.#slots.length;
    const known = Math.min(this.#totalSlots, this.#viewItems ? this.#viewItems.length : 0);
    // 窗口末条对应的视图下标：窗口外（头部回收）的行也要算进已挂行数
    const mountedEnd = this.#headTrim + slots;
    if (slots === 0 || known <= mountedEnd) {
      // 只清占位，不清行高缓存（#reserveRowH）：窗口重挂依赖它——全量已挂载时若把行高
      // 清零，窗口就再也收不回来（活动 DOM 停在全量）
      if (this.#tailReserve !== 0) {
        this.#tailReserve = 0;
        container.style.paddingBottom = "";
      }
      return;
    }
    const children = container.children;
    const n = children.length;
    // 列数取 #applyLayout 落笔值（与 inline 轨宽同源）；未落笔（空态）不预留
    const cols = this.#layoutCols;
    if (!cols || n === 0) return;
    // 几何按布局缓存：列数/卡宽/间距不变时行高恒定，滚动帧零读取（原先每帧扫首行至多
    // 64 张 gBCR）；改宽/改间距后 key 变化才重测一次，那一次落在 RO 回调已强制过的布局之后，
    // 不新增重排
    const key = cols + "x" + this.#layoutCardW + "x" + config.CARD_GAP;
    if (this.#reserveKey !== key || this.#reserveRowH <= 0) {
      this.#reserveRowH = this.#measureRowH();
      this.#reserveKey = key;
    }
    if (this.#reserveRowH <= 0) return; // 单行未满且卡高不可测：不预留
    const mountedRows = Math.ceil(slots / cols);
    const totalRows = Math.ceil(known / cols);
    const reserve = Math.max(0, Math.round((totalRows - this.#headRows - mountedRows) * this.#reserveRowH));
    if (reserve !== this.#tailReserve) {
      this.#tailReserve = reserve;
      container.style.paddingBottom = reserve > 0 ? reserve + "px" : "";
    }
  }

  // ---------- 活动 DOM 窗口（头部回收 + 整窗重挂） ----------
  // 上下对称的窗口余量统一换算为行：同一设置乘视口行数，最小 8 行，避免小数值时
  // 上下实际余量因各自最小行数保护而不一致。
  #windowMarginRows(viewRows) {
    return Math.max(8, Math.ceil(viewRows * config.GRID_WINDOW_SCREENS));
  }

  // 视口离开窗口舒适带时，把窗口整块重挂到视口位置：窗口外条目只留 padding 占位，
  // 滚动空间（headPad + 窗口高度 + tailPad = 总行数 × 行高）保持不变，scrollTop 无需
  // 修正。活动 DOM 恒定后，改一次卡宽 / 删除的 O(N) 成本全部以窗口为分母。
  // 调用点：滚动帧（#scheduleCatchUp）、停稳收口（#scheduleSettleCheck）、活动上限变更
  // （refreshMountLimits）。
  // 快滚期只在「视口已完全离开窗口」（否则会露出占位空白）时重挂，其余情况保持冻结
  #syncWindow() {
    if (this.#remounting || this.#chunkRaf) return;
    if (this.#skipWindowOnce) {
      this.#skipWindowOnce = false;
      return;
    }
    const cols = this.#layoutCols;
    const rowH = this.#rowH();
    const snapshot = this.#viewItems;
    if (!cols || rowH <= 0 || !snapshot) return;
    // 可挂载/可滚动的宇宙 = **已加载条目**（known），不是首页 total：分页中断、或组计数
    // 与实际页数据不一致时，用 total 会让窗口冲进「没有数据的尾部」——整屏占位骨架，
    // 且每重挂一次就把滚动空间再往前推一段（表现为永无止境地滚）。未加载尾部保持
    // 不可达，页到达后 known 增长（与 #syncTailReserve 同一口径）
    const total = Math.min(this.#totalSlots, snapshot.length);
    const capacity = this.#windowCapacity();
    // 非窗口化态的不变量是「从顶铺满」：已加载数 ≤ 窗口容量时头部不得有回收区（只剩
    // padding-top，上滚即整屏空白——无卡无骨架），尾部也不得欠铺
    if (total <= capacity) {
      if (this.#headTrim > 0 || this.#slots.length < total) this.#remountWindow(0);
      return;
    }
    const grid = dom.mainGrid;
    const viewRows = Math.max(1, Math.ceil(grid.clientHeight / rowH));
    const vr = Math.max(0, Math.floor(Math.max(0, grid.scrollTop) / rowH));
    const mountedRows = Math.ceil(this.#slots.length / cols);
    const totalRows = Math.ceil(total / cols);
    // 活动上限被调低时，窗口可能装不下完整的 5 屏余量：按实际窗口行数收窄上下余量，
    // 保证视口始终落在窗口内。否则 topGuard/botGuard 会把一个装不下的窗口判成出窗，
    // 每帧重挂一次（低上限 + 多列时必现）。
    const maxPre = Math.max(1, Math.floor((mountedRows - viewRows) / 2));
    const pre = Math.min(this.#windowMarginRows(viewRows), maxPre);
    const post = pre;
    const clampRow = (row) => Math.max(0, Math.min(totalRows - 1, row));
    // 窗口是否已铺到「已加载末尾」：视口底越过文档末行属正常（下方是空白），不算出窗
    const windowEndRow = this.#headRows + mountedRows;
    const atTail = windowEndRow >= totalRows;
    const inside =
      vr >= this.#headRows && Math.min(vr + viewRows, totalRows) <= windowEndRow;
    if (!inside) {
      // 视口已落在占位区（拖拽滚动条/远跳）：必须立即重挂，否则整屏空白
      const target = clampRow(vr - pre);
      if (target !== this.#headRows) this.#remountWindow(target);
      return;
    }
    if (this.#scrollFast) return;
    // 窗口规模与当前容量失配：撑过容量（上限调低 / 列数变多）要收回，没铺满（批量删除、
    // 上限调高 / 列数变少之后）要补齐——都按视口位置重挂到满窗
    const full = Math.min(capacity, total - this.#headTrim);
    if (this.#slots.length !== full) {
      this.#remountWindow(clampRow(vr - pre));
      return;
    }
    // 舒适带留半幅滞回：改宽/小幅滚动引起的行列漂移不触发重建。
    // 窗口已到末尾时下方没有可预铺的内容：继续下滚不再重挂（否则每滚一行 target 就
    // +1 → 逐行整窗重建，活动卡在视口内反复回退骨架——用户感知的「滚动闪烁」）。
    // 上滚越过 topGuard 仍会重挂（需要补上方 pre 余量）
    const topGuard = this.#headRows + Math.floor(pre / 2);
    const botGuard = atTail ? Infinity : windowEndRow - Math.floor(post / 2);
    if (vr >= topGuard && vr + viewRows <= botGuard) return;
    const target = clampRow(vr - pre);
    if (target === this.#headRows) return; // 已在最优位置（列表头部）：不空转重挂
    this.#remountWindow(target);
  }

  // 换窗：把窗口挪到 startRow（视图行号，行对齐），铺至多「窗口容量」张卡（硬上限
  // GRID_MOUNT_MAX 再封一次），头部占位按行补齐，并按「占位差值 − 行差」平移 scrollTop。
  // 换窗是增量执行的（#slideWindow）：新旧窗口重叠区的卡原地不动，只摘离开的头尾、
  // 铺进入的头尾。整窗 replaceChildren 等于把搬运节点逐个摘下再插回，对全部已挂卡重付
  // 一遍拆卸与布局，是滚动期最大的单笔开销（实测约为增量的 5 倍）。
  // 无论哪条路径，已填充卡都不会回退骨架：整窗从快照重克隆会让视口内全部卡瞬间回灰，
  // 是滚动期「网格闪一下」的根因
  #remountWindow(startRow) {
    const cols = this.#layoutCols;
    const rowH = this.#rowH();
    const snapshot = this.#viewItems;
    if (!cols || rowH <= 0 || !snapshot) return;
    // 与 #syncWindow 同口径：窗口不得越过已加载条目（否则铺出永不填充的占位骨架）
    const total = Math.min(this.#totalSlots, snapshot.length);
    const totalRows = Math.ceil(total / cols);
    const row = Math.max(0, Math.min(startRow, Math.max(0, totalRows - 1)));
    const start = row * cols;
    const count = Math.min(this.#windowCapacity(), Math.max(0, total - start));
    // 换窗前的头部占位/起点行：换窗后据此精确平移 scrollTop
    const oldHeadPad = this.#headPad;
    const oldRow = this.#headRows;
    this.#remounting = true;
    try {
      const added = this.#slideWindow(start, count);
      if (added) this.#observeNewSkeletons(added);
      else this.#rebuildWindow(start, count);
      this.#headTrim = start;
      this.#headRows = row;
      this.#headPad = row * rowH;
      this.#container.style.paddingTop = this.#headPad > 0 ? this.#headPad + "px" : "";
      // 尾部占位按新窗口重算（headRows 已计入）
      this.#syncTailReserve();
      // 视口精确平移：卡片整体位移 = 新头部占位 − 旧头部占位 − 行差 × 行高，按该差值
      // 调 scrollTop 可保持视口内同一批卡原位（像素级）——只依赖 padding 保持位置会
      // 随虚拟行数累积行高舍入误差（实测约 1600 行偏 50px），按整行重钉又会丢掉行内偏移
      const shift = this.#headPad - oldHeadPad - (row - oldRow) * rowH;
      if (Math.abs(shift) > 0.5) {
        dom.mainGrid.scrollTop += shift;
        noteProgrammaticScroll();
      }
    } finally {
      this.#remounting = false;
    }
  }

  // 增量换窗的执行体：摘掉离开窗口的头尾、给新进入的头尾铺卡，重叠区原地保留——
  // 不脱 DOM、不重新插入，已填充卡的封面/媒体状态与观察器登记全部保留。
  // 返回新进入窗口的卡（交给填充圈）；重叠区与快照对不上时不动 DOM、返回 null，
  // 由调用方退回 #rebuildWindow 自愈
  #slideWindow(start, count) {
    const snapshot = this.#viewItems;
    const slots = this.#slots;
    const head = this.#headTrim;
    // 新旧窗口的重叠段（视图下标系）：[overlapStart, overlapEnd)
    const overlapStart = Math.max(head, start);
    const overlapEnd = Math.min(head + slots.length, start + count);
    const leadRemove = Math.min(slots.length, Math.max(0, overlapStart - head));
    const keep = Math.max(0, overlapEnd - overlapStart);
    const trailRemove = slots.length - leadRemove - keep;
    const trailFrom = Math.max(overlapEnd, start);
    const trailAdd = start + count - trailFrom;
    const leadAdd = count - keep - trailAdd;
    // 对齐校验：保留区的槽位必须与快照按位对应（insertItems / removeItems / fillSlots
    // 共同维护「槽位 i ↔ 快照 headTrim + i」）。对不上说明口径意外——硬保留会把错位的卡
    // 留在页面上，宁可整窗重建。无条目 / 已出册的槽位对应无键占位卡
    for (let i = 0; i < keep; i++) {
      const item = snapshot[overlapStart + i];
      const expected =
        item && this.#itemMap.has(item[this.#itemKey]) ? String(item[this.#itemKey]) : "";
      if ((slots[leadRemove + i].dataset[this.#itemKey] || "") !== expected) return null;
    }
    const container = this.#container;
    const skelTmpl = this.#getSkeletonTemplate();
    const added = [];
    // 新进入窗口的卡：快照覆盖且仍在册的落键控骨架，否则落无键占位卡
    const buildRange = (from, n) => {
      const frag = document.createDocumentFragment();
      for (let i = 0; i < n; i++) {
        const item = snapshot[from + i];
        const card =
          item && this.#itemMap.has(item[this.#itemKey])
            ? this.#cloneSkeleton(skelTmpl, item)
            : this.#clonePlaceholder(skelTmpl);
        added.push(card);
        frag.appendChild(card);
      }
      return frag;
    };
    for (let i = 0; i < leadRemove; i++) this.#detachSlot(slots[i]);
    for (let i = slots.length - trailRemove; i < slots.length; i++) this.#detachSlot(slots[i]);
    const next = slots.slice(leadRemove, leadRemove + keep);
    if (leadAdd) container.insertBefore(buildRange(start, leadAdd), next[0] || null);
    if (trailAdd) container.appendChild(buildRange(trailFrom, trailAdd));
    if (leadAdd) next.unshift(...added.slice(0, leadAdd));
    if (trailAdd) next.push(...added.slice(leadAdd));
    this.#slots = next;
    return added;
  }

  // 整窗重建（增量换窗的对齐校验失败时兜底）：旧窗口卡按 key 索引，新窗口逐槽取用——
  // 同键取原节点，取不到克隆骨架/占位，一次 replaceChildren 换树。换树前按 render 的
  // 收尾纪律断开观察器、作废积压队列，换树后重新交接
  #rebuildWindow(start, count) {
    const snapshot = this.#viewItems;
    const skelTmpl = this.#getSkeletonTemplate();
    const reusable = new Map();
    for (const card of this.#slots) {
      const key = card.dataset[this.#itemKey];
      if (key) reusable.set(key, card);
    }
    this.stopAllMedia();
    if (this.#observer) {
      this.#observer.disconnect();
      this.#observer = null;
    }
    this.#observerMargin = "";
    this.#fillQueue = [];
    const frag = document.createDocumentFragment();
    const nodes = [];
    const skeletonNodes = [];
    for (let i = 0; i < count; i++) {
      const item = snapshot[start + i];
      const itemKey = item ? item[this.#itemKey] : null;
      // dataset 键恒为字符串：数值型 id 归一后与旧卡索引对齐
      let card = itemKey != null ? reusable.get(String(itemKey)) : null;
      if (card) {
        reusable.delete(String(itemKey));
      } else if (item && this.#itemMap.has(itemKey)) {
        card = this.#cloneSkeleton(skelTmpl, item);
      } else {
        card = this.#clonePlaceholder(skelTmpl);
      }
      if (card.classList.contains(this.#skeletonClass)) skeletonNodes.push(card);
      nodes.push(card);
      frag.appendChild(card);
    }
    // 未进入新窗口的旧卡随 replaceChildren 永久摘除：先走摘卡收尾（停媒体 + 注销封面
    // 屏内判定，防 IO 观察器强引用滞留旧节点）
    const kept = new Set(nodes);
    for (const card of this.#slots) {
      if (!kept.has(card)) this.stopCardMedia(card);
    }
    this.#container.replaceChildren(frag);
    this.#slots = nodes;
    this.#observeNewSkeletons(skeletonNodes);
  }

  // 摘除一张窗口卡：先停媒体（脱 DOM 后 pointerout 永不触发，游离的播放中 video 会继续
  // 出声），再注销填充观察、脱 DOM
  #detachSlot(card) {
    this.stopCardMedia(card);
    if (this.#observer) this.#observer.unobserve(card);
    card.remove();
  }

  // 快滚判定在 scroll 事件侧完成（#onGridScroll，rAF 读取者不推进基准）：
  // 快滚期间冻结一切 DOM 变更（填充挂起）——活动窗口每次变更都会打脏布局、把落点
  // 瓦片的光栅化排到主线程后面；变更冻结后 paint ops 保持有效，合成器可脱离主线程
  // 滚动显示灰骨架瓦片。快滚态下无新 scroll 事件即停稳（#scheduleSettleCheck 轮询
  // epoch 检测）：清空沿路积压的填充队列、对落点带区强制补填

  // 带区几何 + 二分定位带区起点 + 线性扫描到带区底（卡片等高成行、纵向位置单调，
  // 全程只读探测 gBCR）；对带区内每个骨架卡回调（第二参 inViewport：复用本次已读 rect
  // 判定纵向与视口相交，不额外读布局），非骨架卡跳过——停稳补填的扫描段收口于此
  #scanBand(onCard) {
    const children = this.#container.children;
    const count = children.length;
    if (!count) return;
    const margin = parseFloat(config.OBSERVER_ROOT_MARGIN) || 0;
    const gridRect = dom.mainGrid.getBoundingClientRect();
    const bandTop = gridRect.top - margin;
    const bandBottom = gridRect.bottom + margin;
    const viewTop = gridRect.top;
    const viewBottom = gridRect.bottom;
    let lo = 0;
    let hi = count;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (children[mid].getBoundingClientRect().bottom < bandTop) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < count; i++) {
      const card = children[i];
      const rect = card.getBoundingClientRect();
      if (rect.top > bandBottom) break;
      if (!card.classList.contains(this.#skeletonClass)) continue;
      onCard(card, rect.bottom > viewTop && rect.top < viewBottom);
    }
  }

  // 停稳补填：丢弃沿路积压的填充队列（为滚过去的卡补布局只会拖慢落点；丢弃前重新
  // observe，见实现内注释），对当前视口带区的带键骨架无视 observed 标记直接补填
  //（二分定位带区后线性扫描）。入队分两段：视口内骨架优先，其余保持带区文档序；
  // drain 本身仍是 FIFO——保证视窗卡不被视口上方屏外卡挤到预算后面，避免优先级倒置
  #refillBand() {
    // 丢弃沿路积压的填充队列——但积压卡入队时已 unobserve，直接清空会永久断链：
    // 滚回带区再无 IO 触发、骨架永不填充（快滚扫过的区段滞留灰卡）。丢弃前全量
    // 重新 observe 交还填充圈，恢复「滚近由 IO 触发填充」的惰性生命周期
    const backlog = this.#fillQueue;
    this.#fillQueue = [];
    if (!this.#observer) return;
    for (const card of backlog) {
      if (card.isConnected && card.classList.contains(this.#skeletonClass)) {
        this.#observer.observe(card);
      }
    }
    const visible = [];
    const rest = [];
    this.#scanBand((card, inViewport) => {
      if (!card.dataset[this.#itemKey]) return;
      // 入口处的 observer 判空已保证非空（同步循环内无失效点）
      this.#observer.unobserve(card);
      (inViewport ? visible : rest).push(card);
    });
    const refilled = visible.length + rest.length;
    for (const card of visible) this.#enqueueFill(card);
    for (const card of rest) this.#enqueueFill(card);
    if (refilled) console.debug(`[DDM] settle refill: ${refilled} cards`);
  }

  #finishRender() {
    // 整渲收尾：下一帧统一收口尾部占位与窗口维护（骨架已在挂载时一次性 observe）
    this.#scheduleCatchUp();
    // 以尾部占位把滚动条总长在首帧收敛为「已加载」终值（纯 style 写入、零追加）：
    // 已加载未挂载的条目全覆盖，未加载的尾部保持滚动不可达
    this.#syncTailReserve();
  }

  #enqueueFill(card) {
    this.#fillQueue.push(card);
    this.#scheduleDrain();
  }

  #scheduleDrain() {
    if (this.#drainRafId) return;
    this.#drainRafId = requestAnimationFrame(() => {
      this.#drainRafId = 0;
      // 快滚门控：冻结填充（变更会把活动窗口布局打脏、瓦片光栅化排队）。停稳判定只在
      // #scheduleSettleCheck 做，这里让路即可——队列非空时由停稳收口重新起跑
      if (this.#scrollFast) return;
      this.#drainFills();
    });
  }

  // 时间预算制：每帧最多花 FRAME_BUDGET_MS 填卡即让出主线程，
  // 避免首屏集中填充时单帧超预算（固定张数在低端机上仍会卡）
  #drainFills() {
    const deadline = performance.now() + config.FRAME_BUDGET_MS;
    while (this.#fillQueue.length && performance.now() < deadline) {
      this.#doFill(this.#fillQueue.shift());
    }
    if (this.#fillQueue.length) this.#scheduleDrain();
  }

  #doFill(card) {
    // 骨架类/已摘除守卫由 populateItem 统一判定，此处只保证取得到条目
    const item = this.#itemMap.get(card.dataset[this.#itemKey]);
    if (item) this.populateItem(card, item);
  }

  // 原地填充：在骨架根节点上直接构建内容，禁止换根节点——换窗按位保留节点，填过的卡
  // 随窗口留在原地，滚远后随窗口一起摘除
  populateItem(skeleton, item) {
    if (!skeleton.parentNode) return;
    if (!skeleton.classList.contains(this.#skeletonClass)) return;
    this.fillCard(skeleton, item);
    this.#cardItem.set(skeleton, item); // 复用判据：同键且同对象才搬运
  }

  #activate(event) {
    const itemEl = event.target.closest("." + this.#itemClass);
    if (!itemEl) return;
    const key = itemEl.dataset[this.#itemKey];
    const item = this.#itemMap.get(key);
    if (item) this.handleClick(event, item, itemEl);
  }

  // 子类必须实现：原地填充（不得替换根节点）
  fillCard(card, item) {
    throw new Error("子类必须实现 fillCard");
  }
  // render()/abortRender() wipe 容器前调用；含可播放媒体的子类覆写（默认无媒体）
  stopAllMedia() {}
  // 摘除单张卡之前调用（换窗 / removeItems / pruneEmptyTail / render、rebuild 丢弃旧卡）；
  // 含可播放媒体的子类覆写（作品网格同时注销封面屏内判定）
  stopCardMedia(card) {}
  handleClick(event, item, itemEl) {
    throw new Error("子类必须实现 handleClick");
  }
}
