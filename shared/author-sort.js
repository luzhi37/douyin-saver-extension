// ---------- 作者排序契约（options / background 共用） ----------
// 纯函数模块：authorCount 视图的作者簇顺序、簇内顺序与 savedAt 合并全部在此定案。
// 两侧必须引用同一实现，否则后台分页序与 options 本地 fallback 序会漂移。

export function compareText(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function idText(value) {
  return String(value ?? "");
}

function num(value) {
  return Number(value) || 0;
}

// 作者键：uid 优先，缺失时退化到 nickname（后台空 uid 桶的兜底语义）
export function authorKeyOf(work) {
  return String(work?.uid || work?.nickname || "");
}

// 作者作品数排序唯一口径：count 降序；同 count 按 authorKey 升序。
// 本文件内 buildAuthorRank 与 compareAuthorCluster 共用，保证 rank 与簇序不漂移。
function compareAuthorCount(aKey, aCount, bKey, bCount) {
  return (bCount || 0) - (aCount || 0) || compareText(aKey, bKey);
}

// counts: Map<authorKey, count> → Map<authorKey, rank>（rank 0 = 作品数最多）
export function buildAuthorRank(counts) {
  return new Map(
    [...(counts || new Map()).entries()]
      .sort((a, b) => compareAuthorCount(a[0], a[1], b[0], b[1]))
      .map(([key], i) => [key, i]),
  );
}

// 作者簇：count 降序；同 count 按 authorKey 升序
export function compareAuthorCluster(a, b) {
  return compareAuthorCount(a.key, a.ids.length, b.key, b.ids.length);
}

// 作者计数条目（{ key, count }）：与 compareAuthorCluster 共用同一口径。
// background 持久计数视图用它排序，禁止另写一份比较器导致 rank 与簇序漂移
export function compareAuthorCountEntry(a, b) {
  return compareAuthorCount(a.key, a.count, b.key, b.count);
}

// 簇内：createTime 降 → savedAt 降 → awemeId 降（全显式 tie-break，不依赖稳定排序）
export function compareWorkInAuthor(a, b) {
  return (
    num(b?.createTime) - num(a?.createTime) ||
    num(b?.savedAt) - num(a?.savedAt) ||
    compareText(idText(b?.awemeId), idText(a?.awemeId))
  );
}

// 域数组不变量：savedAt 降 → awemeId 降
export function compareSavedAtDesc(a, b) {
  return num(b?.savedAt) - num(a?.savedAt) || compareText(idText(b?.awemeId), idText(a?.awemeId));
}

export function sortSavedAtDesc(items) {
  return [...(items || [])].sort(compareSavedAtDesc);
}

// 作者视图分页专用快路径：以“base 与 incoming 页不重叠、页内/页间 awemeId 唯一”为前提。
// 与 mergeSavedAtDesc 的差别：不建跨 base+incoming 的全局 seen，只对 incoming 做页级去重，
// 落笔前再做一次 out 尾部同 id 邻接检查。assertUnique=true 时做全量唯一性检查，
// 发现重复返回 null，由调用方回退慢路径。不得用于 done 后的一次性全量排序。
export function mergeSavedAtDescFast(
  base,
  incoming,
  { assertUnique = false, presorted = false } = {},
) {
  const left = Array.isArray(base) ? base : [];
  const right = presorted
    ? Array.isArray(incoming)
      ? incoming
      : []
    : sortSavedAtDesc(incoming);

  // 页级去重：只处理 incoming（≤1000），不碰 base
  const pageSeen = new Set();
  const cleaned = [];
  for (const item of right) {
    if (!item) continue;
    const key = item.awemeId == null ? null : String(item.awemeId);
    if (key != null) {
      if (pageSeen.has(key)) continue;
      pageSeen.add(key);
    }
    cleaned.push(item);
  }

  const out = new Array(left.length + cleaned.length);
  let i = 0;
  let j = 0;
  let k = 0;

  const append = (item) => {
    if (!item) return;
    // 同 savedAt 的跨页重复会相邻；只在落笔前做一次尾部同 id 检查
    if (k > 0 && item.awemeId != null) {
      const prev = out[k - 1];
      if (prev && prev.awemeId != null) {
        // 绝大多数 id 同型：先严格相等，避免每页每条都走 String 分配
        if (prev.awemeId === item.awemeId) return;
        if (String(prev.awemeId) === String(item.awemeId)) return;
      }
    }
    out[k++] = item;
  };

  while (i < left.length || j < cleaned.length) {
    if (i >= left.length) append(cleaned[j++]);
    else if (j >= cleaned.length) append(left[i++]);
    else if (compareSavedAtDesc(left[i], cleaned[j]) <= 0) append(left[i++]);
    else append(cleaned[j++]);
  }

  out.length = k;

  if (assertUnique) {
    const ids = new Set();
    for (let n = 0; n < k; n++) {
      const id = out[n]?.awemeId == null ? null : String(out[n].awemeId);
      if (id == null) continue;
      if (ids.has(id)) {
        console.warn("[DDM] mergeSavedAtDescFast duplicate id:", id);
        return null;
      }
      ids.add(id);
    }
  }

  return out;
}

// 双指针归并两个 savedAt 降序数组；按 awemeId 去重（同名主键只保留先出现者）。
// base 必须已满足 savedAt 降序不变量，调用方负责；incoming 可未排序，内部先排序。
export function mergeSavedAtDesc(base, incoming) {
  const left = Array.isArray(base) ? base : [];
  const right = sortSavedAtDesc(incoming);
  const out = [];
  const seen = new Set();

  const push = (item) => {
    if (!item) return;
    const key = item.awemeId == null ? null : String(item.awemeId);
    if (key != null) {
      if (seen.has(key)) return;
      seen.add(key);
    }
    out.push(item);
  };

  let i = 0;
  let j = 0;
  while (i < left.length || j < right.length) {
    if (i >= left.length) {
      push(right[j++]);
    } else if (j >= right.length) {
      push(left[i++]);
    } else if (compareSavedAtDesc(left[i], right[j]) <= 0) {
      push(left[i++]);
    } else {
      push(right[j++]);
    }
  }
  return out;
}
