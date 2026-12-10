# 02 · 扫描一次点赞：任务队列、分块确认写和丢失结论

> 目的：以“扫描点赞”为例，理解长任务为什么不能写成 `for` 循环，以及“确认写”和“结论写”为什么要分开。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 要解决的问题

用户点“同步点赞”，期望：

- 把账号当前点赞列表拉下来，和本地 `favorites` 域对齐；
- 拉取过程中能看到进度，能暂停、继续、取消；
- 暂停后继续，不要从头再来；
- 取消或失败时，已经拉到的数据要保留；
- 只有**完整跑完**，才能判断“本地有、平台没有”的条目已经丢失；
- 上万条数据不能一次性塞进内存，也不能每来一条就写一次库；
- 不能把接口打爆，遇到限流要退避，但不能让任务看起来卡死。

这条链的核心不是“翻页”，而是：**把长任务的执行、落库、结论和 UI 生命周期拆开**。

## 2. 朴素方案为什么不够

- **一个 `while` 循环直接 `await` 到底**：无法暂停；取消只能等当前请求超时；页面关掉后任务状态消失，但后台可能还在跑。
- **每页 `mergeAndSave` 一次**：页数多时事务次数太多；如果每页都广播 `STORE_CHANGED`，管理页会连续整域重载。
- **全部拉完再一次性写**：内存峰值等于整个列表；中途失败全部丢；用户看不到“已经拿到多少”。
- **拉到一半就计算 lost**：没拉到的条目会被误判为“平台已删除”，这是最危险的错误。
- **暂停 = 直接 `return`**：恢复时没有游标、没有已写块，只能重头来。
- **取消 = 丢掉所有已拉数据**：用户白等，且远端与本地状态更不一致。

所以需要三层分离：

```text
任务层：谁在跑、能不能暂停/取消、什么时候轮到下一个
循环层：游标怎么推进、每页怎么处理、什么时候休息/退避
落库层：什么时候写、写多少、什么时候能下结论
```

## 3. 两种模式，一套壳

`FETCH_FAVORITES` 在 `background/main.js` 按模式分流：

```js
() => independentTasks.fetchFavorites(...)   // 独立模式
() => scanTasks.fetchFavorites(...)          // Tab 模式
```

两条实现不是各写一套完整逻辑，而是共用：

- `startScanTask()`：登记任务、立即 ack、等待队列轮次；
- `createScanWriter()`：分块确认写、`savedAt` 戳、丢失检测基准；
- `makeScanReporter()`：统一进度载荷；
- `finishScanTask()`：冲刷余块、判定取消/失败、结论写、终态广播、`TASK_DONE`。

差异收敛在注入点：

| 模式 | 取页 | 前置 | 解析 |
|---|---|---|---|
| Tab | `tabBridge.sendAsync("FETCH_FAVORITES_PAGE")` | 无 | 页面返回 `items/cursor/total/hasMore` |
| 独立 | `independentClient.request(CONFIG.API.FAVORITE)` | 解析 `secUid`、预热 ABogus、探测 webid | `formatWork(aweme_list)` |

`scan-tasks.js` 和 `independent-tasks.js` 的注释都明确写了：**取消/暂停/批次休息/限流语义改动必须两处同步**。这是当前架构的一个真实维护成本。

## 4. 任务生命周期：先排队，再执行

### 4.1 登记与 ack

`startScanTask()`：

```js
const task = taskRegistry.start({ taskId, kind, mode, domain, total });
if (!task) return null; // 队列满
sendResponse({ ok: true, requestId, taskId, total, status });
await taskRegistry.waitForTurn(task.taskId);
```

注意顺序：**先 ack，再等轮次**。这样管理页能立刻拿到 `taskId` 并建立任务坞行；如果等真正轮到才 ack，用户会以为点击没反应。

`TaskRegistry` 的约束：

- `MAX_QUEUE = 8`，包含 active；超过返回 `QUEUE_FULL`；
- 同一时刻只有一个 active 执行循环体；
- `queued` / `paused` 都保留在队列中；
- `FINISHED_KEEP = 5`，最近终态供 `GET_TASK_STATE` 回看；
- 控制端口 `task-control` 断开 = 页面关闭/刷新，绑定任务取消，避免“看不见但还在跑”。

### 4.2 两个挂起点

任务循环只允许在两个地方挂起：

1. `waitForTurn(taskId)`：循环开始前，排队或暂停时等轮次；
2. `checkpoint(taskId, { onSuspend })`：每次迭代边界，暂停请求在这里让出。

`checkpoint` 的 `onSuspend` 很关键：**暂停前先 `writer.flush()`**，把当前块落库，再置 `PAUSED`、释放 active，让队列下一个任务插队。

### 4.3 暂停与取消的区别

- **暂停**：`pauseRequested = true`，立即 abort 在途请求；循环收到 `PAUSED` 后回到 `checkpoint` 挂起；恢复时从同一游标/同一条重发。
- **取消**：`cancelled = true`，abort 在途请求；循环退出，走 `finishScanTask` 收尾，保留已写块，`TASK_DONE` 报 `cancelled: true`。
- **排队中暂停**：直接置 `PAUSED`，不会自动启动；`resume` 后保留原队位。
- **页面关闭**：端口断开触发 `cancel(taskId, "PAGE_CLOSED")`，不留静默任务。

暂停不是“杀掉循环再新建”，而是保留闭包现场（`cursor`、`writer`、`total`）挂起。这也是为什么任务状态只存在内存里：**任务寿命 = 发起页寿命**，明确不做跨页恢复。

## 5. 循环层：一页一页推进

Tab 模式 `#paginate` 的主循环可以简化为：

```text
writer.snapshot()
while (hasMore && !cancelled) {
  checkpoint(onSuspend: writer.flush)
  beginRequest() -> signal
  rateGuard.run(tabBridge.sendAsync(FETCH_FAVORITES_PAGE, { cursor, count }))
  parse items -> writer.add(item)
  hasMore = resp.hasMore
  cursor = resp.cursor
  report(total, hasMore)
  batcher.rest() 或随机延迟
}
finishScanTask()
```

几个容易忽略的点：

- **`snapshot()` 在 `try` 内**：IDB 异常也要走 `catch` 收尾，不能把任务留在 `RUNNING` 卡死 `isBusy` 门禁。
- **`beginRequest()` 的 signal**：取消/暂停会立即 abort；请求层不需要等 30s 超时。
- **`PAUSED` 不是失败**：`catch` 到 `PAUSED` 时 `continue`，恢复后从同一游标重发。
- **`CANCELLED` 要区分是不是本任务**：Tab 页面侧的中断可能是别的任务转发触发的，不能误杀；`isCancelled()` 只认本任务。
- **批次休息按请求计**：扫描一页算 1 次；校准一位作者算 2 次；限流重试不重复计。到阈值后 `sleepWithKeepalive` 暂停 10–20s，末批不休息。
- **限流背压**：`RATE_LIMITED` / 429 → 5s → 10s → 20s 重试同一次，连续 3 次熔断；退避期间 `rateLimited: true` 立即上报，任务坞不会看起来“卡住”。

## 6. 落库层：确认写与结论写

### 6.1 `createScanWriter`

`createScanWriter(domain)` 是扫描族的核心：

```js
{
  oldKeys, keys, stamps, chunk, idx, baseTime,
  snapshot(), add(item), flush(), lostIds()
}
```

- `snapshot()`：任务开始时取一次 `getAllKeys()`，作为丢失检测基准；记录 `baseTime`。
- `add(item)`：
  - 记录主键到 `keys`；
  - 分配 `savedAt = baseTime - idx++`，让 `savedAt` 降序等于平台列表序；
  - 放入 `chunk`，满 `SCAN_CHUNK`（默认 200）就 `flush()`。
- `flush()`：
  - 当前块单事务 `mergeAndSave`（作者域用 `mergeAndSaveAuthors`）；
  - 构建块戳表时从全局 `stamps` 摘除已写项，再传 `stamps` 并显式 `lost: false`；
  - **静默写**，不发 `STORE_CHANGED`；
  - 块记录本体在 `splice` 后释放，内存峰值 ≈ 一块 + 键集；如果事务失败，该块不写、任务按失败收尾，下一轮扫描重新收集。
- `lostIds()`：`oldKeys - keys`，只由调用方在**完整扫描终态**调用。

### 6.2 为什么“确认写”不能产生丢失结论

扫描到一半时，`keys` 只包含已经拉到的条目。此时算 `oldKeys - keys`，会把“还没拉到”误判为“平台已删除”。

所以：

- 分块 `flush` 只写数据，不产生结论；
- 暂停、取消、请求失败，都不调用 `lostIds()`；
- 只有 `hasMore: false` 正常收尾、且没有 `lastError`，才计算丢失；
- 完整扫描返回 0 条同样构成完整结论：账号确实没有点赞，存量全部判丢失。

这条规则在 `finishScanTask` 里体现为：

```js
const lostUids = !cancelled && !lastError ? writer.lostIds() : [];
```

### 6.3 终态收尾顺序

`finishScanTask` 的顺序：

1. `writer.flush()` 冲刷余块（取消/失败也保留已抓部分）；
2. `failed = !cancelled && Boolean(lastError)`；
3. 完整扫描才计算 `lostUids`；
4. `writer.changed > 0` → **裸** `STORE_CHANGED`（不带 id 集，万级 id 集会被 options 丢弃）；
5. `taskRegistry.finish()`；
6. `emitTaskDone()` 带 `processed/total/saved/lostUids`。

`TASK_DONE` 必须在数据落库和 `STORE_CHANGED` 之后。任务坞的 `FINISHING` 行会等对应域的 `StoreSync` flush 落笔，再释放行。

## 7. 管理页：任务坞只读消息

`options/components/task-dock.js` 不直接读 store，也不触发网格重渲。它只消费：

- `TASK_PROGRESS`：更新行首指标、限流瞬态；
- `TASK_QUEUE_CHANGED`：queued/running/paused 行重排、按钮状态；
- `TASK_DONE`：终态数字、toast、丢失条目移入“稍后删除”。

扫描终态的 `lostUids` 通过 `KIND_CONFIG.scanFavorites.pickTrashIds` 交给 `onTrash`，最终由 `DomainScanSync.moveLostToTrash()` 调 `moveWorkRecord(domain, lostIds, trashGroupId)`，再用 `batch.applyTrashMoveLocal` 做网格增量收口。**不是直接删除**，用户还能从“稍后删除”里恢复或确认清理。

## 8. 失败路径与边界

| 场景 | 当前行为 | 学习点 |
|---|---|---|
| 队满（已有 8 个非终态任务） | ack `QUEUE_FULL` | 任务坞提示，不创建行 |
| 排队中被取消 | `waitForTurn` 唤醒后退出，`TASK_DONE` 报 cancelled | 取消要能打断“还没开始”的任务 |
| 请求中暂停 | abort 在途请求，按 `PAUSED` 回到 checkpoint | 暂停不用等 30s 超时 |
| 暂停后恢复 | 从同一游标/同一条重发 | 不重置 writer，不重头扫 |
| 中途请求失败 | 保留已写块，`failed` 收尾，不出 lost | 部分数据不能当完整结论 |
| 取消 | 保留已写块，`cancelled` 收尾，不出 lost | 取消不等于回滚 |
| 完整扫描但 0 条 | 正常 done，存量全部 lost | 空列表也是完整结论 |
| 页面关闭 | 端口断开 → cancel | 不做跨页恢复 |
| 限流 | 5/10/20s 重试，连续 3 次熔断 | 退避要可取消/暂停 |
| 独立模式 403 sign invalid | 刷新 webid / 按新钟差重签一次 | 签名失败不是简单重试 |
| STORE_CHANGED 广播 | 仅终态一次裸载荷 | 万级 id 集不塞消息 |

## 9. 这条链里的优化措施

| 措施 | 解决的问题 | 代价 / 边界 |
|---|---|---|
| 分块确认写（200/块） | 内存峰值、事务次数、崩溃丢数据 | 块大小是运行时配置；导入另有块策略 |
| `savedAt = baseTime - idx` | 跨块保持平台列表序，不依赖块完成顺序 | 与普通保存的 `savedAt` 语义不同，只在扫描链路使用 |
| 静默写 + 终态一次广播 | 避免每页触发管理页整域重载 | 任务期间管理页看不到逐条变化，只看进度 |
| `snapshot()` 起始键集 | 丢失检测有稳定基准 | `getAllKeys` 对大域有一次成本 |
| 丢失检测只在完整终态 | 避免部分扫描误判 lost | 取消/失败不清理任何记录 |
| `waitForTurn` + `checkpoint` | 排队/暂停不占 CPU，不丢现场 | 任务寿命受页面寿命限制 |
| RequestGate 单车道 + 批次休息 | 不打爆接口，任务并行 ≠ 请求并行 | 交互式请求可能被后台任务排队 |
| 限流退避 + `rateLimited` 进度 | 避免看起来卡死 | 连续 3 次熔断，剩余条目跳过 |
| 裸 bulk 广播 | 消息体积可控 | 管理页只能整域重载，不能点更新 |

## 10. 怎么验证

1. 打开管理页，进入点赞域，点“同步点赞”。
2. 观察任务坞：`queued → running`，进度逐页增长。
3. 点“暂停”：行变 `PAUSED`；再点“继续”，确认从原进度继续，不是从 0。
4. 再点“取消”：确认已扫部分仍在，任务终态是 `已取消`，没有“已取消 N 个”的丢失数字。
5. 完整跑完一次：确认终态出现“已取消 N 个”（如果有丢失），丢失条目进入“稍后删除”分组，而不是直接消失。
6. 在 `background/tasks/scan-tasks.js` 的 `finishScanTask` 打断点，检查：
   - `writer.changed` 是否为 0；
   - `lostUids` 是否只在 `!cancelled && !lastError` 时计算；
   - `STORE_CHANGED` 是否只发一次。
7. 在 `TaskRegistry.checkpoint` 打断点，暂停时观察 `onSuspend` 是否先 `flush`，再置 `PAUSED`。
8. 打开 DevTools → Application → IndexedDB，确认暂停/取消后已写块仍在，未写块没有出现半条记录。

## 11. 留给自己的问题

- `createScanWriter` 在调用 `mergeAndSave` 前就从全局 `stamps` 摘除当前块；如果事务失败，块戳表已丢、块记录也已 `splice`。当前策略是任务失败收尾、下一轮重收；如果未来要做块级重试，是否需要保留失败块的现场？
- `lostIds()` 只比较主键集，不比较内容。平台条目还在但内容变了，算“更新”不算“丢失”，这是正确的；但如果平台把条目移到别的账号/权限不可见，主键消失就会被判丢失。是否需要区分“不可见”和“已删除”？
- 任务状态只存在内存，页面刷新就取消。对长扫描来说，用户误刷新代价很大；是否值得做跨页恢复？当前明确不做，说明复杂度/一致性成本更高。
- Tab 和独立两套循环壳注释要求“语义改动必须两处同步”，这是重复实现的典型风险。未来是否值得抽 `runPagedScan`？注释说需要专项回归，说明现在还没到时机。
- 扫描期间管理页只看到进度，看不到逐条新增；终态才整域重载。对“想边扫边看”的用户，是否需要节流点更新？当前选择正确性优先。

## 12. 关键代码索引

| 位置 | 作用 |
|---|---|
| `background/main.js` `FETCH_FAVORITES` 路由 | 按模式分流到独立/Tab 实现 |
| `background/tasks/scan-tasks.js` `ScanTasks.fetchFavorites` / `#paginate` | Tab 模式分页循环 |
| `background/tasks/independent-tasks.js` `fetchFavorites` / `runIndependentScan` | 独立模式分页循环、webid 预热 |
| `background/tasks/scan-tasks.js` `startScanTask` / `makeScanReporter` / `finishScanTask` | 双模共用任务壳 |
| `background/tasks/scan-tasks.js` `createScanWriter` | 分块确认写、savedAt 戳、丢失检测 |
| `background/tasks/task-registry.js` `TaskRegistry` | 队列、暂停/继续/取消、端口生命周期 |
| `background/tasks/request-gate.js` `requestGate` | 全局请求车道 |
| `background/core.js` `utils.createRequestBatcher` / `createRateLimitGuard` | 批次休息、限流退避 |
| `options/sync/domain-scan-sync.js` `syncDomain` / `moveLostToTrash` | 启动扫描、丢失条目移入“稍后删除” |
| `options/components/task-dock.js` `KIND_CONFIG` / `TASK_PROGRESS` | 任务坞展示与终态收口 |
