// ---------- EagerLoadScheduler ----------
// 全量加载的“页间让出”调度器：只决定何时让出主线程，不改变取数页序/游标。
// 设计约束（见 plans/performance-optimization-spec-2026-12-03.md）：
// - page0 不经过本调度器；loadDomainData 在首屏 page0 落库后 begin。
// - 每页后短让出（scheduler.yield / setTimeout 0）；每 N 页一次 rIC 深休息（timeout 兜底）。
// - 滚动/输入/详情 boost 只提前结束当前深休息，不并发、不新开循环。
// - hidden 暂停，visible 恢复；切域由 begin 推进 seq，旧循环在 seq 校验处退出。
// - 开关关闭时所有入口 no-op，行为与改造前一致。

export class EagerLoadScheduler {
  #config;
  #doc;
  #win;
  #seq = 0;
  #page = 0;
  #running = false;
  #restWaiters = new Set();
  #visibilityWaiters = new Set();

  constructor({ config, doc = document, win = window } = {}) {
    this.#config = config;
    this.#doc = doc;
    this.#win = win;
    doc?.addEventListener?.("visibilitychange", this.#onVisibilityChange);
  }

  #onVisibilityChange = () => {
    if (!this.#enabled() || this.#doc?.hidden) return;
    this.#resolveVisibilityWaiters();
  };

  #enabled() {
    return this.#config?.EAGER_LOAD_SCHEDULER === true;
  }

  #isCurrent(seq) {
    return this.#running && seq === this.#seq;
  }

  begin({ seq } = {}) {
    if (!this.#enabled()) return;
    // 新代际先释放旧等待者：旧循环恢复后在 afterPage 的代际校验处退出。
    this.#resolveWaiters();
    this.#seq = seq;
    this.#page = 0;
    this.#running = true;
  }

  async afterPage({ seq, page = 0, hasMore = false } = {}) {
    if (!this.#enabled() || !this.#isCurrent(seq)) return;
    this.#page = Number(page) || 0;

    // 页面已隐藏：先挂起，等 visible 或代际取消。
    if (this.#doc?.hidden) await this.#waitVisible();
    if (!this.#isCurrent(seq)) return;

    // 每页一次短让出：给渲染/输入/滚动一帧机会。
    await this.#yieldToMain();
    if (!this.#isCurrent(seq)) return;
    if (this.#doc?.hidden) await this.#waitVisible();
    if (!this.#isCurrent(seq)) return;

    const every = Math.max(1, Number(this.#config?.EAGER_LOAD_DEEP_REST_EVERY) || 10);
    if (hasMore && this.#page > 0 && this.#page % every === 0 && !this.#inputPending()) {
      await this.#deepRest();
    }
    if (!this.#isCurrent(seq)) return;
    if (this.#doc?.hidden) await this.#waitVisible();
  }

  boost() {
    if (!this.#enabled() || !this.#running) return;
    this.#resolveRestWaiters();
  }

  end(seq) {
    if (!this.#enabled()) return;
    if (seq === 0 || seq !== this.#seq) return;
    this.#running = false;
    this.#resolveWaiters();
  }

  async #waitVisible() {
    if (!this.#doc?.hidden || !this.#running) return;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.#visibilityWaiters.delete(done);
        resolve();
      };
      this.#visibilityWaiters.add(done);
      // 登记瞬间页面已恢复（事件在 await 前丢失）时立即放行。
      if (!this.#doc.hidden) done();
    });
  }

  async #yieldToMain() {
    const scheduler = this.#win?.scheduler;
    if (scheduler && typeof scheduler.yield === "function") {
      try {
        await scheduler.yield();
        return;
      } catch (_) {
        // 回退 setTimeout(0)
      }
    }
    await new Promise((resolve) => this.#win.setTimeout(resolve, 0));
  }

  async #deepRest() {
    if (!this.#win) return;
    // 允许 0（0 = 不设 idle 超时，交给浏览器空闲时机）；非法值回默认 50
    const rawTimeout = Number(this.#config?.EAGER_LOAD_DEEP_REST_TIMEOUT_MS);
    const timeout = Number.isFinite(rawTimeout) && rawTimeout >= 0 ? rawTimeout : 50;
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.#restWaiters.delete(done);
        resolve();
      };
      this.#restWaiters.add(done);
      if (typeof this.#win.requestIdleCallback === "function") {
        this.#win.requestIdleCallback(done, { timeout });
      } else {
        this.#win.setTimeout(done, 0);
      }
    });
  }

  #inputPending() {
    try {
      return this.#win?.navigator?.scheduling?.isInputPending?.() === true;
    } catch (_) {
      return false;
    }
  }

  #resolveRestWaiters() {
    for (const done of [...this.#restWaiters]) done();
    this.#restWaiters.clear();
  }

  #resolveVisibilityWaiters() {
    for (const done of [...this.#visibilityWaiters]) done();
    this.#visibilityWaiters.clear();
  }

  #resolveWaiters() {
    this.#resolveRestWaiters();
    this.#resolveVisibilityWaiters();
  }
}
