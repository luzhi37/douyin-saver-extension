# 11 · 性能优化手册：每个“快”是怎么来的

> 这是学习层的收尾篇。前置：[03-virtual-grid.md](./03-virtual-grid.md)、[05-group-switch.md](./05-group-switch.md)、[06-storage-indexes.md](./06-storage-indexes.md)、[08-task-system.md](./08-task-system.md)。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 先记住五句话

项目里绝大多数优化，都能归到下面五类：

| 策略 | 人话 | 例子 |
|---|---|---|
| 少做 | 只处理当前需要的 | 只挂几百张卡，不全量建 DOM |
| 晚做 | 不挡首屏，空闲/下一帧再做 | 两段式渲染、`requestIdleCallback` 销毁旧壳 |
| 分批做 | 不一次占满主线程 | 分页、分块写、分帧拼装 |
| 复用 | 不重复创建/计算 | 节点按 key 搬运、视图缓存、索引 |
| 可中断 | 随时能停，不丢已完成的 | `AbortSignal`、`checkpoint`、分块事务 |

性能不是“写得更快”，而是**减少主线程在关键路径上的工作量**。

## 2. 总表：现象 → 手段 → 原理

| 现象 | 手段 | 一句话原理 |
|---|---|---|
| 3 万条作品建 DOM 卡死 | 虚拟网格 + `GRID_MOUNT_MAX` | 只让活动 DOM 维持几百张，其余用占位 |
| 首屏等全部数据 | 首页只取 `GRID_FIRST_PAGE_SIZE` | 先显示第一页，续页渐进回填 |
| 滚动时逐卡测量卡顿 | IO + 窗口重挂 | 不逐项 `getBoundingClientRect`，用观察器集合 O(1) 查 |
| 切组/切域整树拆卸卡 | `replaceContainer` + 空闲销毁 | O(1) 换空壳，旧树脱离渲染树后分批拆 |
| 分组分页全表扫 | `groupId_savedAt_id` 复合索引 | 从索引中间继续读，不从头扫 |
| 分组计数慢/漂移 | `*_groups.count` 写事务维护 | 计数是写时维护的快照，不每次 count 全表 |
| 作者数排序反复算 | `author-views` + token/rev | 预计算作者簇，版本变了才重建 |
| 任务一起发请求被限流 | `RequestGate` + 批次休息 | 网络单车道 + 主动降占空比 |
| 长任务卡 UI/不能暂停 | `checkpoint` + 分块写 | 在安全点落库/让出，已写部分不回滚 |
| 导出大 JSON 爆消息 | 导出会话 + 8Mi 字符块 | 不拼完整字符串，分块读、分块传 |
| 导入大文件爆内存 | 16Mi 阈值 + 8Mi 上行块 | 文件切片，后台拼回，再分块合并 |
| 封面图一起加载 | 探针队列 + 可见优先 | 只先加载视口内，成功才提交 |
| 管理页重复排序/过滤 | `dataVersion` + 三段缓存 | 数据版本没变就复用视图数组 |
| 侧栏几千条卡 | 独立虚拟列表 + 头部裁剪 | 只保留活动窗口，上滚整页重建 |

## 3. 虚拟网格：不是“少渲染一点”，是四套坐标

详见 [03-virtual-grid.md](./03-virtual-grid.md)，这里只抓原理。

### 3.1 四套坐标

```text
视图坐标：数据在 viewItems 里的下标
槽位坐标：DOM 里第几个卡槽
窗口坐标：当前挂载的是哪一段
占位坐标：头部/尾部 padding 代表多少未挂载行
```

只要这四套坐标能互相换算，就可以“只挂窗口，其他用 padding 占位”。

### 3.2 为什么不能全量建 DOM

浏览器对每个节点都要做样式计算、布局、事件注册、内存分配。3 万张卡不是“3 万个 div”这么简单，每张卡还有封面、按钮、文字、视频元素。

全量建 DOM 的代价大致随 N 增长；滚动时每次布局还可能反复扫描整棵树。虚拟网格把活动 DOM 压到 `GRID_MOUNT_MAX`（默认 600），把“N 的代价”变成“窗口大小的代价”。

### 3.3 两段式渲染

`render()`：

```text
第一段：同步挂载 RENDER_CHUNK_SIZE 张，先让首屏有内容
第二段：剩余槽位在游离 fragment 里按时间预算分帧拼装
最后：一次挂载 fragment
```

为什么不是“每帧 append 几张”？因为容器每插入一次都可能触发一次布局；逐帧追加会让布局次数随 N 增长，最坏接近 O(N²)。两段式让容器只经历两次插入。

### 3.4 换壳与节点复用

- 槽位数超过 `RENDER_SHELL_SWAP_MIN`：先 O(1) 换空壳，再铺新内容；
- 新旧窗口重叠区按 `itemKey` **原节点搬运**，不重新克隆；
- 只有新跨入的边行才克隆骨架。

这像“换屏时只搬动可见的窗口，不是把整面墙的像素重新画一遍”。

### 3.5 快滚冻结与停稳收口

- 快滚期：冻结填充/降级，只在视口完全出窗时重挂；
- 滚轮平滑滚动达不到阈值：`settle-checker` 在静止一帧后补“丢积压 + 视口带区直填”；
- 程序化 `scrollTop` 写入必须 `noteProgrammaticScroll()`，否则会被误判为用户快滚。

目的：滚动时不要把主线程花在“预取未来可能看不到的卡”上；停稳后再补。

## 4. 数据层：把“扫全表”换成“走索引”

### 4.1 复合索引

```text
groupId_savedAt_id = [groupId, savedAt, awemeId]
```

- 第一段定位组；
- 第二段按保存时间排序；
- 第三段保证同毫秒记录全序唯一。

没有这个索引，组内分页就要先 `getAll` 再过滤排序；有了它，可以直接从“上一页最后一条”之后继续读。

### 4.2 Keyset 分页

```text
offset：跳过前 1000 条 → 数据增删会漂移
keyset：从上一页末键之后读 → 边界稳定
```

首页只取 600 条，但 `total` 告诉 UI 滚动条该多长；后续页到了再填。这样首屏不用等整组。

### 4.3 计数表

分组 tab 的数字不从分页响应反推，而是 `*_groups.count` 在写事务里维护。否则每次切组都要 count 全表。

### 4.4 作者数视图

“按作者作品数排序”需要先按作者聚簇，再在簇内按时间排。`author-views` 预计算作者顺序，用 token 绑定 `rev`：

- 索引键变了 → `rev` 推进 → 旧 token 失效；
- 续页读到旧 `rev` → `VIEW_EXPIRED` → 整轮重载；
- 只改内容不改索引键 → 不失效，按 id 回源取新内容。

## 5. 切组：清场 + 只取 page 0

详见 [05-group-switch.md](./05-group-switch.md)。核心是三个“不”：

1. **不在前端过滤全组**：IndexedDB 索引直接定位 groupId；
2. **不一次铺全组**：只取 page 0，总数只用于滚动高度；
3. **不同步拆大树**：换空壳，旧树空闲分批销毁。

代价是切组会短暂空白，而且不按组缓存数据；收益是内存不随“组数 × 每组万条”膨胀。

## 6. 任务层：单车道 + 占空比 + 安全点

### 6.1 单车道

`RequestGate` 让所有任务共享一条网络车道：

- 同优先级 FIFO；
- 交互式请求优先级更高，但也要排队；
- `interval` 控制“上一条开始到这一条开始”的最小间隔；
- 批次休息、限流退避在车道外等待。

### 6.2 占空比

达到批次大小（默认 40 个请求单元）后休息 10–20 秒。这不是“网络慢”，是主动降低请求密度，避免触发风控。

### 6.3 安全点

长任务只在 `waitForTurn` 和 `checkpoint` 挂起：

- 暂停：先 `flush()`，再停；
- 取消：已写部分保留，不回滚；
- 所有 sleep/请求都带 `signal`，能立即打断。

## 7. 消息与文件：64MiB 是硬边界

- `chrome.runtime` 单条消息硬上限 64MiB；
- 导出：`EXPORT_CHUNK_CHARS = 8Mi` 字符/块，`EXPORT_BATCH_KEYS = 500`；
- 导入：超过 `16Mi` 字符分块，每块 `8Mi`；
- 会话 5 分钟滑动过期；
- 后台不拼完整 JSON，options 只拼字符串 Blob。

这和串口升级固件一样：按块传、每块确认、失败可重试，不把整个镜像塞进一个缓冲区。

## 8. 媒体：先探针，后提交

- 封面/头像用 `new Image()` 离屏探针，成功才写入 `background-image`；
- 图片槽位一律 `div + background-image`，不用 `<img src>`；
- `createProbeQueue` 每帧有预算，**可见优先**：先派视口内目标，预取带只在本帧没有可见目标时放行；
- 可见性用 `IntersectionObserver` 集合 O(1) 查，不逐项 `getBoundingClientRect`；
- 失败共享 `mediaHealth` 熔断，避免对坏 URL 反复重试。

为什么不用 `<img src>`？因为 `<img>` 会自己发起加载、参与布局、失败时留下破图；`background-image` 更容易控制“探针成功才提交”。

## 9. 缓存：版本号是唯一失效判据

- `state.dataVersion`：域数据整体替换/追加时自增；
- `worksViewModel` 的 `base → sorted → view` 三段缓存都以它失效；
- 返回共享数组，调用方只读；
- `store.notify` 用 rAF 合帧，避免同一帧多次重渲；
- 静默操作自增 `dataVersion` 但不 notify，由调用方局部收口。

缓存的关键不是“存起来”，而是“知道什么时候不能再用”。版本号就是干这个的。

## 10. 优化的代价：别只讲收益

| 优化 | 收益 | 代价/风险 |
|---|---|---|
| 虚拟网格 | DOM 数量可控 | 坐标复杂，边界 bug 多 |
| 切组清场 | 点击立即响应 | 短暂空白，不缓存每组数据 |
| 计数表 | 读计数快 | 写事务必须维护，绕写会漂移 |
| 作者数视图 | 排序快 | token/rev 失效逻辑复杂 |
| 批次休息 | 降低限流 | 任务总时长变长 |
| 分块写 | 内存峰值低、可暂停 | 部分数据先落库，取消不回滚 |
| 探针队列 | 不浪费带宽 | 封面出现稍晚 |
| DNR 伪装 | 能直连 | 依赖浏览器规则，端点/头变化会失效 |

所以项目里很多“看起来绕”的代码，不是炫技，是在换一个更重要的指标：**交互延迟、内存峰值、可恢复性**。

## 11. 怎么测量，不要凭感觉

1. **Performance 面板**：录一次切组/滚动，看主线程有没有 >50ms 长任务。
2. **DOM 计数**：`document.querySelectorAll('.work-card').length`，确认不超过活动上限。
3. **Console 日志**：
   - `[DDM] grid load works/<groupId> (saved): N page(s) in Xms`
   - `[DDM] eager page over budget`
4. **IndexedDB 面板**：看索引是否存在、记录数、分组 count。
5. **Memory 面板**：切组多次后看堆是否持续增长。
6. **任务坞**：暂停/取消是否在合理时间内生效，已写数据是否保留。

优化前先记基线：首屏多少 ms、切组多少 ms、活动 DOM 多少、内存多少。改一个变量，再测一次。

## 12. 按场景查

| 场景 | 先看 |
|---|---|
| 首次进入域很慢 | `loadDomainData` 的 page 0、`gridSlots`、`GRID_FIRST_PAGE_SIZE` |
| 滚动卡/白屏 | `03-virtual-grid` 的窗口、占位、快滚、探针 |
| 切组卡 | `05-group-switch` 的清场、page 0、索引 |
| 搜索/排序卡 | `worksViewModel` 的三段缓存、`dataVersion` |
| 扫描慢/被限流 | `08-task-system` 的 RequestGate、批次休息、限流 |
| 导入导出失败 | `09-import-export` 的 64MiB/8Mi/16Mi 边界 |
| 封面加载慢 | `03` 的探针队列、`mediaHealth` |
| 侧栏滚动卡 | `07-options-ui` 的侧栏虚拟列表、头部裁剪 |

## 13. 自测：12 个问题

1. 为什么活动 DOM 上限能降低滚动成本？
2. 两段式渲染为什么比逐帧 append 好？
3. 切组为什么要先换空壳，而不是等新数据？
4. `groupId_savedAt_id` 相比 `getAll + filter` 省了什么？
5. 为什么分组计数不能从分页 `total` 反推？
6. `VIEW_EXPIRED` 为什么必须整轮重载？
7. `RequestGate` 的 `interval` 和批次休息分别控制什么？
8. 为什么暂停要先 `flush()`？
9. 导出为什么要按主键快照分块？
10. 导入大文件为什么要 16Mi 阈值和 8Mi 块？
11. 探针队列为什么要“可见优先”？
12. `dataVersion` 失效的缓存有哪些？

## 14. 代码索引

| 位置 | 作用 |
|---|---|
| `options/grids/virtual-grid.js` | 虚拟网格、窗口、占位、两段式渲染 |
| `options/grids/probe-queue.js` | 可见优先探针队列 |
| `options/core.js` | `loadDomainData`、`store`、视图缓存 |
| `background/data/domain-handlers.js` | keyset 分页、抽样 |
| `background/data/storage.js` | 索引、写事务、计数、`rev` |
| `background/tasks/request-gate.js` | 网络单车道 |
| `background/data/data-tools.js` | 导入导出分块 |
| `docs/09-invariants.md` | 性能相关不变量与陷阱 |
