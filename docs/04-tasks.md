# 04 · 任务系统

## 1. 任务清单

| kind | 入口消息 | 说明 |
|---|---|---|
| `syncWorks` | `SYNC_WORKS` | 重取已存作品详情，三重结果：通过 / 失效（详情为空）/ 未完成（请求异常） |
| `scanFavorites` | `FETCH_FAVORITES` | 扫描账号点赞列表，落 favorites 域 |
| `scanCollections` | `FETCH_COLLECTION` | 扫描账号收藏列表，落 collections 域 |
| `syncFollowings` | `FETCH_FOLLOWING` | 扫描账号关注列表，落 followings 域；完整扫描产出 `lostUids` |
| `calibrateFollowings` | `CALIBRATE_FOLLOWING(S)` | 重取关注作者 profile，更新作品数与最近更新时间 |
| `calibrateCandidates` | `CALIBRATE_CANDIDATE(S)` | 重取候选作者 profile |
| `importWorks` | `IMPORT_USER_WORKS` | 作者主页作品分页入库 |
| `importData` | `IMPORT_DATA` | 整域导入（作品型三域） |
| `cancelFavorites` | `CANCEL_FAVORITES` | 远端取消点赞并删本地 |
| `cancelCollections` | `CANCEL_COLLECTION` | 远端取消收藏并删本地 |

`exportData`、`batchDownload` 是管理页本地任务，不登记 background 队列，也不参与 `BUSY` 判定。

## 2. 状态机

```
start() → QUEUED ──pump──> RUNNING ──finish──> DONE / FAILED / CANCELLED
              │                │
              │ pause          │ pause
              ▼                ▼
           PAUSED <──────── PAUSED ──resume──> QUEUED（保留原队位）
```

- **全局单任务 + FIFO 队列**：任意时刻只有一个 `RUNNING`。队列上限 `MAX_QUEUE = 8`（含 active），超限 `start` 返回 `null`，路由回 `QUEUE_FULL`。
- 终态任务移出队列，保留最近 `FINISHED_KEEP = 5` 条供 `GET_TASK_STATE` 回看。
- `PAUSED` 不会被 `pump` 自动启动，只能被 `RESUME_TASK` 显式唤醒。
- 任务寿命 = 发起页寿命：控制 Port 断开（关页/刷新/SW 回收）即取消该 Port 绑定的全部任务。
- 同域不限制排队；同一时刻只有一个 active，所以同域任务自然串行。

## 3. 循环接入点

每个任务循环只允许在两个位置挂起：

1. **`waitForTurn(taskId)`**：循环开始前等待轮到自己。`QUEUED` 时挂起；被取消时返回，循环用 `isCancelled` 退出。
2. **`checkpoint(taskId, { onSuspend })`**：每次迭代边界。若 `pauseRequested`：
   - 先执行 `onSuspend()`（通常是 `writer.flush()`）；
   - 任务置 `PAUSED`，释放 active，`pump` 下一个任务；
   - 挂起等待 `RESUME` 或 `CANCEL`。

循环内的所有等待（请求、批次休息、限流退避、条间延迟）都必须能被打断：

- `stopReason(taskId)` 返回 `"CANCELLED"` / `"PAUSED"` / `""`；
- `sleepWithKeepalive(ms, { shouldStop })` 每 250ms 检查一次；
- `RequestGate.acquire` 接受 `signal`，排队中被中断会立即摘除票据。

## 4. 暂停与取消

### 暂停

- `RUNNING`：置 `pauseRequested`，立即 `abort` 在途请求；循环在下一个 checkpoint 落库并让出。恢复后**重发被中断的那一条**（索引不前进）。
- `QUEUED`：直接置 `PAUSED`，不执行循环体；恢复后保留原队位。

### 取消

- `queued / paused / running` 都可取消。
- 置 `cancelled`，立即中断在途请求；active 让出并启动队首。
- 循环在下一个检查点退出，走正常收尾：`writer.flush()` → 终态广播 → `TASK_DONE`。
- 已写入的部分保留，不回滚。终态 `cancelled`；任务坞对支持 `partialOnCancel` 的族显示 `PARTIAL`。

### 重新开始

没有“跨页恢复”。页面刷新/关闭后任务取消，重新发起就是新任务。

## 5. RequestGate（全局请求车道）

任务可以并行排队，但**网络请求严格单车道**：

- `RequestGate.acquire({ priority, interval, stopReason, signal })` 返回 `release`，网络往返结束后必须 `finally` 调用。
- 优先级：`1 = 后台任务`，`2 = 交互式单条`；同优先级 FIFO。
- `interval` 是“上一条请求开始到这一条开始”的最小间隔；交互式单条传 0，但仍排队。
- 排队票据被 `signal` 中断时立即摘除；队首票据被摘除会重排计时器。
- 批次休息、限流退避都在**车道外**等待，不占请求位。

## 6. 批次休息

`utils.createRequestBatcher(kind)` 按 API 请求单元计数：

| 任务 | 一个单元 |
|---|---|
| 扫描 / 入库 | 一页 = 1 |
| 取消 | 一条 = 1 |
| 校准 | 一位作者 = 2（profile + 作品首页） |

达到 `CONFIG.BATCH[kind].SIZE`（默认 40）后，在车道外休息 `PAUSE_MIN~PAUSE_MAX`（默认 10~20 秒）：

- 末批（`hasMore = false`）不休息；
- 休息可被暂停/取消立即打断；
- 批次配置来自 `shared/runtime-defaults.js`，9 个 kind 各一套。

## 7. 限流

`utils.createRateLimitGuard({ shouldStop, onRateLimited, max })`：

1. 识别 `RATE_LIMITED`、`HTTP 429`、`API_ERROR(...429)`。
2. 对**同一次请求**退避重试：5s → 10s → 20s（上限 30s）。
3. 每次命中立即 `TASK_PROGRESS { rateLimited:true }`，任务坞显示“已触发限流”。
4. 连续 `RATE_LIMIT_RETRY_MAX = 3` 次仍失败 → 抛 `RATE_LIMITED`，调用方按族语义中止。
5. 任意一次成功即复位计数。
6. 退避等待可被暂停/取消打断。

## 8. 分块确认写与结论写

长任务不把整批数据攒在内存里：

- **确认写**：扫描/取消/作者入库每累计 `CONFIG.SYNC.SCAN_CHUNK`（默认 200）条，走 `createScanWriter` 开一个事务 upsert；`syncWorks` 同样按块，但只用 `patchWorks` 做 update-only 补丁。
- **checkpoint 落库**：暂停时先 flush 当前缓冲，再让出。
- **丢失检测**：只在完整扫描的终态执行。分块确认写禁止产生丢失结论；取消/暂停的部分扫描不产出“已取关/已取消”结论。
- **同步（syncWorks）** 用 `patchWorks`，只更新已有记录；删除永远赢，旧记录不存在就跳过。
- **整域导入** 按文件块解析、逐块合并，块边界就是 checkpoint；取消保留已写入部分。

## 9. 各族链路要点

### 9.1 扫描族（关注 / 点赞 / 收藏）

1. 校验凭据/页面能力。
2. `TaskRegistry.start` 登记，`waitForTurn`。
3. 逐页请求，`createScanWriter` 分块确认写。
4. 每页后：批次计数、条间延迟、`checkpoint`。
5. 完整结束：flush → 丢失检测（仅 followings 和完整扫描）→ 终态广播 → `TASK_DONE`。
6. 取消/失败：flush → 保留已写 → 不发丢失结论。

关注扫描的 `savedAt` 由任务级 `baseTime - 全局下标` 预分配，保证跨块顺序等于主页关注序。

### 9.2 校准族（关注 / 候选）

每位作者：

1. 取 profile（作品数、昵称、头像）。
2. 取作品第一页，计算 `max(create_time)` 作为 `lastUpdateAt`。
3. `patchAuthors` 字段级更新；单条失败静默跳过，保留旧值。

批量校准从当前分组取作者列表；作品校准（`syncWorks`）从作品域取 id 批次。

### 9.3 `syncWorks`

- 输入一批 `awemeIds`，逐条取详情。
- 通过：`patchWorks` 更新；失效：详情为空，计入 `invalidAwemeIds`；请求异常：计入 `failedAwemeIds`，留在源组。
- 终态后由管理页确认是否把“通过/失效”分别移入两个目标分组（`MOVE_WORKS_SPLIT`）。

### 9.4 取消族

- 逐条调用远端取消接口，成功后删本地记录。
- 每条独立计数；失败保留本地记录，`failedAwemeIds` 供重试。
- 已删除部分不回滚。

### 9.5 作者作品入库 `importWorks`

- 按 `secUid` 拉作者主页作品分页，逐页 `mergeAndSave` 到 works 域。
- 首页 `total` 是平台约数，任务坞显示“/ 约 N”。
- 取消保留已入库部分。

### 9.6 整域导入 `importData`

- 传输/解析在 options 弹窗完成；登记任务坞后才开始落库。
- background 按 `IMPORT_CHUNK` 解析并合并，块边界 checkpoint。
- 终态 `added / updated / invalid`；取消保留已写。
- 与同域扫描/同步互斥（`isBusy(domain)` 返回 `BUSY`）。

## 10. 任务坞契约

- 只消费 `TASK_PROGRESS` / `TASK_DONE` / `GET_TASK_STATE` / `TASK_QUEUE_CHANGED`，不写 store、不触发网格重渲。
- 每个 kind 有独立文案模板（`KIND_CONFIG`）：行首指标、终态摘要、toast。
- 终态行保留到用户点“关闭”；非终态行受队列生命周期管理。
- 暂停行显示最后一次进度快照；不要用终态字段去读暂停行。
- `FINISHING` 行等待本域整域重载落笔后才出现“稍后删除/关闭”按钮（`taskDock.setSettleWaiter`）。

## 11. 新增任务清单

1. 在 `background/tasks/` 写循环，接入 `waitForTurn` + `checkpoint`。
2. 在 `TaskRegistry.start` 传入新的 `kind`；在 `shared/runtime-defaults.js` 的 `BATCH_KINDS` 加批次键。
3. 路由表加消息；需要模式分流则走 `App.#byMode`。
4. `task-dock.js` 的 `KIND_CONFIG` 加文案；如需新进度字段，加入 `PROGRESS_FIELDS` / `DONE_FIELDS`。
5. 在 03 分册登记消息与 kind。
6. 确认取消/暂停语义：哪些数据保留、是否产出丢失结论、是否需要确认移入。
