// ---------- AuthorViews（作者数排序：持久计数 + 惰性簇 / 旧内存视图双路径） ----------
// stats 模式：计数表（O(A)）提供作者排名，作品 id 按作者簇从索引区间惰性读取，
// 不再在 SW 常驻 N 个 id。legacy 模式保留原全量索引视图，覆盖空 uid / 类型混杂的旧库；
// incomplete 模式仍抛 AUTHOR_VIEW_INCOMPLETE，由 options 降级 saved 分页。
// token / epoch / rev 失效语义与方案 B 一致：任何数据写入都会让 rev 前进，
// 续页读到旧 rev 返回 VIEW_EXPIRED 上抛，由 appShell 统一退避重试、耗尽后降级 saved 分页，禁止静默错序或跨组记录。
import { CONFIG, DOMAIN_CONFIG } from "../core.js";
import { storage } from "./storage.js";
import {
  buildViewFromEntries,
  planAuthorSlice,
  serveView,
} from "../../shared/author-view-core.js";
import { authorKeyOf, compareAuthorCountEntry } from "../../shared/author-sort.js";

const EPOCH = crypto.randomUUID();

function fail(code) {
  const err = new Error(code);
  err.code = code;
  return err;
}

function normalizeDirection(direction) {
  if (direction == null) return "desc";
  if (direction === "desc" || direction === "asc") return direction;
  throw fail("BAD_CURSOR");
}

class AuthorViews {
  #epoch = EPOCH;
  #seq = 0;
  #current = new Map(); // `${domain}|${groupId}` -> token
  #views = new Map(); // token -> view
  #building = new Map(); // `${domain}|${groupId}|${rev}` -> Promise

  async ensure(domain, groupId) {
    const cfg = DOMAIN_CONFIG[domain];
    if (!cfg) throw fail("BAD_DOMAIN");
    const rev = storage.getRevision(cfg.storeName);
    const view = this.#views.get(this.#current.get(`${domain}|${groupId}`));
    if (view && view.rev === rev) return view;
    return this.#buildOnce(domain, groupId, rev);
  }

  async #buildOnce(domain, groupId, rev) {
    const key = `${domain}|${groupId}|${rev}`;
    const pending = this.#building.get(key);
    if (pending) return pending;
    const promise = this.#build(domain, groupId, rev, false, false).finally(() =>
      this.#building.delete(key),
    );
    this.#building.set(key, promise);
    return promise;
  }

  async #build(domain, groupId, rev, retried, repaired) {
    const cfg = DOMAIN_CONFIG[domain];
    const counts = await storage.ensureAuthorCounts(cfg.storeName);
    if (counts.mode === "incomplete") throw fail("AUTHOR_VIEW_INCOMPLETE");
    if (counts.mode === "legacy") return this.#buildLegacy(domain, groupId, rev, retried, repaired);
    return this.#buildStats(domain, groupId, rev, retried, repaired);
  }

  // 持久计数路径：只读 A 行计数并排序，不再扫 N 个索引键 / 不再物化 id 数组
  async #buildStats(domain, groupId, rev, retried, repaired) {
    const cfg = DOMAIN_CONFIG[domain];
    const authors = (await storage.readAuthorCounts(cfg.storeName, groupId)).filter(
      (author) => (Number(author.count) || 0) > 0,
    );
    authors.sort(compareAuthorCountEntry);
    const total = authors.reduce((sum, author) => sum + (Number(author.count) || 0), 0);
    const expected =
      groupId === "all"
        ? await storage.count(cfg.storeName)
        : await storage.countByIndex(cfg.storeName, "groupId", groupId);
    // 构建期间写入 → 视图从快照看是“偏旧”的；丢弃并按最新 rev 重建一次。
    // rev 只允许偏旧，不允许“旧快照 + 新 rev”（后者会让脏视图被当成最新接受）
    const latest = storage.getRevision(cfg.storeName);
    if (latest !== rev && !retried) {
      return this.#build(domain, groupId, latest, true, repaired);
    }
    if (total !== expected) {
      // 统计表漂移：强制重扫索引重建一次；仍不一致说明历史数据未进索引，交给 options 降级。
      // repaired 与 rev 重试相互独立：并发写把 rev 重试消耗掉后，漂移仍应获得一次重建机会
      console.warn("[DDM] author counts incomplete:", domain, groupId, total, expected);
      if (!repaired) {
        await storage.rebuildAuthorCounts(cfg.storeName);
        return this.#build(domain, groupId, storage.getRevision(cfg.storeName), retried, true);
      }
      throw fail("AUTHOR_VIEW_INCOMPLETE");
    }
    return this.#cacheView({ domain, groupId, rev, mode: "stats", total, authors });
  }

  // legacy 路径：空 uid / 索引键类型混杂时保持方案 B 的完整行为（行为与旧版一致）
  async #buildLegacy(domain, groupId, rev, retried, repaired) {
    const cfg = DOMAIN_CONFIG[domain];
    const entries = await this.#scanIndex(cfg.storeName, groupId);
    // 索引扫描直接产出 buildViewFromEntries 需要的 entry 形状，避免 raw→entries 再分配
    // 一整份数组（10 万级）。uid 缺失段的 key 先留空，兜底读记录后原地回填
    const emptyUidEntries = entries.filter((entry) => !entry.key);
    if (emptyUidEntries.length > 0) {
      // uid="" 的记录按 authorKeyOf（uid || nickname）语义归组；索引只能按键值 uid
      // 聚合，故仅对这一小段读记录值兜底
      const records = await storage.getBatch(
        cfg.storeName,
        emptyUidEntries.map((entry) => entry.awemeId),
      );
      const keyById = new Map();
      for (const record of records) {
        if (record) keyById.set(String(record.awemeId), authorKeyOf(record));
      }
      for (const entry of emptyUidEntries) {
        entry.key = keyById.get(String(entry.awemeId)) || "";
      }
    }
    const viewData = buildViewFromEntries(entries);
    const expected =
      groupId === "all"
        ? await storage.count(cfg.storeName)
        : await storage.countByIndex(cfg.storeName, "groupId", groupId);
    const latest = storage.getRevision(cfg.storeName);
    if (latest !== rev && !retried) {
      return this.#build(domain, groupId, latest, true, repaired);
    }
    if (viewData.total !== expected) {
      // 索引项与记录数不一致：通常是历史数据缺 uid/createTime 且回填未生效。
      // 不返回残缺视图（会让作者数排序静默丢作品），由 options 降级 saved 分页
      console.warn("[DDM] author view incomplete:", domain, groupId, viewData.total, expected);
      throw fail("AUTHOR_VIEW_INCOMPLETE");
    }
    return this.#cacheView({
      domain,
      groupId,
      rev,
      mode: "legacy",
      total: viewData.total,
      authors: viewData.authors,
    });
  }

  #cacheView({ domain, groupId, rev, mode, total, authors }) {
    const mapKey = `${domain}|${groupId}`;
    const currentToken = this.#current.get(mapKey);
    const currentView = currentToken ? this.#views.get(currentToken) : null;
    // 两个 rev 的构建并发时，旧构建可能后完成；不能让旧快照覆盖已就位的新视图
    if (currentView && currentView.rev > rev) return currentView;
    const token = `${this.#epoch}:${++this.#seq}`;
    const view = { token, domain, groupId, rev, mode, total, authors, builtAt: Date.now() };
    if (currentToken) this.#views.delete(currentToken);
    this.#current.set(mapKey, token);
    this.#views.set(token, view);
    this.#trim();
    return view;
  }

  #scanIndex(storeName, groupId) {
    const entries = [];
    // 不能用 [groupId, Infinity] 做 uid 上界：IDB 键序 number < string，Infinity 会
    // 排在所有 uid 字符串之前。lowerBound([groupId]) + 分组边界提前停止是稳妥写法
    const range = groupId === "all" ? null : IDBKeyRange.lowerBound([groupId]);
    return storage
      .scanIndexKeys(storeName, "groupId_uid_sort", {
        range,
        onKey: (key, primaryKey) => {
          const gid = key[0];
          if (groupId !== "all" && gid !== groupId) return false;
          entries.push({
            key: typeof key[1] === "string" ? key[1] : String(key[1] ?? ""),
            id: primaryKey,
            createTime: key[2],
            savedAt: key[3],
            awemeId: primaryKey,
          });
          return true;
        },
      })
      .then(() => entries);
  }

  #trim() {
    while (this.#views.size > CONFIG.AUTHOR_VIEW_CACHE_MAX) {
      const oldest = this.#views.keys().next().value;
      this.#views.delete(oldest);
      for (const [mapKey, token] of this.#current) {
        if (token === oldest) {
          this.#current.delete(mapKey);
          break;
        }
      }
    }
  }

  async #getRecords(storeName, ids) {
    if (ids.length === 0) return [];
    const records = await storage.getBatch(storeName, ids);
    const items = records.filter(Boolean);
    if (items.length !== ids.length) {
      // rev 已校验，正常不应发生；留痕便于定位索引/写入路径异常
      console.warn("[DDM] author view records missing:", storeName, ids.length - items.length);
    }
    return items;
  }

  // 统一页切片：legacy 走内存视图，stats 走 rank 计划 + 索引惰性读取。
  // checkRev=false 供一次性 readKeys（校准批次）：它没有跨页游标，单次并发写不应直接报错，
  // 后续 MOVE_WORKS_SPLIT 的 sourceGroupId 守卫会跳过已移走的记录
  async #serveSlice(view, dir, ai, off, limit, checkRev = true) {
    if (view.mode === "legacy") return serveView(view, dir, ai, off, limit);
    const plan = planAuthorSlice(view.authors, dir, ai, off, limit);
    const cfg = DOMAIN_CONFIG[view.domain];
    const { ids, short } = await storage.readAuthorClusterIds(
      cfg.storeName,
      view.groupId,
      plan.clusters,
    );
    // 惰性簇读的是实时索引；构建后若有写入，偏移可能已位移，必须按 rev 作废。
    // rev 检查放在 short 之前：并发写导致的短簇应走 VIEW_EXPIRED 重载，而不是降级 saved
    if (checkRev && storage.getRevision(cfg.storeName) !== view.rev) throw fail("VIEW_EXPIRED");
    if (short) {
      // 计数与实际索引项不一致：宁可降级 saved，也不返回残缺作者视图
      console.warn("[DDM] author cluster short:", view.domain, view.groupId);
      throw fail("AUTHOR_VIEW_INCOMPLETE");
    }
    return { ids, next: plan.next };
  }

  async readPage({ domain, groupId, page, cursor, direction }) {
    const cfg = DOMAIN_CONFIG[domain];
    if (!cfg) throw fail("BAD_DOMAIN");
    const gid = groupId || "all";
    const dir = normalizeDirection(direction);
    const limitFirst = CONFIG.PAGE.GRID_FIRST;
    const limit = CONFIG.PAGE.GRID;

    if (!cursor) {
      if (page != null && page !== 0) throw fail("BAD_CURSOR");
      const view = await this.ensure(domain, gid);
      if (storage.getRevision(cfg.storeName) !== view.rev) throw fail("VIEW_EXPIRED");
      const served = await this.#serveSlice(view, dir, 0, 0, limitFirst);
      const items = await this.#getRecords(cfg.storeName, served.ids);
      // stats 模式的 cluster 读的是实时索引：取记录期间若有写入，页内容可能已位移
      if (view.mode !== "legacy" && storage.getRevision(cfg.storeName) !== view.rev) {
        throw fail("VIEW_EXPIRED");
      }
      return {
        items,
        total: view.total,
        hasMore: Boolean(served.next),
        nextCursor: served.next ? { token: view.token, dir, ...served.next } : null,
        authorMeta: view.authors.map((author) => [
          author.key,
          view.mode === "legacy" ? author.ids.length : author.count,
        ]),
      };
    }

    if (typeof cursor !== "object") throw fail("BAD_CURSOR");
    if (direction && cursor.dir !== direction) throw fail("BAD_CURSOR");
    const cursorDir = normalizeDirection(cursor.dir);
    const ai = Number(cursor.ai);
    const off = Number(cursor.off);
    if (!cursor.token || !Number.isInteger(ai) || ai < 0 || !Number.isInteger(off) || off < 0) {
      throw fail("BAD_CURSOR");
    }
    const view = this.#views.get(cursor.token);
    if (!view || view.domain !== domain || view.groupId !== gid) throw fail("VIEW_EXPIRED");
    if (storage.getRevision(cfg.storeName) !== view.rev) throw fail("VIEW_EXPIRED");
    const served = await this.#serveSlice(view, cursorDir, ai, off, limit);
    const items = await this.#getRecords(cfg.storeName, served.ids);
    if (view.mode !== "legacy" && storage.getRevision(cfg.storeName) !== view.rev) {
      throw fail("VIEW_EXPIRED");
    }
    return {
      items,
      total: view.total,
      hasMore: Boolean(served.next),
      nextCursor: served.next ? { token: view.token, dir: cursorDir, ...served.next } : null,
    };
  }

  // 校准批次（GET_WORK_IDS）用：只回前 limit 个主键，不取记录值
  async readKeys({ domain, groupId, direction, limit }) {
    const cfg = DOMAIN_CONFIG[domain];
    if (!cfg) throw fail("BAD_DOMAIN");
    const gid = groupId || "all";
    const dir = normalizeDirection(direction);
    const cap = Math.floor(Number(limit) || 0);
    if (!cap) throw fail("BAD_PARAMS");
    const view = await this.ensure(domain, gid);
    if (storage.getRevision(cfg.storeName) !== view.rev) throw fail("VIEW_EXPIRED");
    const served = await this.#serveSlice(view, dir, 0, 0, cap, false);
    return { ids: served.ids.map(String), total: view.total };
  }
}

export const authorViews = new AuthorViews();
