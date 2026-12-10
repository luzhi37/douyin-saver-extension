# 07 · 管理页

## 1. 布局

```
┌──────────────────────────────────────────────────────────────┐
│ 顶栏：域名标识 │ 搜索 │ 类型/排序 │ 批量 │ 工具菜单            │  ← 固定，可折行
├────┬─────────────────────────────────────────┬───────────────┤
│ 导 │ 分组条：管理分组 + 分组 tab + 滑块        │ 侧边作品栏     │
│ 航 │                                         │ （独立坞列，   │
│ 轨 │ 主网格（#mainGrid，唯一滚动容器）         │  可收起/拖宽） │
│48px│                                         │               │
│    │ 详情层（绝对覆盖网格区）                  │               │
├────┴─────────────────────────────────────────┴───────────────┤
│ 批量操作条（批量模式下出现）                                   │
└──────────────────────────────────────────────────────────────┘
右下角：任务坞（非模态，跨域常驻）
```

- 左侧导航轨固定 48px 纯图标，不提供展开/收起；只负责域切换、任务、设置。
- 分组条只在网格视窗顶部，**不随网格滚动**；回顾域整条隐藏，顶栏改为“来源域 + 抽取数量 + 随机替换 / 随机增加”。
- 侧栏是跨域常驻的独立坞列：切域不收起、不清作者上下文；侧栏内是“作者作品序列”，与主网格是两套独立浏览上下文。
- 详情层与网格同层，打开时绝对覆盖网格区；侧栏展开时由 flex 自然瓜分宽度，不做补偿定位。

## 2. 域切换

`appShell.switchDomain(domain)` 的顺序是硬约束：

1. `clearActiveGrid()`：`authorViewOrder = null`、`worksViewModel.resetCaches()`、`search.resetRenderedView()`、所有网格 `abortRender()`、**O(1) 换空壳**并空闲销毁旧子树。
2. 分组快照清空、搜索态重置、选区清空、退出批量。
3. 计数占位：有同源分组缓存显示 `0`，无缓存显示 `…`。
4. `detail.closeDetail()`；`mainGrid.scrollTop = 0`（尾部占位让 wipe 不再自然归零，必须显式归零）。
5. `body.dataset.domain`、导航高亮、滑块。
6. `store.set("domain")`、`currentGroupId = "all"`、面包屑、`worksViewModel.syncPagingState()`。
7. 首屏加载 `loadDomainDataSafe()`；成功且让出空闲后，静默清空上一个作品型域的内存数组。

**不要恢复旧行为**：切域收起侧栏、清空 `currentAuthorSecUid`、重置侧栏宽度。侧栏是常驻工作区。

## 3. 数据加载

`services.loadDomainData(paging)` 按域分流：

| 域 | 取数 |
|---|---|
| 作品型三域 | `GET_WORKS/FAVORITES/COLLECTIONS`，首页 `page:0`，续页按 `nextCursor` 拉，`sort` 由 `pagingMode` 决定 |
| 关注 / 候选 | `GET_FOLLOWINGS` / `GET_CANDIDATES` 单发全量 |
| 回顾 | `GET_REVIEW`，回源 hydration；作品批次与作者批次分别渲染 |

分页：

- 首页返回 `total` → `state.gridTotal`；`total` 同时决定预铺槽位与尾部占位。
- 续页按 `work-record-appended` 事件逐页回填；`isPageAligned` 判断页序是否与视图序一致。
- 失配（加载中切排序/筛选、作者视图未完成）→ 静默累积，完成态整渲。
- `VIEW_EXPIRED` → 清场后按同一模式整轮重试一次。
- `AUTHOR_VIEW_INCOMPLETE` → 降级 saved 分页 + 本地 rank，重试一次。

`state.pagingMode` 必须在加载前同步，否则会沿用上个域的 authorCount 口径。

## 4. store 与视图模型

### 4.1 store

`store` 是管理页唯一的数据总线：

- `store.set(key, val)`：整体替换；域数据替换自增 `state.dataVersion`，作品型域与回顾域替换清空 `authorViewOrder`。
- `store.notify(event, ...args)`：rAF 合帧派发。
- 分页追加有专属方法：`appendWorkRecord`（降序/升序）、`appendAuthorViewRecord`（作者数视图，可延迟归并）、`prependWorkRecord`（升序前插）。
- 静默操作：`removeWorkRecordSilent`、`updateWorkGroupSilent`、`removeAuthorRecordsSilent`、`removeReviewItemsSilent`、`clearDomainSilent`。这些方法自增 `dataVersion`，但**不 notify**，由调用方负责局部 DOM 收口。
- `flushAuthorPendingPages`：`AUTHOR_COUNT_DEFER_MERGE` 打开时，加载期只追加不排序，收尾用归并树恢复 `savedAt` 降序，并校验代际/域/组，防止旧 load 覆盖新视图。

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

## 5. VirtualGrid

### 5.1 槽位模型

- `#slots`：容器内**全部**卡节点（真数据卡 + 占位卡），按文档序。
- `#totalSlots`：预铺目标 = 首页 total。
- `#viewItems`：视图快照，键控扩容的取数源。
- 预铺数 = `min(totalSlots, premountCap, GRID_MOUNT_MAX)`；其中 `premountCap` 在筛选态更小。
- 未预铺的余量不挂卡，用**尾部占位** `padding-bottom` 把滚动条总长在首帧收敛为终值；滚近底部由 `#extendIfNeeded` 按需铺卡并同步收缩占位，净高恒定。

### 5.2 活动窗口

- 当已加载条目 > `GRID_MOUNT_MAX` 时进入窗口化：
  - `#headTrim` = 窗口起点对应的视图下标；
  - 窗口外头部用 `padding-top` 代表，尾部用 `padding-bottom`；
  - `#syncWindow()` 在视口离开舒适带时整窗重挂：
    - 窗口未覆盖视口 → 立即重挂，否则整屏空白；
    - 快滚期不重挂（除完全出窗）；
    - 舒适带留半幅滞回，避免小幅滚动反复重建；
    - 已到列表末尾时下方没有可预铺内容，继续下滚不再重挂。
- `#remountWindow(startRow)` 整窗重挂时，新旧窗口重叠区按 `itemKey` **原节点搬运**，只有新跨入的边行克隆骨架。禁止整窗重克隆——那会让视口内所有卡瞬间回灰骨架。

### 5.3 不变量

1. **`total ≤ GRID_MOUNT_MAX ⟺ #headTrim === 0`**：删除等路径把已加载数缩到上限以下时，必须重挂回顶，否则上滚整屏空白。
2. 窗口不得越过**已加载条目**（`min(totalSlots, viewItems.length)`），不能用首页 total；否则会冲进没有数据的尾部，整屏骨架且滚动空间不断前移。
3. 尾部占位与头部占位之和必须等于“总行数 × 行高 − 已挂窗口高度”，任何改宽/改数后都要重算。
4. `#reserveCols` / `#reserveRowH` 在清空占位时**不能清零**：窗口重挂与远跳追赶依赖它；清零会让活动 DOM 永久停在全量。
5. 滚动热路径禁止逐卡 `getBoundingClientRect`；可见性判定只能查 IntersectionObserver 集合。
6. 网格容器级点击委托绑在 `#mainGrid`，不绑 `#mainContainer`——换壳重建后无需重绑。
7. `container` 的尺寸观察用 `#mainGrid` 作为 RO 目标，不能观察 `#mainContainer`（本类会写它的高度，触发 RO 自持循环）。

### 5.4 渲染

- `render()` 先停媒体、按 key 收集可复用节点、O(1) 换壳（槽位数 > `RENDER_SHELL_SWAP_MIN` 时），再重置实例状态。
- 两段式铺设：首段同步挂载（`RENDER_CHUNK_SIZE` 张），余量在游离 fragment 内按时间预算分帧拼装，最后**一次**挂载。容器全程只经历 2 次插入，避免逐帧追加导致的 O(N²) 布局。
- 首段卡有入场动画；回填/扩容卡直接呈现。
- 小列表/非活动容器走同步 `innerHTML` 清空。

### 5.5 快滚与停稳

- 快滚判定按 `scroll` 帧间位移；快滚期冻结填充与降级，只在“视口完全出窗”时重挂。
- 滚轮平滑滚动达不到阈值，由 `settle-checker` 在滚动静止一帧后补“丢积压 + 视口带区直填”。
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

## 8. 侧栏

侧栏是作者作品序列，不是作品域成员列表：

- 由作者卡/作品底栏/详情底栏昵称/详情右缘头像打开；按 `secUid` 加载作者作品分页。
- 虚拟列表 + 头部裁剪：`#loadedWorks` 保留全部已加载记录引用，`headDropped` 记录从 DOM 头部摘除的条数；上滚到阈值按整页重建，并按“重建保护线”避免同页反复摘/补。
- 卡宽独立于主网格（`--sb-card-size`），有自己的列数/档位/间距；改主网格卡宽不影响侧栏。
- 作者头显示昵称、头像、作品数、最近更新；`RESOLVE_AUTHOR_STATS` 精准取作品数，侧栏列表终点对账上调。
- 作者头动作：关注/取消关注、加入/移出候选、导入作品域。跨域统计用 `GET_AUTHOR_BY_UID` 补。
- 点作品卡 → `detail.openDetailExternal(work, list)`：**外部导航源**。关闭详情不恢复主网格滚动。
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
- 快捷键（批量模式、非输入框、无弹窗/详情）：`Ctrl/Cmd+A` 全选、`Delete` 删除、`I` 入库、`M` 移动、`D` 下载。

## 11. 搜索与键盘

- 搜索显式提交：Enter（IME 组合中让位）或点 🔍；输入不即时响应。
- `✕` 只清关键词，保留排序/类型。
- 排序下拉把“键 + 方向”合并为单值 token（`saved-desc` / `authorCount-asc`）。
- 域切换重置搜索态；筛选不写 URL hash。
- Esc 层级：弹窗 → 详情 → 当前元素失焦。
- `?` 打开快捷键速查。
- 顶栏窄窗按控件簇整体折行，不拆散“搜索 + 筛选”。

## 12. 任务坞

- 非模态，右下角，跨域常驻；导航轨“任务”按钮显示非终态数量。
- 只消费 `TASK_PROGRESS` / `TASK_DONE` / `TASK_QUEUE_CHANGED` / `GET_TASK_STATE`；不写 store、不触发网格重渲。
- 每个 kind 有独立文案模板；终态行保留到用户关闭。
- 暂停行显示最后一次进度快照，不读终态字段。
- `FINISHING` 行等本域整域重载落笔后才出现“稍后删除/关闭”。
- 本地任务（导出、批量下载）也入坞，但不占 background 队列、不受 `BUSY` 限制。

## 13. 媒体与封面探针

- `createProbeQueue` 三处共用：作品封面、作者头像、侧栏封面。rAF 分帧、`new Image()` 离屏探针、成功才提交。
- **可见优先**：每帧扫全队列，先派视口内目标；预取带只在本帧没有可见目标时按 `prefetchCap` 放行。禁止只扫队首 N 项。
- 可见性判定必须用 `utils.createOnScreenSet` 的 IO 集合（O(1) 查表），禁止逐项 `getBoundingClientRect`。
- 队列超 `maxQueue` 从队首丢弃积压预取项；代际（`dataset.gen`）作废旧任务。
- 封面 URL 记在 `dataset.coverUrl`，同 URL 不重复入队；不引入封面本地缓存。
- 全局媒体熔断 `mediaHealth`：网格/侧栏/详情共享失败窗口与冷却期。

## 14. 弹窗、设置与主题

- 弹窗栈由 `dialog` 管理；`state.activeDialog` 在挂载时写入；`state.preventDialogClose` 在长操作期间锁关闭（`try/finally` 释放）。
- 设置面板关闭前 `settings.saveBeforeClose()` 保存运行参数；校验失败保持打开。
- 设置分组：外观、网络与下载、独立模式、数据管理、任务调度、网格、侧边栏、媒体、诊断。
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
8. 临时 `display:none` 的容器内禁止测量并写几何（分组滑块在详情打开时 `offsetWidth = 0`，必须保留旧几何）。
9. 网格容器级委托绑 `#mainGrid`；自带 display 的组件类必须成对声明 `.X.hidden`。
10. 侧栏是跨域常驻工作区：切域不收起、不清作者上下文、不重置宽度。
