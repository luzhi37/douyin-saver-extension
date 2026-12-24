// ---------- StoreSync ----------
// STORE_CHANGED 合并处理（自 options/main.js 迁出）：inject 侧逐件保存会连发广播，
// 而 store.notify 的渲染回调走 rAF：后台标签页 rAF 冻结，不合并的话 N 次保存会排队
// N 次「分组重算 + 全网格重载」，回扩展页首帧集中爆发——表现为「回来后任意交互都卡、
// 过一会才流畅」。隐藏期只标脏（拉数据/排队渲染都是白做），回前台由 visibilitychange
// 统一 flush 一次；可见期 300ms 去抖合并快速连发。
// 广播分两种载荷：point（带 upserts，单发保存的真实变化）与 bulk（无 upserts，循环
// 收尾等批量变化，裸载荷）。flush 时：point 走局部应用管线（已存在记录原地替换 + 单卡
// DOM 更新；新增记录按落点分流——当前视图内经网格头插原语 insertItems 原地挂载，当前
// 视图外只重算分组数字）；bulk 一律整域重载兜底，正确性优先

import { config, dom, state, store, services } from "../core.js";
import { compareSavedAtDesc } from "../../shared/author-sort.js";
import { gridRegistry } from "../grids/grid-registry.js";
import { worksViewModel } from "./works-view-model.js";
import { appShell } from "../components/app-shell.js";

// 批量取消族：不发 STORE_CHANGED，以 TASK_DONE.deletedIds 为唯一本地视图收口依据
const CANCEL_TASK_KINDS = new Set(["cancelFavorites", "cancelCollections"]);
// 单次本地摘卡 id 数上限（防御异常超大数组卡 UI）；超出走整域刷新兜底
const CANCEL_LOCAL_MAX = 50000;

class StoreSync {
  #timer = null;
  #bulkDomains = new Set();
  // domain -> Map<awemeId, { work, added }>，同 id 后到覆盖先到
  #upserts = new Map();
  // 作者域点载荷（uid 主键，不能复用 awemeId 管线）：domain -> Map<uid,{author,added}>
  #authorUpserts = new Map();
  // 分页在途期间到达的点变化（域 -> Map<awemeId, { work, added }>）：排队到本轮加载收尾
  // 再增量应用。兜底整域重载会把整屏卡推回骨架重建（封面全量重探，视口黑屏），且重载
  // 本身重启整轮分页——连续「存入」会反复命中在途守卫、反复黑屏
  #deferredUpserts = new Map();
  // 排队起点（仅诊断日志用：区分「增量即时应用」与「等整轮分页收尾」两种延迟）
  #deferredSince = 0;
  // 任务坞终态收口等待（FINISHING 行释放判据，task-dock 经 setSettleWaiter 注入的
  // waitDomainSettled 查询）：STORE_CHANGED 裸 bulk 到达即为该域登记 Promise，flush 落笔该域
  // 变更后 resolve。background 对常规写任务定案「先广播后 TASK_DONE」（core.js emitTaskDone 契约），
  // 批量取消族无 STORE_CHANGED，由 onTaskDone 在兜底整域刷新前登记或直接同步摘卡；其它未登记场景
  // （changed=0、本地摘卡完成、非当前域）查表落空立即放行
  #pendingFlushByDomain = new Map(); // domain -> { promise, resolve, flushing }
  // 作者域 bulk 后的作者 chip 刷新节流：大量循环关注/候选校准会连续广播，每次 flush
  // 都 loadAuthorUidSets + 全网格 toggle 会叠成每秒多次；固定 2s 窗口内的首次触发，
  // 后续变更只标 dirty，不重置窗口（终态最后一批最迟 2s 内刷新）
  #authorChipTimer = null;
  #authorChipDirty = false;
  // 勾选集清理回调（注入 batch.pruneRemovedSelection，避免 store-sync 反向 import batch）
  #cancelSelectionCleaner = null;

  setCancelSelectionCleaner(fn) {
    this.#cancelSelectionCleaner = typeof fn === "function" ? fn : null;
  }

  // 批量取消族本地收口：后台已按 deletedIds 完成落库，本消息必须在 taskDock.onDone 之前调用。
  // 只处理当前视图域（非当前域不碰 state[domain] 与 authorViewOrder，切域时从 IDB 重拉最新数据）：
  // - 安全视图（saved 或完整可信 authorCount）原位摘除并保留作者数顺序与未删项勾选，不整域重载；
  // - deletedIds 缺失/超阈值/authorCount 未达可信可修补态时，登记一次整域刷新并由 #ensureFlushEntry
  //   挂入 #pendingFlushByDomain，紧随其后的 taskDock.onDone 经 waitDomainSettled 等刷新落笔再翻终态。
  onTaskDone(message) {
    if (!message || !CANCEL_TASK_KINDS.has(message.kind)) return;
    const domain = message.domain;
    if (domain !== "favorites" && domain !== "collections") return;
    if (domain !== state.domain) return;

    const raw = Array.isArray(message.deletedIds) ? message.deletedIds : null;
    const idSet = new Set();
    if (raw) for (const id of raw) idSet.add(String(id));

    const authorOrder = worksViewModel.isAuthorOrderActive();
    const patchable = !authorOrder || worksViewModel.isAuthorViewPatchable();

    // 勾选清理先行：无论本地摘卡还是兜底重载，已删 id 都不能留在 selectedIds 形成幽灵计数；
    // 失败保留项不在 idSet 中，勾选自然保留。
    if (idSet.size > 0 && this.#cancelSelectionCleaner) {
      this.#cancelSelectionCleaner(idSet);
    }

    if (!raw || raw.length > CANCEL_LOCAL_MAX || !patchable) {
      this.#bulkDomains.add(domain);
      this.#ensureFlushEntry(domain);
      this.#schedule();
      return;
    }
    if (idSet.size === 0) {
      store.refreshGroups();
      return;
    }

    store.removeWorkRecordSilent(domain, idSet, {
      preserveAuthorOrder: authorOrder && patchable,
    });
    gridRegistry.forDomain(domain).removeItems(idSet);
    worksViewModel.syncCount();
    store.refreshGroups();
    // 不发 "work-removed-locally"：该通知仅服务 works 域详情顺延，favorites/collections 详情保持既有行为
  }

  // 消息入口：point 载荷仅当前域接收（域不匹配直接丢弃——切域时自然整刷，且跨域回声
  // 就此零成本）；bulk 一律登记并重排 flush
  onStoreChanged(message) {
    if (Array.isArray(message.upserts) && message.upserts.length > 0) {
      const isAuthorDomain = config.AUTHOR_RECORD_DOMAINS.includes(message.domain);
      if (isAuthorDomain) {
        // 作品型三域正在显示：作者域成员/档案变了，按既有 2s 节流刷新作者 chip；
        // 作者域记录主键是 uid，不能进入下面按 awemeId 取键的作品域管线
        if (config.WORK_RECORD_DOMAINS.includes(state.domain)) this.#scheduleAuthorChipRefresh();
        if (message.domain !== state.domain) return;
        const addedIds = new Set((message.addedIds || []).map(String));
        const map = this.#authorUpserts.get(message.domain) || new Map();
        for (const author of message.upserts) {
          map.set(String(author.uid), { author, added: addedIds.has(String(author.uid)) });
        }
        this.#authorUpserts.set(message.domain, map);
        this.#schedule();
        return;
      }
      if (message.domain !== state.domain) return;
      const entries = this.#upserts.get(message.domain) || new Map();
      for (const up of message.upserts) {
        entries.set(String(up.awemeId), { work: up, added: (message.addedIds || []).includes(up.awemeId) });
      }
      this.#upserts.set(message.domain, entries);
    } else {
      this.#bulkDomains.add(message.domain);
      // 终态收口等待登记（任务族广播均为裸 bulk）：先于 TASK_DONE 到达，onDone 查表命中
      this.#ensureFlushEntry(message.domain);
    }
    this.#schedule();
  }

  // 隐藏期只标脏；可见期 300ms 去抖合并快速连发
  #schedule() {
    if (document.hidden) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.#flush(), 300);
  }

  // 回前台统一 flush 一次（无待处理变化立即返回）
  flushIfPending() {
    if (this.#bulkDomains.size || this.#upserts.size || this.#authorUpserts.size) {
      return this.#flush();
    }
    return Promise.resolve();
  }

  // 登记终态收口等待条目（同域多次广播合并复用同一 Promise）。在途 flush（flushing=true）
  // 的本轮重载读库早于新到写入，不得复用——新登记建新条目，由下一轮 flush 放行
  #ensureFlushEntry(domain) {
    const cur = this.#pendingFlushByDomain.get(domain);
    if (cur && !cur.flushing) return cur;
    let resolve;
    const promise = new Promise((res) => { resolve = res; });
    const entry = { promise, resolve, flushing: false };
    this.#pendingFlushByDomain.set(domain, entry);
    return entry;
  }

  // FINISHING 行释放判据：任务域 == 当前视图域且该域有未落笔的 flush → 等其 Promise；
  // 否则立即放行（changed=0 无广播 / 任务域非当前视图，本次刷新不影响可见网格）
  waitDomainSettled(domain) {
    if (domain !== state.domain) return Promise.resolve();
    return this.#pendingFlushByDomain.get(domain)?.promise || Promise.resolve();
  }

  // 作者主键集刷新尾部（三处共用）：到达后仅当仍在作品型三域时原地 patch 挂载卡作者 chip
  //（不整刷；失败降级为不显示 chip——作者域删除/移动不广播，切域刷新即兜底）
  #applyAuthorUidSets(ok) {
    if (ok && config.WORK_RECORD_DOMAINS.includes(state.domain)) {
      gridRegistry.activeWorkRecordGrid().syncAuthorFlags();
    }
  }

  // 进入作品型三域时等首屏渲染落笔后再取作者主键集（getAllKeys 与 page-0 游标并发会抢
  // IDB，实测首页往返被拖到 ~1s）：域切换与首屏初始化两处共用
  refreshAuthorUidSetsAfterFirstScreen(uidDomain, uidGroupId) {
    return services
      .whenFirstScreen(uidDomain, uidGroupId)
      .then(() => services.loadAuthorUidSets())
      .then((ok) => this.#applyAuthorUidSets(ok));
  }

  async #flush() {
    clearTimeout(this.#timer);
    // 本轮处理的正是「开拍时已登记」的变更：标记在途（TASK_DONE 到达时查询仍可命中），
    // 落笔后 resolve+移除；flush 执行中新到的 STORE_CHANGED 登记新条目并重排定时器，
    // 归下一轮放行
    const mine = [];
    for (const [domain, entry] of this.#pendingFlushByDomain) {
      if (!entry.flushing) {
        entry.flushing = true;
        mine.push([domain, entry]);
      }
    }
    const bulkDomains = new Set(this.#bulkDomains);
    const upsertsByDomain = new Map(this.#upserts);
    const authorUpsertsByDomain = new Map(this.#authorUpserts);
    this.#bulkDomains.clear();
    this.#upserts.clear();
    this.#authorUpserts.clear();
    // 同域 bulk 与点载荷并存：bulk 赢（增量/整刷收口自愈，点载荷作废）
    for (const domain of upsertsByDomain.keys()) {
      if (bulkDomains.has(domain)) upsertsByDomain.delete(domain);
    }
    for (const domain of authorUpsertsByDomain.keys()) {
      if (bulkDomains.has(domain)) authorUpsertsByDomain.delete(domain);
    }
    if (bulkDomains.has(state.domain)) store.refreshGroups();
    // 作者域变更（无点载荷）：作品型三域可见时刷新作者主键集并原地 patch 卡片作者 chip
    //（不整刷；若同批还有当前域整刷，重载后仍用更新后的集合渲染）——此时首屏必已过，
    // 无需 whenFirstScreen 错峰
    if (
      config.WORK_RECORD_DOMAINS.includes(state.domain) &&
      (bulkDomains.has("followings") || bulkDomains.has("candidates"))
    ) {
      this.#scheduleAuthorChipRefresh();
    }
    const work = [];
    for (const domain of bulkDomains) {
      if (domain !== state.domain) continue;
      // 当前域 bulk 收口：一律整域重载（point 载荷已在上面的 upserts 管线单独处理）
      console.debug(`[DDM] store-changed reload: bulk (${domain})`);
      work.push(appShell.loadDomainDataSafe());
    }
    for (const [domain, entries] of upsertsByDomain) {
      this.#applyStoreUpserts(domain, [...entries.values()]);
    }
    await Promise.all(work);
    for (const [domain, entries] of authorUpsertsByDomain) {
      this.#applyAuthorUpserts(domain, [...entries.values()]);
    }
    for (const [domain, entry] of mine) {
      entry.resolve();
      if (this.#pendingFlushByDomain.get(domain) === entry) this.#pendingFlushByDomain.delete(domain);
    }
  }

  // 作者域单条 upserts：当前域只更新/插入命中卡片，不整域 reload。
  // 排序/逆序由 getAuthorRecordsView 处理，只有关键词/类型收窄或批量模式才整刷兜底。
  #applyAuthorUpserts(domain, entries) {
    if (!entries.length) return;
    if (domain !== state.domain || !config.AUTHOR_RECORD_DOMAINS.includes(domain)) return;
    if (worksViewModel.hasNarrowingFilter() || state.batchMode) {
      appShell.loadDomainDataSafe();
      return;
    }
    const list = state[domain];
    if (!Array.isArray(list)) {
      appShell.loadDomainDataSafe();
      return;
    }

    const wanted = new Set(entries.map((e) => String(e.author.uid)));
    const found = new Map();
    for (let i = 0; i < list.length; i++) {
      const uid = String(list[i].uid);
      if (wanted.has(uid)) found.set(uid, i);
    }

    const updates = [];
    const adds = [];
    let needCounts = false;
    const currentGroup = String(state.currentGroupId || "all");
    for (const { author, added } of entries) {
      const uid = String(author.uid);
      const idx = found.get(uid);
      if (idx !== undefined) {
        list[idx] = author;
        updates.push({ uid, author });
      } else if (added) {
        if (currentGroup === "all" || String(author.groupId || "") === currentGroup) {
          adds.push(author);
        } else {
          needCounts = true; // 新增落在当前分组外，只影响分组数字
        }
      }
    }

    if (updates.length === 0 && adds.length === 0) {
      if (needCounts) store.refreshGroups();
      return;
    }

    // 先写 state 再让视图缓存失效；getAuthorRecordsView 依赖 dataVersion
    for (const author of adds) list.push(author);
    state.dataVersion++;

    const grid = gridRegistry.forDomain(domain);
    if (updates.length > 0) grid.updateCardsDOM(updates);

    if (adds.length > 0) {
      const view = worksViewModel.getAuthorRecordsView();
      const positions = adds
        .map((author) => view.indexOf(author))
        .filter((i) => i >= 0)
        .sort((a, b) => b - a); // 从后往前插，避免前面的插入改变后面的下标
      if (positions.length !== adds.length) {
        appShell.loadDomainDataSafe();
        return;
      }
      for (const pos of positions) {
        if (!grid.insertItems(pos, [view[pos]])) {
          appShell.loadDomainDataSafe();
          return;
        }
      }
      store.refreshGroups();
    }

    worksViewModel.syncCount();
  }

  // 作者 chip 刷新节流（见字段注释）：首次变更起 2s 窗口，窗口内只标 dirty；
  // 定时器触发时再检查当前域，切到作者域期间无需刷作品卡 chip
  #scheduleAuthorChipRefresh() {
    this.#authorChipDirty = true;
    if (this.#authorChipTimer) return;
    this.#authorChipTimer = setTimeout(() => {
      this.#authorChipTimer = null;
      if (!this.#authorChipDirty) return;
      this.#authorChipDirty = false;
      if (!config.WORK_RECORD_DOMAINS.includes(state.domain)) return;
      services.loadAuthorUidSets().then((ok) => this.#applyAuthorUidSets(ok));
    }, 2000);
  }

  // 点变化局部应用：逐条按「state 内已存在 / 新增落点」分流。已存在 → 原地替换 +
  // updateCardsDOM（无计数变化，零 background 往返）；新增且落在当前视图 → 头插
  //（state 同步 splice + 网格头插，零整刷）；新增且落在当前视图外 → 只重算分组数字
  //（网格不受当前视图影响）。整刷守卫只对「触及当前视图」的变化生效——全部落在视图外时，
  // 筛选/批量/详情/作者数排序都不构成整刷理由（当前网格、选区、详情快照均未变）；
  // 任一条视图内变化需整刷则整域整刷——部分应用会让 state/网格口径不一
  #applyStoreUpserts(domain, entries) {
    if (domain !== state.domain || !config.WORK_RECORD_DOMAINS.includes(domain)) return;
    let needCounts = false; // 当前视图外的新增：分组数字变了
    let needReload = false; // 头插守卫不过：整刷兜底
    const domUpdates = []; // { awemeId, work, idx }：批量卡更新的现成记录（免逐条 state.find）
    const viewAdds = []; // 落当前视图的新增（头插候选）
    // 点载荷最多 8 条：不再为一次 flush 建全量 id→下标 Map。先收集本批 wanted id，
    // 再单遍扫描 state，只记录命中的下标；未命中条目走新增分支。
    // 同 id 重复时 found 取最后一次下标，与原全量 Map 的覆盖语义一致
    const list = state[domain];
    const wanted = new Set();
    for (const { work } of entries) wanted.add(String(work.awemeId));
    const found = new Map();
    for (let i = 0; i < list.length; i++) {
      const id = String(list[i].awemeId);
      if (wanted.has(id)) found.set(id, i);
    }
    for (const { work, added } of entries) {
      const idx = found.get(String(work.awemeId));
      if (idx !== undefined) {
        domUpdates.push({ awemeId: work.awemeId, work, idx });
      } else if (added) {
        if (state.currentGroupId === "all" || work.groupId === state.currentGroupId) viewAdds.push(work);
        else needCounts = true;
      }
      // 未新增且不在 state（视图外已有记录的内容更新）：计数与网格均不受影响，跳过
    }
    // 全部落在当前视图外（或只是视图外记录的更新）：只重算分组数字。分组快照渲染已按
    // tab 结构 diff，计数变化只改文本，不重建顶栏节点
    if (viewAdds.length === 0 && domUpdates.length === 0) {
      if (needCounts) store.refreshGroups();
      return;
    }
    if (worksViewModel.isAuthorOrderActive()) {
      console.debug(`[DDM] store-changed reload: authorCount (${domain}, +${viewAdds.length})`);
      store.refreshGroups();
      appShell.loadDomainDataSafe();
      return;
    }
    // 筛选/批量/详情下点载荷的原地替换会改变可见口径：整域重载兜底
    if (
      worksViewModel.isFilterActive() ||
      state.batchMode ||
      !dom.detailOverlay.classList.contains("hidden")
    ) {
      console.debug(
        `[DDM] store-changed reload: filter/batch/detail (${domain}, +${viewAdds.length}, ~${domUpdates.length}, filter=${worksViewModel.isFilterActive()}, batch=${state.batchMode}, detail=${!dom.detailOverlay.classList.contains("hidden")})`,
      );
      store.refreshGroups();
      appShell.loadDomainDataSafe();
      return;
    }
    // 分页在途：头插与 fillSlots 落点会交错（不得绕过守卫），但也不整域重载——重载会把整屏
    // 卡推回骨架重建并重启整轮分页，连续保存会反复黑屏。变化按 id 合并排队，本轮加载收尾
    // （grid-load-idle）后再走同一增量管线
    if (services.isGridLoading()) {
      console.debug(`[DDM] store-changed deferred: grid loading (${domain}, +${viewAdds.length})`);
      this.#queueDeferredUpserts(domain, entries);
      return;
    }
    // 守卫通过后才改写 state：整刷路径由 loadDomainData 全量替换接管，避免旧记录已被
    // 改写、重载却在途的中间态
    for (const update of domUpdates) list[update.idx] = update.work;
    if (domUpdates.length > 0) {
      state.dataVersion++; // 原地替换绕过 store 封装，整批计入一次数据版本（视图缓存失效判据）
    }
    if (viewAdds.length > 0) {
      if (this.#tryHeadInsert(domain, viewAdds) === "fallback") {
        needReload = true;
      } else {
        // 头插/借道待渲渲染成功：分组计数与结果数随之收口（Shift 锚点只存 id，
        // 头插不改变已有条目的相对序，区间在新顺序下仍按点击时现算的下标正确圈选）
        store.refreshGroups();
        worksViewModel.syncCount();
      }
    }
    if (needReload) {
      console.debug(`[DDM] store-changed reload: head-insert fallback (${domain}, +${viewAdds.length})`);
      store.refreshGroups();
      appShell.loadDomainDataSafe();
      return;
    }
    if (needCounts) store.refreshGroups();
    // state 先行、DOM 后跟（updateCardsDOM 用注入的现成记录）
    gridRegistry.activeWorkRecordGrid().updateCardsDOM(domUpdates);
  }

  // 分页在途期间的点变化按 id 合并排队（同 id 后到覆盖先到）：同一作品多次保存、同批多作品都
  // 收敛为一次收尾应用；记录对象由调用方持有，排队期间不改动 store
  #queueDeferredUpserts(domain, entries) {
    const pending = this.#deferredUpserts.get(domain);
    if (!pending) this.#deferredUpserts.set(domain, new Map());
    const map = this.#deferredUpserts.get(domain);
    for (const entry of entries) map.set(String(entry.work.awemeId), entry);
    if (!this.#deferredSince) this.#deferredSince = performance.now();
  }

  // 分页收尾（grid-load-idle）补应用：逐域重走增量管线。若收尾瞬间又起了新加载，applyStoreUpserts
  // 会再次排队；切域/切组导致的域不匹配由该函数的域校验丢弃（重载自会取到最新记录）
  flushDeferredUpserts() {
    if (this.#deferredUpserts.size === 0) return;
    const pending = this.#deferredUpserts;
    this.#deferredUpserts = new Map();
    console.debug(`[DDM] store-changed deferred flushed after ${Math.round(performance.now() - this.#deferredSince)}ms`);
    this.#deferredSince = 0;
    for (const [domain, entries] of pending) {
      this.#applyStoreUpserts(domain, [...entries.values()]);
    }
  }

  // ---------- 头插收口：守卫 + 落点计算 ----------
  // 视图序比较见 shared/author-sort.js compareSavedAtDesc（savedAt 降序 → awemeId 降序），
  // 与 savedAt_id / groupId_savedAt_id 索引的 prev 遍历同序
  // 新条目落点 = 首个「严格排在新条目之后」的下标（等价元素不存在：id 全库唯一）
  #headInsertPosition(list, work) {
    let lo = 0;
    let hi = list.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (compareSavedAtDesc(work, list[mid]) < 0) hi = mid;
      else lo = mid + 1;
    }
    return lo;
  }

  // 头插尝试：state 侧逐条二分落点并同步 splice（先按视图序排序，从后往前逐条定位）。
  // 返回 "applied"（state + 网格均已就位）/ "deferred"（首页渲染排队
  // 中，state 已就位、待渲 renderCards 从 state 全量取视图随之出现）/ "fallback"
  // （守卫不过或口径意外，整刷兜底——loadDomainData 全量替换 state，口径必然归一）
  #tryHeadInsert(domain, works) {
    const grid = gridRegistry.activeWorkRecordGrid();
    // 在途分页循环：头插与其 fillSlots 落点锚定会在 rAF 窗口内交错（start 基准过期会
    // 整页写偏）；整刷重载本就会作废在途循环，口径最稳
    if (services.isGridLoading()) {
      console.debug("[DDM] head-insert fallback: grid loading");
      return "fallback";
    }
    // 快滚冻结期禁止一切 DOM 变更（与填充/换窗同一纪律）
    if (grid.isScrollFrozen()) {
      console.debug("[DDM] head-insert fallback: scroll frozen");
      return "fallback";
    }
    // 输入规模由调用方有界（applyStoreUpserts 的唯一来源：点载荷 ≤ UPSERTS_MAX=8）——
    // 本函数不重复设防，超大新增不会进入这条路径
    const list = state[domain];
    const sorted = [...works].sort(compareSavedAtDesc);
    // 从后往前逐条落库：靠后的先插，不影响靠前条目的落点；每条都按当前列表现算位置，
    // 下标连同条目本身一起记下（输入 ≤ UPSERTS_MAX 条，逐条 splice 的搬移量可忽略）。
    // 下标不能事后再从 list 取：靠前条目落下后，靠前插入会把先前落点整体后移
    const inserts = [];
    for (let i = sorted.length - 1; i >= 0; i--) {
      const work = sorted[i];
      const p = this.#headInsertPosition(list, work);
      list.splice(p, 0, work);
      inserts.push([p, work]);
    }
    state.dataVersion++; // 原地 splice 绕过 store 封装，须手动计入数据版本（视图缓存失效判据）
    // 预铺额度待消费 = 首页渲染排队中（rAF）：state 已就位即够——借道待渲渲染，
    // 无需头插也无需整刷
    if (state.gridSlots) return "deferred";
    // 网格按同一顺序、同一下标逐条位插：每一步网格与 list 的内容完全一致，记下的落点
    // 就是网格的对位下标（先插的靠后条目已被后续靠前插入一并推下，两边同步）
    for (const [p, work] of inserts) {
      if (!grid.insertItems(p, [work])) {
        console.debug(`[DDM] head-insert fallback: mismatch at ${p}`);
        return "fallback";
      }
    }
    return "applied";
  }
}

export const storeSync = new StoreSync();
