// background/data/review-seen.js — 回顾去重记忆（方案 A：跨批次的「已看过」主键窗口）
// 只存主键串，不复制记录；两个主键空间：
//   works   — 作品型三域共用（works/favorites/collections 的 awemeId 可能指向同一作品）
//   authors — 作者型两域共用（followings/candidates 的 uid）
// 窗口按追加序 FIFO 裁剪；跨批次、跨浏览器重启保留（chrome.storage.local 单键），
// 设置面板可调窗口条数；无手动清除入口。SW 冷启动后首次访问才读盘。

const SEEN_KEY = "reviewSeen";
const SPACES = ["works", "authors"];

class ReviewSeen {
  // { works: string[], authors: string[] }；null = 尚未读盘
  #cache = null;

  async #load() {
    if (this.#cache) return this.#cache;
    // 读失败退化为空窗口：回顾仍可进行，只是本批次不做跨批去重；保留告警用于定位存储异常
    const stored = await chrome.storage.local.get(SEEN_KEY).catch((err) => {
      console.warn("[DDM] reviewSeen load failed:", err?.message || err);
      return {};
    });
    const raw = stored?.[SEEN_KEY] || {};
    const cache = {};
    for (const space of SPACES) {
      cache[space] = Array.isArray(raw[space]) ? raw[space].map(String) : [];
    }
    this.#cache = cache;
    return cache;
  }

  async #persist() {
    try {
      await chrome.storage.local.set({ [SEEN_KEY]: this.#cache });
    } catch (err) {
      // 记忆写失败不阻断批次落库：最坏退化为一次可重复的抽样
      console.warn("[DDM] reviewSeen persist failed:", err?.message || err);
    }
  }

  // 该主键空间已看过的主键（String[]）：抽样排除集
  async list(space) {
    const cache = await this.#load();
    return cache[space] || [];
  }

  // 追加刚展示过的批次主键；重复项移到队尾（保持“最近看过”的新鲜度），
  // 超出窗口上限时从队首（最旧）裁剪
  async add(space, ids, max) {
    const list = (ids || []).map(String).filter(Boolean);
    if (list.length === 0) return;
    const cache = await this.#load();
    const arr = cache[space] || (cache[space] = []);
    const set = new Set(arr);
    for (const id of list) {
      if (set.has(id)) {
        const at = arr.indexOf(id);
        if (at >= 0) arr.splice(at, 1);
      }
      arr.push(id);
      set.add(id);
    }
    const cap = Math.max(0, Math.floor(Number(max) || 0));
    if (cap > 0 && arr.length > cap) arr.splice(0, arr.length - cap);
    await this.#persist();
  }

  // 清空一个空间（看完一轮自动重开）；space 必须为 SPACES 之一
  async clear(space) {
    if (!SPACES.includes(space)) throw new Error("reviewSeen.clear: unknown space " + space);
    const cache = await this.#load();
    cache[space] = [];
    await this.#persist();
  }
}

export const reviewSeen = new ReviewSeen();
