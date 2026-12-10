// background/data/domain-handlers.js — 域数据操作入口（5 实例：works/followings/favorites/collections/candidates）

import { CONFIG, DOMAIN_CONFIG, utils } from "../core.js";
import { storage } from "./storage.js";
import { domainStore } from "./domain-store.js";
import { reviewSeen } from "./review-seen.js";
import { authorViews } from "./author-views.js";
import { compareSavedAtDesc } from "../../shared/author-sort.js";
import { REVIEW_DEFAULT_COUNT, REVIEW_MAX_COUNT, REVIEW_MAX_EXCLUDE } from "../../shared/limits.js";

// 随机回顾抽样上限：单次响应保持可控（作品记录可能包含多图 URL）；本轮数量由用户
// 自定义，业务层钳制到 1–500。excludeIds 只保留最近 N 个，避免消息无界增长
const RANDOM_MAX_COUNT = REVIEW_MAX_COUNT;
const RANDOM_MAX_EXCLUDE = REVIEW_MAX_EXCLUDE;

// 部分 Fisher-Yates：只洗前 count 个，无偏且不复制整池
function pickRandomKeys(keys, count) {
  const n = Math.min(count, keys.length);
  for (let i = 0; i < n; i++) {
    const j = i + Math.floor(Math.random() * (keys.length - i));
    const tmp = keys[i];
    keys[i] = keys[j];
    keys[j] = tmp;
  }
  return keys.slice(0, n);
}

// ---------- DomainHandlers ----------
// 域数据操作的对外入口；save 按域分流（作品型三域 → mergeAndSave，作者域 → #saveAuthorRecords）
class DomainHandlers {
  #cfg;
  #domain;

  constructor(domain) {
    this.#cfg = DOMAIN_CONFIG[domain];
    this.#domain = domain;
  }

  // page=0 = 渐进加载首页；cursor = keyset 续页（上页末条索引键，开区间边界）。
  // 作者域两域单发全量（无 page/cursor）；作品型三域必须带 page 或 cursor。
  // ascending=true = 按 savedAt 升序从最旧一端分页（「保存时间(升)」排序用：页序即视图序，
  // options 侧可逐页续填、无需完成态整渲），返回页内仍为索引方向（升序块）。
  // 分页每次只物化单页记录（首屏 PAGE.GRID_FIRST、续页 PAGE.GRID，复合索引
  // savedAt_id / groupId_savedAt_id），不再全量读取+排序——万级分组的首页响应从数百毫秒
  // 降到几十毫秒
  async get({ groupId, page, cursor, ascending, sort, direction }, sendResponse) {
    if (sort === "authorCount") {
      if (CONFIG.AUTHOR_RECORD_DOMAINS.includes(this.#domain)) throw new Error("AUTHOR_PAGING_UNSUPPORTED");
      const payload = await authorViews.readPage({ domain: this.#domain, groupId, page, cursor, direction });
      sendResponse({
        [this.#cfg.itemKey]: payload.items,
        total: payload.total,
        hasMore: payload.hasMore,
        nextCursor: payload.nextCursor,
        ...(payload.authorMeta ? { authorMeta: payload.authorMeta } : {}),
      });
      return;
    }
    if (sort && sort !== "saved") throw new Error("BAD_SORT");
    const isAuthorDomain = CONFIG.AUTHOR_RECORD_DOMAINS.includes(this.#domain);
    if (isAuthorDomain) {
      // 作者域单发全量（无分页索引）：带分页参数显式报错，防止调用方误用后
      // 静默拿到整域载荷
      if (page === 0 || cursor) throw new Error("AUTHOR_PAGING_UNSUPPORTED");
      // 分组筛选走索引查询，否则全量读取；两条路径同一排序/返回。
      // 视图序比较见 shared/author-sort.js compareSavedAtDesc——与 keyset 索引 prev 遍历、
      // options 头插落点以及作者视图的簇内末级 tie-break 保持同一口径
      const store =
        groupId && groupId !== "all"
          ? await storage.getByIndex(this.#cfg.storeName, "groupId", groupId)
          : await storage.getAll(this.#cfg.storeName);
      const list = Object.values(store);
      list.sort(compareSavedAtDesc);
      sendResponse({ [this.#cfg.itemKey]: list });
      return;
    }
    // 作品型三域必须分页：首页 page:0、续页 cursor 二选一
    if (!(page === 0 || cursor)) throw new Error("BAD_PARAMS");
    sendResponse(await this.#readPaged(groupId, cursor || null, ascending === true));
  }

  // keyset 翻页：组内走 groupId_savedAt_id（键 = [groupId, savedAt, awemeId]）、
  // 「全部」走 savedAt_id（键 = [savedAt, awemeId]）。默认 prev 方向即 savedAt 降序；
  // ascending 走 next 方向、从索引下界（最旧）开始，页内为升序块。
  // 降序首页上界 [groupId, Infinity] 恰好罩住本组（Infinity 是合法 IDB 数值键且 savedAt
  // 恒有限）；续页以上页末键为开区间边界——索引键含主键全序唯一，同 savedAt 平级
  // 记录不丢失，并发增删不产生页间位移/重复
  async #readPaged(groupId, cursor, ascending) {
    const byGroup = Boolean(groupId && groupId !== "all");
    const indexName = byGroup ? "groupId_savedAt_id" : "savedAt_id";
    let range;
    if (ascending) {
      // 升序续页必须夹在本组上界内（lowerBound 全局起界会漏进后续分组的记录）
      range = byGroup
        ? cursor
          ? IDBKeyRange.bound(cursor, [groupId, Infinity], true, false)
          : IDBKeyRange.bound([groupId], [groupId, Infinity])
        : cursor
          ? IDBKeyRange.lowerBound(cursor, true)
          : null;
    } else if (byGroup) {
      range = cursor
        ? IDBKeyRange.bound([groupId], cursor, false, true)
        : IDBKeyRange.bound([groupId], [groupId, Infinity]);
    } else {
      range = cursor ? IDBKeyRange.upperBound(cursor, true) : null;
    }
    // 首屏（无 cursor）只物化小页 GRID_FIRST：切域首帧只等首屏配置条数，余页仍按
    // PAGE.GRID 续传——keyset 游标以末条索引键为边界，页大小可随时切换，hasMore/nextCursor
    // 与首页 total 语义不变
    const limit = cursor ? CONFIG.PAGE.GRID : CONFIG.PAGE.GRID_FIRST;
    const { items, hasMore, lastKey } = await storage.readIndexPage(
      this.#cfg.storeName,
      indexName,
      range,
      limit,
      ascending ? "next" : "prev",
    );
    const result = { [this.#cfg.itemKey]: items, hasMore, nextCursor: hasMore ? lastKey : null };
    if (!cursor) {
      // 首页附带 total：options 侧按它一次预铺全量骨架（余页按槽回填），需与分页读同一域
      result.total = byGroup
        ? await storage.countByIndex(this.#cfg.storeName, "groupId", groupId)
        : await storage.count(this.#cfg.storeName);
    }
    return result;
  }

  async delete(ids, sendResponse) {
    const keys = ids.map((id) => domainStore.toStorageId(this.#domain, id));
    await storage.deleteBatch(this.#cfg.storeName, keys);
    sendResponse({ ok: true });
  }

  async move(ids, targetGroupId, sendResponse) {
    // 字段级单事务补丁：只写 groupId + groupUpdatedAt。禁止改回 getBatch + putBatch——
    // 后者会用移动前的旧快照整条覆盖，吞掉并发同步刚写入的直链（同理也会把用户刚删的记录写回）。
    // groupUpdatedAt 是「用户整理时间」：导入合并按它决定分组归属谁更新（见 domain-store），
    // 因此只在分组真的变化时推进；已在目标组的记录不写、不刷新整理时间。
    const target = String(targetGroupId);
    const now = Date.now();
    const patches = ids.map((id) => ({
      [this.#cfg.idField]: domainStore.toStorageId(this.#domain, id),
      groupId: target,
    }));
    await storage.patchBatch(this.#cfg.storeName, patches, (old) => {
      if (!old) return null;
      if (String(old.groupId || CONFIG.GROUPS.DEFAULT_ID) === target) return null;
      return { ...old, groupId: target, groupUpdatedAt: now };
    });
    sendResponse({ ok: true });
  }

  // 校准分流移动（works）：一次事务把「通过」「失效」两组 id 分别写到两个目标分组，
  // 避免两次 MOVE_WORKS 之间出现「通过已移、失效未移」的半截状态。分组计数由
  // patchBatch 同事务维护；只改 groupId，保留其他字段（与 move 同口径）。
  // 两组 id 理论上互斥；若调用方传重，成功桶优先，避免同一记录被两次定向。
  // sourceGroupId 为可选守卫：任务运行期间用户已手动把记录移到别的组（或已移到目标组）时
  // 跳过，不让一次确认把用户的手动归类覆盖掉。
  async moveSplit({ successIds, successGroupId, invalidIds, invalidGroupId, sourceGroupId }, sendResponse) {
    const idField = this.#cfg.idField;
    const success = Array.isArray(successIds) ? successIds : [];
    const invalid = Array.isArray(invalidIds) ? invalidIds : [];
    if ((!success.length && !invalid.length) || !successGroupId || !invalidGroupId) {
      return sendResponse({ ok: false, error: "BAD_PARAMS" });
    }
    const source = sourceGroupId == null ? "" : String(sourceGroupId);
    const targets = new Map();
    for (const id of success) {
      const key = String(domainStore.toStorageId(this.#domain, id));
      if (key) targets.set(key, successGroupId);
    }
    for (const id of invalid) {
      const key = String(domainStore.toStorageId(this.#domain, id));
      if (key && !targets.has(key)) targets.set(key, invalidGroupId);
    }
    if (targets.size === 0) return sendResponse({ ok: false, error: "BAD_PARAMS" });
    const now = Date.now();
    const patches = [...targets].map(([key, groupId]) => ({ [idField]: key, groupId }));
    const result = await storage.patchBatch(
      this.#cfg.storeName,
      patches,
      (old, item) => {
        if (!old) return null;
        const prev = String(old.groupId || CONFIG.GROUPS.DEFAULT_ID);
        // 空 groupId 的历史记录按默认「未分组」处理，与 mergeWork 的归一化口径一致
        if (source && prev !== source) return null;
        // 已在目标组不算移动：不写、不刷新整理时间（导入合并按 groupUpdatedAt 判新旧）
        if (prev === String(item.groupId)) return null;
        return { ...old, groupId: item.groupId, groupUpdatedAt: now };
      },
    );
    const written = new Set(result.ids.map((id) => String(id)));
    // 按实际写入主键回算两桶数量：任务期间被删除/已不存在的记录计入 skipped，不谎报移动成功
    let successMoved = 0;
    let invalidMoved = 0;
    for (const [key, target] of targets) {
      if (!written.has(key)) continue;
      if (target === successGroupId) successMoved++;
      else invalidMoved++;
    }
    sendResponse({ ok: true, successMoved, invalidMoved, skipped: result.skipped, patched: result.patched });
  }

  // save 必须域驱动：works/favorites/collections → domainStore.mergeAndSave；作者域 → #saveAuthorRecords
  async save(items, sendResponse) {
    if (CONFIG.AUTHOR_RECORD_DOMAINS.includes(this.#domain)) return this.#saveAuthorRecords(items, sendResponse);
    const result = await domainStore.mergeAndSave(this.#domain, items, { needTotal: true });
    // 内容真有变化才广播：重复添加已有且字段全等的作品是 no-op，不该让 options 重载网格。
    // 变化条数少于阈值时携带合并后记录（upserts/addedIds），options 局部应用——单发保存
    // （抖音标签页「保存」按钮）的真实变化从整网重载降为 O(1)；批量变化仍发无载荷广播整刷收口
    if (result.changed > 0) this.#broadcastStoreChanged(result.written, result.addedIds);
    const { written, addedIds, ...counts } = result;
    // 单作品保存（抖音标签页「添加」按钮）回读落库记录与分组名：added=0 即作品已在域，
    // 配 groupName 让该处 toast 能提示「已存在 / 位于哪个组」。批量保存跨分组、无单一
    // 分组可言，不回传。正常保存直接复用 written，只有 no-op 重存才补一次主键读
    let groupName;
    const valid = (items || []).filter((w) => w && w[this.#cfg.idField]);
    if (valid.length === 1) {
      let groupId = result.written[0]?.groupId || "";
      const groupList = await storage.getGroups(this.#cfg.groupsName);
      if (!groupId) {
        const saved = await storage.get(this.#cfg.storeName, valid[0][this.#cfg.idField]);
        groupId = saved?.groupId || "";
      }
      const groups = groupList.length ? groupList : this.#cfg.defaultGroups;
      groupName = groups.find((g) => g.id === (groupId || CONFIG.GROUPS.DEFAULT_ID))?.name || "未分组";
    }
    sendResponse({ ok: true, ...counts, ...(groupName ? { groupName } : {}) });
  }

  async #saveAuthorRecords(items, sendResponse) {
    // 导入路径（分组/时间戳还原语义）由 dataTools 直调 mergeAndSaveAuthors(…, { source:"import" })，不经此处
    const result = await domainStore.mergeAndSaveAuthors(this.#domain, items, {
      lost: this.#domain !== CONFIG.STORAGE_KEYS.CANDIDATES,
    });
    // 作者域已支持 ≤8 条 upserts 局部应用；超阈值仍由 StoreSync 整刷收口
    if (result.changed > 0) this.#broadcastStoreChanged(result.written, result.addedIds);
    const { written, addedIds, ...counts } = result;
    sendResponse({ ok: true, ...counts });
  }

  // 侧栏作品列表自然到终点对账上调总数的回写（关注/候选两域专用，见 docs/07-options-ui.md 侧栏）：
  // update-only 字段补丁、只上调不下调——old 已有更大值（并发校准/对账）时保留旧值；
  // groupId/savedAt/档案字段均不参与合并。不广播 STORE_CHANGED：发起方 options 已同步
  // 本地 state 条目并重填可见卡，计数补丁无需整域重载
  async patchAuthorCount(uid, awemeCount, sendResponse) {
    if (!CONFIG.AUTHOR_RECORD_DOMAINS.includes(this.#domain)) throw new Error("BAD_DOMAIN");
    const id = String(uid || "");
    const count = Math.floor(Number(awemeCount) || 0);
    if (!id || count <= 0) throw new Error("BAD_PARAMS");
    const result = await domainStore.patchAuthors(this.#domain, [{ uid: id }], (_item, old) => ({
      awemeCount: count > (old.awemeCount || 0) ? count : old.awemeCount || 0,
    }));
    sendResponse({ ok: true, patched: result.patched });
  }

  // 落库成功后广播存储变更（发送方可能是抖音标签页等外部上下文，options 页不在
  // 请求链路上）：changed ≤ BROADCAST.UPSERTS_MAX 时附带合并后记录与新增 id 集合供
  // options 局部应用，超过则发无载荷广播走整刷。无接收方时 sendMessageSafe 静默吞掉
  #broadcastStoreChanged(written = [], addedIds = []) {
    const message = { type: "STORE_CHANGED", domain: this.#domain };
    if (written.length > 0 && written.length <= CONFIG.BROADCAST.UPSERTS_MAX) {
      message.upserts = written;
      message.addedIds = addedIds;
    }
    utils.sendMessageSafe(message);
  }

  // 全部主键（作者域主键即 uid）：作者域成员资格集合的轻量通道——getAllKeys 不反序列化
  // 记录值，作品卡作者状态 chip 只需 uid 集、禁止为此拉全量记录（万级头像/计数载荷膨胀）
  async getAllKeys() {
    return storage.getAllKeys(this.#cfg.storeName);
  }

  // 指定分组的主键集（导航轨「校准」按分组取 id）：走 groupId 索引、只读索引键，
  // 不反序列化记录值；空分组返回 []（调用方 toast，不登记任务）
  async getAllKeysByGroup(groupId) {
    return storage.getAllKeysByIndex(
      this.#cfg.storeName,
      "groupId",
      IDBKeyRange.only(String(groupId)),
    );
  }

  // 校准批次取键（导航轨「校准」）：按当前网格排序序返回主键前缀，只遍历索引键游标、
  // 不物化记录值，凑满 limit 立即停止——万级分组也只读前 limit 个键。
  // - sort "saved"：groupId_savedAt_id（键 [groupId, savedAt, awemeId]）正/反方向遍历；
  //   direction "desc" = 最新保存在前（网格默认序与「保存时间(降)」），"asc" = 最旧在前
  // - sort "authorCount"：复用作者视图（与 authorCount 分页同一实现），簇序随方向翻、
  //   簇内序固定，与网格「作品数升/降」严格同序
  // 排序参数变化不影响记录本身，故只读键、不校验写入代际；作者视图不完整时抛
  // AUTHOR_VIEW_INCOMPLETE，由调用方降级提示。返回 { ids, total }（total = 分组总数）
  async readOrderedKeys({ groupId, sort = "saved", direction = "desc", limit } = {}) {
    const gid = groupId && groupId !== "all" ? String(groupId) : "all";
    const dir = direction === "asc" ? "asc" : "desc";
    const cap = Math.floor(Number(limit) || 0);
    if (!cap) throw new Error("BAD_PARAMS");
    // 「全部」没有单一源分组，校准分流本就禁用；这里一并拒绝，避免静默退化成整域
    if (gid === "all") throw new Error("BAD_PARAMS");
    if (sort === "authorCount") {
      // 与 GET_WORKS 共用同一视图切片：stats 走 rank + 惰性簇，legacy 走内存视图
      return authorViews.readKeys({
        domain: this.#domain,
        groupId: gid,
        direction: dir,
        limit: cap,
      });
    }
    if (sort !== "saved") throw new Error("BAD_SORT");
    const ids = [];
    await storage.scanIndexKeys(this.#cfg.storeName, "groupId_savedAt_id", {
      // 复合索引键为 [groupId, savedAt(number), awemeId(string)]：下界 [gid]（数组前缀）、
      // 上界 [gid, Infinity]（savedAt 恒为有限数值，Infinity 是合法上界，不会像 uid 那样
      // 把字符串键挡在外面）；方向由游标 direction 决定，键集本身只扫本组
      range: IDBKeyRange.bound([gid], [gid, Infinity]),
      direction: dir === "asc" ? "next" : "prev",
      onKey: (_key, primaryKey) => {
        ids.push(String(primaryKey));
        return ids.length < cap; // false = 停止遍历
      },
    });
    return { ids, total: await storage.countByIndex(this.#cfg.storeName, "groupId", gid) };
  }

  // 随机回顾抽样：只取主键 + 最多 count 条完整记录，不物化整域。
  // 去重（方案 A）：排除集 = 消息里的 excludeIds（屏幕上的当前批次）∪ reviewSeen 窗口里的
  // 已看过主键；窗口按主键空间共享（作品三域 awemeId / 作者两域 uid），由 saveBatch 追加。
  // 整池看完时清空该空间窗口重新开始（reset=true 供 options 提示），且仍优先避开当前批次；
  // 池子不比当前批次大时只能整批重抽（数学上无法避免与本批重复）。
  // 返回 poolSize/eligible/remaining 供 options 判断是否已无更多可回顾数据
  async pickRandom({ groupId, count, excludeIds }, sendResponse) {
    const limit = Math.max(1, Math.min(RANDOM_MAX_COUNT, Math.floor(Number(count) || REVIEW_DEFAULT_COUNT)));
    const batchExclude = new Set(
      (Array.isArray(excludeIds) ? excludeIds : [])
        .slice(-RANDOM_MAX_EXCLUDE)
        .map((id) => String(domainStore.toStorageId(this.#domain, id))),
    );
    const space = this.#cfg.idField === "uid" ? "authors" : "works";
    const exclude = new Set(batchExclude);
    for (const id of await reviewSeen.list(space)) exclude.add(String(id));
    const byGroup = Boolean(groupId && groupId !== "all");
    const keys = byGroup
      ? await storage.getAllKeysByIndex(this.#cfg.storeName, "groupId", IDBKeyRange.only(groupId))
      : await storage.getAllKeys(this.#cfg.storeName);
    let eligibleKeys = keys.filter((key) => !exclude.has(String(key)));
    let reset = false;
    if (eligibleKeys.length === 0 && keys.length > 0) {
      // 一轮已看完（或池子不比当前批次大）：重置该空间记忆后重来
      await reviewSeen.clear(space);
      reset = true;
      eligibleKeys = keys.filter((key) => !batchExclude.has(String(key)));
      if (eligibleKeys.length === 0) eligibleKeys = keys;
    }
    const picks = pickRandomKeys(eligibleKeys.slice(), limit);
    const records = await storage.getBatch(this.#cfg.storeName, picks);
    const items = records.filter(Boolean);
    sendResponse({
      ok: true,
      items,
      poolSize: keys.length,
      eligible: eligibleKeys.length,
      remaining: Math.max(0, eligibleKeys.length - items.length),
      reset,
    });
  }

  // 按 id 集合判定存在性（IDB 主键 getExistingKeys 单事务批量读）：侧栏/详情只需知道
  // 三域里哪些 awemeId 已存在，不把整条记录（含最长 300 字的 desc、封面 URL、视频直链）
  // 搬过扩展消息边界。
  // items 是「只含 awemeId 的轻量包装」而非完整记录：扩展重新加载后，已打开的 options
  // 页仍是旧版 JS（读 res.items 判存在性），只回 ids 会让侧栏/详情三域状态全部被判为
  // 「不在域」。这里回主键包装（载荷与 ids 同量级），新旧页面读法都能拿到同一组 id
  async getByIds(ids, sendResponse) {
    const keys = (ids || []).map((id) => domainStore.toStorageId(this.#domain, id));
    const existing = await storage.getExistingKeys(this.#cfg.storeName, keys);
    const idList = existing.map(String);
    // items 是旧版前端的兼容层（只含 awemeId 的轻量包装，与 ids 同量级、不物化记录）：
    // 扩展重载后未刷新的 options 页面仍在读 res.items，删掉会让侧栏/详情三钮全部显示「未入库」，
    // 无法与「确实不在域」区分。前端已改为 ids 优先、items 兜底，此处两者必须同时保留。
    sendResponse({ ids: idList, items: idList.map((awemeId) => ({ awemeId })) });
  }
}
const worksHandlers = new DomainHandlers(CONFIG.STORAGE_KEYS.WORKS);
const followingsHandlers = new DomainHandlers(CONFIG.STORAGE_KEYS.FOLLOWINGS);
const favoritesHandlers = new DomainHandlers(CONFIG.STORAGE_KEYS.FAVORITES);
const collectionsHandlers = new DomainHandlers(CONFIG.STORAGE_KEYS.COLLECTIONS);
const candidatesHandlers = new DomainHandlers(CONFIG.STORAGE_KEYS.CANDIDATES);

export { worksHandlers, followingsHandlers, favoritesHandlers, collectionsHandlers, candidatesHandlers };
