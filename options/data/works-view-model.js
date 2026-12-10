// ---------- WorksViewModel ----------
// 搜索/筛选的数据层（自 SearchBar 迁出）：视图缓存、排序、分页模式与页对齐判据。
// state.works/followings 保持全量，网格与 Detail 统一从本类取列表；VirtualGrid 按 id
// 解析点击，不受过滤影响。视图函数返回共享缓存数组（三段流水线见 #viewCache），
// 调用方一律只读——不得原地 sort/reverse/push 返回数组，需要变更序自行拷贝。

import { dom, services, state, utils } from "../core.js";
import { authorKeyOf, buildAuthorRank, compareText, sortSavedAtDesc } from "../../shared/author-sort.js";

// 纯数字关键词额外参与 UID 匹配；昵称匹配始终生效（纯数字昵称不得被漏掉）
const UID_QUERY_RE = /^\d+$/;

// ---------- 归一化字段侧表 ----------
// 记录对象 → 小写匹配字段惰性缓存：关键词过滤每遍对每条记录做 toLowerCase 的成本
// （10 万条 × 2 字段 ≈ 20 万次字符串分配/遍）收敛为每条一次。用 WeakMap 而非往记录
// 上挂字段：记录会经 EXPORT_DATA 原样序列化，挂字段会污染导出 JSON；options 侧内容
// 更新一律整对象替换（StoreSync），旧对象连同缓存一并失效，无脏读
const lcMemo = new WeakMap();
function lcFields(w) {
  let m = lcMemo.get(w);
  if (!m) {
    m = {
      nick: (w.nickname || "").toLowerCase(),
      uidLc: w.uid == null ? "" : String(w.uid).toLowerCase(),
      ak: authorKeyOf(w), // 作者簇键（authorCount 排序口径，与 rank Map / 后台视图同源）
    };
    lcMemo.set(w, m);
  }
  return m;
}

const DEFAULT_FILTERS = Object.freeze({
  keyword: "",
  sort: "saved", // saved 保存时间 | authorCount 作者作品数（仅作品型三域）
  followingsSort: "saved", // saved 保存时间（默认）| works 作品数 | update 更新日期（仅关注/候选域）
  workType: "all", // 作品类型（仅作品型三域）：all 全部 | video 视频 | note 图集
  reverse: false, // 方向标志（false=(降) / true=(升)）：随排序下拉 token（key-desc/key-asc）一次性设定。
  // 保存时间等键由 view 段整体翻转；authorCount 的方向改在 sorted 段比较器内生效（见 getWorksView）
});

class WorksViewModel {
  // 搜索态是 UI 与数据层共享的唯一事实源：SearchBar 直接读写该对象（筛选/排序控件），
  // 本类只读它计算视图；任何字段变化都会体现在 #viewCache 的签名里
  filters = { ...DEFAULT_FILTERS };

  // 重置为默认筛选态：原地合并，保持 SearchBar 持有的对象引用不变
  resetFilters() {
    Object.assign(this.filters, DEFAULT_FILTERS);
  }

  // 视图阶段缓存（三段流水线）：base(关键词/类型过滤) → sorted(排序) → view(逆序)。
  // 各段以自身输入签名增量失效：切类型只重算 base 及其后，切排序从缓存 base 重排，
  // 切逆序只翻转一次拷贝。dataVersion（state.dataVersion，写入点自增见 core.js）是数据
  // 侧失效判据，baseSource 引用相等作冗余校验
  #viewCache = { baseKey: "", baseSource: null, base: null, sortKey: "", sorted: null, viewKey: "", view: null, pendingKey: "" };
  // authorCount 全库排名缓存：counts/rank 只依赖数据源本身（关键词只决定谁参与展示），
  // 与筛选正交。失效判据必须用 dataVersion（而非 source 引用）——作品域数组经
  // appendWorkRecord/tryHeadInsert/StoreSync 原地变更、引用不变，仅 dataVersion 自增；
  // 只看引用会让早快照（首页/首屏）算出的 rank 永久滞留，后到作品漏统计（rank 缺失→按 0
  // 排到最前，大量作者挤在顶部；已有作者计数被低估→排到中后段），表现为「作品数排序乱」。
  // source 引用保留作冗余校验
  #rankCache = { version: -1, source: null, rank: null };
  // authorCount 写入/切离时由 main.js 注入的整域重载入口（避免数据层反向依赖 app-shell）
  #reloadHandler = null;

  // 作品型三域（works/favorites/collections）与回顾域作品批次共用作品视图；
  // 回顾域作者批次走作者视图
  #isWorkRecordDomain() {
    return utils.isWorkRecordDomain();
  }

  isFilterActive() {
    // 关键词/逆序本身就是筛选；修复历史缺陷：仅关键词（默认排序）时也须返回 true，
    // 否则搜索无结果的空态会误显示通用文案
    if (this.filters.keyword.trim()) return true;
    if (this.filters.reverse) return true;
    if (this.#isWorkRecordDomain() && this.filters.workType !== "all") return true;
    return this.#isWorkRecordDomain()
      ? this.filters.sort !== "saved"
      : this.filters.followingsSort !== "saved";
  }

  // 会减少结果集条数的筛选（只给 syncCount/作者域局部 upserts 用）：
  // 排序与逆序只改变顺序、不改变条数，不能算 narrowing；否则 authorCount 降级、
  // 作者域按作品数/更新日期排序时会被误判成筛选而整刷/走昂贵视图。
  hasNarrowingFilter() {
    if (this.filters.keyword.trim()) return true;
    return this.#isWorkRecordDomain() && this.filters.workType !== "all";
  }

  // 当前分页模式：saved 走 keyset（ascending 仅保存时间升序）；authorCount 走后台
  // 作者视图游标（方向翻转作者簇，不翻转簇内）。回顾域与作者域不参与 authorCount 分页
  fetchPagingMode() {
    if (!utils.isWorkRecordDomain()) {
      return { sort: "saved", direction: "desc", ascending: false };
    }
    if (this.filters.sort === "authorCount") {
      return { sort: "authorCount", direction: this.filters.reverse ? "asc" : "desc", ascending: false };
    }
    return { sort: "saved", direction: "desc", ascending: this.filters.reverse };
  }

  // 降级专用：搜索栏仍显示“作品数”，但分页按 saved 拉取（AUTHOR_VIEW_INCOMPLETE）
  fetchSavedPaging() {
    return { sort: "saved", direction: "desc", ascending: this.filters.reverse };
  }

  syncPagingState() {
    state.pagingMode = this.fetchPagingMode();
  }

  // 页序是否与当前视图序单调一致（可逐页按视图下标续填，无需完成态整渲）：
  // saved 按 ascending 与 reverse 对齐；authorCount 要求 trusted 视图 + 方向一致。
  // 任一失配 → 静默累积 + 完成态整渲兜底
  isPageAligned(event) {
    if (!this.#isWorkRecordDomain()) return false;
    if (this.filters.sort === "authorCount") {
      return (
        event?.mode === "authorCount" &&
        event.direction === state.pagingMode.direction &&
        this.#isAuthorOrderTrusted()
      );
    }
    return event?.mode === "saved" && Boolean(event.ascending) === this.filters.reverse;
  }

  // authorCount 是否处于可信视图态（batch / detail 据此判断走本地收口还是整域重载）
  isAuthorOrderActive() {
    return state.pagingMode.sort === "authorCount" && Boolean(state.authorViewOrder);
  }

  #isAuthorOrderTrusted() {
    const order = state.authorViewOrder;
    return Boolean(
      state.pagingMode.sort === "authorCount" &&
        this.filters.sort === "authorCount" &&
        order &&
        order.domain === state.domain &&
        order.groupId === state.currentGroupId &&
        order.direction === state.pagingMode.direction,
    );
  }

  // authorCount 完整视图下是否允许本地增量摘卡：当前 trusted 视图的所有作者页均已到达、
  // 且不在分页加载中。任一不满足都必须整域重载校准（在途游标与本地顺序不可混用）
  // 顺序刻意保持稳定（不立即重排），显式切排序/分组/域时由后台作者视图恢复严格序
  isAuthorViewPatchable() {
    const order = state.authorViewOrder;
    return Boolean(
      this.#isAuthorOrderTrusted() &&
        order.complete === true &&
        !services.isGridLoading(),
    );
  }

  setReloadHandler(fn) {
    this.#reloadHandler = fn;
  }

  // 域/分组清场时释放视图缓存：#viewCache 的 base/sorted/view 可能持有旧域整段数组，
  // #rankCache.source 也会拖住旧记录。清空后下一次 getWorksView 从当前 source 重建；
  // 不清 #reloadHandler（它属于应用壳注入的长期入口）。
  resetCaches() {
    this.#viewCache = {
      baseKey: "",
      baseSource: null,
      base: null,
      sortKey: "",
      sorted: null,
      viewKey: "",
      view: null,
      pendingKey: "",
    };
    this.#rankCache = { version: -1, source: null, rank: null };
  }

  reloadForPageOrder(options) {
    if (this.#reloadHandler) return this.#reloadHandler(options);
    return undefined;
  }

  // 页级过滤（对齐模式逐页续填用）：只做关键词/类型过滤、保持页内顺序；无筛选返回原数组。
  // 页到达序已与视图序一致，过滤后仍是视图的子序列，可按下标续填
  filterPageForView(items) {
    const kw = this.filters.keyword.trim().toLowerCase();
    const typeAll = !this.#isWorkRecordDomain() || this.filters.workType === "all";
    if (!kw && typeAll) return items;
    return items.filter((w) => this.#matchWorkRecord(w, kw));
  }

  // 三段流水线（作品型三域）：base(关键词/类型) → sorted(排序) → view(逆序)。
  // 返回共享缓存数组，调用方只读
  getWorksView() {
    const s = this.filters;
    const source = state[state.domain]; // 作品型三域：数据源即当前域数组
    const kw = s.keyword.trim().toLowerCase();
    const c = this.#viewCache;
    // authorCount trusted：items 已是后台权威视图序，只做关键词/类型过滤，
    // 跳过 rank、排序与 reverse 翻转（方向已由后台作者簇顺序表达）
    if (this.#isAuthorOrderTrusted()) {
      const items = state.authorViewOrder.items;
      const baseKey = `authorCount|${state.domain}|${state.currentGroupId}|${state.authorViewOrder.direction}|${state.dataVersion}|${kw}|${s.workType}`;
      if (c.baseKey !== baseKey) {
        const needsFilter = Boolean(kw) || s.workType !== "all";
        c.base = needsFilter ? this.#filterWorkRecord(items, kw) : items;
        c.baseKey = baseKey;
        c.baseSource = items;
        c.sortKey = baseKey;
        c.viewKey = baseKey;
      }
      return c.base;
    }
    const baseKey = `${state.domain}|${state.dataVersion}|${kw}|${s.workType}`;
    if (c.baseKey !== baseKey || c.baseSource !== source) {
      c.base = this.#filterWorkRecord(source, kw);
      c.baseKey = baseKey;
      c.baseSource = source;
      c.sortKey = "";
      c.pendingKey = "";
    }
    // P1 加载期 state[domain] 只保证集合完整、不保证 savedAt 序；正常路径由 SearchBar
    // 的“加载中切排序 → reload”守卫避免。这里只做异常路径防御，防止 saved 视图错序。
    if (state.authorStatePending && s.sort === "saved") {
      const pendingKey = `${baseKey}|pending-saved`;
      if (c.pendingKey !== pendingKey) {
        console.warn("[DDM] saved view while author pending; sorting copy");
        c.base = sortSavedAtDesc(c.base);
        c.pendingKey = pendingKey;
      }
    }
    // authorCount 的内部次序含方向（作品数升/降）与固定的二级序（发布时间恒从新到旧），
    // 方向必须并入 sortKey 触发重排；其余排序键的方向仍由 view 段整体翻转
    const sortKey = `${baseKey}|${s.sort}${s.sort === "authorCount" ? `|${s.reverse}` : ""}`;
    if (c.sortKey !== sortKey) {
      c.sorted = this.#sortWorkRecord(c.base, source);
      c.sortKey = sortKey;
      c.viewKey = "";
    }
    const viewKey = `${sortKey}|${s.reverse}`;
    if (c.viewKey !== viewKey) {
      // 逆序必须拷贝后翻转：各段数组被多方共享（网格/Detail/Batch），原地 reverse 会串段。
      // authorCount 的 sorted 已是含方向的终序，再整体翻转让簇内发布时间变成从旧到新，故跳过
      const flip = s.reverse && s.sort !== "authorCount";
      c.view = flip ? [...c.sorted].reverse() : c.sorted;
      c.viewKey = viewKey;
    }
    return c.view;
  }

  // base 段：关键词 + 类型两层过滤（匹配字段走 lcFields 惰性缓存；昵称子串始终
  // 参与，纯数字关键词额外按作者 uid 匹配，行为与搜索栏提示文案严格对齐）
  #filterWorkRecord(source, kw) {
    const s = this.filters;
    let list = source;
    if (kw || (this.#isWorkRecordDomain() && s.workType !== "all")) {
      list = list.filter((w) => this.#matchWorkRecord(w, kw));
    }
    if (list === source) list = [...source]; // 无任何过滤命中：仍拷贝，视图数组与数据源物理解耦
    return list;
  }

  // 单条匹配（base 段与页级续填 filterPageForView 共用同一口径）
  #matchWorkRecord(w, kw) {
    const s = this.filters;
    if (kw) {
      // 昵称子串匹配始终生效（纯数字昵称同样可搜）；纯数字关键词额外按作者 UID
      // 精确匹配（uid 约 19 位纯数字；作品 awemeId 不参与任何关键词匹配）
      const m = lcFields(w);
      const nickHit = m.nick.includes(kw);
      if (!nickHit && !(UID_QUERY_RE.test(kw) && m.uidLc === kw)) return false;
    }
    if (this.#isWorkRecordDomain() && s.workType !== "all") {
      // 类型下拉（全部/视频/图集，默认全部）：formatWork 保证 type 只有两值
      return w.type === "note" ? s.workType === "note" : s.workType === "video";
    }
    return true;
  }

  // sorted 段：saved 序保持 bg 端返回的 savedAt 降序（本地变更原地保序，不重复排序）；
  // authorCount 序仅两层：作品数量随方向升/降，簇内发布时间（Unix 秒）恒从新到旧
  #sortWorkRecord(base, source) {
    const sort = this.filters.sort;
    if (sort !== "authorCount") return base;
    // 作者作品数按全库口径统计（关键词只决定哪些条目参与展示）：
    // rank 0 = 作品数最多；默认 (降) 按 rank 升序（多→少），(升) 按 rank 降序（少→多）
    const rank = this.#authorRank(source);
    const reverse = this.filters.reverse;
    // decorate-sort-undecorate：比较键预计算成并行数组，消掉 comparator 内逐对比较的
    // 重复字符串拼接与 Map 查找（万级列表排序的主要开销）
    const dec = base.map((w) => {
      const m = lcFields(w);
      return {
        w,
        r: rank.get(m.ak) ?? 0,
        t: Number(w.createTime) || 0,
        sa: Number(w.savedAt) || 0,
        id: String(w.awemeId ?? ""),
      };
    });
    dec.sort(
      (a, b) =>
        (reverse ? b.r - a.r : a.r - b.r) ||
        b.t - a.t ||
        b.sa - a.sa ||
        (a.id < b.id ? 1 : a.id > b.id ? -1 : 0),
    );
    return dec.map((d) => d.w);
  }

  #authorRank(source) {
    // authorCount page0 的全组 counts 是权威口径；本地 fallback 时优先用它，避免
    // 只加载到部分页时 rank 缺失/低估导致作者簇位置漂移
    const order = state.authorViewOrder;
    if (
      order &&
      order.domain === state.domain &&
      order.groupId === state.currentGroupId &&
      order.counts &&
      order.counts.size > 0
    ) {
      return buildAuthorRank(order.counts);
    }
    // 失效判据 = dataVersion 且 source 引用（原地追加变更引用不变，dataVersion 是唯一可靠信号）
    if (this.#rankCache.version === state.dataVersion && this.#rankCache.source === source) {
      return this.#rankCache.rank;
    }
    const counts = new Map();
    for (const w of source) {
      const key = lcFields(w).ak;
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    const rank = buildAuthorRank(counts);
    this.#rankCache = { version: state.dataVersion, source, rank };
    return rank;
  }

  // 三段流水线（作者域：followings/candidates）：同 getWorksView，返回共享缓存数组，调用方只读
  getAuthorRecordsView() {
    const s = this.filters;
    const domain = state.domain;
    const source = state[domain];
    const kw = s.keyword.trim().toLowerCase();
    const c = this.#viewCache;
    const baseKey = `author|${domain}|${state.dataVersion}|${kw}`;
    if (c.baseKey !== baseKey || c.baseSource !== source) {
      // 无关键词也须拷贝后再排序，不得原地改动 state[domain]
      c.base = kw
        ? source.filter((f) => {
            const m = lcFields(f);
            // 昵称子串始终参与；纯数字关键词额外按 uid 子串（作者域无作品 ID 维度）
            return m.nick.includes(kw) || (UID_QUERY_RE.test(kw) && m.uidLc.includes(kw));
          })
        : [...source];
      c.baseKey = baseKey;
      c.baseSource = source;
      c.sortKey = "";
    }
    const sortKey = `${baseKey}|${s.followingsSort}`;
    if (c.sortKey !== sortKey) {
      // 作者域可选排序字段：作品数（未校准占位 0 自然沉底）/ 保存时间 savedAt（入库/列表序戳）/
      // 更新日期 lastUpdateAt（未校准 0 沉底）；同值按 uid 定序保证稳定。
      // 必须拷贝后排序、不得原地 sort base：refreshGridView 以「引用恒等 ⇒ 内容恒等」
      // 跳过重渲，原地排序会让 sorted/view 与上次渲染数组同引用（内容却已变），切排序键
      // 被误判无变化而跳过重渲；拷贝成本 O(n) 远低于排序
      const field =
        s.followingsSort === "update"
          ? "lastUpdateAt"
          : s.followingsSort === "saved"
            ? "savedAt"
            : "awemeCount";
      const decorated = c.base.map((author, i) => ({
        author,
        i,
        count: Number(author[field]) || 0,
        uid: String(author.uid ?? ""),
      }));
      decorated.sort(
        (a, b) => b.count - a.count || compareText(a.uid, b.uid) || a.i - b.i,
      );
      c.sorted = decorated.map((d) => d.author);
      c.sortKey = sortKey;
      c.viewKey = "";
    }
    const viewKey = `${sortKey}|${s.reverse}`;
    if (c.viewKey !== viewKey) {
      c.view = s.reverse ? [...c.sorted].reverse() : c.sorted;
      c.viewKey = viewKey;
    }
    return c.view;
  }

  // 结果数 K：当前过滤视图条数。N 不再展示——分组按钮（全部/当前组）已给出总量。
  // count 可由调用方注入（refreshGridView 已持有视图）；缺省经视图函数取（内部有阶段缓存）。
  // 切域/切组后首屏未到的空窗（gridPending）K 恒 0：有同源分组缓存时显示 0，
  // 无缓存才显示占位「…」；首页到达后随各刷新路径更新
  syncCount(count) {
    const gt = state.gridTotal;
    const match = gt && gt.domain === state.domain && gt.groupId === state.currentGroupId;
    if (state.gridPending) {
      dom.sbCount.textContent = match ? "0" : "…";
      return;
    }
    if (count === undefined) {
      const list = state[state.domain];
      // 无关键词/类型收窄时，state 当前分组数组长度就是 K；排序/逆序只改顺序，
      // 不能因此回退到 getWorksView() 的整数组拷贝/authorCount 整段排序
      if (!this.hasNarrowingFilter() && Array.isArray(list)) {
        count = list.length;
      } else {
        count = this.#isWorkRecordDomain()
          ? this.getWorksView().length
          : this.getAuthorRecordsView().length;
      }
    }
    dom.sbCount.textContent = String(count);
  }
}

export const worksViewModel = new WorksViewModel();
