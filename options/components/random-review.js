// ---------- RandomReview（回顾域：真实域 + 只持久化批次引用） ----------
import { config, dom, state, services } from '../core.js';
import { dialog } from './dialog.js';
import { appShell } from './app-shell.js';
import { SelectMenu } from './select-menu.js';

const SOURCE_DOMAINS = config.SOURCE_DOMAINS;
const CONFIG_KEY = "randomReviewConfig";

class RandomReview {
  #config = { sourceDomain: "works", count: config.RANDOM_REVIEW_DEFAULT_COUNT };
  #ready;
  #startToken = 0;
  // 防重入：保存批次 → 重载回顾域期间 state.review 仍是旧批，连点会用过期排除集
  #busy = false;
  // 顶栏回顾控件（回顾域下占据域/组别面包屑后的位置）：来源下拉 + 抽取数量，变更即持久化
  #sourceMenu = null;

  constructor() {
    // 恢复上次配置；回顾批次本身由 review 表持久化
    this.#ready = chrome.storage.local
      .get(CONFIG_KEY)
      .then((stored) => {
        const saved = stored?.[CONFIG_KEY];
        if (saved && SOURCE_DOMAINS.includes(saved.sourceDomain)) {
          this.#config = {
            sourceDomain: saved.sourceDomain,
            count: this.#clampCount(saved.count),
          };
        }
      })
      .catch(() => {});
  }

  // 顶栏控件初始化（main.js 组合根调用）：下拉键盘/ARIA 统一走 SelectMenu；
  // 存储恢复完成后回填当前值
  initTopBarControls() {
    if (this.#sourceMenu || !dom.sbReviewSource) return;
    this.#sourceMenu = new SelectMenu(
      dom.sbReviewSource,
      (opt) => this.#commit({ sourceDomain: opt.dataset.source }),
      { optionAttr: "data-source" },
    );
    dom.sbReviewCount?.addEventListener("change", () => this.#commitCount());
    // Enter 即提交（blur 触发 change）；Esc 由 main.js 单点收口负责失焦
    dom.sbReviewCount?.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      e.preventDefault();
      dom.sbReviewCount.blur();
    });
    this.#ready.then(() => this.syncControls());
  }

  // 按当前配置回填顶栏控件（来源下拉文案/选中态 + 数量输入）
  syncControls() {
    const { sourceDomain, count } = this.#config;
    this.#sourceMenu?.sync(sourceDomain, config.DOMAINS_META[sourceDomain]?.label || "");
    if (dom.sbReviewCount) dom.sbReviewCount.value = String(count);
  }

  async #commit(patch) {
    await this.#ready;
    const next = {
      sourceDomain: SOURCE_DOMAINS.includes(patch.sourceDomain) ? patch.sourceDomain : this.#config.sourceDomain,
      count: this.#clampCount(patch.count ?? this.#config.count),
    };
    // 内存态先同步更新再异步落库：blur（数量提交）与紧随其后的「同步」点击之间，
    // randomize 读到的必须是本次新配置
    this.#config = next;
    this.syncControls();
    await chrome.storage.local.set({ [CONFIG_KEY]: next }).catch(() => {});
  }

  // 数量显式提交（change）：非法值 toast 并回退到上次有效值，合法值钳制后落库
  async #commitCount() {
    await this.#ready;
    const raw = dom.sbReviewCount?.value.trim() ?? "";
    const n = Number(raw);
    if (!raw || !Number.isInteger(n) || n < 1 || n > config.RANDOM_REVIEW_MAX_COUNT) {
      dialog.showToast(`抽取数量需为 1–${config.RANDOM_REVIEW_MAX_COUNT} 的整数`, "error");
      if (dom.sbReviewCount) dom.sbReviewCount.value = String(this.#config.count);
      return;
    }
    await this.#commit({ count: n });
  }

  // 配置读取：等待首次存储恢复完成，避免竞态
  async getConfig() {
    await this.#ready;
    return { ...this.#config };
  }

  // 单一「随机回顾」入口：background 按 reviewSeen 去重窗口抽样（跨批次、跨来源域共享主键空间），
  // options 只附带屏幕上的当前批次作为额外排除；整池看完由 background 重置并回 reset。
  async randomize() {
    return this.#draw("replace");
  }

  // 「随机增加」：保留当前批次，把新抽到的记录追加进去（受批次上限约束）
  async append() {
    return this.#draw("append");
  }

  // 抽样 → 落库的共用流程：replace 整批替换 / append 在原批次后追加。
  // 追加仅允许同一来源域（混合作品/作者会让回顾域卡片视图错配），容量按上限扣减。
  async #draw(mode) {
    if (state.domain !== config.REVIEW_DOMAIN) return;
    if (this.#busy) return;
    this.#busy = true;
    const append = mode === "append";
    const token = ++this.#startToken;
    try {
      const { sourceDomain, count: configured } = await this.getConfig();
      const sourceLabel = config.DOMAINS_META[sourceDomain].label;
      if (append && state.reviewSourceDomain && state.reviewSourceDomain !== sourceDomain) {
        dialog.showToast(
          `当前批次来源为「${config.DOMAINS_META[state.reviewSourceDomain]?.label || state.reviewSourceDomain}」，请改用「随机替换」`,
          "error",
        );
        return;
      }
      // 主键必须按“本次来源域”取，不能按当前回顾批次类型取：首次从空回顾域切到关注/候选
      // 时 state.reviewKind 仍是 works，会把作者记录用 awemeId 映射成空数组，导致批次写空。
      const idKey = config.AUTHOR_RECORD_DOMAINS.includes(sourceDomain) ? "uid" : "awemeId";
      const currentIds =
        sourceDomain === state.reviewSourceDomain
          ? state.review.map((item) => item[idKey]).filter(Boolean)
          : [];
      // 追加容量 = 上限 − 当前批次条数；已达上限时直接提示，不发抽样请求
      const count = append
        ? Math.min(configured, config.RANDOM_REVIEW_MAX_COUNT - currentIds.length)
        : configured;
      if (count <= 0) {
        dialog.showToast(`回顾批次已达 ${config.RANDOM_REVIEW_MAX_COUNT} 条上限`, "info");
        return;
      }
      const res = await services.pickRandomRecords({
        domain: sourceDomain,
        count,
        excludeIds: currentIds,
      });
      if (token !== this.#startToken) return;
      if (!res.items || res.items.length === 0) {
        dialog.showToast(
          append ? `「${sourceLabel}」域暂无可增加的数据` : `「${sourceLabel}」域暂无可回顾的数据`,
          "info",
        );
        return;
      }
      if (res.reset) {
        dialog.showToast("回顾库已看完一轮，已重新开始", "info");
      } else if (Number.isFinite(res.eligible) && res.eligible < count) {
        // 剩余不足一批：本批已全部取出并缩水，必须显式提示，避免被误读为抽取数量失效
        dialog.showToast(`本轮仅剩 ${res.eligible} 条未回顾，已全部取出`, "info");
      }
      const saved = await services.saveReviewBatch({
        sourceDomain,
        sourceIds: res.items.map((item) => item[idKey]).filter(Boolean),
        groupId: state.currentGroupId,
        mode,
      });
      if (!saved || saved.ok !== true) {
        const msg =
          saved?.error === "SOURCE_DOMAIN_MISMATCH"
            ? "当前批次来源与所选来源不一致，请改用「随机替换」"
            : "回顾批次保存失败: " + (saved?.error || "未知错误");
        dialog.showToast(msg, "error");
        return;
      }
      // 容量在 background 侧最终裁决：抽取期间批次可能被其他入口改变
      if (append && Number.isFinite(saved.added) && saved.added < res.items.length) {
        dialog.showToast(
          `回顾批次已达 ${config.RANDOM_REVIEW_MAX_COUNT} 条上限，本次仅增加 ${saved.added} 条`,
          "info",
        );
      }
      await appShell.reloadCurrentDomain();
    } catch (err) {
      console.warn("[DDM] random review failed:", err);
      if (token === this.#startToken) {
        dialog.showToast("随机抽取失败，请重试", "error");
      }
    } finally {
      this.#busy = false;
    }
  }

  #clampCount(value) {
    const n = Math.floor(Number(value));
    if (!Number.isFinite(n)) return config.RANDOM_REVIEW_DEFAULT_COUNT;
    return Math.max(1, Math.min(config.RANDOM_REVIEW_MAX_COUNT, n));
  }
}

export const randomReview = new RandomReview();
