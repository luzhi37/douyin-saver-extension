// ---------- DetailNote ----------
// 详情图集（note）子系统（自 Detail 迁出）：图片/实况探针、分段进度、自动轮播、音频同步与
// 手动切图。宿主 Detail 通过构造注入回调提供计数/比例/失效态/媒体熔断/渲染切换能力，
// 本类不直接拥有详情导航状态。

import { config, dom, state, utils } from "../core.js";

export class DetailNote {
  #host;
  #work = null;
  #imgIndex = 0;
  #autoPlayTimer = null;
  #isPlaying = false;
  #mode = "virtual";        // 图集进度驱动：music=音频 timeupdate / virtual=定时器兜底
  #virtualElapsed = 0;      // virtual 模式当前轮播周期已播毫秒数
  #segFills = [];           // 图集分段填充引用缓存（#buildSegs 构建）：渲染 tick 免逐段 querySelector
  #segLastIdx = -1;         // 上次推进到的段下标：#renderSegs 跃迁双写的基准
  #segOffset = 0;           // music 模式轮播周期偏移（ms）：周期时间 = audio.currentTime - offset。
                            // 手动切图/进度条 seek 只重定基偏移量，音乐本身不跳
  #clip = null;
  #clipToken = 0;
  #imgToken = 0;

  constructor(host) {
    this.#host = host;
  }

  get work() { return this.#work; }
  get imageIndex() { return this.#imgIndex; }
  get mode() { return this.#mode; }
  get isPlaying() { return this.#isPlaying; }

  showImage(idx) {
    this.#imgIndex = idx;
    // 切条即停上一条实况小视频（单次播放语义：本条再次进入时才重播）
    this.#stopClip();
    // 预取下一张：翻页/自动播放到下一图时命中缓存（自动播放 3s/张，预取窗口充裕）
    this.#prefetchImage(idx + 1);
    const url = utils.pickHttpsUrl(this.#work.images[idx])
      || utils.pickHttpsUrl(this.#work.cover)
      || "";
    this.#host.updateCounters(this.#work, idx);
    if (!url) return;
    // div+background-image 载体的零空档切图：背景在提交前保持旧图，失败在结构上不可见
    //（不存在 img 的裂图态）；探针先行，失败 URL 永不落到可见节点，失败时旧图本就未离开
    const token = ++this.#imgToken;
    const probe = new Image();
    probe.onload = () => {
      if (token !== this.#imgToken) return;
      this.#host.markMediaOk();
      // 图集逐图自适应列宽（图组内比例不一致时随图切换）
      this.#host.setMediaAspect(probe.naturalWidth, probe.naturalHeight);
      this.#host.hideImageFailed();
      const doCommit = () => {
        if (token !== this.#imgToken) return;
        dom.detailImage.style.backgroundImage = utils.cssUrl(url);
        dom.detailImage.setAttribute(
          "aria-label",
          this.#work.nickname ? `@${this.#work.nickname}的作品` : "",
        );
        // 本条静帧就位后才起步实况小视频（切条前已由 #stopClip 停掉上一条）。
        // 关键时序：静帧提交是异步探针（网络 + decode），若小视频在探针之前同步上屏，
        // 它会叠在「上一条仍保留的旧静帧背景」之上（零空档切图不先清背景），形成两层
        // 错位叠加——移入提交点后，小视频只在其「同一条」静帧就位时出现，无旧帧残留
        this.#playClip(idx, token);
        // 模糊背景不逐图跟随：全屏 blur(70px) 层随每次背景源变化整体重光栅化，图集自动
        // 播放每 3s 一次 10-50ms 级 paint——背景仅在切作品时更新一次（首图，见 renderDetail），
        // 图内翻页保持
      };
      // decode 保证首帧完整可绘后再提交；decode 失败（罕见）也照常提交——背景失败不可见
      probe.decode().then(doCommit, doCommit);
    };
    probe.onerror = () => {
      if (token !== this.#imgToken) return;
      this.#host.markMediaFail();
    };
    probe.src = url;
  }

  // ---------- 图集实况小视频（note 每条内容项可带 1-8s 静音小视频） ----------
  // 单例元素懒建复用，叠加在 #detailImage 同槽位之上：单次播放、muted、无控件；播完（ended）
  // 隐藏回静帧（静帧已由既有链换高清）；失败静默隐藏，不触熔断计数、不动全页静音偏好
  #ensureClip() {
    if (this.#clip) return this.#clip;
    const v = document.createElement("video");
    v.className = "note-live-video";
    v.muted = true;
    v.playsInline = true;
    v.preload = "auto";
    // 一次性绑定：守卫播放代际（#stopClip 置 0 失效在途回调）
    v.addEventListener("ended", () => {
      if (this.#clipToken !== this.#imgToken) return;
      this.#hideClip();
    });
    v.addEventListener("error", () => {
      if (this.#clipToken !== this.#imgToken) return;
      this.#hideClip();
    });
    dom.detailImage.parentElement.appendChild(v);
    this.#clip = v;
    return v;
  }

  #playClip(idx, token) {
    const url = utils.pickHttpsUrl(this.#work?.imageVideos?.[idx] || "");
    if (!url) return;
    const v = this.#ensureClip();
    this.#clipToken = token;
    if (v.dataset.src !== url) {
      v.dataset.src = url;
      v.src = url;
    } else if (v.currentTime > 0) {
      v.currentTime = 0; // 同一条再次进入：从头重播
    }
    v.classList.add("on");
    v.play().catch(() => {
      if (this.#clipToken !== this.#imgToken) return;
      this.#hideClip();
    });
  }

  #hideClip() {
    const v = this.#clip;
    if (!v) return;
    v.pause();
    v.classList.remove("on");
  }

  // 停播并失效在途回调（切条/离开页面前）：保留 src 供本条再次进入瞬时重播
  #stopClip() {
    this.#clipToken = 0;
    this.#hideClip();
  }

  // 释放（切作品/关闭详情，经 addCleanup）：清 src 释放缓冲
  #releaseClip() {
    const v = this.#clip;
    if (!v) return;
    this.#clipToken = 0;
    v.pause();
    v.classList.remove("on");
    v.removeAttribute("src");
    v.load();
    delete v.dataset.src;
  }

  // 预取指定图（仅预热 HTTP 缓存：无回调、不进熔断计数，展示探针才是计数决策点）；
  // 熔断冷却期跳过，避免冷却窗口内继续打请求
  #prefetchImage(idx) {
    if (this.#host.mediaRetryBlocked()) return;
    const url = utils.pickHttpsUrl(this.#work?.images?.[idx] || "");
    if (!url) return;
    new Image().src = url;
  }

  // 图集分段进度条：N 段对应 N 张图（仅在段数变化时重建，避免 resume 时清空填充）
  #buildSegs() {
    const work = this.#work;
    if (!work?.images?.length) return;
    if (dom.noteSegs.children.length === work.images.length) return;
    dom.noteSegs.innerHTML = "";
    this.#segFills = [];
    this.#segLastIdx = -1;
    for (let i = 0; i < work.images.length; i++) {
      const seg = document.createElement("div");
      seg.className = "seg";
      const fill = document.createElement("div");
      fill.className = "seg-fill";
      seg.appendChild(fill);
      dom.noteSegs.appendChild(seg);
      this.#segFills.push(fill);
    }
  }

  // 渐进填充：前段播满、当前段按 cur/total 推进、后段未播。
  // 跃迁双写：段引用建表时缓存，平时每 tick 只写当前段，段界跃迁（含 seek 跳段/续播
  // 恢复重置）一次性收敛区间段——替代逐 tick 全段展开 + querySelector + 全段写 width
  //（50 图图集 ≈ 每秒 200 次无效布局失效写入）
  #renderSegs(cur, total) {
    const work = this.#work;
    if (!work?.images?.length || !total) return;
    const segDur = total / work.images.length;
    const idx = Math.min(Math.max(Math.floor(cur / segDur), 0), work.images.length - 1);
    const fills = this.#segFills;
    if (idx !== this.#segLastIdx) {
      // 前向（含 fresh/续播）：旧当前段与跳过的中间段补满；后向（回退 seek）：越过段清零
      for (let k = Math.max(this.#segLastIdx, 0); k < idx; k++) {
        if (fills[k]) fills[k].style.width = "100%";
      }
      for (let k = idx + 1; k <= this.#segLastIdx; k++) {
        if (fills[k]) fills[k].style.width = "0%";
      }
      this.#segLastIdx = idx;
    }
    const fill = fills[idx];
    if (fill) fill.style.width = Math.min(Math.max((cur - idx * segDur) / segDur, 0), 1) * 100 + "%";
  }

  // 图集自动轮播驱动：有音乐=音频 timeupdate 驱动（总时长=音乐真实时长），
  // 无音乐=虚拟时钟兜底（每图 NOTE_AUTO_PLAY_INTERVAL，行为与旧定时轮播一致）
  #startAutoPlay() {
    const work = this.#work;
    if (!work?.images?.length) return;
    this.#stopAutoPlay();
    this.#buildSegs();
    this.#isPlaying = true;
    // 详情与侧栏瓜分同屏时的播放互斥：轮播一起播，先停掉侧栏悬停预览。
    // 单图且无音乐只是空转定时器（画面/声音都不变化），不构成「在播」，无需停预览
    if (work.music || work.images.length > 1) this.#host.onMediaPlay?.();
    if (work.music) {
      this.#mode = "music";
      const audio = dom.detailAudio;
      // 'off' 播完后音频停在末尾：再点播放需从头部重来，否则 play 后立即又触发 ended
      if (audio.ended) {
        audio.currentTime = 0;
        this.#segOffset = 0;
      }
      audio.play().catch(() => {});
    } else {
      this.#mode = "virtual";
      this.#virtualElapsed = 0;
      this.#autoPlayTimer = setInterval(() => this.#onVirtualTick(), 250);
    }
    this.#updatePlayBtn();
  }
  #stopAutoPlay() {
    if (this.#autoPlayTimer) {
      clearInterval(this.#autoPlayTimer);
      this.#autoPlayTimer = null;
    }
    if (this.#mode === "music") dom.detailAudio.pause();
    this.#isPlaying = false;
  }
  // 图集周期时间线辅助：total=周期总时长；cycle=周期内已播时间（music 模式=音频时钟减偏移）
  #total() {
    const work = this.#work;
    if (this.#mode === "music") {
      const dur = dom.detailAudio.duration;
      return dur && isFinite(dur) ? dur : work.images.length * config.NOTE_AUTO_PLAY_INTERVAL;
    }
    return work.images.length * config.NOTE_AUTO_PLAY_INTERVAL;
  }
  #cycleTime() {
    if (this.#mode === "music") {
      return Math.min(Math.max(dom.detailAudio.currentTime - this.#segOffset, 0), this.#total());
    }
    return this.#virtualElapsed;
  }

  // 手动切图（箭头/键盘）：重定基周期偏移量对齐目标段起点——
  // 指示器/进度时间线随动，音乐本身不跳（方案A定案）；驱动继续按各自时钟推进
  manualSwitch(idx) {
    const work = this.#work;
    if (!work?.images?.length) return;
    idx = Math.min(Math.max(idx, 0), work.images.length - 1);
    if (this.#mode === "music" && dom.detailAudio.duration && isFinite(dom.detailAudio.duration)) {
      this.#segOffset = dom.detailAudio.currentTime - (idx * dom.detailAudio.duration) / work.images.length;
    } else if (this.#mode === "virtual") {
      this.#virtualElapsed = (idx * this.#total()) / work.images.length;
    }
    this.showImage(idx);
    this.#renderSegs(this.#cycleTime(), this.#total());
  }

  // 周期收尾公共段（timeupdate/ended/virtual tick 三个 handler 的 nextOnEnd 分发同构）：
  // group=下一作品整渲；off=停播+按钮复位。返回 true 表示已收尾（调用方直接 return），
  // false = single，由调用方各自重置重播
  #cycleEnd(end) {
    if (end === "group") {
      this.#host.renderDetail();
      return true;
    }
    if (end !== "single") {
      this.#stopAutoPlay();
      this.#updatePlayBtn();
      return true;
    }
    return false;
  }

  // 音乐 timeupdate（initDetailEvents 绑定一次）：按重定基后的周期时间渐进填充 + 段满切图。
  // 手动切图后由偏移量保证不回弹（音乐不跳段）
  #onAudioTimeUpdate() {
    if (dom.detailOverlay.classList.contains("hidden")) return;
    if (this.#mode !== "music") return;
    const work = this.#work;
    const audio = dom.detailAudio;
    if (!work?.images?.length || !audio.duration || !isFinite(audio.duration)) return;
    const total = audio.duration;
    const cycle = audio.currentTime - this.#segOffset;
    if (cycle >= total) {
      // 周期走完（含手动前跳提前耗尽剩余音乐）：按循环模式收尾
      if (this.#cycleEnd(this.#host.nextOnEnd())) return;
      this.#segOffset = audio.currentTime;
      this.showImage(0);
      this.#renderSegs(0, total);
      return;
    }
    const clamped = Math.max(cycle, 0);
    this.#renderSegs(clamped, total);
    const seg = Math.min(Math.floor(clamped / (total / work.images.length)), work.images.length - 1);
    if (seg !== this.#imgIndex) this.showImage(seg);
  }
  // 音乐播完：按循环模式收尾（single=重播，group=下一作品，off=停）。
  // 手动后跳会使周期未走完音乐先结束，故重播时同时清零偏移量
  #onAudioEnded() {
    if (this.#mode !== "music") return;
    if (this.#cycleEnd(this.#host.nextOnEnd())) return;
    this.#segOffset = 0;
    dom.detailAudio.currentTime = 0;
    dom.detailAudio.play().catch(() => {});
    this.showImage(0);
    this.#renderSegs(0, this.#total());
  }
  // 无音乐兜底 tick：虚拟时钟推进，收尾语义与旧定时轮播一致
  #onVirtualTick() {
    const work = this.#work;
    if (!work?.images?.length) return;
    const interval = config.NOTE_AUTO_PLAY_INTERVAL;
    const total = work.images.length * interval;
    this.#virtualElapsed += 250;
    if (this.#virtualElapsed >= total) {
      if (this.#cycleEnd(this.#host.nextOnEnd())) return;
      this.#virtualElapsed = 0;
      this.showImage(0);
      this.#renderSegs(0, total);
      return;
    }
    this.#renderSegs(this.#virtualElapsed, total);
    const seg = Math.floor(this.#virtualElapsed / interval);
    if (seg !== this.#imgIndex) this.showImage(seg);
  }
  #updatePlayBtn() {
    // 播放/暂停图标为静态双态 SVG（detailPlayBtn 内恒驻），只翻 .playing 状态类
    dom.detailPlayBtn.classList.toggle("playing", this.#isPlaying);
    const label = this.#isPlaying ? "暂停轮播" : "自动播放";
    dom.detailPlayBtn.setAttribute("aria-label", label);
  }
  toggleAutoPlay() {
    if (this.#isPlaying) {
      this.#stopAutoPlay();
    } else {
      this.#startAutoPlay();
    }
    this.#updatePlayBtn();
  }

  onAudioTimeUpdate() {
    this.#onAudioTimeUpdate();
  }

  onAudioEnded() {
    this.#onAudioEnded();
  }

  stopClip() {
    this.#stopClip();
  }

  // 详情切到视频/关闭时作废在途图集探针，避免旧图回写背景
  invalidateProbes() {
    this.#imgToken++;
  }

  toggleMute() {
    this.#host.toggleMediaMute(dom.detailAudio);
  }

  // 全页静音偏好（state.mediaMuted）在详情侧的切换：翻转标志 → 施加到当前详情媒体元素 →
  render(work, onReady) {
    this.#work = work;
    this.#imgIndex = 0;
    this.#autoPlayTimer = null;
    this.#isPlaying = false;
    this.#segOffset = 0;
    const audio = dom.detailAudio;

    const readyFn = onReady;
    // 图片加载完成时结束过渡
    let readyFired = false;
    const fireReady = () => {
      if (readyFired) return;
      readyFired = true;
      readyFn();
    };
    // 切到新作品先清空上个作品的图，避免链接失效时残留上一作品内容
    this.#host.clearDetailImage();
    // 先加载 cover：网格卡已加载过同一 cover 大概率命中缓存，探针通过即先落为占位；
    // 高清首帧（images[0]）随后经独立探针静默替换（见下方 up）。候选去重防 cover 与
    // 首帧同 URL 重复加载；全部失败才进失效态。期间无 aria-label，杜绝中央区闪现
    // 无障碍文本（见 #clearDetailImage）
    const candidates = [...new Set([
      utils.pickHttpsUrl(work.cover || ""),
      utils.pickHttpsUrl(work.images?.[0] || ""),
    ].filter(Boolean))];
    if (!candidates.length) {
      this.#host.showImageFailed();
      fireReady();
    } else {
      const token = ++this.#imgToken;
      this.#playClip(0, token);
      const tryCandidate = (i) => {
        if (i >= candidates.length) {
          // 全部失效：保持清空并显示失效态，绝不回退到上一个作品
          this.#host.markMediaFail();
          this.#host.clearDetailImage();
          this.#host.showImageFailed();
          fireReady();
          return;
        }
        const probe = new Image();
        probe.onload = () => {
          if (token !== this.#imgToken) return;
          this.#host.markMediaOk();
          this.#host.setMediaAspect(probe.naturalWidth, probe.naturalHeight);
          // div+background-image 载体：探针成功即提交，可见加载失败在结构上不存在
          //（背景失败不可见，无需 img error 兜底）
          dom.detailImage.style.backgroundImage = utils.cssUrl(candidates[i]);
          dom.detailImage.setAttribute("aria-label", work.nickname ? `@${work.nickname}的作品` : "");
          fireReady();
          // 占位后换高清首帧：cover 命中网格缓存先落屏（瞬开），原图到达再替换（图集详情
          // 要原图细节）。静默换图不加熔断计数（与「单条候选失效不计数」同口径）
          const hiRes = utils.pickHttpsUrl(work.images?.[0] || "");
          if (i === 0 && hiRes && hiRes !== candidates[0]) {
            const up = new Image();
            up.onload = () => {
              if (token !== this.#imgToken) return; // 翻页/重渲自增代际
              if (this.#work !== work || this.#imgIndex !== 0) return; // 已翻走
              if (dom.detailOverlay.classList.contains("hidden")) return; // closeDetail 不清代际
              this.#host.setMediaAspect(up.naturalWidth, up.naturalHeight);
              dom.detailImage.style.backgroundImage = utils.cssUrl(hiRes);
            };
            up.src = hiRes;
          }
        };
        probe.onerror = () => {
          if (token !== this.#imgToken) return;
          // 单条候选失效不计数，整体失效兜底分支才 markMediaFail
          tryCandidate(i + 1);
        };
        probe.src = candidates[i];
      };
      tryCandidate(0);
    }

    // 预取第二张：首图经 cover 候选链落地后，翻页/自动播放到 images[1] 直接命中缓存
    this.#prefetchImage(1);

    // 图集/作品计数统一走计数展示逻辑（底栏 [K/N] 图片页序 + 作品序号）
    this.#host.updateCounters(work, 0);

    if (work.music) {
      audio.src = utils.pickHttpsUrl(work.music);
      audio.currentTime = 0;
      // 全页静音偏好跨作品保留：从 state.mediaMuted 施加到本作品（视频同源）
      audio.muted = state.mediaMuted;
      this.#host.syncMuteBtn();

      audio.play().catch((err) => {
        if (err.name === "NotAllowedError") {
          // 同视频路径：拦截即强制静音并写入全页偏好
          state.mediaMuted = true;
          audio.muted = true;
          this.#host.syncMuteBtn();
          audio.play().catch(() => {});
        }
      });
      // 初始分段填充兜底：metadata 就绪后由 timeupdate 按真实音乐时长接管
      this.#renderSegs(0, work.images.length * config.NOTE_AUTO_PLAY_INTERVAL);
    } else {
      dom.detailMuteBtn.style.display = "none";
    }

    this.#startAutoPlay();

    this.#host.addCleanup(() => this.#stopAutoPlay());
    this.#host.addCleanup(() => this.#releaseClip());
  }
  // 页面隐藏：停轮播/实况并复位播放按钮（music 模式同步暂停音频）
  pauseOnHidden() {
    this.#stopAutoPlay();
    this.#stopClip();
    this.#updatePlayBtn();
  }

  // seek：只重定位轮播周期（music 模式重定基偏移量），音乐本身不跳
  seek(frac) {
    frac = Math.min(Math.max(frac, 0), 1);
    const work = this.#work;
    if (!work?.images?.length) return;
    const total = this.#total();
    if (!total) return;
    if (this.#mode === "music") {
      this.#segOffset = dom.detailAudio.currentTime - frac * total;
    } else {
      this.#virtualElapsed = frac * total;
    }
    this.#renderSegs(frac * total, total);
    const seg = Math.min(Math.floor((frac * total) / (total / work.images.length)), work.images.length - 1);
    if (seg !== this.#imgIndex) this.showImage(seg);
  }
}
