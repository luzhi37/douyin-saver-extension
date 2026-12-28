// ---------- SidebarAuthorHead ----------
// 侧栏作者头子系统（自 Sidebar 迁出）：作者摘要补全、统计水合与作者域回写、成员域 chip 触发、
// 头部计数对账与「入库分组分布」。宿主提供分页代际、列表终点状态、双域动作收口与活动网格访问。
// 单行布局（2026-12-14 改回）：昵称/成员域 chip + 作品数/更新时间 + 入库分组分布
// （只读文本，不可点、不触发跳转/过滤），右端入库/添加/收起。

import { config, dom, state, utils, services } from "../core.js";
import {
  AUTHOR_CALIBRATE,
  authorCalibrateLabel,
  authorCalibrateTip,
  classifyAuthorFetchError,
  isAbnormalAuthorCalibrateStatus,
  isInaccessibleAuthorCalibrateStatus,
  normalizeAuthorCalibrateStatus,
} from "../../shared/author-status.js";

export class SidebarAuthorHead {
  #host;
  #author = null;
  // 入库分组分布（{ uid, groups }）：独立请求代际，切换作者后旧回包不得贴到新头
  #worksGroups = null;
  #groupsToken = 0;
  // 当前已挂载的分组统计签名：分页每次 syncMeta 都会重算，签名不变时不重建 Node
  #groupsKey = "";
  // RESOLVE_AUTHOR_STATS 失败时的临时状态（{ status, detail }，不落库）：作品型三域/无作者记录时
  // 也能在作者头标出资料取不到的原因；换作者或下次成功即清空
  #probeStatus = null;

  constructor(host) {
    this.#host = host;
  }

  get author() { return this.#author; }
  set author(value) { this.#author = value; }

  apply(author) {
    const uid = author.uid != null ? String(author.uid) : "";
    const prevUid = this.#author?.uid != null ? String(this.#author.uid) : "";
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
    // 换作者：上一位作者的入库分布与临时探测状态立即作废；同作者重开保留旧值等新回包覆盖（不闪空）
    if (uid !== prevUid) {
      this.#worksGroups = null;
      this.#probeStatus = null;
    }
    this.render();
    void this.refreshWorksGroups();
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

  // 作品型三域只有作者摘要（无计数）：按 uid 从 background 一次取关注/候选档案补头；
  // 旧作品 uid 可能为空但 profileUrl 带 secUid，一并传入由后台按主页标识兜底定位档案。
  // 失败静默保留摘要，不阻塞作品栏加载。
  async hydrate(uid, secUid = "") {
    const rawUid = uid != null ? String(uid) : "";
    const sec = secUid != null ? String(secUid) : "";
    if (!rawUid && !sec) return;
    const token = this.#host.loadToken();
    // 与成员资格动作的先后判别：加入/移除/主网格删除推进 revision 后，更早发起的档案
    // 回包不得再回写成员资格（否则移除后按钮会回弹成「移除候选域」）
    const revision = this.#host.membershipRevision();
    const records = await services.loadAuthorByUid(rawUid, sec);
    if (!records || token !== this.#host.loadToken()) return;
    const info = this.#author;
    if (!info || (rawUid && String(info.uid) !== rawUid)) return;
    // 后台按 uid（含数字主键兼容）或 secUid 命中后回传字符串 uid：头部缺 uid 时回填真实主键，
    // 让 hasUid、成员 chip、候选按钮、入库分布与后续统计回写使用同一 uid
    const foundUid = String(records.followings?.uid || records.candidates?.uid || "");
    let filledUid = false;
    if (!info.uid && foundUid) {
      info.uid = foundUid;
      filledUid = true;
    }
    const memberUid = String(info.uid || "");
    if (this.#host.membershipRevision() === revision && memberUid) {
      // 档案主键直取结果即权威成员资格：双向同步本地主键集（在域则入集、不在域则摘集，
      // 防旧快照残留把已删作者继续显示为成员），再收口按钮态、成员 chip 与作品卡 chip
      const followed = Boolean(records.followings);
      const candidate = Boolean(records.candidates);
      if (followed) state.followedUids.add(memberUid);
      else state.followedUids.delete(memberUid);
      if (candidate) state.candidateUids.add(memberUid);
      else state.candidateUids.delete(memberUid);
      this.#host.syncDomainActions(followed, candidate);
      if (config.WORK_RECORD_DOMAINS.includes(state.domain)) {
        this.#host.activeGrid()?.syncAuthorFlags?.();
      }
    }
    if (filledUid) void this.refreshWorksGroups();
    const found = [records.candidates, records.followings].filter(Boolean);
    if (!found.length) return;

    for (const r of found) {
      if (!info.awemeCount && r.awemeCount) info.awemeCount = r.awemeCount;
      if (!info.lastUpdateAt && r.lastUpdateAt) info.lastUpdateAt = r.lastUpdateAt;
      // 校准状态以最近一次尝试（calibratedAt）为准；作品域摘要没有这些字段时从作者域补
      if ((Number(r.calibratedAt) || 0) > (Number(info.calibratedAt) || 0)) {
        info.calibrateStatus = r.calibrateStatus || "";
        info.calibrateDetail = r.calibrateDetail || "";
        info.calibratedAt = Number(r.calibratedAt) || 0;
      }
    }
    this.render();
  }

  // 作者头精准统计（作品型三域）：profile/other 按 secUid 只读取权威作品数，
  // 与作品列表并行；失败静默保留存储摘要。代际 + secUid 双校验防止切换作者后旧回包覆盖新头。
  // latestCreateTime：侧栏首屏 max(create_time)（毫秒），与校准链路 #fetchLatestWorkTime
  // 同口径——作品型三域没有校准回写，这里把作品数/最近更新一并补进关注/候选两域
  async hydrateStats(secUid, latestCreateTime = 0) {
    const token = this.#host.loadToken();
    const res = await services.loadAuthorStats(secUid);
    if (token !== this.#host.loadToken() || state.currentAuthorSecUid !== secUid) return;
    const info = this.#author;
    if (!info) return;
    // profile 回包的 uid 与当前作者不一致（切换作者/异常回包）：整包作废，头部与作者域都不写
    if (res && res.ok && info.uid && String(info.uid) !== String(res.uid)) return;
    // 资料取数失败（私密/注销/未登录/限流/超时）→ 临时异常状态，让头部立即能说明「为什么是 0 作品」
    if (res && res.ok === false) {
      this.#probeStatus = classifyAuthorFetchError(res.error || "PROFILE_FETCH_FAILED");
    } else if (res && res.ok) {
      this.#probeStatus = null;
    }
    // 最近更新日期来自侧栏首屏 max(create_time)（与校准链路 #fetchLatestWorkTime 同口径），
    // 不依赖 profile 回包：限流/未登录导致作品数取不到时，日期仍要补进头部与作者域
    const latest = Math.floor(Number(latestCreateTime) || 0);
    if (latest > (Number(info.lastUpdateAt) || 0)) info.lastUpdateAt = latest;
    let count = 0;
    if (res && res.ok) {
      // 0 值可能是平台真实 0 作品/隐私不可见：只在 >0 时覆盖，避免把已有值降级为 0
      count = res.awemeCount > 0 ? res.awemeCount : 0;
      if (count > 0) info.awemeCount = count;
      if (res.nickname && !info.nickname) info.nickname = res.nickname;
    }
    this.render();
    // 作品域/点赞/收藏没有作者记录可交给校准任务：把刚取到的权威作品数与侧栏首屏
    // 最近发布时间回写关注/候选两域（update-only、只增不减），作者域卡片与侧栏口径一致
    this.#persistAuthorStats(info.uid, { awemeCount: count, lastUpdateAt: info.lastUpdateAt });
  }

  // 头部副标题两段：已加载 / 作者作品总数 + 最近更新日期（粉丝数已从数据模型下线），
  // 后接该作者已入库作品的分组分布（GET_AUTHOR_WORK_GROUPS 回包后出现）。
  // 列表自然到终点时以实际加载条数对账总数（只上调不下调）：profile/other 的 aweme_count
  // 是滞后快照——新作品上榜前计数不涨、隐私过滤也有口径差，会出现「15 / 14」式偏差；
  // profile 数更大时可能含对当前用户不可见的作品，保留原值不降级。上调结果回写作者域
  // 记录与可见卡（作者域就地更新，作品型三域发跨域补丁，见 #persistReconciledCount）
  syncMeta() {
    const info = this.#author;
    if (!info) return;
    const listState = this.#host.listState();
    if (listState.listEnded && listState.headerLoaded > (info.awemeCount || 0)) {
      info.awemeCount = listState.headerLoaded;
      this.#persistReconciledCount(info);
    }
    // 账号级不可见且侧栏尚未加载到作品：作品数与更新日期按 0 / — 展示（与落库清零、卡片、排序同口径）；
// 若侧栏确实加载到了作品，则不再隐藏真实加载数（上面的对账逻辑已接管）
    const staleInaccessible =
      !listState.headerLoaded && isInaccessibleAuthorCalibrateStatus(info.calibrateStatus);
    const total = staleInaccessible ? 0 : info.awemeCount;
    const updatedAt = staleInaccessible ? 0 : info.lastUpdateAt;
    const count = total != null && total > 0 ? `${listState.headerLoaded} / ${utils.formatCount(total)} 作品` : `${listState.headerLoaded} 作品`;
    if (dom.sidebarAuthorSubMeta) {
      dom.sidebarAuthorSubMeta.textContent = updatedAt ? `${count} · ${utils.formatUpdateTime(updatedAt)}` : count;
    }
    this.#renderCalibrateStatus(listState);
    this.#renderWorksGroups();
  }

  // 作者头校准异常标记：优先用 RESOLVE_AUTHOR_STATS 失败的临时状态（更新鲜），否则用记录里
  // 落库的 calibrateStatus；侧栏已实际加载到作品时隐藏「账号级不可见」的过时结论。
  #renderCalibrateStatus(listState) {
    const el = dom.sidebarAuthorCalibrate;
    if (!el) return;
    const info = this.#author;
    if (!info) return;
    let status = "";
    let detail = "";
    let at = 0;
    if (this.#probeStatus) {
      status = this.#probeStatus.status || "";
      detail = this.#probeStatus.detail || "";
    } else {
      status = normalizeAuthorCalibrateStatus(info.calibrateStatus);
      detail = info.calibrateDetail || "";
      at = Number(info.calibratedAt) || 0;
    }
    if (
      listState.headerLoaded > 0 &&
      (status === AUTHOR_CALIBRATE.PRIVATE ||
        status === AUTHOR_CALIBRATE.NOT_FOUND ||
        status === AUTHOR_CALIBRATE.INVISIBLE)
    ) {
      status = "";
    }
    const abnormal = isAbnormalAuthorCalibrateStatus(status);
    el.classList.toggle("hidden", !abnormal);
    el.textContent = abnormal ? authorCalibrateLabel(status) : "";
    if (abnormal) {
      const tip = [authorCalibrateTip(status)];
      if (detail) tip.push(`详情：${detail}`);
      if (at) tip.push(`最近校准：${utils.formatUpdateTime(at)}`);
      el.title = tip.filter(Boolean).join(" · ");
    } else {
      el.removeAttribute("title");
    }
  }

  // 入库分布：按 uid 从 background 只读作品域 groupId_uid_sort 索引逐组 count（不物化记录）。
  // 独立代际与作者分页互不牵制：分布晚回只影响第二段文案，列表照常渲染
  async refreshWorksGroups() {
    const info = this.#author;
    const uid = info?.uid != null ? String(info.uid) : "";
    const token = ++this.#groupsToken;
    if (!uid) {
      this.#worksGroups = null;
      this.#renderWorksGroups();
      return;
    }
    if (this.#worksGroups && this.#worksGroups.uid !== uid) this.#worksGroups = null;
    const res = await services.loadAuthorWorkGroups(uid);
    if (token !== this.#groupsToken) return;
    if (String(this.#author?.uid ?? "") !== uid) return;
    this.#worksGroups = res
      ? { uid, groups: Array.isArray(res.groups) ? res.groups : [] }
      : null;
    this.#renderWorksGroups();
  }

  // 头部右段：入库分组分布（纯文本）。每个分组是一段「组名 条数」的只读文本，
  // 不参与点击/键盘交互，也不触发跳转与作者过滤；只显示有记录的分组，不再额外写
  // 「入库 N」总量标签（总量可由各组条数求和读出）。组数不封顶；侧栏窄时整簇裁切
  #renderWorksGroups() {
    const el = dom.sidebarAuthorGroups;
    if (!el) return;
    const dist = this.#worksGroups;
    const uid = this.#author?.uid != null ? String(this.#author.uid) : "";
    if (!dist || !uid || dist.uid !== uid) {
      if (this.#groupsKey) {
        el.textContent = "";
        el.classList.add("hidden");
        this.#groupsKey = "";
      }
      return;
    }
    const key = `${dist.uid}|${this.#author?.nickname || ""}|${dist.groups
      .map((g) => `${g.id}:${g.name}:${g.count}`)
      .join(",")}`;
    if (key === this.#groupsKey) return;
    this.#groupsKey = key;
    el.textContent = "";

    for (const g of dist.groups) {
      const stat = document.createElement("span");
      stat.className = "sidebar-group-stat";
      stat.title = `${g.name} · ${utils.formatCount(g.count)} 件作品`;
      const name = document.createElement("span");
      name.className = "sidebar-group-stat-name";
      name.textContent = g.name;
      const count = document.createElement("span");
      count.className = "sidebar-group-stat-count";
      count.textContent = utils.formatCount(g.count);
      stat.append(name, count);
      el.appendChild(stat);
    }
    // 没有可显示的分组（入库 0 或回包为空）时整簇隐藏，不留空行/空容器
    el.classList.toggle("hidden", dist.groups.length === 0);
  }

  // 对账上调的总数回写作者域（关注/候选两域）：当前就在作者域时同步 state 条目与可见卡；
  // 作品型三域没有作者记录可改本地，只发跨域统计补丁。state 条目整对象替换 +
  // dataVersion++（视图缓存失效判据，与 #calibrateFollowing 同款写回）；可见卡走网格填充
  // 原语整体重填，卡不在 DOM（虚拟化/已切域）时只更新 state，后续重渲自然取到新值。
  // 落库经 PATCH_AUTHOR_STATS fire-and-forget（bgMsg 不 reject）：store 侧只增不减，
  // 与在途校准回包竞态时按 0 值保护收敛，后到的 0 不会清掉先写的对账值
  #persistReconciledCount(info) {
    if (!info?.uid) return;
    const uid = String(info.uid);
    this.#persistAuthorStats(uid, { awemeCount: info.awemeCount });
    if (!config.AUTHOR_RECORD_DOMAINS.includes(state.domain)) return;
    const domain = state.domain;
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
  }

  // 跨域统计回写（PATCH_AUTHOR_STATS）：只带 >0 的字段，全空不发；不 await、失败静默，
  // 头部展示不依赖落库结果
  #persistAuthorStats(uid, { awemeCount = 0, lastUpdateAt = 0 } = {}) {
    const count = Math.floor(Number(awemeCount) || 0);
    const at = Math.floor(Number(lastUpdateAt) || 0);
    if (!uid || (count <= 0 && at <= 0)) return;
    services.saveAuthorStats(uid, { awemeCount: count, lastUpdateAt: at });
  }
}
