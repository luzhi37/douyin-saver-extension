// ---------- AuthorGrid ----------
import { config, dom, state, utils } from '../core.js';
import { VirtualGrid } from './virtual-grid.js';
import { gridRegistry } from './grid-registry.js';
import { createProbeQueue } from './probe-queue.js';
import { worksViewModel } from '../data/works-view-model.js';
import { batch } from '../data/batch.js';
import { detail } from '../components/detail.js';
import { sidebar } from '../components/sidebar.js';
import {
  authorCalibrateLabel,
  authorCalibrateTip,
  authorDisplayStats,
  isAbnormalAuthorCalibrateStatus,
} from '../../shared/author-status.js';

// ---------- AuthorGrid ----------
// 作者档案型域（followings 原生关注 / candidates 扩展候选）共用同一套作者卡渲染与交互：
// 卡片类名/骨架模板/勾选框/CSS 全部复用，仅域键、空态文案与筛选空态文案不同。
// 与 search-bar/batch/detail/sidebar 存在循环 import（它们各自反向引用本模块）：单例引用全部
// 发生在方法体内、模块图完全求值之后才被触达，靠 ES live binding 安全消解（AGENTS.md 设计例外）
class AuthorGrid extends VirtualGrid {
  // 头像分帧探针队列（probe-queue 共用壳），避免同步赋 src 触发批量网络/解码调度；
  // 失败走首字回退，出队预检跳过已被后续重填覆盖的条目
  #probeQueue = createProbeQueue({
    budget: config.GRID_IMG_PER_FRAME,
    prefetchCap: config.PROBE_PREFETCH_INFLIGHT,
    maxQueue: config.PROBE_MAX_QUEUE,
    dequeueCheck: (t) => this.#avatarTargetAlive(t.img, t.gen),
    alive: (t) => this.#avatarTargetAlive(t.img, t.gen),
    commit: (t) => {
      t.img.style.backgroundImage = utils.cssUrl(t.url);
      t.img.classList.remove("media-loading");
      detail.markMediaOk();
    },
    fail: (t) => {
      detail.markMediaFail();
      const card = t.img.closest(".following-card");
      this.#showAvatarFallback(t.img, card?.querySelector(".following-avatar-fallback"), t.nickname);
    },
  });
  // 勾选框模板（options.html authorCheckboxTemplate）：骨架模板不含勾选框，填充时 clone 补入
  #checkboxTmpl = document.getElementById("authorCheckboxTemplate");
  #domain = "";
  #filteredEmptyMsg = "";
  #checkboxLabel = "选择作者";

  constructor({ domain, emptyMsg, emptyHint, filteredEmptyMsg, checkboxLabel }) {
    super({
      container: dom.mainContainer,
      itemClass: "following-card",
      skeletonClass: "following-skeleton",
      itemKey: "uid",
      emptyMsg,
      emptyHint,
    });
    this.#domain = domain;
    this.#filteredEmptyMsg = filteredEmptyMsg;
    this.#checkboxLabel = checkboxLabel || "选择作者";
  }

  renderAuthorCards(view) {
    // 首屏预铺统一由网格的按行窗口容量决定（作者域首段进 DOM 后实测行高再收口）；
    // 筛选切换同样全量拆建，但不再单独降档到 600——窗口容量本身已低于旧上限。
    const filtered = worksViewModel.isFilterActive();
    if (filtered) {
      this.render(view, this.#filteredEmptyMsg, "调整搜索关键词后重试", 0);
    } else {
      this.render(view, this.emptyText, this.emptyHintText, 0);
    }
  }

  fillCard(card, author) {
    card.classList.remove(this.skeletonClass);
    card.dataset.uid = author.uid;

    let checkbox = card.querySelector(".following-checkbox");
    if (!checkbox) {
      // 骨架模板不含勾选框：避免批量模式一次性对上千个骨架做样式重排/重绘，仅在卡片填充时
      // 从 authorCheckboxTemplate 克隆补入（勾选图标为模板内静态 SVG），随卡摘除
      checkbox = this.#checkboxTmpl.content.firstElementChild.cloneNode(true);
      checkbox.setAttribute("aria-label", this.#checkboxLabel);
      card.prepend(checkbox);
    }
    batch.updateCheckboxDOM(checkbox, state.selectedIds.has(author.uid));
    // Shift 锚点高亮随填充恢复（重挂后新填充的卡重新打标）
    card.classList.toggle("range-anchor", batch.anchorId === author.uid);

    const avatar = card.querySelector(".following-avatar");
    const fallback = card.querySelector(".following-avatar-fallback");
    this.#bumpFillGen(card);
    avatar.classList.add("media-loading");
    avatar.style.display = "";
    fallback?.classList.add("hidden");

    const avatarUrl = author.avatarLarger || author.avatar || "";
    if (avatarUrl) this.#enqueueAvatar(avatar, avatarUrl, author.nickname, card.dataset.fillGen);
    else this.#showAvatarFallback(avatar, fallback, author.nickname);

    card.querySelector(".following-nickname").textContent = author.nickname || "未知";
    // 账号级不可见（私密/注销/作品不可见）按统一口径显示 0 作品 / — 日期：
    // 既与落库清零一致，也让旧版本残留的脏值在界面立即归零
    const display = authorDisplayStats(author);
    card.querySelector(".stat-works").textContent = utils.formatCount(display.awemeCount) + " 作品";
    const updateEl = card.querySelector(".following-update");
    updateEl.textContent = utils.formatUpdateTime(display.lastUpdateAt);
    // 校准异常标记：私密/注销/作品不可见/取数失败时在作品数后显示状态，
    // 旧作品数与更新日期保留（title 给出原因、细节与最近校准时间）
    const statusEl = card.querySelector(".following-status");
    const abnormal = isAbnormalAuthorCalibrateStatus(author.calibrateStatus);
    card.classList.toggle("calibrate-abnormal", abnormal);
    if (statusEl) {
      statusEl.classList.toggle("hidden", !abnormal);
      statusEl.textContent = abnormal ? authorCalibrateLabel(author.calibrateStatus) : "";
      if (abnormal) {
        const tip = [authorCalibrateTip(author.calibrateStatus)];
        if (author.calibrateDetail) tip.push(`详情：${author.calibrateDetail}`);
        if (author.calibratedAt) tip.push(`最近校准：${utils.formatUpdateTime(author.calibratedAt)}`);
        statusEl.title = tip.filter(Boolean).join(" · ");
      } else {
        statusEl.removeAttribute("title");
      }
    }
  }

  // 作者域局部 upserts：只重填当前容器内命中的作者卡，不整域 render。
  // fillCard 可重复调用（骨架移除、勾选态/头像代际/统计/更新时间重写）。
  updateCardsDOM(updates) {
    if (!updates?.length) return;
    const cards = new Map();
    for (const card of this.containerEl.querySelectorAll(".following-card[data-uid]")) {
      cards.set(String(card.dataset.uid), card);
    }
    for (const { uid, author } of updates) {
      const card = cards.get(String(uid));
      if (card) this.fillCard(card, author);
    }
  }

  // 头像不可用时的占位：灰底圆圈换为昵称首字，不再让头像凭空消失
  #showAvatarFallback(avatar, fallback, nickname) {
    avatar.classList.remove("media-loading");
    avatar.style.display = "none";
    avatar.style.backgroundImage = "";
    if (!fallback) return;
    const initial = (nickname || "").trim().charAt(0).toUpperCase();
    fallback.textContent = initial || "?";
    fallback.classList.remove("hidden");
  }

  // 填充代际：卡片每次重填自增，使在途探针结果过期作废，防止跨代提交旧 URL
  #bumpFillGen(card) {
    card.dataset.fillGen = String((Number(card.dataset.fillGen) || 0) + 1);
  }
  #avatarTargetAlive(img, gen) {
    if (!img.isConnected || img.closest(".following-skeleton")) return false;
    const card = img.closest(".following-card");
    return !!card && card.dataset.fillGen === gen;
  }

  // 头像分帧预载：离屏探针先行请求，只有成功的 URL 才提交给头像节点。
  // 头像是 div+background-image：背景图失败时浏览器不绘制任何占位图标，断裂图在元素层面失去载体
  #enqueueAvatar(img, url, nickname, gen) {
    this.#probeQueue.enqueue({ img, url, nickname, gen });
  }

  handleClick(event, author, el) {
    // 两个作者域共用卡片类名与 uid itemKey：非当前域的实例不得响应（同作者同时在两域时防双触发）
    if (state.domain !== this.#domain) return;

    // Ctrl/Cmd + 点击作者卡（任意区域，含头像/统计区/勾选框）：唯一的主页跳转入口，
    // 统一在新标签打开作者主页。修饰键旁路只保留「打开主页」一条路径
    if (event.ctrlKey || event.metaKey) {
      event.stopPropagation();
      window.open(author.profileUrl || `${config.URL_BASE}/user/${author.uid}`, "_blank");
      return;
    }

    const checkbox = el.querySelector(".following-checkbox");

    if (event.target.closest(".following-checkbox")) {
      event.stopPropagation();
      batch.toggleBatchSelect(author.uid, checkbox, event.shiftKey);
      return;
    }

    // 批量模式：头像+昵称行（.following-main）参与选中；该行以外的卡片区域保持
    // 正常点击语义——打开侧边作品栏，不再因批量模式而失效
    if (state.batchMode) {
      if (event.target.closest(".following-main")) {
        batch.toggleBatchSelect(author.uid, checkbox, event.shiftKey);
        return;
      }
      sidebar.openSidebar(author);
      return;
    }

    // 头像不再单独跳转作者主页：普通点击与卡片其余区域同语义，打开侧边作品栏
    sidebar.openSidebar(author);
  }
}

export const followingsGrid = new AuthorGrid({
  domain: "followings",
  emptyMsg: "还没有保存的关注者",
  emptyHint: "点击菜单「扫描」获取你的关注列表",
  filteredEmptyMsg: "没有符合筛选条件的关注者",
  checkboxLabel: "选择关注者",
});

export const candidatesGrid = new AuthorGrid({
  domain: "candidates",
  emptyMsg: "还没有候选作者",
  emptyHint: "在「工具」中粘贴作者主页链接",
  filteredEmptyMsg: "没有符合筛选条件的候选作者",
  checkboxLabel: "选择候选作者",
});

// 网格实例登记（GridRegistry 不反向 import 网格类；消费方只查表）
gridRegistry.register("followings", followingsGrid);
gridRegistry.register("candidates", candidatesGrid);
