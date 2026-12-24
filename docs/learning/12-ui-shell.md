# 12 · 管理页 UI：一个主循环、两套导航、三层状态

> 前置：[03-virtual-grid.md](./03-virtual-grid.md) 的网格模型、[05-group-switch.md](./05-group-switch.md) 的切组链路。
>
> 最后对照：2026-12-12 工作区源码。

## 1. 先把它想成一块带主循环的板子

管理页不是“每个组件各管各的”，而是：

```text
main.js（组合根/主循环）
  ├─ core.js 的 config/dom/state/store/services
  ├─ appShell（域切换、错误态、弹窗收口）
  ├─ grids（作品/作者，共用主容器）
  ├─ sidebar（作者作品序列，独立导航源）
  ├─ detail（覆盖层，详情导航）
  ├─ batch（选区状态机）
  └─ search（搜索/排序/视图刷新）
```

`options/core.js` 是唯一共享全局容器；其它模块只 import，不各自造一套 state。

## 2. store：唯一数据总线

`store` 负责：

- `store.set(key, val)`：整体替换；
- `store.notify(event, ...args)`：rAF 合帧派发；
- 分页追加：`appendWorkRecord` / `prependWorkRecord` / `appendAuthorViewRecord`；
- 静默操作：`removeWorkRecordSilent`、`updateWorkGroupSilent`、`clearDomainSilent` 等。

两个关键点：

1. **域数据替换自增 `state.dataVersion`**，视图缓存以它为唯一失效判据。
2. **静默操作也自增 `dataVersion`，但不 notify**，由调用方做局部 DOM 收口。

为什么用 rAF 合帧？同一帧里可能连续发生多次数据变化；如果每次都立刻重渲，会浪费。rAF 把通知推迟到下一帧前，合并成一次。

## 3. 视图模型：base → sorted → view

`worksViewModel.getWorksView()` 是作品型三域的唯一视图函数：

```text
base（关键词 + 类型过滤）
  → sorted（saved / authorCount）
  → view（reverse）
```

三段缓存各自以签名失效，`state.dataVersion` 是数据侧唯一失效判据。

- 返回的是**共享缓存数组**，调用方只读；要改序必须自己拷贝。
- `authorCount` 可信视图（`state.authorViewOrder` 与当前域/组/方向一致）直接使用后台权威顺序，只做关键词/类型过滤；
- 不可信时，用本地 `buildAuthorRank` 按作者作品数排序。

类比：`base` 是原始数组，`sorted` 是排序后的索引，`view` 是最终显示顺序；数据版本没变，就复用，不重复算。

## 4. 网格：一个主容器，五个网格实例

`gridRegistry` 管理五个网格：

```text
worksGrid
followingsGrid
candidatesGrid
favoritesGrid
collectionsGrid
```

它们共用 `#mainContainer`，但同一时刻只有当前域的活动网格在铺内容。域/组切换时：

- 所有网格 `abortRender()`；
- `clearActiveGrid()` 同步清空 `#mainContainer`（`innerHTML = ""`）。

容器里只有活动窗口的几百张卡（虚拟网格按窗口容量挂载），清空代价与总条目数无关，不需要换壳或分批销毁。

这样五个网格不需要五套滚动容器，也不会在切换时保留旧骨架。

## 5. 侧栏：第二套导航源

侧栏不是“作品域的成员列表”，而是**作者作品序列**：

- 从作者卡、作品底栏、详情底栏昵称、详情右缘头像打开；
- 按 `secUid` 加载该作者作品分页；
- 有自己的虚拟列表和头部裁剪；
- 卡宽独立于主网格（`--sb-card-size`），有自己的列数/档位；
- 切域不收起、不清作者上下文、不重置宽度。

侧栏的虚拟列表与主网格不同：

- `#loadedWorks` 保留全部已加载记录引用；
- `headDropped` 记录从 DOM 头部摘除的条数；
- 上滚到阈值时按整页重建，并用“重建保护线”避免同页反复摘/补。

为什么侧栏要独立？因为用户可能一边看主网格，一边沿作者作品序列往下翻；两套浏览上下文不能互相抢滚动位置。

## 6. 详情：导航顺序 = 用户看到的顺序

`detail.#navList()`：

```text
优先 #externalList（侧栏会话）
否则 gridRegistry.activeWorkRecordGrid().renderedItems()
快照缺失才回退 getWorksView()
```

关键：详情导航用**网格实际渲染顺序**，不是视图函数现算顺序。因为用户看到的是渲染后的顺序；视图函数可能因为缓存/排序与屏幕不一致。

K/N 只依赖导航列表，与媒体/图集进度解耦：

- 详情打开期间数据写入改写导航列表，只 `syncNavCounter()` 重算 K/N；
- 不重渲媒体、不重置图集当前图。

关闭详情：

- 网格会话：`restoreGridScroll(最后展示 id)`；
- 侧栏会话：不触碰主网格。

这和“从书签打开”和“从侧栏打开”是两条不同的返回路径，不能共用同一个“关闭就回顶部”的逻辑。

## 7. 批量：一个带锚点的选区状态机

- 普通点击勾选框：选中/取消，并写入 Shift 锚点；
- Shift 点击：从**上一次普通点击**的锚点到目标取区间；
- Shift 不改写锚点；
- 区间是**替换**语义：先撤销上一次区间新增的选中，再落新区间；
- 区间取序：锚点/目标都在挂载窗口时按 DOM 槽位序；否则按 `renderedItems()` 快照；
- 结果集重定义（排序/关键词/类型/逆序/清除/切组/整域重载）→ `batch.resetSelection()`。

为什么 Shift 区间要“替换”而不是“并集”？如果只增不减，用户无法用 Shift 缩小选区；锚点被 Shift 改写后，区间也会越拉越乱。

## 8. 搜索：显式提交，不边打边搜

- Enter 或点 🔍 才提交；输入过程不即时响应；
- `✕` 只清关键词，保留排序/类型；
- 排序下拉把“键 + 方向”合并成单值 token（`saved-desc` / `authorCount-asc`）；
- 域切换重置搜索态；筛选不写 URL hash。

为什么显式提交？边打边搜会对大数据量视图反复过滤/重渲，输入法组合态也容易误触发。

## 9. 图片与媒体：显示槽位不是 `<img>`

- 图片槽位一律 `div + background-image`；
- `createProbeQueue` 用 `new Image()` 离屏探针，成功才提交；
- 可见优先：每帧先派视口内目标，预取带只在本帧没有可见目标时放行；
- 可见性用 `IntersectionObserver` 集合 O(1) 查，不逐项 `getBoundingClientRect`；
- 视频失败接入 `mediaHealth` 熔断：404/403/内容删除是终态，不重试；同 src 只计一次失败。

为什么不用 `<img src>`？`<img>` 会自己发起加载、参与布局、失败留破图；`background-image` 更容易“探针成功才提交”，也方便统一失败降级。

## 10. 一条完整 UI 链路

### 10.1 点一张作品卡

```text
卡片点击委托（#mainGrid）
  → detail.openDetail(work)
  → 清 #externalList（网格会话）
  → 导航列表 = renderedItems()
  → 打开详情层
```

### 10.2 点分组 tab

```text
groups.#switchGroup(groupId)
  → 清选区/关详情/scrollTop=0
  → store.set("currentGroupId")
  → main.js 监听：clearActiveGrid → markGridPending → loadDomainDataSafe
  → page 0 → store.set(domain) → search.refreshGridView
  → VirtualGrid.render()
```

### 10.3 点作者底栏

```text
作品卡底栏点击
  → sidebar.openSidebar(secUid)
  → 加载作者作品分页
  → 侧栏虚拟列表
  → 点侧栏作品 → detail.openDetailExternal(work, list)
```

三条链路分别覆盖主网格、分组切换、侧栏；它们共享 store，但不共享滚动/返回逻辑。

## 11. 自测：读完应该能回答

1. `store.notify` 为什么要用 rAF 合帧？
2. `dataVersion` 失效了哪些缓存？
3. 为什么侧栏切域不收起？
4. 详情导航为什么用 `renderedItems()` 而不是 `getWorksView()`？
5. 网格会话和侧栏会话关闭详情有什么区别？
6. Shift 连选为什么是替换语义？
7. 图片槽位为什么不用 `<img src>`？

## 12. 代码索引

| 位置 | 作用 |
|---|---|
| `options/core.js` | config/dom/state/store/services、视图模型、加载入口 |
| `options/main.js` | 组合根、初始化、事件订阅 |
| `options/components/app-shell.js` | 域切换、清场、错误态、弹窗收口 |
| `options/grids/grid-registry.js` | 五个网格与共享容器 |
| `options/grids/virtual-grid.js` | 网格渲染/窗口 |
| `options/components/sidebar.js` | 侧栏作者作品序列 |
| `options/components/detail.js` | 详情导航、K/N、媒体 |
| `options/data/batch.js` | 选区/Shift 区间 |
| `options/components/search-bar.js` | 搜索、排序、刷新网格 |
| `docs/07-options-ui.md` | 契约型 UI 细节 |
