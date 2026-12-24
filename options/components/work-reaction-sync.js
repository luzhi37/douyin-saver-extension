// ---------- WorkReactionSync ----------
// 详情层右缘三钮（点赞/收藏/入库）与侧边作品栏卡片按钮的存在性同步桥：
// 两侧各自维护本地的「三域存在性」快照（Detail.#reaction / Sidebar.#workMeta.presence），
// 只在自己打开/切作品/分页时经 GET_WORK_PRESENCE 主键直读判定，互相之间此前没有通路，
// 同屏（详情 + 侧栏瓜分态）操作后另一侧按钮会停在旧态。
// 这里只承载「本页已确认成功的动作结果」：动作方在远端成功、且本地已落库/删库后广播
// (awemeId, domain, active)，另一方按当前展示/已挂载的同一 awemeId 原地翻转按钮态，
// 不重发请求、不写数据。打开/切作品/分页的权威判定仍走 GET_WORK_PRESENCE，STORE_CHANGED
// 也不因此新增订阅（见 docs/07-options-ui.md「侧栏」）。
// 组件间只 import 本桥：Detail 已单向 import Sidebar，若反向直连会成模块环。

class WorkReactionSync {
  #listeners = new Set();

  // 回调签名 (awemeId: string, domain: "favorites"|"collections"|"works", active: boolean)
  subscribe(fn) {
    this.#listeners.add(fn);
  }

  publish(awemeId, domain, active) {
    const id = String(awemeId);
    for (const fn of this.#listeners) fn(id, domain, Boolean(active));
  }
}

export const workReactionSync = new WorkReactionSync();
