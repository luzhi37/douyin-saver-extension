# 06 · 数据底座：IndexedDB、索引、合并与缓存

> 前置：[00-primer.md](./00-primer.md) 的 IndexedDB 一节、[05-group-switch.md](./05-group-switch.md) 的分页一节。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 为什么不能“全读进内存再处理”

假设“未分组”有 3 万条作品，每条记录还可能带十几条图片/视频 URL。一次 `getAll()` 会同时发生：

- 3 万个对象被反序列化到内存；
- 3 万条记录穿过扩展消息边界；
- 管理页再排序、过滤、建 DOM；
- 旧数组等待 GC。

这和单片机里“把整片 Flash 读进 RAM 再查表”一样，数据量一大就会顶到内存和 CPU 上限。项目的策略是：

```text
数据留在 IndexedDB → 用索引定位 → 只取当前需要的一小页
```

## 2. 六域：项目到底存了什么

`shared/domains.js` 是六域的单一事实源。

| 域 | 表 | 主键 | 存什么 |
|---|---|---|---|
| works | `works` | `awemeId` | 用户保存的作品主库 |
| favorites | `favorites` | `awemeId` | 账号点赞镜像 |
| collections | `collections` | `awemeId` | 账号收藏镜像 |
| followings | `followings` | `uid` | 账号原生关注镜像 |
| candidates | `candidates` | `uid` | 扩展自建作者候选池 |
| review | `review` | `reviewId` | **只存回顾批次引用**，不复制记录 |

三个“作品型域”共用作品记录结构和 `mergeWork`；两个“作者域”共用作者档案结构；回顾域是特殊的引用域，后面 [10-review.md](./10-review.md) 单独讲。

## 3. 表结构：主键、索引、复合键

数据库 `douyin-saver`，版本 `13`。作品型三域的关键索引：

| 索引 | keyPath | 用途 |
|---|---|---|
| `groupId` | `groupId` | 按组过滤、分组计数 |
| `savedAt_id` | `[savedAt, awemeId]` | “全部”按保存时间分页 |
| `groupId_savedAt_id` | `[groupId, savedAt, awemeId]` | 组内按保存时间分页 |
| `groupId_uid_sort` | `[groupId, uid, createTime, savedAt, awemeId]` | 组内按作者簇读作品 |
| `uid_sort` | `[uid, createTime, savedAt, awemeId]` | “全部”按作者簇读作品 |

为什么复合键末尾要拼主键？

- 同一毫秒可能导入很多条记录，`savedAt` 相同；
- 如果索引键只有 `[savedAt]`，同键记录的顺序不稳定，翻页可能重复或漏；
- 拼上 `awemeId` 后，索引键**全序唯一**，游标边界稳定。

类比：档案柜先按“组”分抽屉，再按“保存时间”排，再按“作品 ID”排。找某一页时，直接拉开抽屉从某一张卡继续，不需要从第一张数起。

## 4. 写入只能走 `storage.*`

所有业务写入必须经过：

```js
storage.putBatch(storeName, records)
storage.patchBatch(storeName, patches)
storage.deleteBatch(storeName, ids)
storage.clear(storeName)
```

不是“风格问题”，而是这些方法在**同一个事务**里顺带维护：

- `*_groups.count`：每个分组有多少条；
- `*_author_counts`：作品型三域里每个作者有多少作品；
- 写入代际 `rev`（仅作品型三域）：索引键变化时推进，供作者数视图判断是否过期。

如果绕开 `storage.*` 直接写 object store：

- 分组 tab 的数字会永久漂移；
- “按作者作品数排序”会拿到错误快照；
- 作者视图可能继续用旧 token，翻页错序。

这和“绕过文件系统直接改 Flash 块，却不更新 FAT 表”是同一类错误。

## 5. 三个时间戳，各管一件事

| 字段 | 含义 | 什么时候推进 |
|---|---|---|
| `savedAt` | 首次入库时间 / 列表排序锚点 | 普通写入不变；点赞/收藏全量扫描按平台列表序重排；导入恒本地优先 |
| `updatedAt` | 内容最后真实变化 | 标题、封面、播放地址等内容真变化时 |
| `groupUpdatedAt` | 用户最后一次整理分组 | 只有实际换组时 |

把作品从 A 组移到 B 组：

- 只推进 `groupUpdatedAt`；
- `updatedAt` 不变，因为内容没变；
- `savedAt` 不变，因为不是新保存。

如果三个时间戳混用，会出现“移动分组后作品被误判为内容更新”“导入把旧内容盖掉新内容”这类问题。

## 6. 合并：两条记录撞在一起听谁的

### 6.1 内容

`mergeWork` 是纯函数，输入新值、旧值、来源：

- **采集/扫描/手动保存**（`collect: true`）：内容以新值为准；
- **导入**（`collect: false`）：按 `updatedAt` 取较新；文件缺戳用 `exportedAt` 兜底；
- 双方都没戳：来值优先，兼容旧备份。

### 6.2 分组

- 采集/同步永远本地优先；
- 只有导入且文件的 `groupUpdatedAt` **严格更新**时，才接管文件分组。

原因：用户在本机手动整理过分组的记录，不能被一份旧备份拽回去。

### 6.3 播放地址

- `aweme/v1/play/?video_id=...` 是长效链；
- CDN 直链会过期，带 `videoExpireAt`；
- 任意一侧是长效链，就不允许被另一侧的短效链覆盖。

这是“内容字段”里的一个特殊规则：不是简单取新，而是**长效优先**。

## 7. Keyset 分页：为什么不用 `offset`

### 7.1 两种分页

```text
offset 分页：跳过前 1000 条，再取 1000 条
keyset 分页：从上页最后一条的索引键之后，继续取 1000 条
```

`offset` 在数据频繁增删时会漂移：你翻页期间前面插入 5 条，第二页可能重复 5 条。Keyset 用“上一页最后一条的键”作为开区间边界，不依赖前面有多少条。

### 7.2 项目的走法

`background/data/domain-handlers.js` 的 `#readPaged()`：

```text
page=0：
  组内 → groupId_savedAt_id 的 [groupId, -∞] 到 [groupId, +∞]
  全部 → savedAt_id 的末尾向前
  limit = GRID_FIRST_PAGE_SIZE（默认 600）
  额外 countByIndex(groupId) 得总数

续页：
  cursor = 上页最后一条索引键
  limit = GRID_PAGE_SIZE（默认 1000）
  以上页末键为开区间边界继续读
```

首页只物化 600 条，但总数可以告诉 UI “滚动条应该有多长”。后续页到了再逐页回填。

## 8. 计数：为什么另建计数表

如果每次显示分组 tab 都去 `count()` 全表，万级数据会反复扫索引。项目在写事务里维护：

- `*_groups.count`：分组计数；
- `*_author_counts`：作者作品数。

读取 `GET_DOMAIN_GROUPS` 只读分组小表，拿到的是**写事务维护的原子快照**。

注意：分页响应里的 `total` 和分组计数可能短暂差一，因为写入和页面读取有时序差。分组切换后以 page 0 的 `total` 为权威校正。

## 9. 作者数排序视图：一个“预计算索引”

“按作者作品数排序”不是简单 `ORDER BY count`，因为作品要按作者聚簇，再在簇内按发布时间排。

`background/data/author-views.js` 有三种模式：

| 模式 | 条件 | 行为 |
|---|---|---|
| `stats` | 作者计数表完整 | 先排作者，再按 `groupId_uid_sort` 惰性读每个作者的作品 |
| `legacy` | 有空 `uid` 或类型混杂 | 回退完整索引扫描 + 内存视图 |
| `incomplete` | 计数漂移且重建后仍不一致 | 抛 `AUTHOR_VIEW_INCOMPLETE`，管理页降级 saved 分页 |

视图缓存用随机 `token`，并绑定构建时的 `rev`：

- 写入改变索引键 → `rev` 推进 → 旧 token 失效；
- 续页读到旧 `rev` → `VIEW_EXPIRED` → 管理页整轮重载；
- 只改内容不改索引键的补丁不推进 `rev`，因为排序没变，按 id 回源即可拿新内容。

这像给排序结果发了一张“代金券”：数据版本变了，旧券作废，不能继续拿旧顺序翻页。

## 10. 管理页缓存：`dataVersion` 是唯一失效判据

`options/core.js` 的 `store` 是管理页唯一数据总线：

- `store.set` 替换域数组，自增 `state.dataVersion`；
- `store.notify` 用 rAF 合帧派发事件；
- 分页追加走 `appendWorkRecord` / `prependWorkRecord` / `appendAuthorViewRecord`；
- 静默删除/改组的 `*Silent` 方法也自增 `dataVersion`，但不 notify，由调用方做局部 DOM 收口。

`worksViewModel` 的 `base → sorted → view` 三段缓存都以 `dataVersion` 失效。返回的是**共享缓存数组**，调用方只读；要改序必须自己拷贝。

这类似“全局版本号 + 只读缓存”：任何绕过 store 的原地写入，都必须手动自增 `dataVersion`，否则 UI 会继续显示旧视图。

## 11. 自测：读完应该能回答

1. 为什么复合索引末尾要拼 `awemeId`？
2. `savedAt`、`updatedAt`、`groupUpdatedAt` 各自什么时候变？
3. 导入时为什么 `savedAt` 恒本地优先？
4. 为什么不能直接用 `getAll()` 做分组分页？
5. 作者数排序的 `VIEW_EXPIRED` 为什么必须整轮重载，不能静默跳过？
6. 绕开 `storage.*` 直接写表，会坏哪三样东西？

## 12. 代码索引

| 位置 | 作用 |
|---|---|
| `shared/domains.js` | 六域、主键、索引、默认分组的事实源 |
| `background/data/storage.js` | 表结构、写事务、计数、`rev` |
| `background/data/domain-store.js` | `mergeWork`、`mergeAndSave`、作品/作者合并 |
| `background/data/domain-handlers.js` | 分页、随机抽样、存在性查询 |
| `background/data/author-views.js` | 作者数排序视图、token、`rev` |
| `options/core.js` | `store`、视图缓存、分页追加 |
