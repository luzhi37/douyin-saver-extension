// ---------- Detail ----------
import { config, dom, state, utils, services, store } from '../core.js';
import { gridRegistry } from '../grids/grid-registry.js';
import { worksViewModel } from '../data/works-view-model.js';
import { dialog } from './dialog.js';
import { sidebar } from './sidebar.js';
import { detailDownload } from './detail-download.js';
import { DetailNote } from './detail-note.js';
import { mediaHealth } from './media-health.js';
import { detailOpener } from './detail-opener.js';
import { workReactionSync } from './work-reaction-sync.js';

// ---------- Detail ----------
class Detail {
  #download = detailDownload;
  #note = new DetailNote({
    updateCounters: (work, imageIndex) => this.#updateCounters(work, imageIndex),
    setMediaAspect: (w, h) => this.#setMediaAspect(w, h),
    hideImageFailed: () => this.#hideImageFailed(),
    showImageFailed: () => this.#showImageFailed(),
    clearDetailImage: () => this.#clearDetailImage(),
    markMediaOk: () => this.markMediaOk(),
    markMediaFail: () => this.markMediaFail(),
    mediaRetryBlocked: () => this.mediaRetryBlocked(),
    syncMuteBtn: () => this.#syncDetailMuteBtn(),
    toggleMediaMute: (el) => this.#toggleMediaMute(el),
    nextOnEnd: () => this.nextOnEnd(),
    renderDetail: () => this.renderDetail(),
    addCleanup: (fn) => this.addCleanup(fn),
    // 详情图集轮播起播：详情与侧栏瓜分同屏时播放互斥——详情一开始播，先停掉侧栏悬停预览
    onMediaPlay: () => sidebar.stopAllMedia(),
  });


  #index = -1;
  // 当前展示作品的 awemeId（字符串）：详情导航按「实际渲染顺序」重锚定的键——网格在
  // 详情打开期间重渲（渐进加载完成整渲/STORE_CHANGED 整刷）时，同一 #index 可能指向
  // 另一作品，靠该键把展示作品钉住、并把 #index 换算到新顺序里的位置
  #currentId = null;
  // 当前展示作品快照：网格/域变化把该作品移出导航列表后（如详情内取消点赞移出点赞域），
  // #currentId 查不到时兜底返回仍显示在屏上的这件作品，避免 #resolveIndex 退回旧下标
  // 指到邻件、按钮态与后续操作错位
  #currentWork = null;
  // 外部导航源（侧栏作品卡普通点击打开）：侧栏作品是作者页 API 即时产物，不在主网格
  // 视图里，导航列表改用调用方快照（侧栏已加载条目，与列表同序）。会话期间 #navList()
  // 恒返回该快照；closeDetail 清除回到网格导航源
  #externalList = null;
  #cleanups = [];
  #loopMode = "single";
  #detailListenersAttached = false;
  #wheelAt = 0;                 // wheel 切作品冷却时间戳（触控板惯性每秒数十次事件防连切）
  #trackPlayed = null;
  #trackThumb = null;
  #trackBuffered = null;
  #timeTip = null;
  #imgProbeToken = 0;
  #bgProbeToken = 0;
  #avatarProbeToken = 0;
  // 作者头像 URL 按 uid 缓存（"" = 作者域无头像）：每个作者首次展示只查一次作者域
  #authorAvatarCache = new Map();
  // 当前已展示头像的 uid：同一作者连续切作品时跳过重渲染，避免头像闪烁
  #avatarShownFor = null;
  // 右缘三态按钮：当前作品在 works/favorites/collections 三域的存在性；
  // #reactionToken 按作品代际作废在途判定，#pendingReactions 的键 = domain:awemeId
  #reaction = { awemeId: null, works: false, favorites: false, collections: false };
  #reactionLoading = false;
  #reactionToken = 0;
  #pendingReactions = new Set();
  #rmQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
  #reduceMotion() {
    return this.#rmQuery.matches;
  }
  #toggleMediaMute(el) {
    state.mediaMuted = !state.mediaMuted;
    el.muted = state.mediaMuted;
    this.#syncDetailMuteBtn();
    gridRegistry.forDomain("works").syncMediaMute();
  }

  // 静音按钮（状态类/aria）统一从 state.mediaMuted 同步：图标显隐由 CSS 随 .muted
  // 翻转（双态 SVG 恒驻按钮内），视频与图集音乐两条渲染路径共用
  #syncDetailMuteBtn() {
    dom.detailMuteBtn.classList.toggle("muted", state.mediaMuted);
    const label = state.mediaMuted ? "取消静音" : "静音";
    dom.detailMuteBtn.setAttribute("aria-label", label);
  }

  // ---------- 导航：详情与网格共用「实际渲染顺序」 ----------
  // 虚拟网格的 #viewItems 快照（renderedItems）是用户所见卡片 DOM 的唯一权威顺序
  //（Batch 的 Shift 连选已按此取序）。渐进加载期（作品数排序/加载中途切排序 → 页序与
  // 视图序失配，网格静默累积待完成整渲）视图函数可能已随 dataVersion 增长，而网格仍停在
  // 上一次渲染的顺序——此时按 getWorksView() 现算会让详情全程与网格可见顺序错位。
  // 快照缺失（尚未渲染/清场后）才回退视图函数
  #navList() {
    // 外部导航源优先：侧栏会话期间网格视图与导航无关
    if (this.#externalList) return this.#externalList;
    const rendered = gridRegistry.activeWorkRecordGrid()?.renderedItems();
    return rendered || worksViewModel.getWorksView();
  }

  // 展示作品在当前导航列表中的下标：优先按 #currentId 重锚定（网格重渲换了顺序时仍
  // 指向同一作品），查不到（已删除/换域）退回旧下标
  #resolveIndex(list) {
    if (this.#currentId == null) return this.#index;
    const idx = list.findIndex((w) => String(w.awemeId) === this.#currentId);
    return idx === -1 ? this.#index : idx;
  }

  #setCurrent(idx, list) {
    const work = list[idx] || null;
    this.#index = idx;
    this.#currentId = work ? String(work.awemeId) : null;
    this.#currentWork = work;
    return work;
  }

  // Detail 导航与网格共用同一渲染顺序：详情内翻页只在可见（已渲染）条目间进行
  openDetailIndex(awemeId) {
    const list = this.#navList();
    const idx = list.findIndex((w) => String(w.awemeId) === String(awemeId));
    if (idx === -1) return null;
    return this.#setCurrent(idx, list);
  }

  getCurrentWork() {
    const list = this.#navList();
    if (this.#currentId != null) {
      const idx = list.findIndex((w) => String(w.awemeId) === this.#currentId);
      if (idx !== -1) return list[idx];
    }
    return this.#currentWork || list[this.#resolveIndex(list)] || null;
  }

  closeDetailIndex() {
    this.runCleanups();
    this.#index = -1;
    this.#currentId = null;
    this.#currentWork = null;
  }

  nextDetailIndex() {
    const list = this.#navList();
    const idx = this.#resolveIndex(list);
    if (idx < list.length - 1) return this.#setCurrent(idx + 1, list);
    return null;
  }

  prevDetailIndex() {
    const list = this.#navList();
    const idx = this.#resolveIndex(list);
    if (idx > 0) return this.#setCurrent(idx - 1, list);
    return null;
  }

  addCleanup(fn) {
    this.#cleanups.push(fn);
  }

  runCleanups() {
    for (const fn of this.#cleanups.splice(0)) {
      try {
        fn();
      } catch (e) {
        console.debug("[DDM] detail cleanup failed:", e);
      }
    }
  }

  cycleLoopMode() {
    if (this.#loopMode === "single") {
      this.#loopMode = "group";
    } else if (this.#loopMode === "group") {
      this.#loopMode = "off";
    } else {
      this.#loopMode = "single";
    }
    return this.#loopMode;
  }

  nextOnEnd() {
    if (this.#loopMode === "single") return "single";
    const list = this.#navList();
    const total = list.length;
    if (this.#loopMode === "group" && total > 1) {
      const idx = this.#resolveIndex(list);
      this.#setCurrent(idx < total - 1 ? idx + 1 : 0, list);
      return "group";
    }
    return "off";
  }

  // 当前域本地摘卡收口（记录已从后台删除，或点赞/收藏远端取消成功后本地记录已删）：
  // authorCount 完整视图保留稳定顺序、不整域重载；视图不完整（加载中/分页中断）才回退
  // 整域重载（keepDetail：详情层不因摘卡退出，由调用方决定是否顺延）
  async #dropCurrentWorkLocally(awemeId) {
    const authorOrderActive = worksViewModel.isAuthorOrderActive();
    const patchable = authorOrderActive && worksViewModel.isAuthorViewPatchable();
    store.removeWorkRecordSilent(state.domain, new Set([awemeId]), {
      preserveAuthorOrder: patchable,
    });
    state.selectedIds.delete(awemeId);
    gridRegistry.activeWorkRecordGrid().removeItems(new Set([awemeId]));
    store.refreshGroups();
    worksViewModel.syncCount();
    if (authorOrderActive && !patchable) {
      await worksViewModel.reloadForPageOrder({ keepDetail: true });
    }
  }

  // 当前作品从导航序列移除后的详情收口：外部导航源（侧栏已加载条目快照）保持播放——
  // 侧栏序列是平台作品列，取消点赞/收藏/入库只改本地域，不等于离开该序列；网格导航源
  // 按移除前下标顺延（越界钳末条，空列表关层）。调用方先完成数据删除与本地摘卡
  #advanceAfterRemoval(beforeIndex) {
    if (this.#externalList) return;
    if (dom.detailOverlay.classList.contains("hidden")) return;
    const list = this.#navList();
    if (list.length === 0) {
      this.closeDetail();
      return;
    }
    const at = Math.min(Math.max(beforeIndex, 0), list.length - 1);
    this.#setCurrent(at, list);
    this.renderDetail();
  }

  updateLoopBtn(isVideo) {
    // 三态图标为静态 SVG 恒驻按钮内，data-loop 属性驱动 CSS 显隐
    dom.detailLoopBtn.dataset.loop = this.#loopMode;
    let label = "不循环";
    if (this.#loopMode === "single") label = isVideo ? "单作品循环" : "幻灯片循环";
    else if (this.#loopMode === "group") label = "分组循环";
    dom.detailLoopBtn.setAttribute("aria-label", label);
  }

  // ===== 详情层 UI 增强（见 docs/07-options-ui.md「详情」）=====

  // 计数展示：视频时间（#renderVideoProgress 维护 detailTime）与图集 K/N
  // （#detailOrder，随 #noteShowImage 更新）都紧贴播放键右侧，与昵称同处 meta 单行；
  // 作者随后，发布日期最后；底栏中部不设控件，最右端仍是作品序号。
  #updateCounters(work, imageIndex = 0) {
    // 图集顺序位（meta 单行，播放键右侧；视频隐藏）
    if (work.type === "note" && work.images?.length) {
      dom.detailOrder.textContent = `${imageIndex + 1}/${work.images.length}`;
    }
    this.#syncWorkCounter();
  }

  // 作品序号 K/N（播放条最右端）：只依赖导航列表，与媒体/图集进度解耦。
  // 详情打开期间数据写入改写导航顺序（整域重载/头插/分页）时只重算这一处，
  // 不重渲染、不重置图集当前图
  #syncWorkCounter() {
    const list = this.#navList();
    const total = list.length;
    if (total > 1) {
      dom.detailCounterInput.value = String(this.#resolveIndex(list) + 1);
      dom.detailCounterTotal.textContent = ` / ${total.toLocaleString("zh-CN")}`;
      this.#resizeCounterInput();
      dom.detailCounter.classList.remove("hidden");
      // 焦点在输入框内时（渲染中切作品/跳转后）重选全文，下一次键入直接替换
      if (document.activeElement === dom.detailCounterInput) dom.detailCounterInput.select();
    } else {
      dom.detailCounter.classList.add("hidden");
    }
  }

  // 网格导航列表在详情打开期间被数据写入改写后，仅同步作品序号 K/N（不重渲媒体）。
  // 外部导航源是侧栏序列，与网格数据无关；当前作品已不在新列表（被删除/移出）时
  // 交给移除/顺延路径收口，不能按旧下标误报；输入框编辑中不打断用户输入。
  syncNavCounter() {
    if (dom.detailOverlay.classList.contains("hidden")) return;
    if (this.#externalList || this.#currentId == null) return;
    if (document.activeElement === dom.detailCounterInput) return;
    const list = this.#navList();
    const idx = list.findIndex((w) => String(w.awemeId) === this.#currentId);
    if (idx === -1) return;
    this.#index = idx;
    this.#syncWorkCounter();
  }

  // 侧栏「存入」两态切换的删除分支不广播 STORE_CHANGED：网格已由 Sidebar 本地摘卡，
  // 详情若仍停在被删作品上需要同样的顺延收口；外部侧栏导航源保持播放（侧栏序列不等于
  // 作品域成员资格，与 Detail 内取消入库的规则一致）
  handleWorkRemoved(awemeId) {
    if (dom.detailOverlay.classList.contains("hidden")) return;
    if (this.#externalList || state.domain !== "works") return;
    if (String(this.#currentId) !== String(awemeId)) return;
    this.#advanceAfterRemoval(this.#index);
  }

  // K 输入框宽度自适应（ch = 本字体数字宽）：取总位数与当前输入位数的较大者，防位数增长截断
  #resizeCounterInput() {
    const input = dom.detailCounterInput;
    input.style.width = `${Math.max(String(this.#navList().length).length, input.value.length)}ch`;
  }

  #revertCounterInput() {
    const list = this.#navList();
    dom.detailCounterInput.value = String(this.#resolveIndex(list) + 1);
    this.#resizeCounterInput();
  }

  // K 提交跳转：非数字/越界钳制到 [1, N]；相邻序号保留方向感过渡（与 ↑/↓ 同语义），远跳走普通淡入。
  // 网格会话关闭详情按最后展示件落位（跳转结果自然落位）；外部导航源（侧栏）关闭不恢复网格
  #commitCounterJump() {
    const list = this.#navList();
    const total = list.length;
    const k = parseInt(dom.detailCounterInput.value, 10);
    if (total === 0 || !Number.isFinite(k)) return this.#revertCounterInput();
    const target = Math.min(Math.max(k, 1), total) - 1;
    const cur = this.#resolveIndex(list);
    if (target === cur) return this.#revertCounterInput();
    const dir = Math.abs(target - cur) === 1 ? (target > cur ? 1 : -1) : 0;
    this.#setCurrent(target, list);
    this.renderDetail(dir);
  }

  // 加载指示复位
  #resetMediaStatus(isVideo) {
    dom.detailLoader.classList.toggle("hidden", !isVideo);
  }

  // 清晰列宽自适应：写入 --media-aspect（.media-view 宽度 = min(视口宽, 可视高×比例)）。
  // 视频=loadedmetadata 的 videoWidth/Height，图片=探针 naturalWidth/Height；
  // 宽高无效（未加载/音频流）回落 9:16 缺省，切作品时主动复位防上一件比例残留
  #setMediaAspect(w, h) {
    const aspect = w > 0 && h > 0 ? w / h : 9 / 16;
    dom.detailOverlay.style.setProperty("--media-aspect", aspect.toFixed(4));
  }

  // 背景虚化的健壮提交：候选 URL 逐个探针，成功才写入 --bg-url（带引号转义）；
  // 全部失效或本件无可用封面时降级为统一深色底（--bg-url:none），绝不回退到上一件作品的模糊封面。
  // 直接给 CSS 背景塞失效链接会静默变成纯黑——note 类型"虚化丢失"的根源即此。
  #applyDetailBg(candidates) {
    const urls = [...new Set(candidates.map((u) => utils.pickHttpsUrl(u || "")).filter(Boolean))];
    if (!urls.length) {
      dom.detailOverlay.style.setProperty("--bg-url", "none");
      return;
    }
    const token = ++this.#bgProbeToken;
    const commit = (u) => {
      const newUrl = utils.cssUrl(u);
      if (dom.detailOverlay.style.getPropertyValue("--bg-url") !== newUrl) {
        dom.detailOverlay.style.setProperty("--bg-url", newUrl);
      }
    };
    const tryNext = (i) => {
      if (token !== this.#bgProbeToken) return;
      if (i >= urls.length) {
        // 全部失效：统一深色底，不沿用上一件成功封面
        dom.detailOverlay.style.setProperty("--bg-url", "none");
        return;
      }
      const probe = new Image();
      probe.onload = () => {
        if (token !== this.#bgProbeToken) return;
        this.markMediaOk();
        // decode 保证提交时首帧完整可绘；decode 失败（罕见）也照常提交——背景失败不可见
        const doCommit = () => {
          if (token !== this.#bgProbeToken) return;
          commit(urls[i]);
        };
        if (typeof probe.decode === "function") probe.decode().then(doCommit, doCommit);
        else doCommit();
      };
      probe.onerror = () => {
        if (token !== this.#bgProbeToken) return;
        tryNext(i + 1);
      };
      probe.src = urls[i];
    };
    tryNext(0);
  }

  // 切换器下的作者头像：外层真 <a href> 承载链接语义（普通左键由 initDetailEvents 拦截
  // 开侧边栏，Ctrl/Cmd/中键/右键走浏览器默认新标签），内层 div 承载图片（div+background-image
  // + 探针先行）。数据作者域档案优先（GET_AUTHOR_BY_UID 主键直读），作品记录 authorAvatar
  // 快照兜底；结果按 uid 缓存（含空值负缓存）。候选链逐个探针，全部失效不落可见节点；
  // 切作品先摘旧图并作废在途探针，补全期间绝不残留上一作者头像
  #renderAuthorAvatar(work) {
    const el = dom.detailAuthorAvatar;
    const link = dom.detailAuthorLink;
    const uid = String(work.uid || "");
    if (work.authorHomeUrl) link.href = work.authorHomeUrl;
    else link.removeAttribute("href");
    link.setAttribute("aria-label", work.nickname ? `打开 @${work.nickname} 的主页` : "打开作者主页");
    // 同一作者（uid 相同）且头像已展示：保持现状，避免连续切同作者作品时头像闪一下
    if (uid && uid === this.#avatarShownFor && !link.classList.contains("hidden")) {
      ++this.#avatarProbeToken;
      return;
    }
    this.#avatarShownFor = null;
    const token = ++this.#avatarProbeToken;
    link.classList.add("hidden");
    el.style.backgroundImage = "";
    const commit = (urls) => {
      if (token !== this.#avatarProbeToken) return;
      const list = [...new Set(urls.map((u) => utils.pickHttpsUrl(u || "")).filter(Boolean))];
      const tryNext = (i) => {
        if (token !== this.#avatarProbeToken || i >= list.length) return;
        const probe = new Image();
        probe.onload = () => {
          if (token !== this.#avatarProbeToken) return;
          el.style.backgroundImage = utils.cssUrl(list[i]);
          link.classList.remove("hidden");
          this.#avatarShownFor = uid || null;
        };
        probe.onerror = () => {
          if (token !== this.#avatarProbeToken) return;
          tryNext(i + 1);
        };
        probe.src = list[i];
      };
      tryNext(0);
    };
    const local = work.authorAvatar || "";
    if (!uid) return commit([local]);
    if (this.#authorAvatarCache.has(uid)) {
      return commit([this.#authorAvatarCache.get(uid), local]);
    }
    services.loadAuthorByUid(uid).then((records) => {
      const url = records?.followings?.avatarLarger || records?.candidates?.avatarLarger || "";
      this.#authorAvatarCache.set(uid, url);
      commit([url, local]);
    }).catch(() => commit([local]));
  }

  // 右缘三态按钮（点赞/收藏/入库）：三域存在性判定 + 两态渲染。
  // 判定走 GET_WORKS_BY_IDS（三域并行主键直读，不物化记录）；点击语义与侧栏
  // #setReaction / #toggleSaveWork 同链路：点赞/收藏远端成功后才落库/删本地；入库为
  // 作品域成员资格的两态切换（未入库 SAVE_WORKS、已入库 DELETE_WORKS，见 #saveCurrentWork）
  async #loadReactionPresence(work) {
    const awemeId = String(work.awemeId);
    const token = ++this.#reactionToken;
    this.#reaction = { awemeId, works: false, favorites: false, collections: false };
    this.#reactionLoading = true;
    this.#syncReactionButtons();
    const present = async (domain) => {
      const res = await services.bgMsg({
        type: "GET_WORKS_BY_IDS",
        domain,
        ids: [awemeId],
      }).catch(() => null);
      // ids 为主；items 兼容旧版 background（只含 awemeId 的轻量包装）
      const list = Array.isArray(res?.ids) ? res.ids : Array.isArray(res?.items) ? res.items.map((w) => w?.awemeId) : [];
      return list.filter((v) => v != null).map(String).includes(awemeId);
    };
    const [works, favorites, collections] = await Promise.all([
      present("works"),
      present("favorites"),
      present("collections"),
    ]);
    if (token !== this.#reactionToken) return;
    this.#reaction = { awemeId, works, favorites, collections };
    this.#reactionLoading = false;
    this.#syncReactionButtons();
  }

  // 三钮状态收口：loading / 非当前作品一律禁用；pending 单独压暗；active 只认当前作品
  #syncReactionButtons() {
    const work = this.getCurrentWork();
    const id = work ? String(work.awemeId) : "";
    const ready = Boolean(id) && !this.#reactionLoading && this.#reaction.awemeId === id;
    const sync = (btn, domain, addLabel, activeLabel) => {
      const active = ready && Boolean(this.#reaction[domain]);
      const pending = this.#pendingReactions.has(domain + ":" + id);
      btn.classList.toggle("on", active);
      btn.disabled = !ready || pending;
      let label = active ? activeLabel : addLabel;
      if (!ready) label = "状态确认中…";
      if (pending) label = "处理中…";
      btn.setAttribute("aria-label", label);
      btn.setAttribute("aria-pressed", String(active));
    };
    sync(dom.detailLikeBtn, "favorites", "点赞并加入点赞域", "取消点赞并移出点赞域");
    sync(dom.detailCollectBtn, "collections", "收藏并加入收藏域", "取消收藏并移出收藏域");
    sync(dom.detailSaveBtn, "works", "存入作品域", "移出作品域");
  }

  async #toggleReaction(domain) {
    const work = this.getCurrentWork();
    if (!work) return;
    const awemeId = String(work.awemeId);
    if (this.#reaction.awemeId !== awemeId || this.#reactionLoading) return;
    const key = domain + ":" + awemeId;
    if (this.#pendingReactions.has(key)) return;
    const active = !this.#reaction[domain];
    // 取消且目标域就是当前网格域：动作成功后该作品离开当前域，本地摘卡并让详情顺延；
    // 侧栏序列会话（#externalList）只摘网格卡，详情保持播放（见 #advanceAfterRemoval）
    const leavingCurrentDomain = !active && domain === state.domain;
    const label = config.DOMAINS_META[domain].label;
    this.#pendingReactions.add(key);
    this.#syncReactionButtons();
    try {
      const message = {
        type: domain === "favorites" ? "SET_FAVORITES" : "SET_COLLECTION",
        awemeId,
        active,
      };
      if (active) {
        // 跨域点赞/收藏剥离源域 groupId：作品域/另一作品域的分组 id 在目标域不存在，
        // 带入会让新记录落不进任何目标域分组（已在目标域的旧记录由 mergeWork 保留原分组）
        const target = { ...work };
        if (state.domain !== domain) delete target.groupId;
        message.work = target;
      }
      const res = await services.bgMsg(message);
      if (!res || res.ok !== true) {
        const error = res?.error || "未知错误";
        if (res?.hint) {
          dialog.showToast(res.hint, "error");
        } else if (error === "NO_FAVORITE_GUARD") {
          dialog.showToast(
            "独立模式缺少 ticket-guard 缓存，请在设置 → 独立模式 → 凭据缓存中点击「刷新全部」",
            "error",
          );
        } else {
          dialog.showToast(`${active ? label : "取消" + label}失败: ${error}`, "error");
        }
        return;
      }
      if (this.#reaction.awemeId === awemeId) this.#reaction[domain] = active;
      const stillLeaving = leavingCurrentDomain && domain === state.domain;
      let beforeIndex = 0;
      if (stillLeaving) {
        beforeIndex = this.#resolveIndex(this.#navList());
        // 远端取消成功后台已删本地记录（无 STORE_CHANGED），这里同步摘当前域卡片；
        // 本地收口异常不掩盖远端成功（下次整域重载自愈），继续翻转按钮/顺延
        try {
          await this.#dropCurrentWorkLocally(awemeId);
        } catch {
          /* 数据已删，UI 收口尽力而为 */
        }
      }
      // 同屏侧栏同一作品的 ♥/★ 按钮同步翻转（动作已落库，不再重复判定）
      workReactionSync.publish(awemeId, domain, active);
      dialog.showToast(active ? `已${label}并加入${label}域` : `已取消${label}并移出${label}域`, "success");
      // 仅当移除的仍是屏上作品且当前会话来自网格时顺延（侧栏序列/已切走不打扰）
      if (stillLeaving && String(this.#currentId) === awemeId) {
        this.#advanceAfterRemoval(beforeIndex);
      }
    } finally {
      this.#pendingReactions.delete(key);
      this.#syncReactionButtons();
    }
  }

  // 入库：作品域成员资格两态切换（与侧栏「存入」同款）——未入库 SAVE_WORKS 落库；
  // 已入库 DELETE_WORKS 移出（DELETE_WORKS 不广播，当前域即作品域时走
  // #dropCurrentWorkLocally 同步摘卡/分组计数/作者数排序，其他域只删作品域记录）。
  // 详情不再提供移除当前域记录的入口（底栏按钮与 Delete/Backspace 均已移除），
  // 本切换只负责作品域成员资格（移出作品域）
  async #saveCurrentWork() {
    const work = this.getCurrentWork();
    if (!work) return;
    const awemeId = String(work.awemeId);
    if (this.#reaction.awemeId !== awemeId || this.#reactionLoading) return;
    const key = "works:" + awemeId;
    if (this.#pendingReactions.has(key)) return;
    const removing = Boolean(this.#reaction.works);
    // 当前域即作品域：移出后该作品离开当前网格，本地摘卡并让详情顺延；侧栏序列会话
    // 只摘网格卡、详情保持播放（见 #advanceAfterRemoval）
    const leavingCurrentDomain = removing && state.domain === "works";
    this.#pendingReactions.add(key);
    this.#syncReactionButtons();
    try {
      if (removing) {
        const beforeIndex = leavingCurrentDomain ? this.#resolveIndex(this.#navList()) : 0;
        try {
          await this.#removeWorkFromWorks(awemeId);
        } catch (err) {
          dialog.showToast("移出作品域失败: " + (err.message || String(err)), "error");
          return;
        }
        if (this.#reaction.awemeId === awemeId) this.#reaction.works = false;
        // 同屏侧栏同一作品的「存入」按钮同步转暗
        workReactionSync.publish(awemeId, "works", false);
        dialog.showToast("已移出作品域", "success");
        // 仅当移除的仍是屏上作品且当前会话来自网格时顺延（侧栏序列/已切走不打扰）
        if (leavingCurrentDomain && state.domain === "works" && String(this.#currentId) === awemeId) {
          this.#advanceAfterRemoval(beforeIndex);
        }
        return;
      }
      // 源域非作品域时剥离 groupId / savedAt：groupId 会把作品带进源域分组；savedAt 是
      // 源域的首次保存时间，带进作品域会让「本次入库」落在旧位置而不是最新（mergeWork
      // 对新记录优先采用来值）。剥离后新作品按作品域入库时刻排到最前；已在作品域的旧
      // 记录由 mergeWork 的 old.savedAt 保护，不受影响
      const target = { ...work };
      if (state.domain !== "works") {
        delete target.groupId;
        delete target.savedAt;
      }
      const res = await services.bgMsg({ type: "SAVE_WORKS", works: [target] });
      if (!res || res.ok !== true) {
        dialog.showToast("存入作品域失败: " + (res?.error || "未知错误"), "error");
        return;
      }
      if (this.#reaction.awemeId === awemeId) this.#reaction.works = true;
      // 同屏侧栏同一作品的「存入」按钮同步转为已入库态
      workReactionSync.publish(awemeId, "works", true);
      dialog.showToast(`已存入作品域（新增 ${res.added ?? 0} · 更新 ${res.updated ?? 0}）`, "success");
    } finally {
      this.#pendingReactions.delete(key);
      this.#syncReactionButtons();
    }
  }

  // 从作品域移出（入库切换的反向分支）：恒删作品域记录；当前域即作品域时同步摘卡，
  // 其他域（点赞/收藏/回顾）不触碰当前视图。失败抛错由调用方 toast，按钮保持原态
  async #removeWorkFromWorks(awemeId) {
    const res = await services.deleteWorkRecord("works", [awemeId]);
    if (!res || res.ok !== true) throw new Error(res?.error || "未知错误");
    if (state.domain === "works") {
      // 数据已删，本地收口异常不掩盖移出成功；下次整域重载自愈
      try {
        await this.#dropCurrentWorkLocally(awemeId);
      } catch {
        /* UI 收口尽力而为 */
      }
    }
  }

  // 焦点是否落在可交互控件上（按钮/输入框/链接/滑块/文本域）：是则放行原生键盘行为
  #isInteractiveTarget(target) {
    return (
      target instanceof Element &&
      !!target.closest("button, input, a[href], textarea, select")
    );
  }

  // Tab 焦点圈定：焦点在 overlay 内循环。
  // 可见性用 rects 判断而非 offsetParent——fixed 定位元素（如右上关闭钮）的 offsetParent 恒为 null
  #trapFocus(e) {
    const focusables = [...dom.detailOverlay.querySelectorAll("button, input, a[href]")]
      .filter((el) => el.getClientRects().length > 0);
    if (!focusables.length) return;
    const first = focusables[0];
    const last = focusables[focusables.length - 1];
    const active = document.activeElement;
    const inside = dom.detailOverlay.contains(active);
    if (e.shiftKey && (!inside || active === first)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && (!inside || active === last)) {
      e.preventDefault();
      first.focus();
    }
  }

  async openDetail(awemeId) {
    // 详情打开优先于尾载深休息：提前结束当前 idle 等待，详情首帧不被分页拖住。
    services.boostEagerLoad();
    // 网格入口是独立的导航会话：必须结束此前的侧栏外部源，否则 #navList 仍返回旧侧栏
    // 快照，K/N 与网格数据写入完全脱节（openDetailExternal 才会重新设置外部源）。
    // 先在网格列表确认命中再清，避免打开失败时把正在进行的侧栏会话误降级
    const previousExternal = this.#externalList;
    this.#externalList = null;
    const work = this.openDetailIndex(awemeId);
    if (!work) {
      this.#externalList = previousExternal;
      return;
    }
    // 首开/已开由 hidden 态决定：必须在移除 hidden 之前取，否则首开恒被判为切换
    const isSwitch = !dom.detailOverlay.classList.contains("hidden");
    dom.detailOverlay.classList.remove("hidden");
    document.body.classList.add("detail-open");
    document.body.style.overflow = "hidden";
    this.renderDetail(0, { isSwitch });
  }

  // 外部导航源打开（侧栏作品卡普通点击）：导航列表 = 调用方快照（侧栏已加载条目，
  // 与列表同序），展示件为点击件；作品记录与作品域同构（formatWork/normalizeWork 产物，
  // 已带 video/images/cover），渲染管线零差异。详情已开时（侧栏瓜分态切作品）走
  // renderDetail 的 isSwitch 过渡分支
  // seedBgUrl：侧栏卡片已提交（已绘制）的封面 URL——详情首帧直接种给 --bg-url，
  // 命中同一图片缓存，避免等背景探针 onload 期间露出深色底
  openDetailExternal(work, list, seedBgUrl = "") {
    services.boostEagerLoad();
    const idx = list.findIndex((w) => String(w.awemeId) === String(work.awemeId));
    if (idx === -1) return;
    this.#externalList = list;
    this.#setCurrent(idx, list);
    const isSwitch = !dom.detailOverlay.classList.contains("hidden");
    dom.detailOverlay.classList.remove("hidden");
    document.body.classList.add("detail-open");
    document.body.style.overflow = "hidden";
    this.renderDetail(0, { isSwitch, seedBgUrl });
  }

  // dir: 1 下一作品 / -1 上一作品 / 0 无方向（首次打开或循环回跳），驱动方向感过渡
  // opts.isSwitch：首开/切换显式判定（openDetail/openDetailExternal 必须在移除 hidden 前取值，
  //   否则首开恒被判为切换，多等 2 帧）；媒体容器的过渡态始终保留，首开等首帧就绪再淡入
  // opts.seedBgUrl：侧栏卡片已提交封面，作为首帧背景种子（探针成功后再校正）
  renderDetail(dir = 0, opts = {}) {
    const isSwitch = opts.isSwitch === undefined
      ? !dom.detailOverlay.classList.contains("hidden")
      : Boolean(opts.isSwitch);
    const seedBgUrl = opts.seedBgUrl || "";
    const body = dom.detailBody;
    // 媒体容器先置于过渡态：首开也要等首帧就绪再淡入（避免视频未出帧时的空黑框）；
    // isSwitch 只决定是否延迟 2 帧/走方向动画（首开同步渲染，不再被误判为切换）
    body.classList.add("detail-transitioning");
    // 方向感入场：先清旧类再强制 reflow，保证同向连续切换也能重放动画；
    // prefers-reduced-motion 时跳过位移，只保留容器淡入（CSS 侧已把动画压到不可感知）
    body.classList.remove("enter-down", "enter-up");
    if (dir !== 0 && !this.#reduceMotion()) {
      void body.offsetWidth;
      body.classList.add(dir > 0 ? "enter-down" : "enter-up");
    }
    this.#transitionToNext(body, isSwitch, seedBgUrl);
  }

  #transitionToNext(body, isSwitch, seedBgUrl = "") {
    // 切换：等两帧让旧媒体淡出；首开：同步渲染，首帧即带背景种子
    const doRender = () => {
      this.runCleanups();
      const work = this.getCurrentWork();
      if (!work) return this.closeDetail();
      // 作品栏作者上下文不随详情展示作品联动：详情只播作品，作者换不换由用户在
      // 网格/侧栏显式触发（自动跟随已移除，勿重建）
      // 作废上一作品在途背景探针：本件可能不走 #applyDetailBg（视频直链缺失），
      // 旧探针不得越过本次复位/种子把上一件封面写回来
      this.#bgProbeToken++;

      // 切作品先复位背景为统一深色底，避免探针完成前残留上一件作品的模糊封面
      dom.detailOverlay.style.setProperty("--bg-url", "none");
      // 首帧背景种子：调用方已提交过的封面 URL（侧栏卡片=同一图片缓存命中）先种上，
      // 不必等背景探针 onload；探针成功后会以候选链结果校正，失败则保持深色底
      if (seedBgUrl) {
        dom.detailOverlay.style.setProperty("--bg-url", utils.cssUrl(seedBgUrl));
      }
      // 列宽比例同步复位 9:16 缺省，新作品元数据就绪后再收窄/放宽
      this.#setMediaAspect(0, 0);

      const isVideo = work.type === "video" && utils.getVideoUrl(work);
      if (isVideo) {
        this.resetAudio();
      } else {
        this.resetMediaElements();
      }

      const isNote = work.type === "note" && work.images?.length > 0;
      // 图集模式：左右翻页箭头常显（CSS 以 #detailOverlay.note-mode 覆盖 hover 自动隐藏）
      dom.detailOverlay.classList.toggle("note-mode", isNote);

      dom.detailPlayBtn.style.display = "";
      dom.detailMuteBtn.style.display = "";
      dom.detailLoopBtn.style.display = "";

      dom.detailVideoContainer.classList.toggle("hidden", !isVideo);
      dom.detailImageContainer.classList.toggle("hidden", !isNote && (isVideo || !work.cover));
      // 进度条双形态：视频=连续轨道，图集=分段进度（音乐/虚拟时钟驱动）
      dom.detailProgress.classList.toggle("hidden", !isVideo && !isNote);
      dom.detailProgress.classList.toggle("note-mode", isNote);
      dom.noteSegs.classList.toggle("hidden", !isNote);

      // 模糊背景（对齐抖音：同画面放大模糊）——视频=封面；图集=卡片取轻封面
      // （cover 优先、首图兜底，与卡片同源命中缓存。blur(70px) 下轻封面与 3000 档原图
      // 肉眼无差，原图仅作失效兜底）。仅在切作品时更新一次：图内翻页不再逐图重光栅化
      // 全屏 blur 层（性能定案）；候选链探针与代际机制见 #applyDetailBg，
      // 全部失效时降级为统一深色底
      if (isVideo) {
        this.#applyDetailBg([work.cover]);
      } else if (isNote) {
        this.#applyDetailBg([utils.pickCardCover(work), work.images[0]]);
      }

      // 导航箭头已上移至 .detail-body 直下（不随媒体容器切换动效），可见性须在此显式管理：
      // 仅多图图集出现（单图无翻页语义），视频/单图仍靠 .hidden 关闭；图集模式由上面的
      // overlay.note-mode 保证常显，不再依赖 hover
      const hasNoteNav = isNote && work.images.length > 1;
      dom.detailNavLeft.classList.toggle("hidden", !hasNoteNav);
      dom.detailNavRight.classList.toggle("hidden", !hasNoteNav);

      dom.detailTime.classList.toggle("hidden", !isVideo);
      // 图集顺序位始终保留（含单图的 1/1）：详情底栏的约定是信息不抽走，
      // 只改变呈现密度；右侧作品序号是另一个维度，二者不互相替代。
      dom.detailOrder.classList.toggle("hidden", !isNote);
      if (isVideo) {
        this.#resetVideoProgressUI();
      }

      if (work.authorHomeUrl) {
        dom.detailAuthor.textContent = `@${work.nickname || "未知作者"}`;
        dom.detailAuthor.href = work.authorHomeUrl;
        dom.detailAuthor.classList.remove("hidden");
      } else {
        dom.detailAuthor.classList.add("hidden");
      }
      this.#renderAuthorAvatar(work);
      this.#loadReactionPresence(work);

      const typePath = work.type === "note" ? "note" : "video";
      // 作品 ID 不再以文本展示：底栏只留「打开作品页」图标按钮（恒新标签直达）
      dom.detailVisit.href = `${config.URL_BASE}/${typePath}/${work.awemeId}`;
      dom.detailCreateTime.textContent = utils.formatPublishDate(work.createTime);
      dom.detailCreateTime.classList.toggle("hidden", !dom.detailCreateTime.textContent);

      this.updateLoopBtn(isVideo);

      this.#updateCounters(work);
      this.#resetMediaStatus(isVideo);
      // 换作品瞬间先摘视频播放态：暂停/切图/关层都不能让三项控件的去模糊 class 残留
      document.body.classList.remove("detail-video-playing");

      // 安全兜底：10 秒后强制结束过渡（防网络异常卡死）；正常结束由 onReady 清理。
      // 必须登记 cleanup：切作品后旧定时器不得再摘新过渡的 class。
      // 首开也挂：媒体容器同样是过渡态，防止视频一直不出帧时永久停在 opacity 0
      const transitionTimer = setTimeout(() => body.classList.remove("detail-transitioning"), 10000);
      this.addCleanup(() => clearTimeout(transitionTimer));
      const onReady = () => {
        clearTimeout(transitionTimer);
        body.classList.remove("detail-transitioning");
      };

      if (isVideo) {
        this.renderDetailVideo(work, onReady);
      } else if (isNote) {
        // 单图没有轮播语义：不保留播放/暂停与循环键，避免静止图出现可点的暂停/循环图标
        if (work.images.length <= 1) {
          dom.detailPlayBtn.style.display = "none";
          dom.detailLoopBtn.style.display = "none";
        }
        this.renderDetailNote(work, onReady);
      } else if (work.cover) {
        dom.detailPlayBtn.style.display = "none";
        dom.detailMuteBtn.style.display = "none";
        dom.detailLoopBtn.style.display = "none";
        // 切到新作品先清空上个作品的图，避免链接失效时残留上一作品内容
        this.#clearDetailImage();
        // 探针先行：失败不落可见节点；onReady 在探针落定后触发，不再先于加载结束过渡
        const token = ++this.#imgProbeToken;
        const probe = new Image();
        probe.onload = () => {
          if (token !== this.#imgProbeToken) return;
          this.markMediaOk();
          this.#setMediaAspect(probe.naturalWidth, probe.naturalHeight);
          // div+background-image 载体：探针成功即提交，可见加载失败在结构上不存在
          dom.detailImage.style.backgroundImage = utils.cssUrl(work.cover);
          dom.detailImage.setAttribute("aria-label", work.nickname ? `@${work.nickname}的作品` : "");
          onReady();
        };
        probe.onerror = () => {
          if (token !== this.#imgProbeToken) return;
          this.markMediaFail();
          // 链接失效：保持清空并显示失效态，绝不回退到上一个作品
          this.#showImageFailed();
          onReady();
        };
        probe.src = work.cover;
      } else {
        this.#clearDetailImage();
        onReady();
      }
    };

    if (isSwitch) {
      requestAnimationFrame(() => {
        requestAnimationFrame(doRender);
      });
    } else {
      doRender();
    }
  }

  renderDetailVideo(work, onReady) {
    const video = dom.detailVideo;
    const readyFn = onReady;
    video.src = utils.getVideoUrl(work);

    // 加载指示：canplay 前亮 spinner
    dom.detailLoader.classList.remove("hidden");

    // 全页静音偏好跨作品保留：从 state.mediaMuted 施加到本作品（图集音乐同源，视频↔图集切换不丢）
    video.muted = state.mediaMuted;
    this.#syncDetailMuteBtn();

    // 视频可播放时结束过渡
    let readyFired = false;
    const fireReady = () => {
      if (readyFired) return;
      readyFired = true;
      readyFn();
    };
    // 本轮渲染的加载监听统一挂 signal：切走时 runCleanups → abort 移除未触发的 once
    // 监听——resetVideo 的 load() 不触发 canplay/loadedmetadata，旧闭包滞留会在下一个
    // 视频 canplay 时连环引爆（幽灵 loader / 陈旧 markMediaOk / 窜位 aspect）
    const loadSignals = new AbortController();
    this.addCleanup(() => loadSignals.abort());
    // 播放/暂停同步 body class：视频播放时控件摘掉 backdrop-filter（每帧采样动态画面
    // 是持续合成成本），暂停即恢复玻璃感
    const syncPlayingClass = () => {
      document.body.classList.toggle("detail-video-playing", !video.paused && !video.ended);
    };
    video.addEventListener("play", syncPlayingClass, { signal: loadSignals.signal });
    video.addEventListener("playing", syncPlayingClass, { signal: loadSignals.signal });
    video.addEventListener("pause", syncPlayingClass, { signal: loadSignals.signal });
    video.addEventListener("ended", syncPlayingClass, { signal: loadSignals.signal });
    // error 时部分浏览器 paused 仍为 false，不能靠 syncPlayingClass，显式摘除
    video.addEventListener("error", () => document.body.classList.remove("detail-video-playing"), {
      signal: loadSignals.signal,
    });
    this.addCleanup(() => document.body.classList.remove("detail-video-playing"));
    // 仅在真实加载成功时复位熔断；error 路径也会调 fireReady，不能顺带 markMediaOk
    const fireLoaded = () => {
      this.markMediaOk();
      dom.detailLoader.classList.add("hidden");
      fireReady();
    };
    video.addEventListener("canplay", fireLoaded, { once: true, signal: loadSignals.signal });
    video.addEventListener("loadedmetadata", fireLoaded, { once: true, signal: loadSignals.signal });
    // 列宽收窄依据：元数据就绪即按真实宽高比自适应（与 fireLoaded 的 once 监听互不干扰）
    video.addEventListener("loadedmetadata", () => {
      this.#setMediaAspect(video.videoWidth, video.videoHeight);
    }, { once: true, signal: loadSignals.signal });

    video.play().catch((err) => {
      if (err.name === "NotAllowedError") {
        // 自动播放被浏览器拦截：强制静音换播放权，并写入全页静音偏好（网格预览/后续作品沿用）
        state.mediaMuted = true;
        video.muted = true;
        this.#syncDetailMuteBtn();
        video.play().catch(() => {});
      }
      // 播放失败也算准备完成，避免卡死
      fireReady();
    });

    video.onerror = () => {
      fireReady();
      this.handleVideoError(video, {
        onMax: () => {
          dom.detailLoader.classList.add("hidden");
          dom.detailPlayBtn.classList.remove("playing");
          dom.detailPlayBtn.setAttribute("aria-label", "链接失效");
        },
        onRetry: () => {
          dom.detailPlayBtn.classList.remove("playing");
        },
      });
    };
    this.addCleanup(() => clearTimeout(video._retryTimer));

    // 播放/暂停图标为静态双态 SVG：.playing = 播放中（显示暂停图标）
    dom.detailPlayBtn.classList.add("playing");

    this.#resetVideoProgressUI();
  }

  renderDetailNote(work, onReady) {
    this.#note.render(work, onReady);
  }

  initDetailEvents() {
    if (this.#detailListenersAttached) return;
    this.#detailListenersAttached = true;

    // 侧边作品栏 ♥/★/存入动作成功后回流：同一作品的三钮原地翻转（与侧栏卡片同一套
    // 「远端成功才改本地」语义，见 work-reaction-sync.js）。判定在途时忽略——本次
    // GET_WORKS_BY_IDS 结果才是权威态
    workReactionSync.subscribe((awemeId, domain, active) => {
      if (this.#reaction.awemeId !== awemeId || this.#reactionLoading) return;
      this.#reaction[domain] = active;
      this.#syncReactionButtons();
    });

    // 侧栏移出作品域后的本地收口（DELETE_WORKS 不广播 STORE_CHANGED）：网格摘卡由
    // Sidebar 完成，详情在此按同一「当前域成员资格消失」规则顺延
    store.on("work-removed-locally", ({ domain, awemeId } = {}) => {
      if (domain !== "works") return;
      this.handleWorkRemoved(awemeId);
    });

    dom.detailOverlay.addEventListener(
      "wheel",
      (e) => {
        // 300ms 冷却：触控板惯性每秒可发数十次 wheel，每次都走完整 renderDetail 流水线
        //（双 rAF + 探针链 + 兜底 timer）且一次手势会跳过大量作品；鼠标滚轮一格一滚无感
        const now = performance.now();
        if (now - this.#wheelAt < 300) return;
        this.#wheelAt = now;
        if (e.deltaY > 0) this.nextDetail();
        else this.prevDetail();
      },
      { passive: true },
    );

    document.addEventListener("keydown", (e) => {
      if (dom.detailOverlay.classList.contains("hidden")) return;
      // 弹窗叠于详情层之上时全部让位（Space/M/L/方向键不穿透）；Esc 不经本监听，
      // 由 main.js 的 Esc 收口统一裁决（一次按键只关一层）
      if (!dom.dialogOverlay.classList.contains("hidden")) return;
      // Tab 焦点圈定
      if (e.key === "Tab") {
        this.#trapFocus(e);
        return;
      }
      // 计数输入框聚焦时全部让位：数字/方向键留在输入框，Enter/Esc 由其自身监听收口
      if (e.target === dom.detailCounterInput) return;
      const work = this.getCurrentWork();
      if (e.key === "ArrowUp") {
        e.preventDefault();
        this.prevDetail(-1);
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        this.nextDetail(1);
      }
      // 播放控制快捷键：焦点在控件上时不拦截——Space 应触发聚焦按钮的原生点击、
      // 滑块应保留原生步进，避免与详情层交互冲突
      if (!this.#isInteractiveTarget(e.target) && work) {
        if (e.key === " ") {
          e.preventDefault();
          if (work.type === "note" && work.images?.length > 0) this.#note.toggleAutoPlay();
          else this.toggleDetailVideoPlay();
          return;
        }
        if (e.key === "m" || e.key === "M") {
          e.preventDefault();
          if (work.type === "note" && work.music) this.#note.toggleMute();
          else if (work.type === "video") this.toggleDetailVideoMute();
          return;
        }
        if (e.key === "l" || e.key === "L") {
          e.preventDefault();
          this.cycleLoopMode();
          this.updateLoopBtn(work?.type === "video" && utils.getVideoUrl(work));
          return;
        }
      }
      if (work?.type === "note" && work.images?.length > 1) {
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          this.#note.manualSwitch(this.#note.imageIndex - 1);
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          this.#note.manualSwitch(this.#note.imageIndex + 1);
        }
      }
    });

    dom.detailClose.addEventListener("click", () => this.closeDetail());

    // 右缘头像同款链接语义：外层真 <a href>，普通左键拦截开侧栏，Ctrl/Cmd/中键/右键
    // 走浏览器默认（新标签/菜单）；与作者昵称共用 #openSidebarFromDetail
    dom.detailAuthorLink.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      const work = this.getCurrentWork();
      if (work) this.#openSidebarFromDetail(work);
    });

    // 底栏作者/作品链接：Ctrl/Cmd+点击保留外链新标签打开（放行
    // <a target="_blank"> 默认行为）；作者昵称普通点击不再跳转——详情保持打开、同屏展开
    // 该作者的侧边作品栏（见 #openSidebarFromDetail）。作品链接（#detailVisit，纯图标）
    // 恒走浏览器默认行为，新标签直达作品页，不设点击拦截
    dom.detailAuthor.addEventListener("click", (e) => {
      if (e.ctrlKey || e.metaKey) return;
      e.preventDefault();
      e.stopPropagation();
      const work = this.getCurrentWork();
      if (work) this.#openSidebarFromDetail(work);
    });

    dom.detailLoopBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const work = this.getCurrentWork();
      this.cycleLoopMode();
      this.updateLoopBtn(work?.type === "video" && utils.getVideoUrl(work));
    });

    dom.detailDownloadBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const work = this.getCurrentWork();
      if (work) this.downloadWork(work);
    });

    // 计数 K 编辑：聚焦全选、输入仅留数字并自适应宽度；Enter 提交跳转、Esc 还原并退出
    //（stopPropagation 拦在 document 层 Esc 单点收口（关弹窗/退出详情）之前）、失焦还原——展示值与当前作品恒一致
    dom.detailCounterInput.addEventListener("focus", () => dom.detailCounterInput.select());
    dom.detailCounterInput.addEventListener("input", () => {
      const input = dom.detailCounterInput;
      if (/\D/.test(input.value)) input.value = input.value.replace(/\D/g, "");
      this.#resizeCounterInput();
    });
    dom.detailCounterInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        this.#commitCounterJump();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        this.#revertCounterInput();
        dom.detailCounterInput.blur();
      }
    });
    dom.detailCounterInput.addEventListener("blur", () => this.#revertCounterInput());

    dom.detailPlayBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const work = this.getCurrentWork();
      if (!work) return;
      if (work.type === "note" && work.images?.length > 0) {
        this.#note.toggleAutoPlay();
      } else {
        this.toggleDetailVideoPlay();
      }
    });

    dom.detailMuteBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      const work = this.getCurrentWork();
      if (!work) return;
      if (work.type === "note" && work.music) {
        this.#note.toggleMute();
      } else if (work.type === "video") {
        this.toggleDetailVideoMute();
      }
    });

    // 右缘三态按钮：点赞 / 收藏为远端两态切换，入库为作品域成员资格两态切换
    dom.detailLikeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.#toggleReaction("favorites");
    });

    dom.detailCollectBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.#toggleReaction("collections");
    });

    dom.detailSaveBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.#saveCurrentWork();
    });

    dom.detailVideoWrap.addEventListener("click", () => this.toggleDetailVideoPlay());

    const video = dom.detailVideo;
    video.addEventListener("play", () => {
      clearTimeout(video._retryTimer);
      // 详情恢复/自动续播即停掉侧栏悬停预览：两处瓜分同屏时只能有一路在播。
      // 侧栏起播侧另有「详情在播则不起播」守卫，双向收口（见 Sidebar 悬停预览守卫链）
      sidebar.stopAllMedia();
    });
    video.addEventListener("timeupdate", () => {
      if (video._lastProgressUpdate && Date.now() - video._lastProgressUpdate < 250) return;
      video._lastProgressUpdate = Date.now();
      this.#renderVideoProgress();
    });
    video.addEventListener("ended", () => {
      const mode = this.nextOnEnd();
      if (mode === "single") video.play();
      else if (mode === "group") this.renderDetail();
    });

    // 进度条：点击 seek（视频=currentTime / 图集=音乐进度）；键盘 ±5% 与 Home/End（role=slider）
    dom.detailProgress.addEventListener("click", (e) => {
      e.stopPropagation();
      this.#seekProgress(e.clientX);
    });
    dom.detailProgress.addEventListener("keydown", (e) => {
      const video = dom.detailVideo;
      const audio = dom.detailAudio;
      const dur = dom.detailProgress.classList.contains("note-mode")
        ? (this.#note.mode === "music" ? audio.duration : 0)
        : video.duration;
      if (!dur || !isFinite(dur)) return;
      const cur = dom.detailProgress.classList.contains("note-mode") ? audio.currentTime : video.currentTime;
      if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
        e.preventDefault();
        this.#applySeek(cur / dur + (e.key === "ArrowRight" ? 0.05 : -0.05));
      } else if (e.key === "Home") {
        e.preventDefault();
        this.#applySeek(0);
      } else if (e.key === "End") {
        e.preventDefault();
        this.#applySeek(1);
      }
    });

    // 图集进度驱动（音乐）：metadata 就绪重画分段，timeupdate 渐进填充切图，ended 按循环模式收尾
    dom.detailAudio.addEventListener("loadedmetadata", () => this.#note.onAudioTimeUpdate());
    dom.detailAudio.addEventListener("timeupdate", () => this.#note.onAudioTimeUpdate());
    dom.detailAudio.addEventListener("ended", () => this.#note.onAudioEnded());

    // 上/下作品切换胶囊（对齐抖音 ⌃⌄）：不参与图集翻页，只切作品
    dom.detailSwitchPrev.addEventListener("click", (e) => {
      e.stopPropagation();
      this.prevDetail();
    });
    dom.detailSwitchNext.addEventListener("click", (e) => {
      e.stopPropagation();
      this.nextDetail();
    });

    dom.detailNavLeft.addEventListener("click", (e) => {
      e.stopPropagation();
      this.#note.manualSwitch(this.#note.imageIndex - 1);
    });

    dom.detailNavRight.addEventListener("click", (e) => {
      e.stopPropagation();
      this.#note.manualSwitch(this.#note.imageIndex + 1);
    });

    const noteContainer = dom.detailImageContainer.querySelector(".detail-image-container");
    noteContainer.addEventListener("click", () => {
      this.#note.toggleAutoPlay();
    });
  }

  // dir 透传给 renderDetail 驱动方向感过渡
  nextDetail(dir = 1) {
    if (this.nextDetailIndex()) this.renderDetail(dir);
  }

  prevDetail(dir = -1) {
    if (this.prevDetailIndex()) this.renderDetail(dir);
  }

  // 详情底栏作者昵称普通点击：不退出详情，展开该作者的侧边作品栏——详情层与网格同
  // 层级驻留 #gridZone，侧栏展开即与详情瓜分界面（原生 flex，零补偿；见 options.css
  // 「详情层入流」）。作者摘要与网格作者名入口同构 { uid, nickname, profileUrl }；
  // Ctrl/Cmd 外链路径在监听内已放行，不经此处
  #openSidebarFromDetail(work) {
    if (!work.authorHomeUrl) return;
    sidebar.openSidebar(
      { uid: work.uid, nickname: work.nickname, profileUrl: work.authorHomeUrl },
      null,
    );
  }

  closeDetail() {
    const wasOpen = document.body.classList.contains("detail-open");
    // 恢复目标只在网格导航源会话成立：取本会话最后展示的作品（详情内 ↑/↓ / K/N 跳转
    // 结果自然落位）。外部导航源（侧栏作品卡打开/接管）会话一律不恢复——侧栏与主网格是
    // 两套独立浏览上下文，侧栏作品已入库且落在当前分组时 restoreGridScroll 必然命中，
    // 用展示作品当锚点会把用户没参与过的网格视窗滚走（2026-11-30 修复）。
    // 来源判定必须在清空 #externalList 之前完成，否则判定窗口不存在
    const restoreId = this.#externalList ? null : this.#currentId;
    this.closeDetailIndex();
    // 外部导航源会话结束：先清快照再收尾，后续导航/恢复逻辑回到网格视图
    this.#externalList = null;
    this.resetMediaElements();
    // 复位增强态 UI：加载指示隐藏，下次打开从干净状态开始
    dom.detailLoader.classList.add("hidden");
    dom.detailProgress.classList.add("hidden");
    dom.noteSegs.classList.add("hidden");
    // 导航箭头已不在媒体容器内，须随关闭显式隐藏
    dom.detailNavLeft.classList.add("hidden");
    dom.detailNavRight.classList.add("hidden");
    dom.detailVideoContainer.classList.add("hidden");
    dom.detailImageContainer.classList.add("hidden");
    dom.detailOverlay.style.removeProperty("--bg-url");
    dom.detailOverlay.classList.add("hidden");
    document.body.style.overflow = "";
    // 详情层入流态结束：顶栏/导航轨随类复位（网格重新可见，侧栏本身保持打开）
    document.body.classList.remove("detail-open");
    // 按当前来源域的活动网格恢复（回顾模式下是随机网格；普通模式是当前域网格）。
    // 作者域网格没有 restoreGridScroll，必须按能力调用，避免作者域关闭详情时报错。
    // 只有网格导航源会话才恢复：外部导航源会话（侧栏打开/接管）restoreId 恒为 null，
    // 跳过恢复——网格是用户没参与过的视图，不得被详情关闭改写滚动位置
    if (restoreId != null) {
      const activeGrid = gridRegistry.activeWorkRecordGrid();
      if (typeof activeGrid?.restoreGridScroll === "function") {
        activeGrid.restoreGridScroll(restoreId);
      }
    }
    // 组别条隐藏期间分组计数/激活态可能已刷新（display:none 下 tab offsetWidth=0，滑块
    // 无法测量）；下一帧组别条已恢复可见，由组合根无动画重测分组滑块与遮罩（见 main.js）
    if (wasOpen) store.notify("detail-closed");
  }

  resetVideo() {
    dom.detailVideo.removeAttribute("src");
    dom.detailVideo.load();
  }

  resetAudio() {
    dom.detailAudio.pause();
    dom.detailAudio.removeAttribute("src");
    dom.detailAudio.load();
  }

  resetMediaElements() {
    this.resetVideo();
    this.resetAudio();
  }

  // 切作品时清空详情主图，杜绝链接失效时残留上一作品的内容
  #clearDetailImage() {
    this.#note.stopClip();
    dom.detailImage.style.backgroundImage = "";
    // div 载体以 role="img" + aria-label 提供无障碍标注，清空杜绝加载期中央区闪现无障碍文本
    dom.detailImage.removeAttribute("aria-label");
    this.#hideImageFailed();
  }

  #showImageFailed() {
    dom.detailImage.parentElement.classList.add("detail-image-failed");
  }

  #hideImageFailed() {
    dom.detailImage.parentElement.classList.remove("detail-image-failed");
  }

  toggleVideoPlay(video, playBtn) {
    // 播放/暂停图标为静态双态 SVG，只翻 .playing 状态类
    if (video.paused) {
      video.play().catch(() => {});
      playBtn.classList.add("playing");
    } else {
      video.pause();
      playBtn.classList.remove("playing");
    }
  }

  // ===== 详情播放条进度（视频模式：真实 currentTime/duration/buffered 驱动） =====
  #ensureProgressEls() {
    if (this.#trackPlayed) return;
    this.#trackPlayed = dom.detailProgress.querySelector(".track-played");
    this.#trackThumb = dom.detailProgress.querySelector(".track-thumb");
    this.#trackBuffered = dom.detailProgress.querySelector(".track-buffered");
    this.#timeTip = dom.detailProgress.querySelector(".time-tip");
  }

  #renderVideoProgress() {
    const video = dom.detailVideo;
    const dur = video.duration;
    if (!dur || !isFinite(dur)) return;
    this.#ensureProgressEls();
    const pct = (video.currentTime / dur) * 100;
    this.#trackPlayed.style.width = pct + "%";
    this.#trackThumb.style.left = pct + "%";
    this.#timeTip.style.left = pct + "%";
    const info = `${this.formatTime(video.currentTime)} / ${this.formatTime(dur)}`;
    this.#timeTip.textContent = info;
    dom.detailTime.textContent = info;
    dom.detailProgress.setAttribute("aria-valuenow", String(Math.round(pct)));
    try {
      if (video.buffered.length) {
        this.#trackBuffered.style.width =
          (video.buffered.end(video.buffered.length - 1) / dur) * 100 + "%";
      }
    } catch (_) {}
  }

  #resetVideoProgressUI() {
    this.#ensureProgressEls();
    this.#trackPlayed.style.width = "0%";
    this.#trackThumb.style.left = "0%";
    this.#timeTip.style.left = "0%";
    this.#trackBuffered.style.width = "0%";
    this.#timeTip.textContent = "0:00 / 0:00";
    dom.detailTime.textContent = "0:00 / 0:00";
    dom.detailProgress.setAttribute("aria-valuenow", "0");
  }

  // seek：视频=currentTime；图集=音乐进度（music）或虚拟时钟（virtual），段落随位置切换
  #applySeek(frac) {
    frac = Math.min(Math.max(frac, 0), 1);
    if (dom.detailProgress.classList.contains("note-mode")) {
      this.#note.seek(frac);
      return;
    }
    const video = dom.detailVideo;
    if (video.duration) {
      video.currentTime = frac * video.duration;
      this.#renderVideoProgress();
    }
  }

  #seekProgress(clientX) {
    const rect = dom.detailProgress.getBoundingClientRect();
    const frac = Math.min(Math.max((clientX - rect.left) / rect.width, 0), 1);
    this.#applySeek(frac);
  }

  updateVideoProgress(video, slider, timeSpan, opacity) {
    if (video.duration) {
      const pct = (video.currentTime / video.duration) * 100;
      // 缓冲段可视化：已播放实白、缓冲半透明白、未缓冲底色
      let bufferedPct = pct;
      try {
        if (video.buffered.length) bufferedPct = (video.buffered.end(video.buffered.length - 1) / video.duration) * 100;
      } catch (_) {}
      slider.value = pct;
      slider.style.background = `linear-gradient(to right, #fff ${pct}%, rgba(255,255,255,0.45) ${pct}%, rgba(255,255,255,0.45) ${bufferedPct}%, rgba(255,255,255,${opacity}) ${bufferedPct}%)`;
      timeSpan.textContent = `${this.formatTime(video.currentTime)} / ${this.formatTime(video.duration)}`;
    }
  }

  // 媒体熔断：滑动窗口内失败计数，密集失败（网络异常）时进入冷却期，
  // 期间视频/封面跳过重试直接降级；任何媒体成功加载即复位。
  markMediaFail() {
    mediaHealth.markMediaFail();
  }

  markMediaOk() {
    mediaHealth.markMediaOk();
  }

  mediaRetryBlocked() {
    return mediaHealth.mediaRetryBlocked();
  }

  handleVideoError(video, ui) {
    return mediaHealth.handleVideoError(video, ui);
  }

  toggleDetailVideoPlay() {
    this.toggleVideoPlay(dom.detailVideo, dom.detailPlayBtn);
    const label = dom.detailVideo.paused ? "播放" : "暂停";
    dom.detailPlayBtn.setAttribute("aria-label", label);
  }

  toggleDetailVideoMute() {
    this.#toggleMediaMute(dom.detailVideo);
  }

  // 详情媒体是否在播（视频播放 / 图集轮播，含图集音乐）：详情与侧栏瓜分同屏时，侧栏
  // 悬停预览据此做播放互斥——详情在播则预览不起播，详情暂停（视频暂停、轮播关闭）后
  // 预览可正常起播。图集实况小视频（muted、单次 1-8s）不计入：它是静帧的附属动效，
  // 不构成第二路声源，计入会让每次切图都短暂压住侧栏预览；单图且无音乐的轮播只是
  // 空转定时器（画面不变化），同样不计入。
  isMediaPlaying() {
    if (dom.detailOverlay.classList.contains("hidden")) return false;
    // 取已落定展示件快照即可：不必走 getCurrentWork 的导航列表 findIndex——侧栏外部
    // 导航源可达数千条，而本方法挂在侧栏悬停热路径上，不做线性扫描
    const work = this.#currentWork;
    if (!work) return false;
    if (work.type === "note" && work.images?.length > 0) {
      return (
        !dom.detailAudio.paused ||
        (this.#note.isPlaying && work.images.length > 1)
      );
    }
    const video = dom.detailVideo;
    return !video.paused && !video.ended && !video.error;
  }

  // 离开扩展页面（切标签/最小化，页面转为隐藏）暂停详情播放：
  // 视频 pause 并复位播放按钮（含挂起的重试，避免后台静默续播）；图集停自动轮播
  // （music 模式同步暂停音频），由 main.js 的 visibilitychange 统一触发
  pauseOnHidden() {
    if (dom.detailOverlay.classList.contains("hidden")) return;
    const work = this.getCurrentWork();
    if (!work) return;
    if (work.type === "note" && work.images?.length > 0) {
      this.#note.pauseOnHidden();
      return;
    }
    const video = dom.detailVideo;
    clearTimeout(video._retryTimer);
    if (!video.paused) {
      video.pause();
      dom.detailPlayBtn.classList.remove("playing");
      dom.detailPlayBtn.setAttribute("aria-label", "播放");
    }
  }

  formatTime(seconds) {
    return this.#download.formatTime(seconds);
  }

  fetchWorkMedia(work, signal, limiter = null) {
    return this.#download.fetchWorkMedia(work, signal, limiter);
  }

  triggerDownload(blob, filename) {
    return this.#download.triggerDownload(blob, filename);
  }

  async downloadWork(work) {
    return this.#download.downloadWork(work);
  }
}

export const detail = new Detail();
detailOpener.open = (work, works, seedBgUrl) => detail.openDetailExternal(work, works, seedBgUrl);
detailOpener.isMediaPlaying = () => detail.isMediaPlaying();
