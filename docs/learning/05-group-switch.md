# 05 · 切换分组：为什么万级数据也不卡

> 前置：`00-primer.md` 的 DOM/IndexedDB 两节、`03-virtual-grid.md` 的槽位/窗口/活动 DOM。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 先看直觉做法为什么慢

假设“未分组”有 3 万条作品，用户点“收藏夹”：

```text
错误做法 A：把 3 万条全部读进内存 → filter(groupId) → 重建 3 万张卡
错误做法 B：保留旧网格，等新数据到了再原地替换
错误做法 C：切组时同步 innerHTML="" 拆掉 3 万节点，再重新布局
```

A 会全表扫描 + 大量对象分配；B 会让旧骨架继续响应滚动；C 的同步拆卸会产生 100–300ms 长任务（代码注释里明确写了这个数）。

项目的做法是：

```text
立即清场（O(1) 换壳）→ 只取新组 page 0 → 用索引分页续取 → 活动 DOM 有上限
```

## 2. 完整链路

### 2.1 点击分组

`options/data/groups.js` 的 `#switchGroup(groupId)`：

```text
batch.resetSelection()        清空选区与 Shift 锚点
detail.closeDetail()          关闭详情，避免详情还引用旧组条目
mainGrid.scrollTop = 0        滚动容器归零
noteProgrammaticScroll()      标记这是程序化滚动，不触发“用户滚动”逻辑
store.set("currentGroupId", groupId)
updateBreadcrumb()            面包屑立即跟手
```

注意：分组切换**保留批量模式**，只清选区；域切换才会退出批量模式。

### 2.2 `currentGroupId` 监听

`options/main.js`：

```js
store.on("currentGroupId", async () => {
  appShell.clearActiveGrid();
  appShell.markGridPending(state.domain, state.currentGroupId);
  groups.syncActiveTabs();
  await appShell.loadDomainDataSafe();
});
```

三件事：

1. **清场**：旧网格立即消失；
2. **占位**：计数先显示缓存值或「…」，不等新数据；
3. **加载**：只加载当前域、当前组。

### 2.3 清场：O(1) 换壳

`options/components/app-shell.js` 的 `clearActiveGrid()`：

```text
state.authorViewOrder = null
worksViewModel.resetCaches()
search.resetRenderedView()
for (grid of ALL_GRIDS) grid.abortRender()
const stale = gridRegistry.replaceContainer()
gridRegistry.destroyDetached(stale)
```

`gridRegistry.replaceContainer()` 做的事：

```js
const fresh = document.createElement("div");
fresh.className = "main-container";
stale.replaceWith(fresh);          // 旧壳整棵子树瞬间脱离渲染树
dom.mainContainer = fresh;
for (grid of grids) grid.attachContainer(fresh);
return stale;
```

关键点：

- 不是 `stale.innerHTML = ""` 同步拆 600 张卡；
- 是 `replaceWith(fresh)` 把旧壳**整体换下**，浏览器只需布局一个空容器；
- 旧壳已经脱离渲染树，之后 `destroyDetached(stale)` 先最多同步拆 8ms，剩余交空闲回调分批删除，不挡点击关键路径；
- `abortRender()` 先让所有网格的未完成渲染/拼装停下，防止旧骨架在下一帧追加进新容器。

这就是“先清空再重建”，而不是“冻结旧画面等新数据”。代码注释明确说：定格会被感知为卡顿，必须先清空。

### 2.4 只取 page 0

`options/core.js` 的 `loadDomainData()` 对作品型三域：

```js
const groupId = state.currentGroupId;
const domain = state.domain;

let res = await bgMsg({
  type: "GET_" + domain.toUpperCase(),
  groupId,
  page: 0,
  sort,
  direction,
  ascending,
});

const total = res.total || 0;
this._applyGridTotal(domain, groupId, total);
state.gridSlots = { domain, groupId, total };
store.set(domain, firstPageItems);
```

`GET_WORKS` 在 `background/data/domain-handlers.js` 的 `#readPaged()`：

- 组内走 `groupId_savedAt_id` 索引；
- “全部”走 `savedAt_id` 索引；
- 首页 limit = `PAGE.GRID_FIRST`（默认 600）；
- 首页额外 `countByIndex(..., "groupId", groupId)` 得到总数；
- 续页用 `nextCursor`，limit = `PAGE.GRID`（默认 1000）。

也就是说，切组时**没有把整组记录读进内存再过滤**，而是从索引里读一小页；总数由索引 count 给出。

### 2.5 首屏渲染

`store.set(domain, items)` 会触发 `options/main.js` 的域订阅：

```js
store.on(domain, () => {
  search.refreshGridView();
  detail.syncNavCounter();
});
```

`works-grid.js` 消费 `state.gridSlots`：

```js
const stash = state.gridSlots;
const totalSlots =
  stash && !filtered && stash.domain === state.domain && stash.groupId === state.currentGroupId
    ? stash.total
    : 0;
state.gridSlots = null;
const premountCap = filtered ? config.GRID_PREMOUNT_CAP_FILTER : config.GRID_PREMOUNT_CAP;
this.render(view, ..., totalSlots, premountCap);
```

`VirtualGrid.render()` 里：

```js
this.#totalSlots = Math.max(totalSlots, items.length);
const slotCount = Math.min(this.#totalSlots, premountCap, config.GRID_MOUNT_MAX);
```

所以总数 3 万，并不等于铺 3 万个 DOM：

- `#totalSlots` 只用于建立滚动总高/占位；
- 首屏真正挂载的槽位受 `premountCap` 和 `GRID_MOUNT_MAX` 双重限制；
- 后续滚动时，`#extendIfNeeded` 按 `GRID_EXTEND_STEP` 扩容槽位数组，活动 DOM 仍受上限约束。

### 2.6 续页

`loadDomainData()` 在首屏渲染落笔后启动余页：

```text
GET_WORKS(page=0) → total/nextCursor
  ↓
store.set(domain, page0)  → 首屏 render
  ↓
GET_WORKS(cursor=nextCursor) → appendWorkRecord / prependWorkRecord
  ↓
work-record-appended → 对齐则 fillSlots，不对齐则静默累积到完成态整渲
```

`work-record-appended` 监听里做双校验：

```js
if (state.domain !== domain || state.currentGroupId !== groupId) return;
```

再加 `loadDomainData()` 内的 `_gridLoadSeq` 代际校验，旧组在途页不能混进新组。

## 3. 为什么这样就不卡

### 3.1 不在前端过滤全组

- 旧做法：3 万条 `filter` + 排序 + 重建；
- 现在：IndexedDB 索引直接定位 `groupId`，默认只物化 600 条。

CPU 大头从“遍历 3 万”变成“读一页 + 渲染几百张卡”。

### 3.2 清场不拆大树

- 旧做法：`innerHTML=""` 同步销毁 600 张卡 → 布局对象销毁 + GC，100–300ms；
- 现在：`replaceWith(fresh)` 把旧壳整体换下，旧壳空闲分批销毁。

主线程在点击当帧只做一次空容器替换。

### 3.3 首屏只铺一页

- 总数 3 万只用来决定滚动条长度/占位；
- 首屏挂载槽位被 `GRID_MOUNT_MAX` 压住；
- 用户不滚，就不会为 3 万条创建 DOM。

### 3.4 数据不按组缓存

这点容易被误解：项目**不保留每个分组的数据数组**。

- `state[domain]` 只保存当前组当前加载的部分；
- `gridTotals[domain|groupId]` 只缓存计数，不缓存条目；
- 切回旧组会重新取 page 0。

代价是每次切组都要读一次 IndexedDB；收益是内存不会随“组数 × 每组万条”膨胀。因为索引分页很快，这个交换是划算的。

### 3.5 旧数据有代际保护

- `_gridLoadSeq` 每次新加载递增；
- `stale()` 同时检查 seq、domain、groupId；
- `work-record-appended` 再查 domain/groupId。

所以快速连续点 A→B→C，A 的晚到页不会污染 C。

## 4. 切组和切域的区别

| 行为 | 切分组 | 切域 |
|---|---|---|
| 是否清场 | 是 | 是 |
| 是否重置滚动 | 是 | 是 |
| 是否退出批量模式 | 否，只清选区 | 是 |
| 是否重置搜索 | 否 | 是 |
| 是否重建分组 tabs | 否，只同步激活态 | 是，换域分组快照 |
| 数据来源 | 同域、不同 groupId | 不同域 |

## 5. 边界与容易讲错的地方

### 5.1 不是“切组不重新加载”

它确实重新加载，只是只加载 page 0，后续渐进。不要把它讲成“内存里切视图”。

### 5.2 不是“首屏只渲染 600 条所以总数没用”

总数仍然有用：它决定滚动总高/尾部占位，让用户能滚到第 3 万条；只是**不为总数创建 DOM**。

### 5.3 筛选态是另一条路

搜索/筛选激活时：

- `totalSlots` 可能为 0，不预铺全量骨架；
- `premountCap` 降到 `GRID_PREMOUNT_CAP_FILTER`；
- 页序与视图序可能不对齐，`work-record-appended` 会静默累积，完成态整渲。

这条路由 `03-virtual-grid.md` 的“筛选/搜索”小节展开。

### 5.4 `VIEW_EXPIRED` 会整轮重来一次

如果当前是“作品数”排序，`GET_WORKS` 走作者视图；视图被写库/淘汰/SW 重启作废时返回 `VIEW_EXPIRED`，`loadDomainDataSafe()` 会清场后按同一分页模式重试一次。不是死循环，`retry` 参数只允许一次。

### 5.5 分组计数可能短暂不一致

`markGridPending()` 先用 `gridTotals` 缓存显示；page 0 的 `total` 到达后由 `grid-total` 事件校正分组 tab 数字。写入间隙允许短暂差一，以 page 0 为权威。

## 6. 验证方法

1. 造两个万级分组，快速来回点。
2. Performance 面板录一次切换，看主线程有没有 >50ms 长任务。
3. Console 看 `[DDM] grid load works/<groupId> (saved): N page(s) in Xms`。
4. Elements 面板确认 `.main-container` 被替换，旧壳不在 DOM；活动卡片数不超过配置上限。
5. 快速 A→B→A，确认没有旧组卡片闪回、计数不串组。

## 7. 自测：读完应该能回答

1. 为什么切组不把整组数据读进内存再过滤？
2. 为什么 `replaceContainer()` 比 `innerHTML=""` 快？
3. 首页 `total` 和实际挂载槽位是什么关系？
4. 为什么项目不为每个分组缓存一份数据？
5. `_gridLoadSeq` 和 `work-record-appended` 的双校验各防什么？
6. 为什么筛选态是另一条加载/渲染路径？

## 8. 代码索引

| 位置 | 作用 |
|---|---|
| `options/data/groups.js` `#switchGroup` | 点击入口、清选区/详情/滚动 |
| `options/main.js` `store.on("currentGroupId")` | 清场 → 占位 → 加载 |
| `options/components/app-shell.js` `clearActiveGrid` | abort + O(1) 换壳 + 空闲销毁 |
| `options/grids/grid-registry.js` `replaceContainer/destroyDetached` | 换壳与分批销毁 |
| `options/core.js` `loadDomainData` | page 0、gridSlots、续页、代际 |
| `background/data/domain-handlers.js` `#readPaged` | 索引分页、首页 total |
| `options/grids/works-grid.js` `refreshGridView` | 消费 gridSlots、计算 totalSlots/premountCap |
| `options/grids/virtual-grid.js` `render` | 槽位上限、两段式铺设 |
