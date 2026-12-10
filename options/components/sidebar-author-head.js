// ---------- SidebarAuthorHead ----------
// 侧栏作者头子系统（自 Sidebar 迁出）：作者摘要补全、统计水合、成员域 chip 触发、
// 头部计数对账回写。宿主提供分页代际、列表终点状态、双域动作收口与活动网格访问。
// 2026-11-29 起身份头只保留昵称/成员资格 chip/统计，不再展示作者头像。

import { config, dom, state, utils, services } from "../core.js";

export class SidebarAuthorHead {
  #host;
  #author = null;

  constructor(host) {
    this.#host = host;
  }

  get author() { return this.#author; }
  set author(value) { this.#author = value; }

  apply(author) {
    const uid = String(author.uid);
    // 优先查“另一个作者域”的记录补档案字段（当前域对象本身无需再查）；
    // 作品型三域两侧都可作为已知作者摘要来源
    const known =
      state.domain === "candidates"
        ? state.followings.find((f) => String(f.uid) === uid)
        : state.domain === "followings"
          ? state.candidates.find((f) => String(f.uid) === uid)
          : state.followings.find((f) => String(f.uid) === uid) ||
            state.candidates.find((f) => String(f.uid) === uid) ||
            null;
    const info = { ...known, ...author };
    info.nickname = info.nickname || known?.nickname || "未知作者";
    this.#author = info;
    this.render();
  }

  render() {
    const info = this.#author;
    if (!info) return;
    const name = info.nickname || "未知作者";
    dom.sidebarAuthorName.textContent = `@${name}`;

    // 成员资格 chip 与双域动作按钮统一收口（chip 显示真实成员域，不按当前域推断）
    this.#host.syncDomainActions();

    // 昵称本身即作者主页入口，不再额外放独立主页按钮
    const profileUrl = info.profileUrl || "";
    if (profileUrl) dom.sidebarAuthorName.href = profileUrl;
    else dom.sidebarAuthorName.removeAttribute("href");

    this.syncMeta();
  }

  // 作品型三域只有作者摘要（无计数）：按 uid 从 background 一次取关注/候选档案补头。
  // 失败静默保留摘要，不阻塞作品栏加载。
  async hydrate(uid) {
    if (!uid) return;
    const token = this.#host.loadToken();
    const records = await services.loadAuthorByUid(uid);
    if (!records || token !== this.#host.loadToken()) return;
    const info = this.#author;
    if (!info || String(info.uid) !== String(uid)) return;
    // 档案主键直取结果即权威成员资格：同步本地主键集（兜底推断与网格作者 chip 同源，
    // 只增不删——移除走显式删除链路），随后按权威值收口按钮态与 chip
    if (records.followings) state.followedUids.add(String(uid));
    if (records.candidates) state.candidateUids.add(String(uid));
    this.#host.syncDomainActions(Boolean(records.followings), Boolean(records.candidates));
    const found = [records.candidates, records.followings].filter(Boolean);
    if (!found.length) return;

    for (const r of found) {
      if (!info.awemeCount && r.awemeCount) info.awemeCount = r.awemeCount;
      if (!info.lastUpdateAt && r.lastUpdateAt) info.lastUpdateAt = r.lastUpdateAt;
    }
    this.render();
  }

  // 作者头精准统计（作品型三域/回顾域）：profile/other 按 secUid 只读取权威作品数，
  // 与作品列表并行；失败静默保留存储摘要。代际 + secUid 双校验防止切换作者后旧回包覆盖新头
  async hydrateStats(secUid) {
    const token = this.#host.loadToken();
    const res = await services.loadAuthorStats(secUid);
    if (!res || token !== this.#host.loadToken() || state.currentAuthorSecUid !== secUid) return;
    const info = this.#author;
    if (!info) return;
    if (info.uid && String(info.uid) !== String(res.uid)) return;
    // 0 值可能是平台真实 0 作品/隐私不可见：只在 >0 时覆盖，避免把已有值降级为 0
    if (res.awemeCount > 0) info.awemeCount = res.awemeCount;
    if (res.nickname && !info.nickname) info.nickname = res.nickname;
    this.render();
  }

  // 头部副标题只保留两段：已加载 / 作者作品总数 + 最近更新日期（粉丝数已从数据模型下线）。
  // 列表自然到终点时以实际加载条数对账总数（只上调不下调）：profile/other 的 aweme_count
  // 是滞后快照——新作品上榜前计数不涨、隐私过滤也有口径差，会出现「15 / 14」式偏差；
  // profile 数更大时可能含对当前用户不可见的作品，保留原值不降级。上调结果同步回写作者域
  // 记录与可见卡（仅关注/候选两域，见 #persistReconciledCount）
  syncMeta() {
    const info = this.#author;
    if (!info) return;
    const listState = this.#host.listState();
    if (listState.listEnded && listState.headerLoaded > (info.awemeCount || 0)) {
      info.awemeCount = listState.headerLoaded;
      this.#persistReconciledCount(info);
    }
    const total = info.awemeCount;
    const count = total != null && total > 0 ? `${listState.headerLoaded} / ${utils.formatCount(total)} 作品` : `${listState.headerLoaded} 作品`;
    dom.sidebarAuthorSub.textContent = info.lastUpdateAt ? `${count} · ${utils.formatUpdateTime(info.lastUpdateAt)}` : count;
  }

  // 对账上调的总数回写作者域记录与可见卡（仅关注/候选两域；作品型三域/回顾域无作者记录
  // 可回写，保持头部只读口径）。state 条目整对象替换 + dataVersion++（视图缓存失效判据，
  // 与 #calibrateFollowing 同款写回）；可见卡走网格填充原语整体重填，卡不在 DOM（虚拟化/
  // 已切域）时只更新 state，后续重渲自然取到新值。落库经 PATCH_AUTHOR_COUNT fire-and-forget
  // （bgMsg 不 reject）：store 侧同样只上调不下调，与在途校准回包竞态时按 0 值保护收敛，
  // 后到的 0 不会清掉先写的对账值
  #persistReconciledCount(info) {
    if (!config.AUTHOR_RECORD_DOMAINS.includes(state.domain) || !info?.uid) return;
    const domain = state.domain;
    const uid = String(info.uid);
    const list = state[domain];
    const idx = list.findIndex((f) => String(f.uid) === uid);
    if (idx < 0) return;
    const old = list[idx];
    if (info.awemeCount <= (old.awemeCount || 0)) return;
    const entry = { ...old, awemeCount: info.awemeCount };
    list[idx] = entry;
    state.dataVersion++;
    const grid = this.#host.activeGrid();
    const card = dom.mainContainer.querySelector(`[data-uid="${uid}"]`);
    if (card && !card.classList.contains(grid.skeletonClass)) {
      grid.fillCard(card, entry);
    }
    services.bgMsg({ type: "PATCH_AUTHOR_COUNT", domain, uid, awemeCount: info.awemeCount });
  }
}
