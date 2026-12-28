# 03 · 消息协议

## 1. 基本约定

- 所有扩展内通信都是一条普通对象：`{ type, ...payload }`。
- `background/main.js` 的 `App` 实例方法 `route()` 是唯一入口；未知 `type` 返回 `{ error: "Unknown message type: ..." }`。
- 处理器可以同步返回，也可以 `sendResponse`；路由层用 `utils.asyncHandler` 统一捕获异常。
- 失败响应形状：`{ error: "文本" }`；业务错误可能附带 `code`（如 `VIEW_EXPIRED`、`AUTHOR_VIEW_INCOMPLETE`）。
- `chrome.runtime` 单条消息（请求与响应同限）硬上限 64MiB。超过阈值的大文本必须分块，见 08 分册。

## 2. 数据读写

### 2.1 作品型三域（works / favorites / collections）

| 消息 | 载荷 | 响应 |
|---|---|---|
| `GET_WORKS` / `GET_FAVORITES` / `GET_COLLECTIONS` | `{ groupId?, page?, cursor?, ascending?, sort?, direction? }` | `{ [itemKey]: items, total?, hasMore?, nextCursor?, authorMeta? }` |
| `SAVE_WORKS` | `{ works: Work[] }` | `{ ok, added, updated, changed, total, groupName? }` |
| `DELETE_WORKS` / `DELETE_FAVORITES` / `DELETE_COLLECTIONS` | `{ awemeIds: string[] }` | `{ ok: true }` |
| `MOVE_WORKS` / `MOVE_FAVORITES` / `MOVE_COLLECTIONS` | `{ awemeIds, targetGroupId }` | `{ ok: true }` |
| `MOVE_WORKS_SPLIT` | `{ domain?, successIds, successGroupId, invalidIds, invalidGroupId, sourceGroupId? }` | `{ ok, successMoved, invalidMoved, skipped, patched }` |
| `GET_WORK_IDS` | `{ domain?, groupId, sort?, direction?, limit? }` | `{ ok, ids }`；带 `sort` 时附 `total` |
| `GET_WORKS_BY_IDS` | `{ domain, ids }` | `{ ids, items: [{ awemeId }] }` |
| `GET_WORK_PRESENCE` | `{ ids: string[] }` | `{ ok, works: string[], favorites: string[], collections: string[] }` |
| `GET_AUTHOR_WORK_GROUPS` | `{ uid }` | `{ ok, uid, total, groups: [{ id, name, count }] }` |

分页规则：

- 首页必须 `page: 0`；续页必须带 `cursor`（上一页的 `nextCursor`），二者不能同时缺省。
- `sort` 缺省或 `"saved"`：按 `savedAt` 降序；`ascending:true` 时按 `savedAt` 升序，从最旧一端开始。
- `sort:"authorCount"`：走后台作者视图；`direction` 为 `"asc" | "desc"`（缺省 `desc`），续页 `cursor` 是 `{ token, dir, ai, off }`。
- 首页响应附带 `total`（当前分组）；续页不附带。`hasMore` 为真时 `nextCursor` 必填。
- 作者域（followings / candidates）**单发全量**，不接受 `page`/`cursor`，传了会报 `AUTHOR_PAGING_UNSUPPORTED`。
- `GET_WORK_PRESENCE` 是 `GET_WORKS_BY_IDS` 的三域合批版：单个只读事务跨 works/favorites/collections 三表 `getKey`，响应按域分列命中主键（详情三钮 / 侧栏每页用），不物化记录。
- `GET_AUTHOR_WORK_GROUPS` 只服务侧栏作者头的「入库分布」：对作品域按 `groupId_uid_sort` 逐组 `count(range)`，不物化记录；`groups` 只含有记录的组（按条数降序，同数按名称升序），`total` 为该作者在作品域的记录总数。

### 2.2 作者域

| 消息 | 载荷 | 响应 |
|---|---|---|
| `GET_FOLLOWINGS` / `GET_CANDIDATES` | `{ groupId? }` | `{ followings: Author[] }` / `{ candidates: Author[] }` |
| `DELETE_FOLLOWINGS` / `DELETE_CANDIDATES` | `{ uids }` | `{ ok: true }` |
| `MOVE_FOLLOWINGS` / `MOVE_CANDIDATES` | `{ uids, targetGroupId }` | `{ ok: true }` |
| `MOVE_FOLLOWINGS_SPLIT` | `{ successIds, successGroupId, invalidIds, invalidGroupId, sourceGroupId? }` | `{ ok, successMoved, invalidMoved, skipped, patched }` |
| `MOVE_CANDIDATES_SPLIT` | `{ successIds, successGroupId, invalidIds, invalidGroupId, sourceGroupId? }` | `{ ok, successMoved, invalidMoved, skipped, patched }` |
| `GET_AUTHOR_UID_SETS` | 无 | `{ ok, followings: string[], candidates: string[] }`（主键统一转字符串，兼容历史数字主键） |
| `GET_AUTHOR_BY_UID` | `{ uid?, secUid? }`（至少其一） | `{ ok, followings: Author|null, candidates: Author|null }`（`uid` 统一字符串；单事务同查字符串/数字主键，未命中且有 `secUid` 时按主页标识兜底） |
| `PATCH_AUTHOR_STATS` | `{ uid, awemeCount?, lastUpdateAt? }` | `{ ok, patched }` |

关注域没有 `SAVE_FOLLOWINGS`：关注列表只由扫描/校准链路在 background 直接落库。

`PATCH_AUTHOR_STATS` 由侧栏作者头在作品型三域回写：关注/候选两域并行 update-only（作者不在该域即跳过，不凭空新增），`awemeCount` / `lastUpdateAt` 只增不减；真实写入才发 `STORE_CHANGED` 点载荷（≤8 条 upserts），作者域网格与其它 options 页原地更新卡片。

### 2.3 分组

| 消息 | 载荷 | 响应 |
|---|---|---|
| `GET_GROUPS` | `{ domain }` | `{ groups }` |
| `GET_DOMAIN_GROUPS` | `{ domain }` | `{ groups, counts, total }` |
| `ADD_GROUP` | `{ domain, name }` | `{ ok, group }` |
| `RENAME_GROUP` | `{ domain, groupId, newName }` | `{ ok }` |
| `DELETE_GROUP` | `{ domain, groupId }` | `{ ok }` |
| `REORDER_GROUPS` | `{ domain, groupIds }` | `{ ok }` |

`groups` 里的顺序必须经 `normalizeGroups`；固定分组（全部、未分组）不能被重命名或删除。

## 3. 扫描 / 校准 / 取消

| 消息 | 载荷 | 模式 | 说明 |
|---|---|---|---|
| `FETCH_FOLLOWING` | `{ secUid, taskId }` | 双模 | 扫描账号关注列表 |
| `CALIBRATE_FOLLOWING` | `{ uid, secUid, latestCreateTime? }` | 双模 | 侧栏单作者校准 |
| `CALIBRATE_FOLLOWINGS` | `{ groupId, taskId }` | 双模 | 顶栏按分组批量校准关注（校准分流，终态带 `batch` + 三桶字段） |
| `CALIBRATE_CANDIDATE` | `{ uid, secUid, latestCreateTime? }` | 双模 | 侧栏单候选校准 |
| `CALIBRATE_CANDIDATES` | `{ groupId, taskId }` | 双模 | 顶栏按分组批量校准候选（校准分流，终态带 `batch` + 三桶字段） |
| `FETCH_FAVORITES` | `{ secUid, persist, taskId }` | 双模 | 扫描账号点赞列表 |
| `FETCH_COLLECTION` | `{ persist, taskId }` | 双模 | 扫描账号收藏列表 |
| `SYNC_WORKS` | `{ awemeIds, domain?, taskId }` | 双模 | 重取已存作品详情（domain 缺省 works；点赞/收藏校准同链路） |
| `FETCH_WORKS_PAGE` | `{ secUid, cursor? }` | 双模 | 作者主页作品分页（不落库） |
| `IMPORT_USER_WORKS` | `{ secUid, taskId }` | 双模 | 作者主页作品批量入库 |
| `IMPORT_CANDIDATE` | `{ secUid }` | 双模 | 单作者收录候选池 |
| `CANCEL_FAVORITES` | `{ awemeIds, domain, taskId }` | 双模 | 批量取消点赞并删本地 |
| `CANCEL_COLLECTION` | `{ awemeIds, domain, taskId }` | 双模 | 批量取消收藏并删本地 |

`taskId` 由 options 预先生成并绑定控制端口；background 用它做任务登记、进度上报、取消与暂停。没有 `taskId` 的调用只适合单条短请求。

## 4. 单条反应与页面状态

| 消息 | 载荷 | 说明 |
|---|---|---|
| `SET_FAVORITES` | `{ awemeId, active, domain?, work? }` | 远端成功后才落库/删本地；`active:true` 必须带 `work` |
| `SET_COLLECTION` | `{ awemeId, active, domain?, work? }` | 同上 |
| `GET_RECORD_STATUS` | `{ awemeId?, uid? }` | `{ ok, work: { exists }, author: { uid, candidate } }`，只查主键 |
| `GET_SECURITY_STATUS` | 无 | 仅 Tab 模式：页面注入与签名能力状态 |
| `SET_MODE` | `{ independentMode }` | 队列非空返回 `BUSY` |

## 5. 凭据与配置

| 消息 | 说明 |
|---|---|
| `GET_COOKIE_INFO` / `REFRESH_COOKIE` | Cookie 原文与刷新 |
| `GET_BROWSER_FEATURES` / `REFRESH_BROWSER_FEATURES` | 浏览器指纹 |
| `CAPTURE_BROWSER_FEATURES` | 从抖音标签页采集并落库 |
| `GET_CACHE_TIMES` | 各凭据缓存时间 |
| `RESOLVE_SEC_UID` | 当前登录用户 sec_uid |
| `RESOLVE_USER_PROFILE` | `{ uid }`：数字 uid → 作者档案（profile/other 的 `user_id` 分支） |
| `RESOLVE_PROFILE_BY_UNIQUE_ID` | `{ uniqueId }`：抖音号 → 主页链接；免签免 Cookie |
| `RESOLVE_AUTHOR_STATS` | `{ secUid }`：侧栏作者头精准作品数；本身不落库（回写走 `PATCH_AUTHOR_STATS`） |
| `REFRESH_MSTOKEN` / `REFRESH_WEBID` | 单独刷新 msToken / webid |
| `GET_FAVORITE_GUARD` / `REFRESH_FAVORITE_GUARD` | 点赞签名材料状态/刷新 |
| `PUSH_FAVORITE_GUARD` | 页面就绪主动推送四项签名材料（打开抖音页自动刷新缓存） |
| `PUSH_MSTOKEN` | 页面请求 query 主动推送 msToken（`source: "page"`，不依赖 Cookie 权限） |
| `RELOAD_CONFIG` | 重新读取 `runtimeConfig` |

## 6. 导入导出

| 消息 | 载荷 | 响应 |
|---|---|---|
| `IMPORT_DATA` | `{ domain, text, taskId? }` 或 `{ domain, taskId?, transfer: { id, total, seq, text } }` | 小文件同步结果；作品域大文件返回任务 ack |
| `EXPORT_DATA` | `{ domain }` | `{ ok, exportId, total, header, footer? }` |
| `EXPORT_CHUNK` | `{ exportId, offset }` | `{ ok, text, next, done }` |
| `RESET_DOMAIN` | `{ domain }` | `{ ok }` |
| `BACKUP_RUN` | `{ domain? }` | `{ ok, at, done, failed, suspended }`；同步等到本轮结束才应答 |
| `BACKUP_GET_STATE` | 无 | `{ ok, enabled, running, pending, lost, lastBackupAt, counts, lastError, prefix }` |
| `BACKUP_ACK_LOST` | `{ domain }` | `{ ok }`；解除该域的丢库暂停 |
| `BACKUP_OUTPUT_CHANGED` | 无 | `{ ok, ...BACKUP_GET_STATE 应答 }`；输出目录选择/恢复默认/重新授权后调用，清失败退避并把各域标脏备一轮 |

作品型三域导入会登记 `importData` 任务；作者域导入保持同步响应。导出是只读操作，不参与任务互斥。

`BACKUP_RUN` 不看脏标记备全部域（缺省）或指定域。`done` 每项为 `{ domain, ok, count, file?, skipped?, target? }`（`skipped` = 空域无需写文件；`target` 为 `"download"` 或 `"dir"`，标明实际落点），`failed` 每项为 `{ domain, ok: false, error }`，`suspended` 是因疑似丢库被跳过的域。自动备份本身不登记任务、不参与 `BUSY`，详见 08 分册 §9。

SW 与离屏文档之间另有一条专用端口 `backup-writer`（`open` / `chunk` / `commit` / `release`，消息带作业 id）。它不是 `route()` 里的消息；其他上下文收到同名端口的连接应忽略。`commit` 可带 `gzip: true`（落盘前把分块文本压成 gzip，自动备份的 `.json.gz`）与 `prune: { prefix, domain, keep }`；离屏文档在自定义输出目录写完后直接清理该域旧备份并回 `{ saved: true }`，默认下载路径回 `{ url }` 供 SW 在下载历史里跟踪。

## 7. 任务控制

| 消息 | 载荷 | 响应 |
|---|---|---|
| `CANCEL_TASK` | `{ taskId }` | `{ ok }` |
| `PAUSE_TASK` | `{ taskId }` | `{ ok }` |
| `RESUME_TASK` | `{ taskId }` | `{ ok }` |
| `GET_TASK_STATE` | 无 | `{ tasks: TaskSnapshot[] }` |

`TaskSnapshot` 是非终态队列快照（按队列序，active 标记）加最近 5 个终态。`port` 字段被剥离。

## 8. 广播

background 主动发给所有扩展页面：

| 消息 | 载荷 | 语义 |
|---|---|---|
| `TASK_PROGRESS` | `{ taskId, kind, domain, processed, total, ... }` | 运行中进度 |
| `TASK_DONE` | `{ taskId, kind, domain, status, ... }` | 终态。必须在数据落库之后发；有 `STORE_CHANGED` 的族先广播后发；取消族以 `deletedIds` 收口（见下） |
| `TASK_QUEUE_CHANGED` | `{ tasks: TaskSnapshot[] }` | 队列登记/暂停/续跑/终态时重排任务坞 |
| `STORE_CHANGED` | `{ type, domain, upserts?, addedIds? }` | 数据变化；`changed > 0` 才发（批量取消族不发，见下） |
| `BACKUP_STATE` | 同 `BACKUP_GET_STATE` 的应答（另带 `type`） | 自动备份状态变化：一轮开始/结束、丢库判定、解除暂停 |

`STORE_CHANGED` 两种载荷：

- **点变化**：变化条数 ≤ `BROADCAST.UPSERTS_MAX`（默认 8），带 `upserts`（合并后的记录）与 `addedIds`。options 局部应用，不整域重载。
- **整域变化**：超过阈值，只发裸 `{ type, domain }`，options 重载该域。

**批量取消族（`cancelFavorites` / `cancelCollections`）例外收口**：

- 后台在终态先 `await writer.flush()` 确保 `deletedIds` 全部提交本地 IndexedDB，**不发送 `STORE_CHANGED`**，直接 `taskRegistry.finish` 并广播 `TASK_DONE`（带 `deletedIds` 已删 `awemeId` 字符串数组，`refreshed === deletedIds.length`）。这避免「先发无 id 裸 bulk 触发全库分页重拉、再本地摘卡」的重复劳动与顺序错乱。
- `options/main.js` 收到 `TASK_DONE` 时**先调 `storeSync.onTaskDone(message)`，再调 `taskDock.onDone(message)`**：
  - `onTaskDone` 仅处理当前视图域（非当前域不动 `state[domain]` 与 `authorViewOrder`，切域时从 IDB 重拉最新数据）；
  - 安全视图（普通排序，或 `authorCount` 已 `isAuthorViewPatchable()` 的可信完整视图）立即同步调用 `store.removeWorkRecordSilent`（后者 `preserveAuthorOrder: true` 保留作者序）与 `grid.removeItems` 原位摘卡，并通过注入的 `batch.pruneRemovedSelection` 只把已删 id 移出 `state.selectedIds`（失败保留项继续勾选）；
  - 非安全视图、`deletedIds` 缺失或超过 `CANCEL_LOCAL_MAX`（50000）时，登记一次整域刷新（`#bulkDomains` + `#ensureFlushEntry`），任务坞的 `settleWaiter`（`waitDomainSettled`）命中该 Promise，等刷新真正落笔后才翻终态并弹 toast；本地摘卡路径无待处理 flush，`waitDomainSettled` 立即 resolve。
  - 结果 toast 只由任务坞 `makeCancelKind` 的 `toast(d)` 统一弹一条（文案按 `done` / `cancelled` / `partial` / `failed` 区分，无「取消取消」叠词）；`batch` 不再挂 `onDone` 二次摘卡或二次弹窗。

## 9. Task 消息字段

### 9.1 kind

| kind | 入口 | 说明 |
|---|---|---|
| `syncWorks` | `SYNC_WORKS` | 校准作品详情；三桶：通过/失效/未完成 |
| `calibrateFavorites` | `SYNC_WORKS`（domain=favorites） | 校准点赞详情；三桶同作品 |
| `calibrateCollections` | `SYNC_WORKS`（domain=collections） | 校准收藏详情；三桶同作品 |
| `scanFavorites` | `FETCH_FAVORITES` | 扫描点赞 |
| `scanCollections` | `FETCH_COLLECTION` | 扫描收藏 |
| `syncFollowings` | `FETCH_FOLLOWING` | 扫描关注；完整扫描产出 `lostUids` |
| `calibrateFollowings` | `CALIBRATE_FOLLOWING(S)` | 关注作者统计校准；三桶：通过/失效/未完成（确认移入走 `MOVE_FOLLOWINGS_SPLIT`） |
| `calibrateCandidates` | `CALIBRATE_CANDIDATE(S)` | 候选作者统计校准；三桶：通过/失效/未完成（确认移入走 `MOVE_CANDIDATES_SPLIT`） |
| `importWorks` | `IMPORT_USER_WORKS` | 作者主页作品入库 |
| `importData` | `IMPORT_DATA` | 整域导入 |
| `cancelFavorites` | `CANCEL_FAVORITES` | 取消点赞 |
| `cancelCollections` | `CANCEL_COLLECTION` | 取消收藏 |

`exportData`、`batchDownload` 是 options 侧本地任务，不登记 background 队列。

### 9.2 常用进度字段

| 字段 | 含义 |
|---|---|
| `processed` | 已处理条目数（各族口径略有差异：扫描=已采集，校准=已判定，取消=已尝试） |
| `collected` | 扫描族已落库/已采集数 |
| `total` | 总数；扫描族可能随分页增长，作者入库是“约数” |
| `hasMore` | 扫描是否还有下一页 |
| `ok` / `failed` / `skipped` / `invalid` | 校准族的分桶 |
| `refreshed` | 真正刷新成功的条数 |
| `changed` | 内容真变化条数 |
| `rateLimited` | 当前是否处于限流退避 |
| `elapsed` | 已耗时（毫秒） |

终态 `TASK_DONE` 额外携带各族的结论字段：`saved`（扫描族 `{added, updated}`）、`lost`/`lostUids`（关注）、`invalidAwemeIds`/`failedAwemeIds`（作品型三域校准；作者域（关注/候选）校准复用同名字段，ID 为 uid：`failedAwemeIds` = 全部未通过（error + 账号级不可见），`invalidAwemeIds` = 账号级不可见子集）、`batch`（作者域校准按处理序的 uid 数组，任务坞据此切分三桶）、`deletedIds`（取消）、`added`/`updated`（导入）。

## 10. background → 抖音标签页

由 `identity/tab-bridge.js` 转发，`content.js` 再转给 `inject.js`：

| 消息 | 说明 |
|---|---|
| `FETCH_WORK_DETAIL` | 作品详情 |
| `FETCH_FOLLOWING_PAGE` | 关注列表分页 |
| `FETCH_PROFILE_OTHER` | 作者档案（profile/other） |
| `FETCH_WORKS_PAGE` | 作者主页作品分页 |
| `FETCH_FAVORITES_PAGE` | 点赞列表分页 |
| `FETCH_COLLECTION_PAGE` | 收藏列表分页 |
| `SET_ONE_FAVORITES` / `CANCEL_ONE_FAVORITES` | 单条点赞/取消 |
| `SET_ONE_COLLECTION` / `CANCEL_ONE_COLLECTION` | 单条收藏/取消 |
| `GET_SECURITY_STATUS` | 页面安全状态 |
| `REQUEST_CAPTURE_BROWSER_FEATURES` | 采集浏览器特性 |
| `CAPTURE_FAVORITE_GUARD` | 采集点赞签名材料 |
| `CANCEL_REQUEST` | 中断指定页面请求 |

每个转发都带 `requestId`；`tabBridge` 用超时和 `CANCEL_REQUEST` 双向收口。

## 11. content → background

| 消息 | 来源 | 说明 |
|---|---|---|
| `SAVE_WORKS` | 抖音标签页「保存」按钮 | 单条作品入库，返回 `groupName` 供 toast |
| `IMPORT_CANDIDATE` | 「收录候选」按钮 | 单作者入候选池 |
| `GET_RECORD_STATUS` | 页面按钮角标 | 30 秒短缓存 |
| `CAPTURE_BROWSER_FEATURES` | 页面材料采集 | 落 `chrome.storage.local` |
| `PUSH_FAVORITE_GUARD` | 页面材料就绪（`GuardPusher`） | 落 `favoriteGuard` / `favoriteGuardTime`，缺料/过期推送静默忽略 |
| `PUSH_MSTOKEN` | 页面请求 query（`MsTokenPusher`） | 落 `savedMsToken` / `savedMsTokenTime`，`source=page` |

## 12. 常见错误

| 错误 | 触发 | 处理 |
|---|---|---|
| `BAD_PARAMS` | 缺主键、缺分页参数、参数类型错误 | 修调用方 |
| `BAD_DOMAIN` | 域不支持该操作 | 检查 `DOMAIN_CONFIG` |
| `BAD_SORT` | 排序键非法 | 只允许 `saved` / `authorCount` |
| `AUTHOR_PAGING_UNSUPPORTED` | 给作者域传了分页参数 | 作者域单发全量 |
| `VIEW_EXPIRED` | 作者视图游标过期 | options 上抛由 `appShell` 退避重试（保留网格与选区），耗尽后降级 saved 分页 |
| `AUTHOR_VIEW_INCOMPLETE` | 作者计数与记录数不一致且重建失败 | 降级 saved 分页 |
| `BUSY` | 同域有任务、或队列非空时切模式 | 等任务结束 |
| `QUEUE_FULL` | 队列已满（8） | 稍后重试 |
| `NO_DOUYIN_TAB` / `NO_LISTENER` | Tab 模式没有可用页面 | 打开抖音标签页或改独立模式 |
| `IMPORT_*` | 导入校验失败 | 见 08 分册错误映射 |
| `EXPORT_SESSION_EXPIRED` | 导出会话超时（5 分钟滑动） | 重新导出 |
| `BACKUP_DISABLED` | 自动备份关闭时调 `BACKUP_RUN` | 先在设置页打开开关 |
