// ---------- 移入「稍后删除」的本地增量收口 ----------
// 数据库移动完成后不再整域重载（Batch.applyTrashMoveLocal 迁出的纯函数：任务坞 trash
// 与工具弹窗清理共用）。语义对齐 Batch 的 move 分支——移出当前分组摘卡且不动「全部」
// 总数（adjustAllTotal:false）；「全部」视图记录仍在域内，只原地改分组归属（卡片不动，
// state 与 authorViewOrder 同引用一处写入）；正在看的回收组 / authorCount 不可补丁视图
// 需重载落视图，整域重载兜底（原行为，窄场景）。域不符不触碰网格，末尾统一刷分组计数。

import { state, store, utils } from "../core.js";
import { gridRegistry } from "../grids/grid-registry.js";
import { worksViewModel } from "./works-view-model.js";

export function applyTrashMoveLocal(domain, ids, trashGroupId) {
  if (!trashGroupId || domain !== state.domain) return;
  const idSet = new Set(ids);
  const grid = gridRegistry.forDomain(domain);
  const reload = () => {
    store.refreshGroups();
    worksViewModel.reloadForPageOrder();
  };
  if (utils.isAuthorRecordDomain(domain)) {
    if (state.currentGroupId === trashGroupId) return reload();
    if (state.currentGroupId === "all") {
      store.updateAuthorGroupSilent(domain, idSet, trashGroupId);
    } else {
      store.removeAuthorRecordsSilent(domain, idSet);
      grid.removeItems(idSet);
    }
  } else if (worksViewModel.isAuthorOrderActive()) {
    if (!worksViewModel.isAuthorViewPatchable() || state.currentGroupId === trashGroupId) return reload();
    if (state.currentGroupId === "all") {
      store.updateWorkGroupSilent(domain, idSet, trashGroupId);
    } else {
      const removed = store.removeWorkRecordSilent(domain, idSet, {
        preserveAuthorOrder: true,
        adjustAllTotal: false,
      });
      if (removed) {
        // 目标分组缓存预加（后台 count 快照随后校正）
        const targetKey = `${domain}|${trashGroupId}`;
        if (typeof state.gridTotals[targetKey] === "number") state.gridTotals[targetKey] += removed;
        grid.removeItems(idSet);
      }
    }
  } else {
    if (state.currentGroupId === trashGroupId) return reload();
    if (state.currentGroupId === "all") {
      store.updateWorkGroupSilent(domain, idSet, trashGroupId);
    } else {
      store.removeWorkRecordSilent(domain, idSet, { adjustAllTotal: false });
      grid.removeItems(idSet);
    }
  }
  store.refreshGroups();
  worksViewModel.syncCount();
}
