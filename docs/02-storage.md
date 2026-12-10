# 02 · 存储与数据模型

## 1. 数据库

IndexedDB 数据库 `douyin-saver`，版本 `13`。所有数据表由 `background/data/storage.js` 的 `STORES` 定义。

### 1.1 表与索引

| 表 | 主键 | 索引 |
|---|---|---|
| `works` | `awemeId` | `groupId`、`savedAt_id`、`groupId_savedAt_id`、`groupId_uid_sort`、`uid_sort` |
| `favorites` | `awemeId` | 同 works |
| `collections` | `awemeId` | 同 works |
| `followings` | `uid` | `groupId` |
| `candidates` | `uid` | `groupId` |
| `review` | `reviewId` | `groupId` |
| `works_groups` / `favorites_groups` / `collections_groups` / `followings_groups` / `candidates_groups` / `review_groups` | `id` | — |
| `works_author_counts` / `favorites_author_counts` / `collections_author_counts` | `[groupId, key]` | — |

复合索引的 keyPath：

- `savedAt_id` → `[savedAt, awemeId]`
- `groupId_savedAt_id` → `[groupId, savedAt, awemeId]`
- `groupId_uid_sort` → `[groupId, uid, createTime, savedAt, awemeId]`
- `uid_sort` → `[uid, createTime, savedAt, awemeId]`

尾部拼主键是为了让索引键全序唯一：同一毫秒批量导入不会丢平级记录，keyset 翻页也有稳定的开区间边界。

## 2. 六域

`shared/domains.js` 是六域的单一事实源。三个键位语义不同，禁止混用：

- `idField`：存储表主键（GET/落库用）。
- `idKey`：管理页内存条目的键（视图/勾选用）。
- `itemKey`：`GET_*` 响应里的数组键。

| 域 | 存储表 | 主键 | 内存键 | 响应键 | 类型 | 可导入导出 | 可校准 | 可同步 |
|---|---|---|---|---|---|---|---|---|
| works | `works` | `awemeId` | `awemeId` | `works` | 作品 | 是 | 是 | 否 |
| favorites | `favorites` | `awemeId` | `awemeId` | `favorites` | 作品 | 是 | 否 | 是 |
| collections | `collections` | `awemeId` | `awemeId` | `collections` | 作品 | 是 | 否 | 是 |
| followings | `followings` | `uid` | `uid` | `followings` | 作者 | 是 | 是 | 是 |
| candidates | `candidates` | `uid` | `uid` | `candidates` | 作者 | 是 | 是 | 否 |
| review | `review` | `reviewId` | `sourceId` | `reviewItems` | 批次引用 | 否 | 否 | 否 |

- **作品型域** = works / favorites / collections，共用作品记录结构与 `mergeWork`。
- **作者域** = followings / candidates。followings 是账号原生关注镜像；candidates 是扩展自建池。
- **回顾域**是真实域，但只存批次引用；展示时回来源域 hydration。

默认分组（每域相同）：`all`（全部，固定）、`uncategorized`（未分组，固定）。自定义分组按 `order` 排序；`getAll()` 返回的主键序不是显示序，显示序必须经 `normalizeGroups`。

## 3. 记录结构

### 3.1 作品记录（works / favorites / collections）

```js
{
  awemeId: "7345...",          // 字符串主键
  type: "video" | "note",
  nickname: "作者昵称",
  uid: "作者uid",              // 字符串
  authorHomeUrl: "https://www.douyin.com/user/...",
  authorAvatar: "https://...",  // 作者头像，可能为空
  cover: "https://...",
  video: "https://...",        // 最高清可用播放地址
  videoExpireAt: 0,            // 毫秒；长效链为 0
  images: ["..."],             // 图集静帧，与 imageVideos 逐位对位
  imageVideos: ["..."],        // 图集实况小视频；无静帧的项两者同时丢弃
  music: "uri",                // 背景音乐 uri，可为空
  createTime: 1700000000,      // 平台发布时间（Unix 秒）
  groupId: "uncategorized",
  savedAt: 1700000000000,      // 首次入库时间（毫秒），库内排序锚点
  updatedAt: 1700000000000,    // 内容最后真实变化
  groupUpdatedAt: 1700000000000 // 分组最后用户整理
}
```

`formatWork` 负责从接口原始数据生成上述字段。播放地址优先级：

1. `bit_rate[].playApi` 的长效 API 链接；
2. 最高清档 `play_addr.uri` 合成的 `aweme/v1/play/?video_id=...`；
3. CDN `url_list` 直链（带 `videoExpireAt`）。

合并时会做**长效链优先**：任意一侧是 `aweme/v1/play/?` 形态，就不允许被另一侧的短效 CDN 直链覆盖。

### 3.2 作者档案（followings / candidates）

```js
{
  uid: "123...",
  nickname: "昵称",
  avatarLarger: "https://...",
  awemeCount: 128,        // 作品数；只由校准或 >0 的导入快照写入
  lastUpdateAt: 0,        // 最近作品发布时间（毫秒）；只由校准写入
  profileUrl: "https://www.douyin.com/user/...",
  groupId: "uncategorized",
  savedAt: 1700000000000,
  updatedAt: 1700000000000,
  groupUpdatedAt: 1700000000000
}
```

关注列表接口返回的 `awemeCount` 是滞后快照，`formatFollowing` 固定写 0；真实值由 profile 校准写入。

### 3.3 回顾引用

```js
{
  reviewId: `${batchId}:${sourceId}`,
  sourceDomain: "works" | "favorites" | "collections" | "followings" | "candidates",
  sourceId: "作品 awemeId 或作者 uid",
  kind: "works" | "authors",
  groupId: "回顾分组",
  addedAt: 1700000000000
}
```

`GET_REVIEW` 按引用回源域取完整记录；来源记录被删除后引用失效并被清理。回顾域不复制完整记录，不参与导入导出。

## 4. 时间戳语义

三个时间戳各司其职，不能混用：

| 字段 | 含义 | 何时推进 |
|---|---|---|
| `savedAt` | 首次入库时间 / 列表排序锚点 | 普通写入保持；点赞/收藏全量扫描按平台列表序重排（任务级 `baseTime − 全局下标`），关注扫描仅新记录取戳；导入恒本地优先 |
| `updatedAt` | 记录内容最后真实变化 | 内容字段真变化时；全等重复写入不推进 |
| `groupUpdatedAt` | 用户最后一次整理分组 | 仅 MOVE、删除分组回迁且实际换组时 |

`isContentSame` 比较时排除 `updatedAt`、`groupUpdatedAt`、`groupId`、`savedAt` 四个非内容字段。因此把作品从 A 组移到 B 组只推进 `groupUpdatedAt`，不改 `updatedAt`。

## 5. 写路径与合并

### 5.1 唯一写入口

所有数据写入必须经过 `storage.putBatch` / `patchBatch` / `deleteBatch` / `clear`。这四个方法在同一事务内：

- 维护 `*_groups.count`（分组计数）；
- 维护 `*_author_counts`（作品型三域的作者作品数）；
- 写入完成后，若本次写入改变了索引键（`uid` / `groupId` / `savedAt` / 作者 key 等），在同一事务后推进该 store 的写入代际 `rev`（仅作品型三域）；只改内容、不改排序键的补丁不推进。

绕开这些方法直接写 object store，会让分组计数和作者计数永久漂移，并让作者数排序视图拿到错误快照。

### 5.2 `mergeWork`

`mergeWork(w, old, { collect, at, now })` 是纯函数，规则如下：

**内容归属**

- `collect = true`（扫描/同步/手动保存/作者入库）：内容恒以新值优先。
- `collect = false`（导入）：按 `updatedAt` 取较新一侧；`fileAt`（文件 `exportedAt`）用于给缺戳的旧记录兜底。
- 本地有戳、文件无戳：保留本地；本地无戳、文件有戳：文件胜；双方无戳：来值优先（兼容旧备份）。
- `savedAt` 导入时恒本地优先；扫描的 `stamps` 是唯一例外（按平台列表序重排）。

**分组归属**

- 只有导入且文件的 `groupUpdatedAt` 严格更新时，才接管文件的分组。
- 采集/同步永远本地优先；缺戳也本地优先。

**播放链接**

- 长效链优先，双向保护：旧记录的长效链不被新短效链降级，文件的长效链也不因“本地内容更新”被丢弃。

**类型归一化**

- `uid`、`groupId`、`awemeId` 统一为字符串，`createTime`、`savedAt` 为数字。
- 这是 `groupId_uid_sort` 索引的硬前提；类型混杂会把同一作者拆成两个簇。

### 5.3 `mergeAndSave` 与 `patchWorks`

- `mergeAndSave`：单事务 `get → merge → put`，可新增。返回 `added / updated / changed / total / written / addedIds`。
  - `changed` 只统计新增与内容真变化，`written` 是实际写入的合并结果，供点广播使用。
  - `stamps` 是扫描分块确认写专用：为每条记录覆盖 `savedAt`，即使内容无变化也写，以便主页关注序重排。
  - `needTotal:false` 时不再 `count()`。
- `patchWorks`：字段级更新，`old` 缺失即跳过（删除永远赢），内容无变化也跳过。用于 `SYNC_WORKS` 这类 update-only 路径。

### 5.4 作者合并

- `mergeAndSaveAuthors`：单事务 `get → merge → put`。
  - `awemeCount` / `lastUpdateAt` 为 0 时保留旧值；校准或导入的 >0 快照才写入。
  - `lostUids` 只在完整合并（`lost:true`）时计算；分块确认写（`lost:false`）不产生丢失结论。
  - 新记录的 `savedAt` 由调用方 `stamps` 预分配，保证跨块顺序稳定。
- `patchAuthors`：校准专用字段补丁，不碰 `groupId` / `savedAt` / `uid`，网络等待期间的用户移动不会被迟到回包覆盖。

### 5.5 丢失检测

- 关注域完整扫描结束后，用写前主键集差集得到 `lostUids`；只有完整扫描才产出“已取关”结论。
- 点赞/收藏扫描的丢失结论同样只在完整扫描终态产出；取消/暂停不出结论。

## 6. 分组与计数

- `*_groups` 每条记录带 `count`。计数只由 `storage` 的写事务按净增量维护，`putGroups` 保留已有 count（新组 0）。
- `RESET_DOMAIN` 清空数据表时在同一事务把该域分组 count 归零，并清空作者计数表。
- `GET_DOMAIN_GROUPS` 只读分组小表，count 是写事务维护的原子快照；不要用 `GET_*` 分页总数去反推分组计数。
- 作者域的 `all` 计数 = 域内记录数；作者域不做作者数排序。

## 7. 作者数排序视图

作品型三域的“按作者作品数排序”由 `background/data/author-views.js` 提供。

### 7.1 三种模式

| 模式 | 条件 | 行为 |
|---|---|---|
| `stats` | 作者计数表完整、总数与记录数一致 | 计数表排序作者，按 `groupId_uid_sort` / `uid_sort` 区间惰性读作品 id |
| `legacy` | 存在空 `uid` 或索引键类型混杂 | 回退完整索引扫描 + 内存视图，行为与旧版一致 |
| `incomplete` | 计数漂移且重建后仍不一致 | 抛 `AUTHOR_VIEW_INCOMPLETE`，options 降级为 saved 分页 |

### 7.2 游标与失效

- 视图缓存键是 `domain|groupId`，token 随机生成，绑定构建时的 `rev`。
- 任何改变索引键（作者、分组、`savedAt`、`createTime`）的写入都会推进 `rev`；只改内容不改索引键的补丁不推进——视图按 id 回源取最新记录，排序未变，无需失效。续页读到旧 `rev` 返回 `VIEW_EXPIRED`，options 必须整轮重载，禁止静默错序。
- 游标 `{ token, dir, ai, off }`：`ai` 是作者簇下标，`off` 是簇内偏移。
- `AUTHOR_VIEW_INCOMPLETE` 必须上抛，不能被 `.catch(() => {})` 吞掉。

### 7.3 排序口径

- 作者簇：作品数降序（`direction:"asc"` 时升序），同数按作者 key 升序。
- 簇内：`createTime` 降序，再 `savedAt` 降序，最后 `awemeId` 文本降序（显式 tie-break，不依赖稳定排序）。
- 方向只反转作者簇顺序，**不反转簇内发布时间**。

## 8. `chrome.storage.local` 键

| 键 | 内容 |
|---|---|
| `runtimeConfig` | 运行时配置（设置页写入，background/options 读取） |
| `independentMode` | 是否独立模式 |
| `secUid` | 独立模式使用的当前用户 sec_uid |
| `savedCookie` / `savedCookieTime` | 抖音 Cookie 原文与更新时间 |
| `savedMsToken` / `savedMsTokenTime` / `savedMsTokenSource` | msToken 与来源（auto/manual） |
| `savedWebId` / `savedWebIdTime` | webid 与更新时间 |
| `browserFeatures` / `browserFeaturesTime` | 浏览器指纹与更新时间 |
| `favoriteGuard` / `favoriteGuardTime` | 点赞 tg 材料与更新时间 |
| `reviewSeen` | 回顾去重窗口（两个主键空间） |
| `keepalive` | SW 保活占位，值无意义 |

`localStorage` 键（仅管理页）：

| 键 | 内容 |
|---|---|
| `douyin_appearance` | 卡片尺寸、间隙、滚动预载等外观/性能偏好 |
| `douyin_ui_theme` | 明暗主题 |
| `douyin_sidebar_width` | 侧栏宽度 |

## 9. 不变量

1. 六域事实只在 `shared/domains.js` 定义；`storage.js` 的表结构必须与之一致。
2. 任何数据写入必须经 `storage.putBatch/patchBatch/deleteBatch/clear`，否则 `count` 与作者计数漂移。
3. `savedAt` 普通写入不变；点赞/收藏全量扫描按平台列表序重排是唯一例外。`updatedAt` 只随内容真变化推进；`groupUpdatedAt` 只随实际换组推进。
4. 作品型三域的 `uid/groupId/awemeId` 必须是字符串，`createTime/savedAt` 必须是数字。
5. 分块确认写不得产生丢失结论；丢失检测只属于完整扫描终态。
6. 作者计数表是派生数据，只能由 storage 层同事务维护或整体重建，禁止局部手改。
