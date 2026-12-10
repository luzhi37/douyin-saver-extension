# 01 · 保存一条作品：从播放器按钮到 IndexedDB

> 目的：用一条最短但完整的业务链，串起四层架构、消息协议、合并写入、广播和局部 UI 更新。
>
> 最后对照：2026-12-10 工作区源码。代码改动后，以源码为准。

## 1. 要解决的问题

用户在抖音播放页点一下「保存」按钮，期望：

- 当前作品的作者、封面、视频地址、图集、音乐、发布时间被记录；
- 重复保存不产生第二条记录，也不把已有记录顶到列表最前；
- 作品已经在某个分组里时，保存不能把它拽回「未分组」；
- 已有长效播放地址时，不能被新的短效 CDN 直链覆盖；
- 按钮角标立即变成「已存」，管理页如果开着，网格也要跟着更新；
- 管理页没开时，数据也要落库，下次打开能看到。

这条链同时涉及四个执行上下文：

```text
抖音页面主世界 inject.js
        ↓ CustomEvent
隔离世界 content.js
        ↓ chrome.runtime.sendMessage
Service Worker background/
        ↓ chrome.runtime.sendMessage
管理页 options/
```

## 2. 朴素方案为什么不够

几个能想到但都不行的做法：

- **inject.js 直接写 IndexedDB**：主世界没有 `chrome.*`，也不应该让页面脚本碰扩展存储。
- **content.js 直接写库**：content script 运行在页面上下文，不能把扩展的 IndexedDB 当成自己的存储；更关键的是，它会绕过 background 的合并、计数和广播，把业务规则拆成两份。
- **每次保存都重新请求作品详情**：多一次网络请求，慢，而且可能触发限流；很多作品在页面抓包缓存里已经有完整数据。
- **先 `get` 再 `put`**：两次事务之间，用户可能在管理页移动分组或删除记录；第二次 `put` 会用旧快照覆盖新状态。
- **每次保存都整域重载管理页**：网格会闪回骨架、封面重新探测，连续保存时体验很差。
- **复用页面捕获的签名去发请求**：保存本身不需要新请求；真正需要请求的是「缺视频直链」的补详情场景，走的是页面桥。

所以这条链的核心不是「发一个请求」，而是：**在正确的上下文里拿到数据，用一次事务合并，再把变化以最小代价同步给 UI**。

## 3. 当前调用链

### 3.1 主世界：按钮和作品数据

`content/inject.js` 的 `ButtonInjector` 负责在播放器右侧 `xg-right-grid` 注入「保存」按钮。

关键点：

- `#injectButtons()` 用 `:scope > .class` 做幂等判断，避免 SPA 反复注入多个按钮。
- `#onSaveButtonClick(btn, event)` 先 `preventDefault` / `stopPropagation`，避免触发抖音自己的收藏/点赞。
- 普通点击走 `DY_BUTTON_CLICK` 事件；Ctrl/Cmd + 点击走「作者入候选」分支，不保存作品。
- 作品数据来自 React fiber：`#getAwemeInfoFromButton(btn)` → `WorkExtractor.extractWorkFromRaw(..., { fromFiber: true })`。
- 如果 fiber 缺字段，`normalizeWork()` 会做兜底，例如用 `aweme_id` 高 32 位推导 `createTime`。

此时得到的是一条「前端作品记录」，还没有 `savedAt` / `groupId` / `updatedAt`：

```js
{
  awemeId, type, nickname, uid, authorHomeUrl, authorAvatar,
  cover, video, videoExpireAt, images, imageVideos, music, createTime
}
```

### 3.2 隔离世界：补链、发消息

`content/content.js` 的 `WorkSaver.saveWork(fullWork)` 接手：

1. 先查 `captureCache`。页面抓包时 `inject.js` 会把规范化后的作品通过 `DY_CAPTURE_WORKS` 发给 content，`CaptureCache` 按 `awemeId` 存 LRU。
2. 如果 `fullWork.video` 为空、且类型是视频，调用 `#fetchDetailByAwemeId()`：
   - 通过 `DY_FETCH_DETAIL_REQUEST` / `DY_FETCH_DETAIL_RESULT` 请 inject 再取一次详情；
   - 最多等 `WORK_SAVE_DETAIL_TIMEOUT = 5000ms`；
   - 超时返回空字符串，不阻塞保存。
3. 组装 `{ ...fullWork, video }`，发送：

```js
chrome.runtime.sendMessage({ type: "SAVE_WORKS", works: [work] }, callback)
```

这里没有 `taskId`。**单条保存不是长任务**，不登记 `TaskRegistry`，也不进任务坞；它只是一次短消息 + 一次 IndexedDB 事务。

### 3.3 Service Worker：路由到域处理器

`background/main.js` 的路由表：

```js
SAVE_WORKS: (m, r) => worksHandlers.save(m.works, r)
```

`worksHandlers` 是 `DomainHandlers` 的 works 实例。`DomainHandlers.save()`：

- 作品型三域（works / favorites / collections）→ `domainStore.mergeAndSave(domain, items, { needTotal: true })`；
- 作者域 → `#saveAuthorRecords()`，本次不展开。

单条保存最终落到 `DomainStore.mergeAndSave()`。

### 3.4 合并：`mergeWork` 决定「谁覆盖谁」

`mergeAndSave()` 先过滤掉没有主键的记录，然后在一个 `storage.patchBatch()` 事务里逐条：

```text
get(old) → mergeWork(new, old) → 内容无变化则返回 null → 否则 put(merged)
```

`mergeWork(w, old, { collect: true })` 在普通保存（`collect = true`）下的规则：

- **内容**：新值优先。页面刚拿到的作者、封面、视频、图集等覆盖旧值。
- **`savedAt`**：`old.savedAt` 优先；新记录才取当前时间。它是列表排序锚点，不是「最后更新时间」。
- **`groupId`**：`old.groupId` 优先。普通保存的 `incomingGroupAt` 被强制为 0，所以不会接管分组。
- **`updatedAt`**：只有内容真的变化才推进；完全重复的保存保持旧值。
- **`groupUpdatedAt`**：普通保存不携带整理时间，保留旧值；新记录不写这个字段。
- **播放地址**：双向长效优先。任意一侧是 `aweme/v1/play/?` 形态，就不允许被另一侧的短效 CDN 直链覆盖。

新记录大致长这样：

```js
{
  ...normalizedWork,
  groupId: "uncategorized",   // 没传分组时落默认组
  savedAt: 1700000000000,     // 当前时间
  updatedAt: 1700000000000,
  // 没有 groupUpdatedAt：新记录还没有被用户整理过
}
```

已有记录重复保存时：

```js
{
  ...旧记录的内容被新值覆盖,
  groupId: "旧分组",
  savedAt: 旧值,
  updatedAt: 旧值,             // 内容没变
  groupUpdatedAt: 旧值
}
```

### 3.5 写入：为什么必须走 `storage.patchBatch`

`storage.patchBatch()` 在**同一个 IndexedDB 事务**里做三件事：

1. `get` 旧记录、调用 `mergeFn`、`put` 合并结果；
2. 维护 `*_groups.count` 分组计数；
3. 维护 `*_author_counts` 作者作品数（作品型三域）。

它还会判断「索引键是否变化」：

- `uid` / `groupId` / `savedAt` / `createTime` / 作者 key 变了 → `keysChanged = true`；
- 只有 `video`、`cover` 这类内容字段变化 → 不改变索引键，不推进作者视图的 `rev`。

这就是为什么不能让业务代码直接 `put`：计数和代际会永久漂移。

### 3.6 广播：只发真实变化

回到 `DomainHandlers.save()`：

```js
if (result.changed > 0) this.#broadcastStoreChanged(result.written, result.addedIds);
```

- `changed` 只统计「新增 + 内容真变化」；
- 重复保存内容全等 → `changed = 0`，不广播；
- `written.length <= BROADCAST.UPSERTS_MAX`（默认 8）→ 点载荷，带 `upserts` 和 `addedIds`；
- 超过阈值 → 裸 `{ type: "STORE_CHANGED", domain }`，管理页整域重载。

注意响应字段：重复保存时 `updated` 可能仍是 1（因为命中了旧记录），但 `changed = 0`、`written` 为空。**判断「有没有真实变化」要看 `changed`，不要看 `updated`。**

### 3.7 回到页面：toast、角标、缓存

`WorkSaver` 的回调在 `response.ok` 后：

1. `captureCache.delete(awemeId)`：这条作品已经落库，缓存可以释放；
2. `recordStatus.markSaved(awemeId)`：把 content 侧状态缓存直接改成 `work.exists = true`，并派发 `DY_WORK_SAVED`；
3. inject 的 `ButtonInjector.#onWorkSaved()` 收到事件后，给当前 `awemeId` 的按钮加 `is-work-saved`，角标立即变绿；
4. toast：
   - `response.added > 0` → 「已保存作品」；
   - 否则 → 「作品已在作品域」，并显示落库分组名。

这里没有第二次 `GET_RECORD_STATUS`。保存成功已经知道结果，直接回写本地状态，省一次消息往返。

### 3.8 管理页：点载荷如何落到网格

`options/data/store-sync.js` 的 `onStoreChanged()` 收到点载荷后：

- 只有 `message.domain === state.domain` 才接收；切到别的域时直接丢弃，等切回该域时首屏重载；
- 同一 `awemeId` 后到覆盖先到，合并进 `#upserts`；
- 隐藏页只标脏，回前台 `flushIfPending()`；可见页 300ms 去抖。

`#applyStoreUpserts()` 再按当前视图状态分流：

| 情况 | 行为 |
|---|---|
| 记录已在 `state[domain]` | 原地替换 + `updateCardsDOM`，不整刷 |
| 新增且落在当前分组/全部 | `#tryHeadInsert`：按 `savedAt` 二分落点，直接插卡 |
| 新增但在当前视图外 | 只 `store.refreshGroups()` 更新分组数字 |
| 筛选 / 批量 / 详情打开 | 整域重载兜底，避免部分应用导致口径不一致 |
| 作者数排序视图 | 整域重载，重新走后台作者视图 |
| 网格正在分页加载 | 排队到 `grid-load-idle` 后再应用，避免和 `fillSlots` 落点交错 |
| 快滚冻结期 | 头插回退为整刷 |

所以连续保存时，管理页通常只做「单卡替换」或「头插一张卡」，不会每次把整屏推回骨架。

## 4. 数据在每一步的变化

| 阶段 | 数据形态 | 关键点 |
|---|---|---|
| 按钮点击 | fiber 原始 `awemeInfo` | 可能缺视频直链、封面等字段 |
| inject 规范化 | `Work`（无存储元字段） | `type`、`awemeId`、`uid` 已转字符串 |
| content 补链 | `Work + video` | 缺链才请求详情，5s 超时 |
| background 合并 | `Work + groupId/savedAt/updatedAt` | 新记录默认 `uncategorized` |
| IndexedDB | 完整记录 | `savedAt` 是排序锚点 |
| STORE_CHANGED | `upserts + addedIds` 或裸 domain | 只在 `changed > 0` 时发 |
| options state | 合并后的记录 | 点载荷只接收当前域 |

## 5. 失败路径与边界

| 场景 | 当前行为 | 需要注意 |
|---|---|---|
| fiber 取不到 `awemeInfo` | 普通点击静默返回；Ctrl/Cmd 仍尝试作者入库 | 没有统一 toast |
| 视频直链缺失 | 请求详情，最多等 5s；超时返回空串后仍保存 | 新记录可能暂时没有可播放地址 |
| 后台返回 `ok:false` | toast「保存失败」，不标记已存 | 需要看 Service Worker 控制台的具体错误 |
| 重复保存 | `changed=0`，不写库、不广播；仍 toast「已在作品域」 | 用 `changed` 判断真实变化 |
| 扩展刚重载、上下文失效 | `sendMessage` 可能同步抛错，被 `#onButtonClick` 的 `.catch` 吞掉，仅控制台警告 | 用户可能看不到失败提示 |
| 管理页没开 | 广播无接收方，`sendMessageSafe` 静默忽略 | 下次打开管理页由首屏加载补上 |
| 管理页在别的域 | 点载荷被丢弃 | 切回 works 域时首屏重载 |
| 用户在管理页移动分组 | 单事务串行；保存先到则移动覆盖，移动先到则保存保留新分组 | `groupUpdatedAt` 只在真实换组时推进 |
| 用户在管理页删除后，保存才到 | `mergeAndSave` 是 upsert，旧记录不存在会重新插入 | 这是「显式保存」的语义；`patchWorks` 才是 update-only，删除永远赢 |
| 管理页正在分页 | 点载荷排队到本轮加载结束 | 避免头插和分页落点交错 |
| 连续快速点击保存 | 每次都会发一条消息，后台按 `awemeId` 合并成 no-op | content 侧没有 in-flight 去重，toast 可能重复 |

## 6. 这条链里的优化措施

| 措施 | 解决的问题 | 代价 / 边界 |
|---|---|---|
| `CaptureCache` 复用页面抓包 | 大多数保存不需要再请求详情 | 缓存有 LRU 上限，过期/淘汰后仍可能补请求 |
| 缺视频才补详情 | 减少一次网络请求和等待 | 补详情最多 5s；超时后保存不完整 |
| 单事务 `patchBatch` | 避免 get→put 之间被移动/删除覆盖，顺带维护计数 | 事务内逐条 `get`，大批量导入要分块 |
| `isSameRecord` 跳过 no-op | 重复保存不写库、不广播、不刷新 `updatedAt` | 记录缺新字段时会被判为有变化，触发一次自愈写入 |
| `savedAt` 保留 | 重复保存不会把老作品顶到列表最前 | 点赞/收藏全量扫描是例外，会按平台列表序重排 |
| 点载荷 + 300ms 去抖 | 单条保存不整域重载，连续保存合并处理 | 超过 8 条或命中筛选/批量/详情时仍整刷 |
| `headInsert` 按 `savedAt` 二分 | 新增记录直接插到正确位置，不重排整表 | 分页在途、快滚冻结时回退整刷 |
| `RecordStatus.markSaved` | 角标立即变绿，不再发一次状态查询 | 只更新 content 侧缓存；管理页数据仍以广播/加载为准 |
| 长效播放地址双向保护 | 避免高清短效链覆盖长效链 | 需要 `isLongLivedVideoUrl` 的形态判断保持准确 |

## 7. 怎么验证

### 7.1 手工链路

1. `chrome://extensions` 重新加载扩展。
2. 打开一个抖音视频页，悬停「保存」按钮，确认角标初始状态。
3. 点击保存，确认 toast 和绿色 ✓。
4. 打开管理页 → 作品域，确认记录出现，分组为「未分组」。
5. 再点一次保存，确认提示「作品已在作品域」，列表没有出现第二条。
6. 在管理页把该作品移到自定义分组，再回抖音点一次保存：
   - toast 应显示该分组名；
   - 管理页记录仍在原分组，没有被拽回「未分组」。
7. 关闭管理页，再从抖音保存另一条作品；重新打开管理页，确认首屏能看到。
8. 打开 DevTools → Application → IndexedDB → `douyin-saver` → `works`，检查：
   - 只有一条对应 `awemeId`；
   - 重复保存后 `savedAt` 没变；
   - 内容没变时 `updatedAt` 没变；
   - `groupId` 仍是用户移动后的组。

### 7.2 断点阅读

在以下位置打断点，点一次保存，按调用栈读：

1. `content/inject.js` `ButtonInjector.#onSaveButtonClick`
2. `content/content.js` `WorkSaver.saveWork`
3. `background/main.js` 路由表的 `SAVE_WORKS`
4. `background/data/domain-handlers.js` `DomainHandlers.save`
5. `background/data/domain-store.js` `DomainStore.mergeAndSave`
6. `background/data/storage.js` `Storage.patchBatch`
7. `options/data/store-sync.js` `StoreSync.onStoreChanged` / `#applyStoreUpserts`

Service Worker 的日志在 `chrome://extensions` → 本扩展 → 「Service Worker」检查视图；管理页日志在管理页自己的 DevTools。

这条链目前没有自动化 UI 测试，`tests/pure_compute` 覆盖的是纯算/凭据，不覆盖保存按钮到网格的链路。验证以手工 + 断点为准。

## 8. 留给自己的问题

- `WorkSaver` 没有 in-flight 去重：连续快速点击会发多条消息，后台虽然幂等，但 toast 会重复。是否值得在 content 侧按 `awemeId` 加一个短锁？
- 视频直链补详情超时后仍保存空 `video`，是「先存记录、后续同步补链」的取舍，还是应该阻止保存并提示？
- `mergeAndSave` 的 upsert 语义会在「用户刚删除、保存请求才到」时把记录重新插回。对显式保存这是合理的，但它和「删除永远赢」的 `patchWorks` 是两种语义，调用方必须清楚。
- 重复保存时响应里的 `updated` 仍是 1，而 `changed` 是 0。字段命名容易让新调用方误判，是否需要在文档或响应里更明确地区分「命中旧记录」和「真实写入」？
- `STORE_CHANGED` 在 `sendResponse` 之前广播：管理页可能先于 content 的 toast 更新。当前没有一致性问题，但如果未来广播处理变慢，是否需要调整顺序？

## 9. 关键代码索引

| 位置 | 作用 |
|---|---|
| `content/inject.js` `ButtonInjector.#injectButtons` / `#onSaveButtonClick` | 注入按钮、区分普通点击与 Ctrl/Cmd 点击 |
| `content/inject.js` `WorkExtractor.normalizeWork` | 把 fiber/API 原始数据规范化为作品记录 |
| `content/inject.js` `ButtonInjector.#onWorkSaved` | 收到保存成功事件后点亮角标 |
| `content/content.js` `CaptureCache` | 页面抓包作品 LRU，保存时复用视频直链 |
| `content/content.js` `WorkSaver.saveWork` / `#fetchDetailByAwemeId` | 补链、发送 `SAVE_WORKS`、toast、状态回写 |
| `content/content.js` `RecordStatus.markSaved` | 本地状态缓存即时置为已存 |
| `background/main.js` `SAVE_WORKS` 路由 | 把消息交给 works 域处理器 |
| `background/data/domain-handlers.js` `DomainHandlers.save` | 域分流、广播、返回 `groupName` |
| `background/data/domain-store.js` `mergeWork` / `mergeAndSave` | 合并规则与单事务落库 |
| `background/data/storage.js` `patchBatch` | 计数维护、索引键变化判断、`rev` 推进 |
| `options/data/store-sync.js` `onStoreChanged` / `#applyStoreUpserts` / `#tryHeadInsert` | 点载荷合并、局部更新、头插或整刷 |
