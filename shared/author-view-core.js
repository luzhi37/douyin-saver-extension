// ---------- 作者视图核心（options / background 共用纯函数） ----------
// buildViewFromEntries / serveView：legacy 模式的全量内存视图构建与切页。
// planAuthorSlice：stats 模式的页切片计划（只算作者簇区间，不读索引）。
import { compareAuthorCluster, compareWorkInAuthor } from "./author-sort.js";

// buildViewFromEntries：把索引键元组按 authorKey 分桶、簇内排序、作者簇排序。
// 直接复用索引扫描产出的 entry（含 id），避免逐条 new 第二份对象；缺 id 时按
// awemeId 兜底。
export function buildViewFromEntries(entries) {
  const map = new Map(); // authorKey -> [{ id, createTime, savedAt, awemeId }]
  for (const entry of entries) {
    let list = map.get(entry.key);
    if (!list) {
      list = [];
      map.set(entry.key, list);
    }
    list.push(entry);
  }

  const authors = [];
  for (const [key, list] of map) {
    list.sort(compareWorkInAuthor);
    authors.push({ key, ids: list.map((item) => item.id ?? item.awemeId) });
  }
  authors.sort(compareAuthorCluster);

  return {
    total: authors.reduce((sum, author) => sum + author.ids.length, 0),
    authors,
  };
}

export function serveView(view, direction, ai, off, limit) {
  const list = direction === "asc" ? [...view.authors].reverse() : view.authors;
  const ids = [];
  let authorIndex = ai;
  let offset = off;

  while (authorIndex < list.length && ids.length < limit) {
    const cluster = list[authorIndex];
    while (offset < cluster.ids.length && ids.length < limit) {
      ids.push(cluster.ids[offset++]);
    }
    if (offset >= cluster.ids.length) {
      authorIndex++;
      offset = 0;
    }
  }

  const hasMore = authorIndex < list.length;
  return { ids, next: hasMore ? { ai: authorIndex, off: offset } : null };
}

// 作者计数视图的页切片计划：authors = [{ key, count }]（已按 count 降序 / key 升序）。
// 只计算“该读哪些作者的哪些区间”，不读索引；asc 只反转作者顺序（簇内仍最新在前），
// 用反向下标避免每页复制整份 rank。
// 返回 { clusters: [{ key, skip, take }], next: { ai, off } | null }
export function planAuthorSlice(authors, direction, ai, off, limit) {
  const total = authors.length;
  const max = Math.max(0, Number(limit) || 0);
  const clusters = [];
  const at = (index) => (direction === "asc" ? authors[total - 1 - index] : authors[index]);
  let index = Math.max(0, Number(ai) || 0);
  let offset = Math.max(0, Number(off) || 0);
  let remaining = max;

  while (index < total && remaining > 0) {
    const author = at(index);
    const count = Math.max(0, Number(author?.count) || 0);
    if (offset >= count) {
      index++;
      offset = 0;
      continue;
    }
    const take = Math.min(count - offset, remaining);
    clusters.push({ key: author.key, skip: offset, take });
    remaining -= take;
    if (remaining > 0) {
      index++;
      offset = 0;
      continue;
    }
    const consumed = offset + take;
    if (consumed < count) {
      return { clusters, next: { ai: index, off: consumed } };
    }
    return { clusters, next: index + 1 < total ? { ai: index + 1, off: 0 } : null };
  }
  return { clusters, next: null };
}
