// ---------- Batch ----------
import { config, dom, state, utils, services, store } from '../core.js';
import { gridRegistry } from '../grids/grid-registry.js';
import { worksViewModel } from './works-view-model.js';
import { dialog, buildConfirmMessage, buildConfirmHint } from '../components/dialog.js';
import { detail } from '../components/detail.js';
import { taskDock } from '../components/task-dock.js';
import { createZip } from './zip.js';
import { createLimiter } from './async-limiter.js';
import { applyTrashMoveLocal as applyTrashMoveLocalFn } from './trash-move.js';


// ---------- 批量文案 ----------
// 单元名唯一口径：回顾域按 reviewKind；作者域按域；作品型三域默认「作品」，
// labelForWork=true 时取域名 label（移动/下载等以域为单位的文案）。
function unitName({ labelForWork = false } = {}) {
  const domain = state.domain;
  if (domain === config.REVIEW_DOMAIN) {
    return state.reviewKind === "authors" ? "回顾作者" : "回顾作品";
  }
  if (utils.isAuthorRecordDomain(domain)) {
    return domain === "candidates" ? "候选作者" : "关注者";
  }
  return labelForWork ? config.DOMAINS_META[domain].label : "作品";
}

// ---------- Batch ----------
class Batch {
  // Shift 范围选择的锚点：上一次**普通**点击的 id。Shift 点击不改写锚点——区间始终从
  // 同一锚点现算，第二次 Shift 落在更近处才能把区间缩回来（历史实现把锚点改写成 Shift
  // 目标且区间只做并集，选择数只增不减，是「预期 100 却选中 1000+」的根因）
  #lastSelectedId = null;
  // 上一次 Shift 区间**新增**的选中 id（不含区间内原本已选中的条目）：下一次区间应用
  // 先撤销本集合再落新区间——区间语义是「替换」而不是「并集」
  #rangeIds = null;

  // 选区与 Shift 锚点一并复位（选区被程序化重定义/清空的统一入口）
  #resetAnchor() {
    this.#lastSelectedId = null;
    this.#rangeIds = null;
    this.#syncAnchorDom();
  }

  // 当前 Shift 锚点 id（网格填充卡片时据此打锚点高亮；只读）
  get anchorId() {
    return this.#lastSelectedId;
  }

  // 锚点卡高亮同步：清旧标、给当前锚点的已挂载卡打标。未挂载/已回收的卡不补——
  // 填充管线（fillCard）会按 anchorId 自行补打；骨架占位卡（无键）天然不在此列
  #syncAnchorDom() {
    dom.mainContainer
      .querySelectorAll(".range-anchor")
      .forEach((el) => el.classList.remove("range-anchor"));
    if (this.#lastSelectedId == null) return;
    const attr = utils.isWorkRecordDomain() ? "data-aweme-id" : "data-uid";
    const card = dom.mainContainer.querySelector(
      `[${attr}="${CSS.escape(String(this.#lastSelectedId))}"]`,
    );
    card?.classList.add("range-anchor");
  }

  // ---------- 临时诊断：Shift 连选「预期几十、实得 1000+」定位探针 ----------
  // 环形缓冲挂在 window.__selTrail，控制台可直接 dump；每次点击/区间应用都记录，
  // 大区间（>300）追加锚点/目标在快照中的出现次数、锚点卡 DOM 实况等判据
  #selTrail = [];
  #selLog(entry) {
    entry.t = Date.now();
    this.#selTrail.push(entry);
    if (this.#selTrail.length > 60) this.#selTrail.shift();
    window.__selTrail = this.#selTrail;
    console.debug("[DDM-SEL]", entry.op, JSON.stringify(entry));
  }
  // 快照内某 id 的出现次数（>1 即快照含重复条目，区间扫描会锚到首个）
  static #countInView(view, idKey, id) {
    let n = 0;
    let first = -1;
    for (let i = 0; i < view.length; i++) {
      if (view[i][idKey] === id) {
        if (first === -1) first = i;
        n++;
      }
    }
    return { n, first };
  }

  toggleSelect(id) {
    if (state.selectedIds.has(id)) {
      state.selectedIds.delete(id);
      return false;
    }
    state.selectedIds.add(id);
    return true;
  }

  toggleBatchMode() {
    const newMode = !state.batchMode;
    if (!newMode) state.selectedIds.clear();
    return newMode;
  }

  selectAll() {
    // 全选作用于当前可见视图（有筛选时只选筛出的条目，所见即所选）
    const isWorkRecord = utils.isWorkRecordDomain();
    const items = isWorkRecord ? worksViewModel.getWorksView() : worksViewModel.getAuthorRecordsView();
    const idKey = isWorkRecord ? "awemeId" : "uid";
    // 选区被整体重定义：旧 Shift 锚点与区间回退集随之作废
    this.#resetAnchor();
    const allSelected = items.every((w) => state.selectedIds.has(w[idKey]));
    if (allSelected) {
      state.selectedIds.clear();
      return "none";
    }
    for (const w of items) state.selectedIds.add(w[idKey]);
    return "all";
  }

  // 全选按钮图标与无障碍名称同步：未全选=双对勾「全选」，已全选=实心勾选框「取消全选」。
  // 双态图标为静态成对 SVG（options.html #btnBatchSelectAll），只翻状态类与 aria-label；按钮无可见文本
  #setSelectAllBtn(allSelected) {
    dom.batchSelectAll.classList.toggle("all-selected", allSelected);
    dom.batchSelectAll.setAttribute("aria-label", allSelected ? "取消全选" : "全选");
  }

  // 已选计数与按钮可用性统一在此刷新（见 docs/07-options-ui.md）
  syncSelectionUI() {
    const count = state.selectedIds.size;
    // 分母取当前视图长度（与全选判据同源）；筛选/分组/域切换后随重渲一起刷新
    const view = utils.isAuthorRecordDomain() ? worksViewModel.getAuthorRecordsView() : worksViewModel.getWorksView();
    dom.batchCount.textContent = String(count);
    if (dom.batchTotal) dom.batchTotal.textContent = String(view.length);
    dom.batchCount.closest(".batch-bar-count")?.setAttribute("aria-label", `已选 ${count} / ${view.length} 项`);
    const noneSelected = count === 0;
    // 回顾域禁用分组：批量「移动」入口整体隐藏（M 快捷键在 handleBatchMove 内再守卫）
    dom.batchMove.classList.toggle("hidden", state.domain === config.REVIEW_DOMAIN);
    dom.batchMove.disabled = noneSelected;
    dom.batchDelete.disabled = noneSelected;
    this.syncSaveToWorksBtn();
    this.syncSaveToCandidatesBtn();
    this.syncDownloadBtn();
    // 全选按钮的图标与无障碍名称随“当前视图是否全选”同步（单选/取消也能立即回正）
    this.#setSelectAllBtn(view.length > 0 && count === view.length);
  }

  // 从勾选框反查所属条目 id（作品卡 data-aweme-id / 关注卡 data-uid）
  #checkboxId(el) {
    return el.closest("[data-aweme-id]")?.dataset?.awemeId || el.closest("[data-uid]")?.dataset?.uid;
  }

  #clearAllCheckboxes() {
    const selector = utils.isWorkRecordDomain() ? ".work-checkbox" : ".following-checkbox";
    dom.mainContainer.querySelectorAll(selector).forEach((el) => this.updateCheckboxDOM(el, false));
  }

  async #executeBatchOp(
    serviceFn,
    { conditionallyRemove = false, kind = "delete", targetGroupId = null } = {},
  ) {
    if (state.selectedIds.size === 0) return null;
    const ids = Array.from(state.selectedIds);
    const domain = state.domain;
    const isAuthorRecord = utils.isAuthorRecordDomain(domain);
    const isReview = domain === config.REVIEW_DOMAIN;

    const res = await serviceFn(ids, isAuthorRecord);
    // 失败即抛、不动选区：确认弹窗的 catch 统一反馈，选中项保留可重试
    if (!res || res.ok !== true) throw new Error(res?.error || "OPERATION_FAILED");

    // authorCount 完整作者视图：本地增量收口，不再整域重载——
    // 删除=摘卡并递减作者计数；移动离开当前分组=摘卡（不影响「全部」总数）；
    // 移动落「全部」或同组=只改分组归属，网格零变化。顺序稳定到下次显式重排
    if (!isReview && !isAuthorRecord && worksViewModel.isAuthorViewPatchable()) {
      const idSet = new Set(ids);
      const grid = gridRegistry.forDomain(domain);
      if (kind === "move") {
        const staysInView =
          state.currentGroupId === "all" || state.currentGroupId === targetGroupId;
        if (staysInView) {
          store.updateWorkGroupSilent(domain, idSet, targetGroupId);
        } else {
          const removedCount = store.removeWorkRecordSilent(domain, idSet, {
            preserveAuthorOrder: true,
            adjustAllTotal: false,
          });
          // 目标分组缓存预加（后台 count 快照随后校正）
          if (targetGroupId && removedCount) {
            const targetKey = `${domain}|${targetGroupId}`;
            if (typeof state.gridTotals[targetKey] === "number") {
              state.gridTotals[targetKey] += removedCount;
            }
          }
          grid.removeItems(idSet);
        }
      } else {
        store.removeWorkRecordSilent(domain, idSet, { preserveAuthorOrder: true });
        grid.removeItems(idSet);
      }
      state.selectedIds.clear();
      this.#resetAnchor();
      this.#clearAllCheckboxes();
      this.#setSelectAllBtn(false);
      store.refreshGroups();
      worksViewModel.syncCount();
      this.syncSelectionUI();
      return { count: ids.length, isAuthorRecord };
    }

    // authorCount 视图不完整/加载中：游标与本地顺序不可混用，整域重载兜底
    //（重载只清选区与 Shift 锚点，批量模式保留）
    if (!isReview && !isAuthorRecord && worksViewModel.isAuthorOrderActive()) {
      state.selectedIds.clear();
      this.#resetAnchor();
      this.#clearAllCheckboxes();
      this.#setSelectAllBtn(false);
      store.refreshGroups();
      this.syncSelectionUI();
      worksViewModel.reloadForPageOrder();
      return { count: ids.length, isAuthorRecord };
    }

    state.selectedIds.clear();
    this.#resetAnchor();

    const grid = gridRegistry.forDomain(domain);
    const idKey = state.reviewKind === "authors" ? "uid" : "awemeId";
    // 作品域移动（conditionallyRemove=true）只移出当前分组，「全部」总数不变
    const removeSilent = isReview
      ? (idSet) => store.removeReviewItemsSilent(idSet, idKey)
      : isAuthorRecord
        ? (idSet) => store.removeAuthorRecordsSilent(domain, idSet)
        : (idSet) =>
            store.removeWorkRecordSilent(domain, idSet, {
              adjustAllTotal: !conditionallyRemove,
            });
    if (!conditionallyRemove || state.currentGroupId !== "all") {
      removeSilent(new Set(ids));
      grid.removeItems(new Set(ids));
    }

    this.#clearAllCheckboxes();
    this.#setSelectAllBtn(false);
    store.refreshGroups();
    // 静默移除不触发域事件，搜索栏结果数需手动同步（删除/移出当前分组都会改变可见数量）
    worksViewModel.syncCount();
    this.syncSelectionUI();
    return { count: ids.length, isAuthorRecord };
  }

  // 「移入稍后删除」的本地增量收口已迁至 data/trash-move.js（任务坞 trash 与工具弹窗清理共用）
  applyTrashMoveLocal(domain, ids, trashGroupId) {
    return applyTrashMoveLocalFn(domain, ids, trashGroupId);
  }

  deleteSelected() {
    if (state.domain === config.REVIEW_DOMAIN) {
      return this.#executeBatchOp((ids) =>
        services.deleteReviewItems(state.reviewSourceDomain, ids),
      );
    }
    return this.#executeBatchOp((ids, isAuthorRecord) =>
      isAuthorRecord
        ? services.deleteAuthorRecords(state.domain, ids)
        : services.deleteWorkRecord(state.domain, ids),
    );
  }

  moveSelected(targetGroupId) {
    if (state.domain === config.REVIEW_DOMAIN) {
      return this.#executeBatchOp(
        (ids) => services.moveReviewItems(state.reviewSourceDomain, ids, targetGroupId),
        { conditionallyRemove: true, kind: "move", targetGroupId },
      );
    }
    return this.#executeBatchOp(
      (ids, isAuthorRecord) =>
        isAuthorRecord
          ? services.moveAuthorRecords(state.domain, ids, targetGroupId)
          : services.moveWorkRecord(state.domain, ids, targetGroupId),
      { conditionallyRemove: true, kind: "move", targetGroupId },
    );
  }

  selectedCount() {
    return state.selectedIds.size;
  }

  updateCheckboxDOM(checkboxEl, isSelected) {
    if (!checkboxEl) return; // 骨架卡无勾选框（模板本不含、降级即移除）：批量点击直启路径容错
    // 勾选图标为静态 SVG 恒驻勾选框内（workCardTemplate / authorCheckboxTemplate），
    // 显隐随 .checked 由 CSS 翻转，不再注入 innerHTML
    checkboxEl.classList.toggle("checked", isSelected);
    checkboxEl.setAttribute("aria-checked", isSelected ? "true" : "false");
  }

  // shift=true 按当前筛选视图顺序从锚点连选到目标；锚点 = 上一次**普通**点击的 id。
  // Shift 点击不改写锚点：连续 Shift 都在同一个普通点击锚点上来回伸缩区间（可跨屏长选）。
  // 历史实现每次 Shift 后把锚点改写成落点、且区间只做并集——锚点会被一路带跑，
  // 区间只增不减、无法收缩，是「预期 100 却选中 1000+」的根因。
  toggleBatchSelect(id, checkboxEl, shift = false) {
    this.#selLog({
      op: "click", shift, id,
      anchorBefore: this.#lastSelectedId,
      selBefore: state.selectedIds.size,
      hasCheckbox: Boolean(checkboxEl),
      scrollTop: Math.round(dom.mainGrid.scrollTop),
    });
    if (shift && this.#lastSelectedId !== null && this.#lastSelectedId !== id) {
      this.#applyRange(this.#lastSelectedId, id);
      this.syncSelectionUI();
      return;
    }
    const selected = this.toggleSelect(id);
    this.updateCheckboxDOM(checkboxEl, selected);
    this.#lastSelectedId = id;
    this.#rangeIds = null;
    this.#syncAnchorDom();
    this.syncSelectionUI();
    this.#selLog({ op: "anchor-set", id, selected, selAfter: state.selectedIds.size });
  }

  // 选区与 Shift 锚点一并复位的统一入口（视图上下文切换/结果集重定义共用；批量模式
  // 本身保留）：清空选区、复位全选按钮与已勾选卡的勾选态（分组切换随清场、筛选重渲随
  // 重建，仍顺带清一次防「重渲被跳过」时的残留）。锚点必须一并清空——锚点的位置只在新
  // 视图里重新现算才有意义，而它通常是视口外的旧卡：保留会让重排后的首次 Shift 点击从
  // 不可见的旧卡跨到任意位置、圈出视口外的大段区间（「勾选两点间、移动的却是别的卡」
  // 的根因之一，见 docs/07-options-ui.md「批量」）
  resetSelection() {
    this.#selLog({ op: "reset", selBefore: state.selectedIds.size, anchorBefore: this.#lastSelectedId });
    state.selectedIds.clear();
    this.#resetAnchor();
    dom.mainContainer
      .querySelectorAll(".work-checkbox.checked, .following-checkbox.checked")
      .forEach((el) => this.updateCheckboxDOM(el, false));
    this.#setSelectAllBtn(false);
    this.syncSelectionUI();
  }

  // 区间解析（只读）：按**挂载卡 DOM 顺序**优先取区间（锚点/目标都在窗口内时），
  // 否则回退网格已渲染顺序快照。快照理论同序，但窗口重挂/按槽回填维护口径失配时
  // 会与 DOM 错位；用户看到的卡序才是「所见即所选」的权威。目标不在视图返回 null。
  #resolveRange(fromId, toId) {
    const isWorkRecord = utils.isWorkRecordDomain();
    const grid = gridRegistry.forDomain(state.domain);
    const rendered = grid.renderedItems();
    const view = rendered || (isWorkRecord ? worksViewModel.getWorksView() : worksViewModel.getAuthorRecordsView());
    const idKey = isWorkRecord ? "awemeId" : "uid";
    let a = -1;
    let b = -1;
    const idByKey = new Map();
    for (let i = 0; i < view.length; i++) {
      const id = view[i][idKey];
      idByKey.set(String(id), id);
      if (a === -1 && id === fromId) a = i;
      if (b === -1 && id === toId) b = i;
    }
    // 目标不在当前视图：保持现状（不改动上一次区间，避免误删）
    if (b === -1) {
      this.#selLog({ op: "range-skip", fromId, toId, a, viewLen: view.length, rendered: rendered !== null });
      return null;
    }
    const start = a === -1 ? b : Math.min(a, b);
    const end = a === -1 ? b : Math.max(a, b);
    const viewRangeSize = end - start + 1;
    // 锚点/目标都挂载在活动窗口内：以 DOM 槽位顺序取 id，不依赖快照下标。
    // 目标在窗口外/锚点失效时仍走快照（快照是唯一可跨屏取数的来源）。
    let ids = null;
    let domFrom = -1;
    let domTo = -1;
    let slotDelta = 0;
    if (a !== -1 && typeof grid.mountedItemKeys === "function") {
      const mounted = grid.mountedItemKeys();
      domFrom = mounted.indexOf(String(fromId));
      domTo = mounted.indexOf(String(toId));
      if (domFrom !== -1 && domTo !== -1) {
        slotDelta = domTo - domFrom;
        const [lo, hi] = domFrom < domTo ? [domFrom, domTo] : [domTo, domFrom];
        ids = [];
        for (let i = lo; i <= hi; i++) {
          const key = mounted[i];
          if (key == null) continue;
          const id = idByKey.get(key);
          if (id !== undefined) ids.push(id);
        }
        // 窗口内全是快照不认识的陈旧卡：退回快照区间，至少不会选中已移除条目
        if (!ids.length) ids = null;
      }
    }
    return {
      fromId, toId, isWorkRecord, view, idKey, a, b, start, end,
      rangeSize: ids ? ids.length : viewRangeSize,
      viewRangeSize,
      ids,
      source: ids ? "dom" : "view",
      domFrom, domTo, slotDelta,
      rendered: rendered !== null,
    };
  }

  // 区间应用：把区间内的条目置为选中。区间是**替换**语义：先撤销上一次区间新增的
  // 选中（普通点击显式选中的条目不在撤销集内），再落新区间；只做并集会让第二次 Shift
  // （落到更近处想缩小范围）无法收缩。
  #applyRange(fromId, toId) {
    const range = this.#resolveRange(fromId, toId);
    if (range) this.#commitRange(range);
  }

  #commitRange(range) {
    const { isWorkRecord, view, idKey, a, b } = range;
    const sizeBefore = state.selectedIds.size;
    const rolledBack = this.#rangeIds ? this.#rangeIds.size : 0;
    if (this.#rangeIds) {
      for (const id of this.#rangeIds) state.selectedIds.delete(id);
      this.#rangeIds = null;
    }
    if (a === -1) {
      // 锚点已不在当前视图（被删除/筛掉等）：退化为仅应用目标，并把锚点移到目标
      //（否则后续 Shift 会一直打在失效锚点上）
      state.selectedIds.add(range.toId);
      this.#lastSelectedId = range.toId;
      this.#syncAnchorDom();
      this.#selLog({ op: "range-anchor-miss", fromId: range.fromId, toId: range.toId, b, viewLen: view.length, rolledBack });
    } else {
      const added = new Set();
      if (range.ids) {
        for (const id of range.ids) {
          if (!state.selectedIds.has(id)) added.add(id);
          state.selectedIds.add(id);
        }
      } else {
        const [start, end] = a < b ? [a, b] : [b, a];
        for (let i = start; i <= end; i++) {
          const id = view[i][idKey];
          if (!state.selectedIds.has(id)) added.add(id);
          state.selectedIds.add(id);
        }
      }
      this.#rangeIds = added;
      const entry = {
        op: "range", a, b, rangeSize: range.rangeSize, viewRangeSize: range.viewRangeSize,
        source: range.source, domFrom: range.domFrom, domTo: range.domTo, slotDelta: range.slotDelta,
        added: added.size, rolledBack, sizeBefore, sizeAfter: state.selectedIds.size,
        viewLen: view.length, rendered: range.rendered,
        scrollTop: Math.round(dom.mainGrid.scrollTop),
      };
      // 快照与挂载卡顺序不一致的现场（以 DOM 为准后 rangeSize 可能远小于 viewRangeSize）：
      // 这是「点击相邻卡却圈出大段」的直接判据，必须留证。
      if (range.ids && (Math.abs(range.slotDelta) !== Math.abs(b - a) || range.rangeSize !== range.viewRangeSize)) {
        console.warn("[DDM-SEL] DOM/VIEW RANGE MISMATCH", JSON.stringify(entry));
      }
      if (range.rangeSize > 300) {
        // 大区间现场：锚点/目标在快照中的出现次数与首现下标（重复条目判据）、
        // 两卡在 DOM 窗口内的槽位差（应与 b−a 相等；不等=快照与 DOM 错位）、
        // 锚点/目标相对滚动口的纵向位置（判断锚点是否只是「挂载但滚出视野」）
        const fromInfo = Batch.#countInView(view, idKey, range.fromId);
        const toInfo = Batch.#countInView(view, idKey, range.toId);
        const attr = isWorkRecord ? "aweme-id" : "uid";
        const anchorCard = dom.mainContainer.querySelector(`[data-${attr}="${CSS.escape(String(range.fromId))}"]`);
        const targetCard = dom.mainContainer.querySelector(`[data-${attr}="${CSS.escape(String(range.toId))}"]`);
        const children = dom.mainContainer.children;
        const anchorSlot = anchorCard ? Array.prototype.indexOf.call(children, anchorCard) : -1;
        const targetSlot = targetCard ? Array.prototype.indexOf.call(children, targetCard) : -1;
        const gridRect = dom.mainGrid.getBoundingClientRect();
        Object.assign(entry, {
          fromCount: fromInfo.n, fromFirst: fromInfo.first,
          toCount: toInfo.n, toFirst: toInfo.first,
          anchorCardMounted: Boolean(anchorCard),
          anchorCardSkeleton: anchorCard ? anchorCard.classList.contains("work-skeleton") : null,
          targetCardMounted: Boolean(targetCard),
          targetCardSkeleton: targetCard ? targetCard.classList.contains("work-skeleton") : null,
          anchorSlot, targetSlot,
          children: children.length,
          anchorTop: anchorCard ? Math.round(anchorCard.getBoundingClientRect().top - gridRect.top) : null,
          targetTop: targetCard ? Math.round(targetCard.getBoundingClientRect().top - gridRect.top) : null,
          scrollTop: Math.round(dom.mainGrid.scrollTop),
          mountMax: config.GRID_MOUNT_MAX,
          loading: services.isGridLoading(),
          groupId: state.currentGroupId,
        });
        console.warn("[DDM-SEL] LARGE RANGE", JSON.stringify(entry));
        console.warn("[DDM-SEL] trail:", JSON.stringify(this.#selTrail.slice(-15)));
      }
      this.#selLog(entry);
    }
    const selector = isWorkRecord ? ".work-checkbox" : ".following-checkbox";
    dom.mainContainer.querySelectorAll(selector).forEach((el) => {
      const id = this.#checkboxId(el);
      this.updateCheckboxDOM(el, state.selectedIds.has(id));
    });
  }

  handleBatchToggle() {
    const newMode = this.toggleBatchMode();
    store.set("batchMode", newMode);
    // 进入/退出都重置范围锚点：域切换等非按钮路径直接置 batchMode=false 时不走本方法，
    // 下次进入仍从干净锚点开始；分组切换保留批量模式，选区与锚点由 resetSelection 清理
    this.#resetAnchor();
    // 勾选框显隐由 body.batch-mode 纯 CSS 驱动（options.css 基类 display:none + 批量模式
    // flex），禁止逐元素写 inline display：万级域滚动后勾选框可达数千，逐个 style 写入
    // 会让进/出批量模式秒级卡顿
    if (!newMode) {
      // 退出批量模式：清空选区；DOM 勾选态只清 checked 的（未勾选框本就无内容）
      dom.mainContainer
        .querySelectorAll(".work-checkbox.checked, .following-checkbox.checked")
        .forEach((el) => this.updateCheckboxDOM(el, false));
      this.#setSelectAllBtn(false);
    }
    this.syncSelectionUI();
  }

  handleBatchSelectAll() {
    const result = this.selectAll();
    this.#setSelectAllBtn(result === "all");
    const selector = utils.isAuthorRecordDomain() ? ".following-checkbox" : ".work-checkbox";
    const on = result === "all";
    dom.mainContainer.querySelectorAll(selector).forEach((el) => {
      this.updateCheckboxDOM(el, on);
    });
    this.syncSelectionUI();
  }

  async handleBatchDelete() {
    if (this.selectedCount() === 0) return;
    const count = this.selectedCount();
    // 回顾域：只从回顾批次移除引用，来源域数据保留
    if (state.domain === config.REVIEW_DOMAIN) {
      const name = unitName();
      dialog.confirmTask({
        title: "确认移除",
        message: `确定从回顾批次移除选中的 ${count} 个${name}？来源域数据不会被删除。`,
        progressTitle: "正在移除…",
        progressHtml: `<p>正在移除 ${count} 个${name}…</p>`,
        task: () => this.deleteSelected(),
        successText: `已移除 ${count} 个${name}`,
      });
      return;
    }
    // 点赞/收藏域：移除 = 取消远端点赞/收藏 + 删本地（长任务链路）
    if (config.WORK_RECORD_DOMAINS.includes(state.domain) && state.domain !== "works") {
      await this.cancelAndRemoveSelected();
      return;
    }
    const name = unitName();
    dialog.confirmTask({
      title: "确认移除",
      message: `确定移除选中的 ${count} 个${name}？此操作不可撤销。`,
      progressTitle: "正在移除…",
      progressHtml: `<p>正在移除 ${count} 个${name}…</p>`,
      task: () => this.deleteSelected(),
      successText: `已移除 ${count} 个${name}`,
    });
  }

  // 点赞/收藏域批量「取消并移除」：CANCEL_FAVORITES/CANCEL_COLLECTION { awemeIds, domain, taskId }
  // → 任务坞统一进度/终态 → TASK_DONE 的 onDone 做本地摘卡与结果 toast
  async cancelAndRemoveSelected() {
    const domain = state.domain;
    const isFavorites = domain === "favorites";
    const count = this.selectedCount();
    const ids = Array.from(state.selectedIds);
    const cancelType = isFavorites ? "CANCEL_FAVORITES" : "CANCEL_COLLECTION";
    const kind = isFavorites ? "cancelFavorites" : "cancelCollections";
    const actionLabel = isFavorites ? "取消点赞" : "取消收藏";

    // 不做任务坞闸：直接移除是纯本地 DELETE_* 写入，与任务队列无关；取消点赞/收藏
    // 经 TaskRegistry FIFO 排队（队满 8 由 start 返回 null → QUEUE_FULL，在坞行 fail 收口）

    const confirmBody = buildConfirmMessage(
      `确定对选中的 ${count} 个作品执行${actionLabel}并从本域移除？远端${actionLabel}后不可恢复。若已在抖音取消过，选「直接移除」仅删本地记录。`,
    );
    dialog.showDialog(`确认${actionLabel}`, confirmBody, [
      {
        // 直接移除：仅删本地记录——作品可能已在抖音侧被取消点赞/收藏，无需重复远端操作。
        // ghost 不占推断的 Enter，显式标注 Ctrl+Enter 作为次要动作直达键
        text: "直接移除",
        ghost: true,
        hotkey: "ctrl+enter",
        callback: async () => {
          await dialog.runTask({
            progressTitle: "正在移除…",
            progressHtml: `<p>正在移除 ${count} 个作品…</p>`,
            task: () => this.deleteSelected(),
            successText: `已移除 ${count} 个作品`,
            failPrefix: "移除失败: ",
          });
        },
      },
      {
        text: actionLabel,
        danger: true,
        callback: async () => {
          // closeFirst：绑定端口后先关确认弹窗再发送（取消入口的时序约定）
          await taskDock.launchRemote({
            begin: {
              kind, domain, total: ids.length,
              hint: `已选 ${ids.length} 个作品`,
              onDone: (msg) => this.#onCancelDone(domain, actionLabel, msg),
            },
            closeFirst: true,
            payload: { type: cancelType, awemeIds: ids, domain },
          });
        },
      },
    ]);
  }

  // 终态：按 deletedIds（实删数）本地摘卡（authorCount 视图走 preserveAuthorOrder），刷新计数并 toast
  #onCancelDone(domain, actionLabel, msg) {
    const deletedIds = new Set(msg.deletedIds || []);
    if (worksViewModel.isAuthorOrderActive()) {
      const patchable = worksViewModel.isAuthorViewPatchable();
      state.selectedIds.clear();
      this.#resetAnchor();
      this.#clearAllCheckboxes();
      this.#setSelectAllBtn(false);
      if (patchable) {
        store.removeWorkRecordSilent(domain, deletedIds, { preserveAuthorOrder: true });
        gridRegistry.activeWorkRecordGrid().removeItems(deletedIds);
        worksViewModel.syncCount();
      }
      store.refreshGroups();
      this.syncSelectionUI();
      if (!patchable) worksViewModel.reloadForPageOrder();
      this.#showCancelResult(actionLabel, deletedIds, msg);
      return;
    }
    state.selectedIds.clear();
    this.#resetAnchor();
    store.removeWorkRecordSilent(domain, deletedIds);
    gridRegistry.activeWorkRecordGrid().removeItems(deletedIds);
    store.refreshGroups();
    worksViewModel.syncCount();
    this.#showCancelResult(actionLabel, deletedIds, msg);
  }

  // 结果 toast 三分支：cancelled=尾部未处理保留（processed<total 属正常，不计失败）；
  // failed=中断（已删部分已按 deletedIds 摘卡，其余保留）；正常=失败条目「失败保留」
  #showCancelResult(actionLabel, deletedIds, msg) {
    if (msg.cancelled) {
      dialog.showToast(`已${actionLabel}并移除 ${deletedIds.size} 个，其余未处理保留`, "info");
      return;
    }
    if (msg.ok === false) {
      dialog.showToast(
        `已${actionLabel}并移除 ${deletedIds.size} 个，其余保留（${msg.error || "未知错误"}）`,
        "error",
      );
      return;
    }
    const failed = msg.failed || 0;
    dialog.showToast(
      failed > 0
        ? `已${actionLabel} ${deletedIds.size} 个，${failed} 个失败保留`
        : `已${actionLabel}并移除 ${deletedIds.size} 个作品`,
      failed > 0 ? "error" : "success",
    );
  }

  async handleBatchMove() {
    if (this.selectedCount() === 0) return;
    if (state.domain === config.REVIEW_DOMAIN) {
      dialog.showToast("回顾域不支持分组", "info");
      return;
    }
    const count = this.selectedCount();
    const name = unitName({ labelForWork: true });
    dialog.showGroupSelectDialog(`移动到分组...`, await services.loadGroups(), async (groupId) => {
      await dialog.runTask({
        progressTitle: "正在移动…",
        progressHtml: `<p>正在移动 ${count} 个${name}…</p>`,
        task: () => this.moveSelected(groupId),
        successText: `已移动 ${count} 个${name}`,
        failPrefix: "移动失败: ",
      });
    });
  }

  // 批量「入库」快捷键/统一入口：按当前域分发到对应按钮动作——关注域 → 入库候选域，
  // 点赞/收藏域 → 存入作品域；作品域无入库目标，不响应
  handleBatchSave() {
    if (state.domain === "followings") return this.saveSelectedToCandidates();
    if (config.WORK_RECORD_DOMAINS.includes(state.domain) && state.domain !== "works") {
      return this.saveSelectedToWorks();
    }
  }

  // 跨域保存：点赞/收藏域勾选条目经 SAVE_WORKS 入作品域（mergeWork 去重合并）
  async saveSelectedToWorks() {
    if (this.selectedCount() === 0) return;
    const domain = state.domain;
    // 剥离源域（点赞/收藏）的 groupId 与 savedAt：groupId 属于源域分组；savedAt 是源域
    // 首次保存时间，带进作品域会让本次入库按旧时间落位（mergeWork 新记录优先采用来值）。
    // 剥离后新作品回落到作品域默认分组并排在最新；已在作品域的旧记录保留原分组/时间
    const targets = state[domain]
      .filter((w) => state.selectedIds.has(w.awemeId))
      .map(({ groupId, savedAt, ...rest }) => rest);
    if (targets.length === 0) return;
    dom.batchSaveToWorks.disabled = true;
    try {
      const res = await services.bgMsg({ type: "SAVE_WORKS", works: targets });
      if (!res || res.ok !== true) {
        dialog.showToast("存入作品域失败: " + (res?.error || "未知错误"), "error");
        return;
      }
      state.selectedIds.clear();
      this.#resetAnchor();
      gridRegistry.activeWorkRecordGrid().clearSelectionUI();
      this.syncSelectionUI();
      dialog.showToast(`已存入作品域（新增 ${res.added ?? 0} · 更新 ${res.updated ?? 0}）`, "success");
    } finally {
      this.syncSaveToWorksBtn();
    }
  }

  // 「存入作品」按钮显隐与可用态：仅点赞/收藏域且批量模式下显示
  syncSaveToWorksBtn() {
    const show =
      config.WORK_RECORD_DOMAINS.includes(state.domain) && state.domain !== "works" && state.batchMode;
    dom.batchSaveToWorks.classList.toggle("hidden", !show);
    if (show) dom.batchSaveToWorks.disabled = state.selectedIds.size === 0;
  }

  // 关注域批量入库：勾选作者经 SAVE_CANDIDATES 复制入候选域（源关注域保留，剥离来源分组 id）
  async saveSelectedToCandidates() {
    if (this.selectedCount() === 0 || state.domain !== "followings") return;
    const targets = state.followings
      .filter((f) => state.selectedIds.has(f.uid))
      .map(({ groupId, ...rest }) => rest);
    if (targets.length === 0) return;
    dom.batchSaveToCandidates.disabled = true;
    try {
      const res = await services.bgMsg({ type: "SAVE_CANDIDATES", candidates: targets });
      if (!res || res.ok !== true) {
        dialog.showToast("入库候选域失败: " + (res?.error || "未知错误"), "error");
        return;
      }
      state.selectedIds.clear();
      this.#resetAnchor();
      gridRegistry.forDomain("followings").clearSelectionUI();
      this.syncSelectionUI();
      dialog.showToast(`已入库候选（新增 ${res.added ?? 0} · 更新 ${res.updated ?? 0}）`, "success");
    } finally {
      this.syncSaveToCandidatesBtn();
    }
  }

  // 「入库候选」按钮显隐与可用态：仅关注域且批量模式下显示
  syncSaveToCandidatesBtn() {
    const show = state.domain === "followings" && state.batchMode;
    dom.batchSaveToCandidates.classList.toggle("hidden", !show);
    if (show) dom.batchSaveToCandidates.disabled = state.selectedIds.size === 0;
  }

  // 「批量下载」按钮显隐与可用态：作品记录域（作品/点赞/收藏，含回顾域作品批次）批量模式下显示
  syncDownloadBtn() {
    const show = utils.isWorkRecordDomain() && state.batchMode;
    dom.batchDownload.classList.toggle("hidden", !show);
    if (show) dom.batchDownload.disabled = state.selectedIds.size === 0;
  }

  // 批量下载：作品/点赞/收藏域勾选条目取流后整体打包为单个 zip（复用 detail 取流+重试，失败/跳过聚合汇报）。
  // 无可用视频/图片链接的条目跳过不计入失败，仅在确认文案与结果 toast 中说明。
  // 进度走任务坞（本地任务不经 background 队列，不占 API 请求车道）：行按钮经
  // onPause/onResume/onCancel 回调驱动循环；onProgress/onDone 复用坞行统一管线
  async handleBatchDownload() {
    if (this.selectedCount() === 0) return;
    if (!utils.isWorkRecordDomain()) return;
    const label = unitName({ labelForWork: true });
    const all = state[state.domain].filter((w) => state.selectedIds.has(w.awemeId));
    const targets = all.filter(
      (w) => (w.type === "video" && utils.getVideoUrl(w)) || (w.type === "note" && w.images?.length),
    );
    const skipped = all.length - targets.length;
    if (targets.length === 0) {
      dialog.showToast("所选条目均无可用视频/图片链接", "error");
      return;
    }
    // 正文与可选跳过提示为模板克隆的两段 p（DocumentFragment 直接入弹窗 body）
    const confirmBody = document.createDocumentFragment();
    confirmBody.appendChild(
      buildConfirmMessage(`确定下载选中的 ${targets.length} 个${label}？将打包为 zip 压缩包下载到浏览器默认下载目录。`),
    );
    if (skipped > 0) {
      confirmBody.appendChild(
        buildConfirmHint(`其中 ${skipped} 个${label}无可用媒体链接，将跳过。`),
      );
    }
    dialog.showDialog("批量下载", confirmBody, [
      {
        text: "下载",
        primary: true,
        callback: () => this.#runDownloadTask(targets, skipped, label),
      },
    ]);
  }

  // 下载主循环（任务坞行）。有界并发：最多 DOWNLOAD_CONCURRENCY 个作品同时取流，
  // 作品级与图集图片级共用同一个 limiter；暂停在 worker 边界让出（在途最多 N 条完成
  // 后挂起），取消=abort 全部 in-flight / zip worker。ZIP 打包不可分片中止。
  #runDownloadTask(targets, skipped, label) {
    const taskId = crypto.randomUUID();
    const task = {
      cancelled: false,
      paused: false,
      controller: new AbortController(),
      waiters: new Set(),
      pauseShown: false,
    };
    const entries = [];
    const results = new Array(targets.length);
    const failures = [];
    const unavailable = [];
    const mediaLimiter = createLimiter(config.DOWNLOAD_CONCURRENCY);
    let cursor = 0;
    let ok = 0;
    // worker 边界挂起点：所有并发 worker 共用 waiters，恢复时一次唤醒全部
    const hold = async () => {
      if (!task.paused || task.cancelled) return;
      if (!task.pauseShown) {
        task.pauseShown = true;
        taskDock.setLocalStatus(taskId, "paused");
      }
      await new Promise((resolve) => task.waiters.add(resolve));
    };
    const wake = () => {
      for (const resolve of task.waiters) resolve();
      task.waiters.clear();
      task.pauseShown = false;
    };
    const finish = (msg) => {
      if (task.cancelled) {
        entries.length = 0;
        results.length = 0;
      }
      taskDock.onDone({
        taskId,
        total: targets.length,
        processed: ok,
        failed: failures.length,
        unavailable: unavailable.length,
        skipped,
        ...msg,
      });
    };
    taskDock.begin({
      taskId,
      kind: "batchDownload",
      domain: state.domain,
      total: targets.length,
      hint: `已选 ${targets.length} 个${label}${skipped > 0 ? ` · ${skipped} 个无链接跳过` : ""}`,
      onPause: () => { task.paused = true; },
      onResume: () => { task.paused = false; wake(); },
      onCancel: () => {
        if (task.cancelled) return;
        task.cancelled = true;
        task.controller.abort();
        wake();
      },
    });
    dialog.closeDialog();

    const runOne = async (i) => {
      await hold();
      if (task.cancelled) return;
      const work = targets[i];
      try {
        results[i] = await detail.fetchWorkMedia(work, task.controller.signal, mediaLimiter);
        ok++;
      } catch (err) {
        results[i] = [];
        if (task.cancelled) return;
        // 取消触发的 AbortError 已走取消收尾；诊断增强：日志带作品身份与取流 URL
        const url = work.type === "video" ? utils.getVideoUrl(work) : (work.images?.[0] || "");
        const message = err?.message || String(err);
        // 404/410 = 作品已删除/私密/审核中/仅好友可见：用户已知，跳过且不计入失败。
        // 日志用 info/debug：console.warn/error 会被 chrome://extensions 错误面板收录
        if (err?.code === "MEDIA_UNAVAILABLE") {
          unavailable.push(work.awemeId);
          console.debug("[DY] media unavailable, skipped:", work.awemeId, url);
        } else {
          failures.push(work.awemeId);
          console.info("[DY] batch download work failed:", work.awemeId, message, url, err);
        }
      } finally {
        taskDock.onProgress({ taskId, processed: ok, total: targets.length, phase: "fetch" });
      }
    };

    const runWorker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= targets.length || task.cancelled) return;
        await runOne(i);
      }
    };

    (async () => {
      try {
        const workerCount = Math.min(
          Math.max(1, Number(config.DOWNLOAD_CONCURRENCY) || 1),
          targets.length,
        );
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
        for (const group of results) {
          if (!group) continue;
          for (const entry of group) entries.push(entry);
        }
        await hold();
        if (task.cancelled) {
          finish({ ok: true, cancelled: true });
          return;
        }
        if (ok === 0) {
          finish({
            ok: false,
            error: failures.length ? `全部失败：${this.#failureIds(failures)}` : "所选作品均不可访问，已跳过",
          });
          return;
        }
        taskDock.onProgress({ taskId, processed: ok, total: targets.length, phase: "zip", zipDone: 0, zipTotal: ok });
        const zip = await createZip(
          entries,
          (done, total) => taskDock.onProgress({ taskId, processed: ok, phase: "zip", zipDone: done, zipTotal: total }),
          task.controller.signal,
        );
        await hold();
        if (task.cancelled) {
          finish({ ok: true, cancelled: true });
          return;
        }
        detail.triggerDownload(zip, `${label}批量下载_${this.#today()}.zip`);
        entries.length = 0; // 下载已启动，释放 Blob 引用
        results.length = 0;
        finish({ ok: true, failedIds: failures.length ? this.#failureIds(failures) : "" });
      } catch (err) {
        if (task.cancelled) {
          finish({ ok: true, cancelled: true });
          return;
        }
        console.error("[DY] batch download failed:", err);
        finish({ ok: false, error: err?.message || String(err) });
      }
    })();
  }

  // 批量下载失败条目标识串（awemeId 数组）：最多列前 3 个，超出以「等 N 个」收尾，避免 toast 过长
  #failureIds(failures) {
    return failures.length > 3
      ? `${failures.slice(0, 3).join("、")} 等 ${failures.length} 个`
      : failures.join("、");
  }

  // 打包文件名日期后缀：yyyy-MM-dd
  #today() {
    const d = new Date();
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }
}

export const batch = new Batch();
