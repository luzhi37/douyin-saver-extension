# 07 · 管理页

## 1. 布局

```
┌──────────────────────────────────────────────────────────────┬───────────────┐
│ 顶栏：域切换按钮组 │ 当前域名 │      搜索 │ 类型/排序 │ 批量 │ 工具 │ 任务 设置 │ 侧边作品栏 │
├──────────────────────────────────────────────────────────────┤ （独立坞列，   │
│ 分组条：管理分组 + 分组 tab + 滑块                              │  跨两行通高，  │
│                                                              │  可收起/拖宽） │
│ 主网格（#mainGrid，唯一滚动容器）                              │               │
│                                                              │               │
│ 详情层（绝对覆盖网格区）                                        │               │
├──────────────────────────────────────────────────────────────┤               │
│ 批量操作条（批量模式下出现）                                    │               │
└──────────────────────────────────────────────────────────────┴───────────────┘
右下角：任务坞（非模态，跨域常驻）
```

- 左侧导航轨已下线，不再占 body 网格列；body 为「主列 + 右侧作品栏坞」两列、两行。
- 域切换按钮组（`.domain-switch`，横向纯图标 5 钮（按钮 32×28、轨道宽 172px）+ 横向激活滑块）固定在顶栏最左，右侧紧邻当前域名文本（`#domainCrumb`）；切域滑块用 `translateX` + `width` 定位。
- 「任务」「设置」按钮固定在顶栏最右（`.topbar-actions`）；任务按钮角标显示未收尾任务数，无任务时置灰。
- 顶栏恒单行不换行（域切换恒左、任务/设置恒右、所有控件同一行垂直居中）：`.topbar-controls`（搜索 + 类型/排序/批量/工具）与 `.topbar-actions`（任务/设置）整体靠右对齐；`.topbar-controls` 内部同样 `nowrap`，空间不足时只由搜索场 `.sb-field`（`flex: 1 1 140px; min-width: 0` + `overflow: hidden`）收缩吸收宽度，尾部图标簇（`.topbar-tail` 与 `.sb-domain-filters` 均 `4px` 间距、`nowrap`、`flex: 0 0 auto`）与任务/设置不收缩、不折行、不被推出右缘。禁止恢复控件簇内折行（两行高度会让单行居中的左右两端按钮悬在上下行之间，且最小窗宽下搜索与尾部簇本就难以共存一行）。视口宽 <640px 时隐藏当前域名文本。详情打开时顶栏仍整体隐藏（此时域切换滑块保留旧几何、不写 0 几何）。
- 分组条只在网格视窗顶部，**不随网格滚动**。
- 侧栏是跨域常驻的独立坞列：切域不收起、不清作者上下文；侧栏内是“作者作品序列”，与主网格是两套独立浏览上下文。
- 详情层与网格同层，打开时绝对覆盖网格区；侧栏展开时由 flex 自然瓜分宽度，不做补偿定位。

## 2. 域切换

`appShell.switchDomain(domain)` 的顺序是硬约束：

1. `clearActiveGrid()`：`authorViewOrder = null`、`worksViewModel.resetCaches()`、`search.resetRenderedView()`、所有网格 `abortRender()`、同步清空共享容器（`innerHTML = ""`）。活动 DOM 被窗口容量压到几百张，清空代价与总条目数无关；不要换壳或空闲分批销毁（容器不再被替换，五个网格实例持有的容器引用始终有效）。
2. 分组快照清空、搜索态重置、选区清空、退出批量。
3. 计数占位：有同源分组缓存显示 `0`，无缓存显示 `…`。
4. `detail.closeDetail()`；`mainGrid.scrollTop = 0`（尾部占位让 wipe 不再自然归零，必须显式归零）。
5. `body.dataset.domain`、顶栏域切换高亮、滑块。
6. `store.set("domain")`、`currentGroupId = "all"`、当前域名文本、`worksViewModel.syncPagingState()`。
7. 首屏加载 `loadDomainDataSafe()`；成功且让出空闲后，静默清空上一个作品型域的内存数组。

**不要恢复旧行为**：切域收起侧栏、清空 `currentAuthorSecUid`、重置侧栏宽度。侧栏是常驻工作区。

## 3. 数据加载

`services.loadDomainData(paging)` 按域分流：

| 域 | 取数 |
|---|---|
| 作品型三域 | `GET_WORKS/FAVORITES/COLLECTIONS`，首页 `page:0`，续页按 `nextCursor` 拉，`sort` 由 `pagingMode` 决定 |
| 关注 / 候选 | `GET_FOLLOWINGS` / `GET_CANDIDATES` 按 `groupId` 单发装载（不分页） |

分页：

- 首页返回 `total` → `state.gridTotal`；`total` 同时决定预铺槽位与尾部占位。
- 续页按 `work-record-appended` 事件逐页回填；`isPageAligned` 判断页序是否与视图序一致。
- 作品型三域最终仍拉满当前筛选集合全量（本地搜索/全选/K-N 依赖）；页面隐藏期间续页按 `HIDDEN_PAGE_INTERVAL_MS`（2s）限速推进并在 sleep 后检查 `stale()` 代际，回可见立即恢复全速，不使用 `while (hidden)` 挂起 await。
- 失配（加载中切排序/筛选、作者视图未完成）→ 静默累积，完成态整渲。
- `VIEW_EXPIRED` → 由 `appShell.loadDomainDataSafe` 捕获：保留当前网格 DOM、选区与 `authorViewOrder`，按 300ms / 800ms 退避重试最多 2 次（退避醒来若 `_gridLoadSeq`、域或分组已变则放弃本次重试）；耗尽后清场降级 `saved` 分页（`fetchSavedPaging()`，`retriesLeft: 0`）并弹一次「已切换按保存时间显示」提示，同时回传底层错误态。
- `AUTHOR_VIEW_INCOMPLETE` → 降级 saved 分页（清场重拉一次，`retriesLeft: 0`）；若目标本身已是 `saved` 分页仍报错则不再重试，直接进常规错误态。

`state.pagingMode` 必须在加载前同步，否则会沿用上个域的 authorCount 口径。

## 4. store 与视图模型

### 4.1 store

`store` 是管理页唯一的数据总线：

- `store.set(key, val)`：整体替换；域数据替换自增 `state.dataVersion`，作品型域替换清空 `authorViewOrder`。
- `store.notify(event, ...args)`：rAF 合帧派发。无参/幂等事件名在白名单内**按事件名帧内合并**（同帧多次只保留最后参数、跑一次）；携带增量载荷的事件（如 `work-record-appended`）逐次送达，不得并入白名单。
- 分页追加有专属方法：`appendWorkRecord`（降序/升序）、`appendAuthorViewRecord`（作者数视图，页内排序后与域数组双指针归并）、`prependWorkRecord`（升序前插）。
- 静默操作：`removeWorkRecordSilent`、`updateWorkGroupSilent`、`removeAuthorRecordsSilent`、`clearDomainSilent`。这些方法自增 `dataVersion`，但**不 notify**，由调用方负责局部 DOM 收口。

### 4.2 视图缓存

`worksViewModel.getWorksView()` 是作品型三域的唯一视图函数：

```
base（关键词 + 类型）
  → sorted（saved / authorCount）
  → view（reverse）
```

- 三段缓存各自以签名失效；`state.dataVersion` 是数据侧唯一失效判据，`baseSource` 引用相等只作冗余校验。
- 返回的是**共享缓存数组**，调用方一律只读；要改序必须自己拷贝。
- `authorCount` 可信视图（`state.authorViewOrder` 与当前域/组/方向一致）直接使用后台权威顺序：只做关键词/类型过滤，跳过本地 rank、排序与 reverse。
- `authorCount` 非可信：用本地 `buildAuthorRank`，按作者作品数排序。
- 关键词：昵称子串始终匹配；纯数字关键词额外匹配作者 UID（作品域精确、作者域子串）。`awemeId` 不参与匹配。
- 页级过滤 `filterPageForView` 只做关键词/类型，保持页内顺序，供逐页回填。

### 4.3 store 事件

| 事件 | 触发 | 消费 |
|---|---|---|
| `domain` / `currentGroupId` | 域/组切换 | 重载、重建 tab、同步搜索栏 |
| `work-record-appended` | 分页追加 | 按视图下标回填；失配则累积 |
| `author-view-merged` | 作者数加载收尾 | 完成态整渲 |
| `grid-total` | 首页总数 | 计数、预铺、尾部占位 |
| `grid-load-idle` | 整轮加载结束 | 任务坞 FINISHING 行落定、详情重锚定 |
| `grid-order-changed` | 网格整表替换 | 详情重算 K/N |
| `groups` | 分组变化 | 重建分组条 |
| `batch-mode` | 批量开关 | 批量条、勾选框 |
| `author-uid-sets-changed` | `loadAuthorUidSets` 成功、作者域重置/导入/工具候选入库（白名单合帧） | 侧栏作者头按最新主键集重算成员 chip 与候选按钮态 |

## 5. VirtualGrid

### 5.1 槽位模型

- `#slots`：容器内**全部**卡节点（真数据卡 + 占位卡），按文档序。
- `#totalSlots`：已知总量（首页 total / 已加载长度），用于滚动总高与尾部占位，不等于要挂载的卡数。
- `#viewItems`：视图快照，换窗的取数源。
- 预铺数 = `min(totalSlots, windowCapacity)`；`windowCapacity = min(GRID_MOUNT_MAX, (2 × 余量行 + 视口行) × 列数)`，作者域首批卡落 DOM 后实测行高再收口。
- 未预铺的余量不挂卡，用**尾部占位** `padding-bottom` 把滚动条总长在首帧收敛为终值；滚近时由换窗（`#remountWindow`）铺真卡，占位等量收缩，净高恒定。

### 5.2 活动窗口

- 当已加载条目 > 当前窗口容量时进入窗口化：
  - `#headTrim` = 窗口起点对应的视图下标；换窗后恒为行对齐（窗口上方的头插/删除会让它暂时偏离行边界，下一次换窗归位）；
  - 窗口外头部用 `padding-top` 代表，尾部用 `padding-bottom`；
  - `#syncWindow()` 按序判定：
    - 已加载条数 ≤ 窗口容量（非窗口化）：必须 `#headTrim === 0` 且从顶铺满，否则上滚整屏空白；
    - 窗口未覆盖视口 → 立即换窗；
    - 快滚期到此为止（不补齐、不按舒适带换窗）；
    - 窗口规模与容量失配（撑过容量 / 没铺满）→ 按视口位置换到满窗；
    - 舒适带留半幅滞回，避免小幅滚动反复重建；
    - 已到列表末尾时下方没有可预铺内容，继续下滚不再换窗。
- `#remountWindow(startRow)` 换窗是**增量**的（`#slideWindow`）：新旧窗口重叠区的卡原地不动，只摘掉离开窗口的头尾（`#detachSlot`：停媒体 → 注销填充观察 → 脱 DOM），给进入窗口的头尾铺骨架。换窗前逐槽校验重叠区与快照按位对应，对不上则不动 DOM、退回 `#rebuildWindow`（按 `itemKey` 原节点搬运的整窗重建）自愈。
- 两条路都**禁止整窗重克隆**——那会让视口内所有卡瞬间回灰骨架。
- 换窗后按 `shift = 新头部占位 − 旧头部占位 − 行差 × 行高` 平移 `scrollTop`，视口内同一批卡原位。

### 5.3 不变量

1. **已加载条数 ≤ 窗口容量时必须 `#headTrim === 0` 且从顶铺满**：删除等路径把已加载数缩到容量以下时，必须换窗回顶，否则上滚整屏空白。
2. 窗口不得越过**已加载条目**（`min(totalSlots, viewItems.length)`），不能用首页 total；否则会冲进没有数据的尾部，整屏骨架且滚动空间不断前移。
3. 尾部占位与头部占位之和必须等于“总行数 × 行高 − 已挂窗口高度”，任何改宽/改数后都要重算。
4. **槽位 i ↔ 快照 `#headTrim + i`**：`insertItems` / `removeItems` / `fillSlots` / 换窗都按它对位；增量换窗以此校验，失配即整窗重建。
5. **填充观察器非空 ⟺ 实例活跃**：改宽落笔、停稳收口、快滚判定都据此门控；`render()` 对非空视图总是先建好它，`abortRender()` 断开。
6. `#reserveRowH` 在清空尾部占位时**不能清零**（只随整表重置或布局键变化作废）：窗口容量与换窗依赖行高；清零会让容量回退硬上限、活动 DOM 停在全量。
7. 滚动热路径禁止逐卡 `getBoundingClientRect`；可见性判定只能查 IntersectionObserver 集合。
8. 网格容器级点击委托与 scroll 监听绑在 `#mainGrid`（滚动容器），不绑 `#mainContainer`：五个网格实例共用一个滚动容器，容器内容随时会被清空重铺。
9. `container` 的尺寸观察用 `#mainGrid` 作为 RO 目标，不能观察 `#mainContainer`（本类会写它的高度，触发 RO 自持循环）。

### 5.4 渲染

- `render()` 先停媒体、按 key 收集可复用节点（**同键且同对象**才复用），再同步清空容器（`innerHTML = ""`）并重置实例状态。不换壳、不空闲分批销毁：活动 DOM 只有窗口规模，同步清空已足够快。
- 两段式铺设：首段同步挂载（`CHUNK_SIZE` 张），余量在游离 fragment 内按时间预算分帧拼装，最后**一次**挂载。容器全程只经历 2 次插入，避免逐帧追加导致的 O(N²) 布局。
- 骨架/占位卡交给填充观察圈；复用命中的已填充卡内容仍在，不观察。
- 首段卡有入场动画；回填/换窗新铺的卡直接呈现。
- 空列表只显示空态，不建观察器（实例保持非活跃）。

### 5.5 快滚与停稳

- 快滚判定按 `scroll` 事件帧间位移，且只在事件时刻判定；rAF 侧的读取者一律不推进基准。
- 快滚期冻结填充与窗口换位，只在“视口完全出窗”时换窗。
- 停稳收口只有一条通道 `#scheduleSettleCheck()`：每个 scroll 事件登记一帧轮询，某一帧内没有新的 scroll 事件即停稳 → 转出快滚态、`#refillBand()`（丢积压 + 视口带区直填：视口内骨架优先入队，其余保持带区文档序；drain 仍 FIFO、预算 `FRAME_BUDGET_MS`）、`#syncWindow()`、起跑填充 drain。滚轮平滑滚动（达不到快滚阈值）走同一条路。
- 主网格没有降级圈：活动 DOM 已由窗口规模封顶，卡片滚远后随窗口一起摘除。`UNLOAD_ROOT_MARGIN` 只作用于侧边作品栏。
- 程序化 `scrollTop` 写入必须调用 `noteProgrammaticScroll()`，否则会被误判为用户快滚。

## 6. 作品网格

- 卡片：封面/视频预览、勾选框、底栏信息。
- 普通点击卡片 → 打开详情（`detail.openDetail`）。
- 普通点击底栏（作者名/日期/空白）→ 打开该作者的侧栏（`sidebar.openSidebar`）；底栏昵称是纯文本，不是外链。
- Ctrl/Cmd + 点击卡片（勾选框/媒体控件除外）→ 新标签打开作品页；`note` → `/note/`，其余 → `/video/`。
- 勾选框点击 → `batch.toggleBatchSelect`；批量模式下点媒体区也切换勾选；底栏仍开侧栏。
- 播放/静音/进度控件各自 stopPropagation，不进入详情、不切换勾选。
- 全页静音偏好 `state.mediaMuted`：任意卡片切换，三域预览与详情同步。

## 7. 作者网格

- Ctrl/Cmd + 点击任意区域（含头像）→ 新标签打开作者主页；这是作者域**唯一**的主页入口。
- 普通点击 → 打开侧栏作者作品列表。
- 批量模式：头像+昵称行（`.following-main`）参与勾选，其余区域仍打开侧栏。
- 关注/候选两域共用卡片类名，实例用 `state.domain !== this.#domain` 守卫，防同作者双触发。
- 卡片「更新日期」只到日期级（`formatUpdateTime`：零填充 `YYYY-MM-DD`，与作品卡 `formatPublishDate` 同形），不显示时分秒、不出现「今天 / M月D日」这类相对写法；侧栏作者头共用同一口径。
- 校准异常标记：记录 `calibrateStatus` 为 `private` / `not_found` / `invisible` / `error` 时，卡片在作品数与更新日期之间显示警告色短标签（私密不可见 / 账号不存在 / 作品不可见 / 校准失败）；`title` 给出原因、`calibrateDetail` 与最近校准日期。前三种账号级不可见通过 `authorDisplayStats` 显示 `0 作品` 与 `—` 日期（落库清零，排序也按 0 处理），按作品数/更新日期升序可直接找到；`error` 保留旧值。正常与未校准不显示标签。
- 作者域排序（`#sbFollowSort`）：保存时间 / 作品数量 / 更新日期。

## 8. 侧栏

侧栏是作者作品序列，不是作品域成员列表：

- 由作者卡/作品底栏/详情底栏昵称/详情右缘头像打开；按 `secUid` 加载作者作品分页。
- 虚拟列表 + 头部裁剪：`#loadedWorks` 保留全部已加载记录引用，`headDropped` 记录从 DOM 头部摘除的条数；上滚到阈值按整页重建，并按“重建保护线”避免同页反复摘/补。
- 卡宽独立于主网格（`--sb-card-size`），有自己的列数/档位/间距；改主网格卡宽不影响侧栏。
- 作者头单行（无头像）：左段昵称/成员域 chip + 作品数/最近更新日期 + 入库分组分布（只列有记录的分组，只读文本、不可点；不显示「入库 N」总量标签），右端入库/添加/收起动作；侧栏宽 <480px 时分组分布整体隐藏，优先保留昵称/统计/动作。作品数由 `RESOLVE_AUTHOR_STATS` 精准取、侧栏列表终点对账上调，并连同首屏 `max(create_time)` 经 `PATCH_AUTHOR_STATS` 回写关注/候选两域（只补已存在的记录、只增不减）——作者域的「作品数/最近更新」与侧栏看到的一致；分组分布由 `GET_AUTHOR_WORK_GROUPS` 只读索引 count（`groupId_uid_sort` 逐组），跨域统计用 `GET_AUTHOR_BY_UID` 补。
- 作者头校准状态：`RESOLVE_AUTHOR_STATS` 失败归类或记录里落的 `calibrateStatus` 为异常时，在作品数前显示警告色标签（私密不可见 / 账号不存在 / 作品不可见 / 校准失败），`title` 含原因、细节与最近校准时间；账号级不可见且侧栏尚未加载到作品时，头部作品数按 `0 作品` 展示且不显示最近更新日期；侧栏已实际加载到作品时隐藏 `private` / `not_found` / `invisible` 这类账号级过时结论。作者域打开侧栏触发的单条校准无论成败都会回传状态并即时刷新作者头与卡片。
- 分组分布是**纯文本**（组名 + 条数）：不可点、无跳转、不落任何过滤条件；条目只用于读出该作者已入库作品落在哪些组。
- 作者头动作：「入库」导入该作者全部作品到作品域，「添加」加入/移出候选域（成员时切为移除图标），「收起」折叠面板；关注成员资格只由 chip 展示，没有动作入口。
- 作者头成员 chip 是两个独立只读 chip：「关注」（`--ui-green-text` / `--ui-green-soft`）与「候选」（`--ui-purple-text` / `--ui-purple-soft`），命中才显示、均非成员时隐藏，不拼接成单个文本、不用绿字混标候选；关注成员资格只由 chip 展示，没有动作入口。
- 作者头成员资格（chip / 候选按钮态）以面板内缓存 `#authorMembership` 为准：每次 `openSidebar`（含同作者重开）都按「打开入口域（`state.domain`）+ 当前主键集」重新播种并推进成员代际 `#membershipRevision`；打开后的 `render` 与切域不再按新 `state.domain` 现算。成员资格只由三类收口校正：① `GET_AUTHOR_BY_UID` 回包（后台 `getByUid` 单事务同查字符串/数字主键，未命中或缺 `uid` 时按 `openSidebar` 透传的 `secUid` 兜底匹配主页 URL；回包 `uid` 统一为字符串，头部缺 `uid` 时回填真实主键并补拉入库分布；前端据此双向同步 `state.followedUids` / `state.candidateUids`、刷新作品卡作者 chip，代际已变则丢弃成员写入）；② `author-uid-sets-changed`（主键集键同样统一字符串，按最新主键集重算并推进代际，拦截更早的在途档案回包）；③ 本入口加入候选、主网格批量删除（`author-records-removed`）与本入口移除（只摘对应域、保留另一域已知值）。`STORE_CHANGED` 触及 `followings` / `candidates`（点载荷或 bulk）时，无论当前处于哪一域都按 2s 节流重取主键集（`loadAuthorUidSets`），作品卡 chip 在作品域原地 patch，侧栏 chip 经 `author-uid-sets-changed` 同步。
- 点作品卡 → `detail.openDetailExternal(work, list)`：**外部导航源**。点选作品卡点亮品牌蓝整圈描边（`.sidebar-work-item.active`，与主网格 `.sidebar-active` 同色 `--ui-accent` 且压过 hover 灰边），**与主网格源卡蓝框互斥**（点亮侧栏时清主网格 `.sidebar-active`；`openSidebar` 重置列表时清侧栏选中，全页至多一处蓝框）。详情内 ↑/↓、滚轮与 K/N 切换随当前作品同步移动，关闭详情保留作浏览位置标记，换作者/重置列表清空、头部裁剪重建按 `#activeWorkId` 恢复。关闭详情不恢复主网格滚动。
- 侧栏卡片 ♥/★/存入 与详情右缘三钮经 `workReactionSync` 双向同步（动作成功后广播，不重发请求）。

## 9. 详情

### 9.1 导航源

- `#navList()` 优先 `#externalList`（侧栏会话），否则 `gridRegistry.activeWorkRecordGrid().renderedItems()`，快照缺失才回退 `getWorksView()`。
- 详情导航顺序 = 网格**实际渲染顺序**（用户所见），不是视图函数现算顺序。
- `#currentId` 钉住当前作品；网格重渲换序后按 id 重锚定。
- 网格入口 `openDetail` 必须先清 `#externalList`（失败回滚），否则旧侧栏快照继续充当导航源，K/N 脱节。
- `closeDetail` 先判定来源，再清 `#externalList`：
  - 网格会话：`restoreGridScroll(最后展示 id)`；
  - 侧栏会话：不触碰主网格。

### 9.2 K/N

- 作品序号 K/N 只依赖导航列表，与媒体/图集进度解耦。
- 详情打开期间数据写入改写导航列表（整域重载、头插、分页），只调用 `syncNavCounter()` 重算 K/N，不重渲媒体、不重置图集当前图。
- 跳转输入框提交：非数字/越界钳制到 `[1,N]`；相邻序号保留方向感过渡，远跳淡入。

### 9.3 反应与移除

- 右缘三钮：点赞 / 收藏 / 存入作品域；成功后 `workReactionSync.publish`。
- 详情内取消当前域成员资格：
  - 网格会话：`#advanceAfterRemoval` 顺延；空列表关层。
  - 侧栏会话：保持播放（侧栏是平台作品序列，不等于本地域成员资格）。

### 9.4 媒体

- 图片一律 `div` + `background-image`，探针成功才提交；禁止 `<img src>`。
- 视频用 `<video>`；失败重试接入 `mediaHealth`：
  - 404/403/内容删除（`MEDIA_ERR_SRC_NOT_SUPPORTED`）是终态，不重试、不计全局熔断；
  - 同一 src 只计一次失败；熔断生效期间不继续计数；
  - 重试耗尽或熔断中 → 降级。
- 图集 `images[]` 与 `imageVideos[]` 逐位对位；实况小视频只在静帧提交点起播。
- 页面隐藏即停播。

## 10. 批量

- 入口：顶栏批量按钮、`B` 键。
- 普通点击勾选框：选中/取消，并写入 Shift 锚点。
- Shift 点击：从**上一次普通点击**的锚点到目标取区间；Shift 不改写锚点。
- 区间是**替换**语义：先撤销上一次区间新增的选中，再落新区间；只增不减会让区间无法收缩。
- 区间取序：锚点/目标都在挂载窗口时按 DOM 槽位序；否则按 `renderedItems()` 快照；目标不在视图时不改动。
- 锚点不在视图：退化为仅选目标，并把锚点移到目标。
- 用户重定义结果集（排序/关键词/类型/逆序/清除/切组/整域重载）→ `batch.resetSelection()`，选区与锚点一起作废，批量模式保留。
- 勾选 UI 必须走 `batch.updateCheckboxDOM(el, selected)`，否则勾选图标透明。
- 快捷键（批量模式、非输入框、无弹窗/详情）：`Ctrl/Cmd+A` 全选、`Delete` 删除、`M` 移动、`D` 下载。

## 11. 搜索与键盘

- 搜索显式提交：Enter（IME 组合中让位）或点 🔍；输入不即时响应。
- `✕` 清关键词，保留排序/类型。
- 排序下拉把“键 + 方向”合并为单值 token（`saved-desc` / `authorCount-asc`）。
- 顶栏类型/排序是**图标触发器**（漏斗 / ↑↓），不是文案下拉：值不占位，靠 `aria-label`（`作品类型：视频`，`SelectMenu` 的 `announceValue`）与选中勾表达；改了筛选/排序不点亮触发器。
- 域切换重置搜索态；筛选不写 URL hash。
- Esc 层级：弹窗 → 详情 → 当前元素失焦。
- `?` 打开快捷键速查。
- 顶栏窄窗恒单行（域切换恒左、任务/设置恒右），由搜索场弹性收缩吸收宽度变化；类型/排序/批量/工具保持 32px 图标与 4px 组距固定成簇，不折行也不拆散。

## 12. 任务坞

- 非模态，右下角，跨域常驻；顶栏“任务”按钮显示非终态数量。
- 坞头恒为通用“任务”（Title 15/20、600），与顶栏/弹窗头同档（48px 高、8px 内距、32px 图标钮；侧栏作者头同为 48px 单行）；任务名、状态词与进度都在条目行内（1 个与多个任务同一套结构）；单任务只隐藏任务点阵。
- 只消费 `TASK_PROGRESS` / `TASK_DONE` / `TASK_QUEUE_CHANGED` / `GET_TASK_STATE`；不写 store、不触发网格重渲。
- 每个 kind 有独立文案模板；终态行保留到用户关闭。
- 校准分流三桶（通过 / 失效 / 未完成）适用作品型三域与作者域（关注 / 候选）校准；终态「确认移入」一次移动两桶（通过 →「校准通过」、失效 →「稍后删除」），确认前同域同源组不可再起一批。
- 暂停行显示最后一次进度快照，不读终态字段。
- `FINISHING` 行等本域整域重载落笔后才出现“稍后删除/关闭”。
- 本地任务（导出、批量下载）也入坞，但不占 background 队列、不受 `BUSY` 限制。

## 13. 媒体与封面探针

- `createProbeQueue` 三处共用：作品封面、作者头像、侧栏封面。rAF 分帧、`new Image()` 离屏探针、成功才提交。
- **可见优先**：每帧扫全队列，先派视口内目标；预取带只在本帧没有可见目标时按 `prefetchCap` 放行。禁止只扫队首 N 项。
- 可见性判定必须用 `utils.createOnScreenSet` 的 IO 集合（O(1) 查表），禁止逐项 `getBoundingClientRect`。
- 观察目标在节点摘除/替换前必须 `unobserve`（整表清场走 disconnect + 重建）：IntersectionObserver 强引用已观察目标，只 observe 不注销会让已卸载卡片的 DOM 长期滞留并随翻页/切域线性增长。
- 队列无可见目标且预取名额已满时会停链休眠；`createOnScreenSet` 目标进入视口时必须回调调用方 `probeQueue.wake()` 唤醒，禁止只靠 `enqueue` / 探针落定唤醒（否则滚动带进视口的已入队任务要等在途预取结束才派发）。
- 队列超 `maxQueue` 从队首丢弃积压预取项；代际（`dataset.gen`）作废旧任务。
- 封面 URL 记在 `dataset.coverUrl`，同 URL 不重复入队；不引入封面本地缓存。
- 全局媒体熔断 `mediaHealth`：网格/侧栏/详情共享失败窗口与冷却期。

## 14. 弹窗、设置与主题

- 弹窗栈由 `dialog` 管理；`state.activeDialog` 在挂载时写入；`state.preventDialogClose` 在长操作期间锁关闭（`try/finally` 释放）。
- 设置面板关闭前 `settings.saveBeforeClose()` 保存运行参数；校验失败保持打开。
- 设置导航为单一列表：外观、网络与下载、独立模式、数据管理、任务调度、性能、诊断。
- 性能页只保留首屏条数、活动卡片上限、侧栏触底距离三项；侧栏默认展开列数仍在「外观 → 侧边栏卡片」。加载调度、渲染/填充预算、探针与熔断、侧栏裁剪/重建等为固定内部常量，不再暴露到设置页。
- 主题在 `theme-boot.js` 首帧应用，避免闪白；主题偏好存 `localStorage.douyin_ui_theme`。
- 外观偏好（卡片尺寸/间隙/预载）存 `localStorage.douyin_appearance`，`appearance.apply()` 写 CSS 变量；改动后 `appShell.applyAppearance()` 统一让侧栏与网格重落布局。

## 15. UI 不变量

1. `state.dataVersion` 是视图缓存唯一失效判据；任何绕过 store 封装的原地写入必须手动自增。
2. `getWorksView` / `getAuthorRecordsView` 返回共享数组，调用方只读。
3. 活动 DOM 必须 ≤ `GRID_MOUNT_MAX`；`total ≤ GRID_MOUNT_MAX` 时必须 `#headTrim === 0`。
4. 详情导航用 `renderedItems()`，不是视图函数。
5. 网格会话关闭详情才恢复滚动；侧栏会话不恢复。
6. 图片槽位用 `div + background-image`；禁止 `<img src>`。
7. 勾选必须走 `batch.updateCheckboxDOM`；Shift 区间必须替换而非并集。
8. 临时 `display:none` 的容器内禁止测量并写几何（详情打开时顶栏与分组条 `offsetWidth = 0`，域切换滑块与分组滑块必须保留旧几何）。
9. 网格容器级委托绑 `#mainGrid`；自带 display 的组件类必须成对声明 `.X.hidden`。
10. 侧栏是跨域常驻工作区：切域不收起、不清作者上下文、不重置宽度。
