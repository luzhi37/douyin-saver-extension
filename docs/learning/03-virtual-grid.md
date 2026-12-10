# 03 · 虚拟网格：为什么几千条作品还能流畅滚动

> 目的：理解“活动 DOM 上限 + 头部/尾部占位 + 整窗重挂”这套方案，以及它和普通虚拟列表的区别。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 要解决的问题

作品域可能有几千甚至几万条记录。用户期望：

- 首屏尽快出现内容，不要等所有记录都渲染；
- 滚动条长度稳定，不要“越滚越长”、滑块来回跳；
- 快速拖动滚动条到很远的位置，落点不能是整屏空白；
- 折叠侧栏、拖宽窗口后，卡片重新排列，但视口内容不能跳走；
- 滚动时不要因为封面探测、DOM 重建把主线程打满；
- 删除、移动、头插一条记录后，不要整屏回到骨架。

这不是“把列表切片”就能解决的。核心矛盾是：

```text
滚动条需要知道总高度
浏览器需要真实的 DOM 才能布局/绘制
但真实 DOM 太多会拖慢布局、绘制、事件和媒体生命周期
```

## 2. 朴素方案为什么不够

- **全量挂载**：几千张卡都在 DOM 里。改一次卡宽要对每张卡重排内部子树；源码注释里的实测约 60µs/张，2000 张折叠侧栏就是 120ms+。
- **只渲染可视区，绝对定位**：需要知道每一行的精确高度；卡片内容/图集/字体变化会让高度不稳定，滚动锚定和跳转容易错位。
- **`content-visibility: auto`**：节点仍在 DOM 里，事件委托、媒体清理、测量和选择器查询仍按全量走；它优化的是绘制，不是活动 DOM 规模。
- **每次翻页 `innerHTML = ""` 重铺**：整屏回灰骨架，封面重新探测，连续翻页会反复闪屏。
- **滚动时不断追加卡片**：容器每追加一次就触发布局；大列表下这是 O(N²) 级别的成本，滚动条总长也会在滚动中增长，滑块被“按比例打回”。

## 3. 核心模型：视图、槽位、窗口、占位

`VirtualGrid` 同时维护四套坐标，理解它们就理解了大部分代码：

| 概念 | 含义 |
|---|---|
| 视图 `#viewItems` | 当前域/分组/筛选下的完整已加载条目快照 |
| 槽位 `#slots` | 当前真实挂载的 DOM 卡节点（数据卡或骨架/占位卡） |
| 窗口 `#headTrim` | 槽位 0 对应的视图下标；窗口外的头部用 `padding-top` 占位 |
| 总槽位 `#totalSlots` | 预铺目标上限（来自首页 total），但不是“可滚动宇宙” |

关键约束：

- **可滚动宇宙 = 已加载条目**，即 `min(#totalSlots, #viewItems.length)`，不是首页 `total`。分页没到、或组计数与实际页数据不一致时，用 `total` 会让窗口冲进没有数据的尾部，整屏骨架，而且每重挂一次就把滚动空间往前推一段，表现为“永远滚不到底”。
- **活动 DOM 硬上限** `GRID_MOUNT_MAX`（默认 600）。`#slots.length` 不允许长期超过它。
- **非窗口化不变量**：当已加载条数 ≤ `GRID_MOUNT_MAX` 时，必须 `#headTrim === 0`，从顶部铺满；否则上滚会看到“无卡无骨架”的空白。
- **窗口化时**：`padding-top` 代表窗口前的行，`padding-bottom` 代表已加载但未挂载的尾部行；三者按行取整之和维持总高度，滚动条不因重挂而变化。

## 4. 首次渲染：两段式铺设

`VirtualGrid.render(items, ..., totalSlots)` 的主流程：

1. `stopAllMedia()`：wipe 前先停媒体，避免游离视频继续出声。
2. 按 `itemKey` 收集旧窗口卡：同键且同对象才复用；骨架/占位可复用；同键但对象已替换不复用（防止旧内容）。
3. 若活动槽位超过 `RENDER_SHELL_SWAP_MIN`，`GridRegistry.replaceContainer()` 做 O(1) 换壳：旧容器整树脱离渲染树，空闲帧分批销毁；否则小列表直接 `innerHTML` 清空。
4. `#resetRenderState()`、`#applyLayout()`：重置观察器/队列，落自适应列数和卡宽。
5. `#totalSlots = max(totalSlots, items.length)`；`slotCount = min(#totalSlots, premountCap, GRID_MOUNT_MAX)`。
6. 首段同步挂载 `RENDER_CHUNK_SIZE` 张卡；余量在游离 `DocumentFragment` 里按 `RENDER_BUILD_BUDGET_MS` 分帧拼装，拼完一次挂载。容器全程只经历 2 次插入，避免“逐帧追加、每帧全容器重排”。
7. `#finishRender()`：接观察器、铺尾部占位、收口初始滚动位置。

为什么首段要同步：数据到了要立刻出画面；余量可以晚一点，但不能在容器里一帧一帧长出来。

## 5. 滚动时发生了什么

### 5.1 快滚判定

`#onGridScroll()` 在 scroll 事件时刻比较本帧与上帧 `scrollTop`：

- 差值 > `FAST_SCROLL_THRESHOLD`（300px）→ `#scrollFast = true`；
- 快滚期冻结填充/降级，只保留必要的占位与窗口维护；
- 停稳由 `#scheduleSettleCheck()` 检测：滚动静止一帧后 `#refillBand()` + `#syncWindow()`；
- 程序化写 `scrollTop`（锚点补偿/回顶）通过 `noteProgrammaticScroll()` 标记 150ms 窗口，不误判为用户快滚。

### 5.2 接近底部：扩容

`#extendIfNeeded()`：

- 以已加载条目为界，计算 `known = min(#totalSlots, #viewItems.length)`；
- 内容底距视口底不足 `GRID_EXTEND_THRESHOLD` 屏时扩容；
- 目标 `next = min(windowMax, slots*2, slots+GRID_EXTEND_STEP)`；
- 有尾部占位时，按 `#slotsToReach()` 计算“覆盖视口 + 裕量”所需槽位，单步受 `GRID_EXTEND_JUMP_STEP` 限制，未覆盖则下一帧继续；
- 扩容从快照按锚点取后继：活动 DOM 有上限后，“已加载未挂载”的条目靠这条路径铺真卡，占位卡只用于页还没到达的槽位。

### 5.3 视口离开窗口：整窗重挂

`#syncWindow()`：

- 舒适带按视口行数的 `GRID_WINDOW_SCREENS` 倍，上下对称，最小 8 行；
- 视口在窗口舒适带内：不重挂，留半幅滞回，避免小幅滚动反复重建；
- 视口完全离开窗口：`#remountWindow(targetRow)` 整块重挂到视口位置；
- 快滚期只有“视口已完全离开窗口”才重挂，避免露出占位空白；
- 重挂后 `#headTrim = start`，`#syncHeadPad()` 写 `padding-top`，`#syncTailReserve()` 写 `padding-bottom`，总高度不变；代码再按 `shift = 新头部占位 − 旧头部占位 − (新行 − 旧行) × 行高` 精确平移 `scrollTop`，保持视口内同一批卡原位。只依赖 padding 保持位置会随虚拟行数累积行高舍入误差（源码注释实测约 1600 行偏 50px）。

### 5.4 尾部占位

`#syncTailReserve()`：

```text
mountedEnd = #headTrim + #slots.length
known      = min(#totalSlots, #viewItems.length)
reserve    = max(0, (ceil(known/cols) - #headRows - ceil(slots/cols)) * rowH)
```

写入 `container.style.paddingBottom`。它只覆盖**已加载**条目，未加载尾部保持滚动不可达；分页到达后 `known` 增长，滚动条总长自然增长，不会“done 时突然跳一下”。

## 6. 填充、降级与封面探针

网格只负责“结构卡”。内容填充由两个观察圈驱动：

- **填充圈** `#fillObserver`：骨架进入滚动口 + `OBSERVER_ROOT_MARGIN` 时入队，按帧预算 `FILL_FRAME_BUDGET_MS` 填充；
- **卸载圈** `#unloadObserver`：完整卡滚出滚动口 + `UNLOAD_ROOT_MARGIN` 时降级回骨架，释放重内容；快滚期冻结，停稳后按 `DEMOTE_FRAME_BUDGET_MS` 分批执行。

封面/头像由 `createProbeQueue` 统一调度：

- rAF 每帧预算 `GRID_IMG_PER_FRAME`；
- **可见优先**：每帧扫全队列，用 `utils.createOnScreenSet` 的 IntersectionObserver 集合做 O(1) 查表；禁止逐项 `getBoundingClientRect`；
- 预取带只在本帧没有可见目标时按 `PROBE_PREFETCH_INFLIGHT` 放行；
- 队列超过 `PROBE_MAX_QUEUE` 从队首丢弃最旧预取项；
- 探针成功才提交 `background-image`；图片槽位一律 `div`，禁止 `<img src>`。

源码注释里的实测：2Mbps 下，一屏 6 张 note 封面如果和预取抢连接，可能 >30s 才出图；拖滑块远跳时，15 张落点封面排在 446 个旧任务后面，17.6s 才一起出图。可见优先 + 全队列扫描就是针对这两个问题。

## 7. 宽度变化与换壳

### 7.1 自适应卡宽

`computeGridLayout(containerW, idealW, band, gap)`：

- 候选列数 `c` 的卡宽 `w(c) = (W - (c-1)*gap) / c` 随 `c` 单调递减；
- 只在 `[ideal*band.min, ideal*band.max]` 可行域内选 `|w - ideal|` 最小的列数；
- 平手取列多者（偏密度）；
- 可行域外取 `hi` 列并把卡宽钳到上限，余量交给 `justify-content: center`；
- 结果按 1/64px 向下对齐，避免亚像素横向溢出。

### 7.2 改宽锚点

折叠侧栏/拖宽窗口会改列数。`VirtualGrid` 不在点击任务里同步测量，而是：

- 调用方在 mutate 前登记 `#resizeAnchor`（例如被点击的卡）；
- `ResizeObserver` 回调里在布局洁净时测量；
- 计算锚点相对内容的位置变化，补偿 `scrollTop`；
- 当帧跳过扩容/窗口重挂，避免“锚点补偿”和“占位重算”互相打架。

### 7.3 O(1) 换壳

`render()` 发现活动槽位超过 `RENDER_SHELL_SWAP_MIN` 时：

- `GridRegistry.replaceContainer()` 创建一个新的 `.main-container`，`replaceWith` 旧壳；
- 所有网格实例 `attachContainer(fresh)`；
- 旧壳交给 `destroyDetached()`，每轮 8ms 分批拆卸，剩余交 `requestIdleCallback`。

事件委托和 `ResizeObserver` 绑在稳定的 `#mainGrid` 上，换壳不需要重绑。

## 8. 常见错误与不变量

1. **用首页 total 当窗口上界**：分页没到时会铺出永不填充的骨架，而且滚动空间越推越远。只能用 `min(totalSlots, viewItems.length)`。
2. **混淆视图下标和窗口下标**：`fillSlots(startIndex)` 要减 `#headTrim`；`#extendSlotsTo` 的目标也要先换算到窗口系。混用会多铺 `headTrim` 张占位卡。
3. **非窗口化却保留 `#headTrim > 0`**：上滚整屏空白。删除/缩短后必须 `#remountWindow(0)`。
4. **整窗重克隆**：重叠区要按 key 搬运节点；只有对象替换才重建，否则封面/媒体状态全丢。
5. **在临时 `display:none` 的容器里测量**：`offsetWidth=0`，写回几何会把布局打坏；退出详情后再无动画重测。
6. **逐项 `getBoundingClientRect` 判可见**：滚动热路径上会反复强制同步布局；只能用 IO 集合查表。
7. **改回“预挂/后台补铺余量卡”**：尾部占位是纯 style 写入，零卡片追加；预挂余量卡会让每次容器追加都触发全网格重排。
8. **在快滚期做 DOM 变更**：头插、降级、扩容都要让路；否则落点会闪、滑块会抖。

## 9. 这条链里的优化措施

| 措施 | 解决的问题 | 代价 / 边界 |
|---|---|---|
| 活动 DOM 上限 600 | 改宽/折叠/删除的 O(N) 成本与总条目数解耦 | 窗口重挂有成本；上限可配置 |
| 两段式渲染 + Fragment | 避免逐帧追加导致的 O(N²) 布局 | 首段之外的内容晚一点出现 |
| 尾部占位 | 滚动条首帧就是终值，滚动中不增长 | 未加载尾部不可达，必须等分页 |
| 头部占位 + 整窗重挂 | 活动 DOM 恒定，滚动空间不变 | 重挂要精确换算行号 |
| 节点按 key 复用 | 避免整屏回灰、封面重探 | 同键但对象替换必须重建 |
| O(1) 换壳 | 清空大列表不产生长任务 | 旧壳空闲销毁，短时内存双份 |
| 可见优先探针 | 屏内封面不被预取饿死 | 每帧扫全队列，依赖 O(1) 可见性查表 |
| 快滚冻结 + 停稳收口 | 滚动期不填充/不降级，避免抖动 | 停稳后集中处理，需分帧预算 |
| 程序化滚动标记 | 锚点补偿不被误判为用户快滚 | 150ms 窗口，超时回退常规判定 |

## 10. 怎么验证

1. 准备一个几千条的域（或临时把 `GRID_MOUNT_MAX` 调小）。
2. 首屏加载后，检查滚动条总长是否稳定；向下滚动时不应“越滚越长”。
3. 快速拖动滚动条到中部/尾部，确认落点有内容，不是整屏空白。
4. 折叠侧栏/拖宽窗口，确认视口内容不跳走，卡片按新列数重排。
5. 在 DevTools → Elements 里数 `#mainContainer` 的子卡数量，确认不超过 `GRID_MOUNT_MAX`（窗口化时远小于它）。
6. 滚动时观察 Performance：不应出现大量 `getBoundingClientRect` 强制同步布局；封面探针不应阻塞滚动。
7. 删除/移动一条记录，确认不会整屏骨架；头插一条新记录，确认插到正确位置。
8. 打开详情再关闭，确认分组条滑块和网格滚动位置正常（隐藏容器不测量）。

## 11. 留给自己的问题

- 当前行高按“列数 × 卡宽 × 间距”缓存，卡片内容高度是否始终一致？如果未来卡片支持不同高度，尾部占位公式需要怎么改？
- `#syncWindow()` 在快滚期只在“视口完全离开窗口”时重挂；如果用户拖得极快，窗口边缘的占位空白会不会被看到？源码用“完全离开”作为阈值，是否足够？
- `RENDER_SHELL_SWAP_MIN=300` 是经验值。小列表换壳反而制造额外容器；这个阈值是否应跟卡宽/设备性能联动？
- 探针队列每帧扫全队列是 O(队列长)，当前队列上限 400；如果未来图片更多，是否需要分桶索引？
- 尾部占位只覆盖已加载条目，未加载尾部不可达。用户拖到最底部时，是否会误以为“没有更多”，而不是“还在加载”？UI 上如何区分？

## 12. 关键代码索引

| 位置 | 作用 |
|---|---|
| `options/grids/virtual-grid.js` `render()` | 两段式铺设、换壳、节点复用 |
| `options/grids/virtual-grid.js` `#onGridScroll()` / `#scheduleSettleCheck()` | 快滚判定、停稳收口 |
| `options/grids/virtual-grid.js` `#extendIfNeeded()` / `#extendSlotsTo()` | 接近底部扩容、键控铺卡、远跳追赶 |
| `options/grids/virtual-grid.js` `#syncWindow()` / `#remountWindow()` | 活动窗口维护、头部/尾部占位 |
| `options/grids/virtual-grid.js` `#syncTailReserve()` / `#syncHeadPad()` | 滚动条总长与窗口外占位 |
| `options/grids/virtual-grid.js` `fillSlots()` / `insertItems()` / `removeItems()` | 视图坐标与槽位坐标换算、局部增删 |
| `options/grids/grid-layout.js` `computeGridLayout()` | 自适应列数/卡宽 |
| `options/grids/grid-registry.js` `replaceContainer()` / `destroyDetached()` | O(1) 换壳、空闲销毁 |
| `options/grids/probe-queue.js` `createProbeQueue()` | 可见优先的封面/头像探针调度 |
| `options/core.js` `GRID_MOUNT_MAX` / `GRID_EXTEND_*` / `FAST_SCROLL_THRESHOLD` | 网格运行时参数 |
