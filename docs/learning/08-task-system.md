# 08 · 任务系统：队列、暂停、取消与限流

> 前置：[02-scan-favorites.md](./02-scan-favorites.md) 是一条具体扫描链；本篇讲所有任务共用的框架。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 为什么需要任务系统

一次扫描可能持续几分钟、发几百个请求。页面要能：

- 同时只跑一个重任务，避免十几条链路一起抢网络；
- 显示排队、进度、暂停、取消；
- 用户关页/刷新时，任务跟着结束；
- 暂停时先把已拿到的数据落库，不能丢；
- 遇到 429 时退避，而不是把账号打到限流。

这很像单片机里的“单任务调度器 + 状态机 + 看门狗”，只是任务对象变成了网络扫描。

## 2. TaskRegistry：全局单任务 + FIFO 队列

`background/tasks/task-registry.js`：

```text
start() → QUEUED → pump() → RUNNING → finish() → DONE / FAILED / CANCELLED
```

规则：

- 任意时刻只有一个 `RUNNING`；
- 队列上限 `MAX_QUEUE = 8`（含 active），超限 `start` 返回 `null`，路由回 `QUEUE_FULL`；
- 终态任务移出队列，保留最近 `FINISHED_KEEP = 5` 条供 `GET_TASK_STATE` 回看；
- `PAUSED` 不会被 `pump` 自动启动，必须显式 `RESUME_TASK`。

为什么限制队列长度？任务对象、进度快照、Port 绑定都占内存；无上限排队会让“关页取消”和状态查询越来越重。

## 3. 任务寿命 = 发起页寿命

任务通过 `task-control` Port 和发起它的管理页绑定：

```text
管理页打开 → 建 Port → 任务登记
管理页关闭/刷新 → Port 断开 → 该 Port 的任务全部取消
Service Worker 被回收 → Port 断开 → 同样取消
```

所以项目没有“跨页恢复”。重新打开页面再发起，就是一个新任务。

这不是偷懒：Service Worker 在 MV3 会被系统回收，内存里的任务状态本来就不可靠；把寿命绑定到页面，语义最清楚。

## 4. 暂停/取消：只在两个安全点挂起

每个任务循环只允许在两个位置挂起：

### 4.1 `waitForTurn(taskId)`

循环开始前等轮到自己：

- `QUEUED` 时挂起；
- 被取消时返回，循环用 `isCancelled` 退出。

### 4.2 `checkpoint(taskId, { onSuspend })`

每次迭代边界检查：

- 如果 `pauseRequested`：
  1. 先执行 `onSuspend()`（通常是 `writer.flush()`）；
  2. 任务置 `PAUSED`，释放 active；
  3. `pump` 下一个任务；
  4. 挂起等待 `RESUME` 或 `CANCEL`。

为什么只允许这两个点？如果任意 `await` 都能暂停，数据可能停在“请求已发出、还没落库”的中间态，恢复逻辑会非常复杂。固定安全点让“暂停”等于“把当前缓冲写完，然后停在迭代边界”。

### 4.3 所有等待都必须可打断

循环内的等待包括：

- 网络请求；
- 批次休息；
- 限流退避；
- 条间延迟。

统一用 `stopReason(taskId)` 判断 `CANCELLED` / `PAUSED`，用 `sleepWithKeepalive(ms, { shouldStop })` 每 250ms 检查一次；`RequestGate.acquire` 接受 `signal`，排队中被中断会立即摘票。

否则会出现“点了取消，但还在睡 20 秒”的假死。

## 5. 暂停与取消的区别

### 暂停

- `RUNNING`：置 `pauseRequested`，立即 abort 在途请求；循环在下一个 checkpoint 落库并让出；
- 恢复后**重发被中断的那一条**，索引不前进；
- `QUEUED`：直接置 `PAUSED`，保留原队位。

### 取消

- `queued / paused / running` 都可取消；
- 置 `cancelled`，立即中断在途请求；
- 循环在下一个检查点退出，走正常收尾：`writer.flush()` → 终态广播 → `TASK_DONE`；
- 已写入的部分保留，不回滚；
- 任务坞对支持 `partialOnCancel` 的族显示 `PARTIAL`。

一句话：**暂停是“先保存，再停”；取消是“保存已完成的，然后停”**。

## 6. RequestGate：网络单车道

任务可以排队，但网络请求严格单车道：

```js
const release = await gate.acquire({
  priority,   // 1 = 后台任务，2 = 交互式单条
  interval,   // 上一条请求开始到这一条开始的最小间隔
  stopReason,
  signal,
});
try {
  // fetch
} finally {
  release();
}
```

规则：

- 同优先级 FIFO；
- 交互式单条传 `interval: 0`，但仍要排队；
- 排队票据被 `signal` 中断时立即摘除；
- 批次休息、限流退避在车道外等待，不占请求位。

类比：所有任务共享一条串口总线。你可以把任务排队，但同一时刻只能有一个请求占用总线；等待重试的时候不要把总线占着。

## 7. 批次休息：主动降占空比

`utils.createRequestBatcher(kind)` 按“API 请求单元”计数：

| 任务 | 一个单元 |
|---|---|
| 扫描/入库 | 一页 = 1 |
| 取消 | 一条 = 1 |
| 校准 | 一位作者 = 2（profile + 作品首页） |

达到 `CONFIG.BATCH[kind].SIZE`（默认 40）后，在车道外休息 `PAUSE_MIN~PAUSE_MAX`（默认 10–20 秒）：

- 末批（`hasMore = false`）不休息；
- 休息可被暂停/取消立即打断；
- 每个任务 kind 各有一套配置。

这不是“网络慢”，而是主动控制请求占空比，降低触发风控的概率。

## 8. 限流：同一次请求的退避

`createRateLimitGuard`：

1. 识别 `RATE_LIMITED`、`HTTP 429`、`API_ERROR(...429)`；
2. 对同一次请求退避重试：5s → 10s → 20s（上限 30s）；
3. 每次命中立即 `TASK_PROGRESS { rateLimited:true }`，任务坞显示“已触发限流”；
4. 连续 `RATE_LIMIT_RETRY_MAX = 3` 次仍失败 → 抛 `RATE_LIMITED`，调用方按族语义中止；
5. 任意一次成功即复位计数；
6. 退避等待可被暂停/取消打断。

注意：是“同一次请求”重试，不是“跳过这条继续下一条”。跳过会让数据缺口悄悄扩大。

## 9. 分块确认写：不要攒一整个批次

长任务不把整批数据攒在内存里：

- 扫描/取消/作者入库每累计 `SCAN_CHUNK`（默认 200）条，走 `createScanWriter` 开一个事务 upsert；
- 暂停时先 `flush()` 当前缓冲，再让出；
- 丢失检测只在完整扫描终态执行；
- 分块确认写**禁止**产生“已取关/已取消”结论。

类比：固件升级按块写 Flash，每块写完确认；断电时已写块保留，不会把整个镜像回滚。

## 10. 事件顺序：`STORE_CHANGED` 必须先于 `TASK_DONE`

终态顺序是硬约束：

```text
数据落库
  → STORE_CHANGED（changed > 0 才发）
  → TASK_DONE
```

如果 `TASK_DONE` 先到，任务坞会显示“完成”，但管理页还没收到数据变更，用户会看到空网格或旧计数。`TASK_DONE` 必须晚于数据和广播。

## 11. 任务种类地图

| kind | 入口 | 说明 |
|---|---|---|
| `syncWorks` | `SYNC_WORKS`（domain=works） | 校准作品详情，update-only |
| `calibrateFavorites` | `SYNC_WORKS`（domain=favorites） | 校准点赞详情，update-only |
| `calibrateCollections` | `SYNC_WORKS`（domain=collections） | 校准收藏详情，update-only |
| `scanFavorites` | `FETCH_FAVORITES` | 扫描点赞列表 |
| `scanCollections` | `FETCH_COLLECTION` | 扫描收藏列表 |
| `syncFollowings` | `FETCH_FOLLOWING` | 扫描关注列表 |
| `calibrateFollowings` | `CALIBRATE_FOLLOWING(S)` | 重取关注作者 profile |
| `calibrateCandidates` | `CALIBRATE_CANDIDATE(S)` | 重取候选作者 profile |
| `importWorks` | `IMPORT_USER_WORKS` | 作者主页作品分页入库 |
| `importData` | `IMPORT_DATA` | 整域导入 |
| `cancelFavorites` | `CANCEL_FAVORITES` | 远端取消点赞 |
| `cancelCollections` | `CANCEL_COLLECTION` | 远端取消收藏 |

`exportData`、`batchDownload` 是管理页本地任务，不登记 background 队列，也不参与 `BUSY`。

## 12. 自测：读完应该能回答

1. 为什么只允许一个 `RUNNING`？
2. 为什么暂停只能在 `waitForTurn` 和 `checkpoint`？
3. 暂停和取消在“已写入数据”上有什么区别？
4. `RequestGate` 的 `interval` 和批次休息有什么区别？
5. 为什么限流要重试“同一次请求”，不能跳过？
6. `TASK_DONE` 为什么必须晚于 `STORE_CHANGED`？

## 13. 代码索引

| 位置 | 作用 |
|---|---|
| `background/tasks/task-registry.js` | 队列、状态机、Port、暂停/取消 |
| `background/tasks/request-gate.js` | 单车道、优先级、interval、signal |
| `background/tasks/scan-tasks.js` | 扫描/取消/校准循环 |
| `background/tasks/independent-tasks.js` | 独立模式任务循环 |
| `background/core.js` 的 `utils.*` | `sleepWithKeepalive`、批次器、限流器 |
| `options/components/task-dock.js` | 任务坞消费事件 |
| `docs/04-tasks.md` | 契约型任务表 |
