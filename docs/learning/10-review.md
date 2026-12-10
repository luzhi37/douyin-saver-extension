# 10 · 回顾域：随机抽样与“看过不再抽”

> 前置：[06-storage-indexes.md](./06-storage-indexes.md) 的索引/引用一节。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 一句话

回顾域不复制作品，只保存“这批要看哪些 id”：

```text
review 表：{ reviewId, sourceDomain, sourceId, groupId, addedAt }
展示时：按 sourceDomain + sourceId 回来源域取完整记录
```

这像“书单”而不是“把整本书复印一份”：来源内容更新，书单看到的也是新内容；来源删除，书单里的失效项会被清掉。

## 2. 为什么只存引用

如果回顾批次复制完整记录：

- 同一作品在 works 和 review 各存一份，占双倍空间；
- 来源记录更新（封面、标题、播放地址）后，回顾里还是旧副本；
- 来源删除后，回顾里还留着“幽灵记录”。

只存引用后：

- `GET_REVIEW` 按引用回源 hydration；
- 来源记录不存在 → 引用失效，顺手清理；
- 回顾分组、排序只用引用上的 `groupId` / `addedAt`。

## 3. 随机抽样：不要 shuffle 整个池

`background/data/domain-handlers.js` 的 `pickRandom()`：

```text
1. 取当前域/组的全部主键（getAllKeys 或 groupId 索引）
2. 排除：
   - 当前屏幕批次 excludeIds（最多最近 2000 个）
   - reviewSeen 窗口里的已看过主键
3. 如果 eligible 为空且池子非空：
   - 清空该主键空间的 reviewSeen
   - 重置标志 reset=true
   - 仍优先避开当前批次
4. 对 eligibleKeys 做“部分 Fisher-Yates”：
   - 只洗前 count 个
   - 不复制整池、不全排序
5. 只对选中的 key 做 getBatch，取完整记录
```

部分 Fisher-Yates 的关键：

```js
for (let i = 0; i < n; i++) {
  const j = i + Math.floor(Math.random() * (keys.length - i));
  swap(keys[i], keys[j]);
}
return keys.slice(0, n);
```

它保证前 `n` 个是均匀随机样本，时间复杂度 O(n)，不是 O(池子大小 × log 池子大小)。

## 4. “看过不再抽”的窗口

`background/data/review-seen.js`：

- 存在 `chrome.storage.local` 的 `reviewSeen` 键；
- 两个主键空间：
  - `works`：works / favorites / collections 共用 `awemeId`；
  - `authors`：followings / candidates 共用 `uid`；
- 窗口按追加序 FIFO 裁剪，默认上限 `8000`；
- 重复项会被移到队尾，保持“最近看过”的新鲜度；
- 跨批次、跨浏览器重启保留；
- 没有手动清除入口；整池看完时自动清空重开。

为什么作品三域共用一个空间？同一个 `awemeId` 可能同时出现在 works 和 favorites；如果按域分开记，用户会在不同域反复看到同一条作品。

## 5. 生成批次：replace / append

`review-handlers.js` 的 `saveBatch()`：

- `mode="replace"`：清空旧引用，整批替换；
- `mode="append"`：保留旧引用，只追加；
- 批次只能属于单一来源域，混合作品/作者会让 `kind` 与卡片视图错配；
- 上限 `REVIEW_MAX_COUNT = 500`；
- `groupId` 缺省/“all”落到默认「未分组」；
- `reviewId = ${batchId}:${sourceId}`；
- `addedAt = now - i`，保持批次内顺序；
- 成功落库后，把本次 id 写入 `reviewSeen`。

UI 侧 `random-review.js`：

- 来源域和数量存在 `chrome.storage.local.randomReviewConfig`；
- 数量钳制到 1–500，默认 20；
- `replace` 是“随机回顾”，`append` 是“随机增加”；
- `#busy` 防重入，`#startToken` 防旧请求回包覆盖新批次；
- 保存后 `appShell.reloadCurrentDomain()` 重新加载回顾域。

## 6. 读取：hydration 与失效清理

`GET_REVIEW` 的流程：

```text
读 review 引用（按分组或全部）
  → 按 addedAt 降序
  → 按 sourceDomain 分组
  → 对每组 getBatch(来源域, sourceIds)
  → 找到记录：拼上 reviewId/sourceDomain/sourceId/groupId/reviewAddedAt
  → 找不到记录：收集 staleReviewIds
  → 删除失效引用
  → 按 reviewAddedAt 降序返回
```

注意：

- 回顾域条目的 `savedAt` 被 `addedAt` 覆盖，用于回顾列表排序；
- 来源记录被删除，只删回顾引用，不碰来源域；
- 空分组仍从全批次取 `sourceDomain/kind`，保证空态卡片类型正确。

## 7. 删除与移动：只改引用

- `DELETE_REVIEW`：按 `sourceDomain + sourceIds` 删引用；
- `MOVE_REVIEW`：只改引用的 `groupId`；
- 来源域记录完全不动。

这和“从书单划掉一本书”一样，不会把书烧掉。

## 8. 为什么不用 ORDER BY RANDOM()

IndexedDB 没有 SQL 的 `ORDER BY RANDOM()`。可选做法：

- 全表读进内存再 shuffle：内存/CPU 都重；
- 给每条记录加随机字段并排序：要维护索引，写入变重；
- 取主键 → 部分洗牌 → 只读选中记录：只物化 `count` 条，最适合“每次几十到几百条”的回顾场景。

项目选第三种。

## 9. 自测：读完应该能回答

1. 回顾域为什么只存引用，不复制记录？
2. `reviewSeen` 为什么按 `works` / `authors` 两个空间，而不是按六个域？
3. 部分 Fisher-Yates 为什么只洗前 `count` 个？
4. 当前批次和 `reviewSeen` 的排除集分别解决什么？
5. 整池看完后为什么要 `reset`？
6. `DELETE_REVIEW` 为什么不能删来源域记录？

## 10. 代码索引

| 位置 | 作用 |
|---|---|
| `background/data/domain-handlers.js` `pickRandom` | 主键抽样、排除集、部分 Fisher-Yates |
| `background/data/review-seen.js` | 已看过窗口、FIFO、持久化 |
| `background/data/review-handlers.js` | 批次保存、hydration、失效清理、删除/移动 |
| `options/components/random-review.js` | 来源/数量、replace/append、防重入 |
| `shared/limits.js` | `REVIEW_DEFAULT_COUNT` / `REVIEW_MAX_COUNT` / `REVIEW_SEEN_MAX_DEFAULT` |
| `docs/02-storage.md` | 回顾引用字段与表结构 |
