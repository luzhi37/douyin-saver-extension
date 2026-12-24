# 08 · 导入与导出

## 1. 文件格式

`schemaVersion: 2`，**只认 2**。v1 的 `likes` / `favorites` 键位已废弃，旧文件返回 `IMPORT_SCHEMA_UNSUPPORTED`。

```json
{
  "schemaVersion": 2,
  "domain": "works",
  "exportedAt": "2026-12-10T08:00:00.000Z",
  "works": [
    {
      "awemeId": "...",
      "type": "video",
      "nickname": "...",
      "uid": "...",
      "...": "完整记录字段"
    }
  ],
  "groups": [
    { "id": "all", "name": "全部", "fixed": true },
    { "id": "uncategorized", "name": "未分组", "fixed": true },
    { "id": "custom_...", "name": "自定义", "order": 2 }
  ]
}
```

记录数组的键由 `itemKey` 决定：

| 域 | itemKey |
|---|---|
| works | `works` |
| favorites | `favorites` |
| collections | `collections` |
| followings | `followings` |
| candidates | `candidates` |

## 2. 导出

### 2.1 会话式分块

单条 `chrome.runtime` 消息硬上限 64MiB。导出不在 SW 里拼完整文本：

1. `EXPORT_DATA { domain }` 建立会话：`getAllKeys` 取主键快照、读分组，返回 `{ exportId, total, header, footer }`。
2. options 顺序调 `EXPORT_CHUNK { exportId, offset }`，每块返回 `{ text, next, done }`。
3. options 把 `header + 各块 + footer` 顺序拼接后写出：默认拼成 Blob 走 `<a download>` 落到浏览器「下载」目录；设置了自定义输出目录时改为直接写进该目录（同名覆盖），见 §10。

约束：

- 会话 5 分钟滑动过期（`TRANSFER_SESSION_TTL`），过期返回 `EXPORT_SESSION_EXPIRED`。
- 每块按 `EXPORT_BATCH_KEYS = 500` 逐批 `getBatch`，累计到 `EXPORT_CHUNK_CHARS = 8Mi` 字符即停。
- 快照后已被删除的键跳过，但游标仍按键序号推进。
- 首个非空块由 `emitted` 判定是否加前导逗号——快照头部键可能全被删除。
- 文件与 `JSON.stringify(obj, null, 2)` 逐字节一致，同版文件可互导。

### 2.2 导出是只读操作

导出不登记任务、不参与 `BUSY`、不广播 `STORE_CHANGED`。管理页把导出显示为本地任务只是为了展示传输进度。

## 3. 导入

导入接受两种文件：手动导出的明文 `.json`，以及自动备份的 `.json.gz`（§9）。`.json.gz` 按 gzip 魔数（`1F 8B`）识别，在 options 侧用原生 `DecompressionStream("gzip")` 解压回 JSON 文本后，走与 `.json` 完全相同的下方管线（分块阈值按解压后的字符数判定）；解压失败提示「文件解析错误：压缩备份解压失败」。**不**新增后台消息或导入校验分支。

### 3.1 小文件

`IMPORT_DATA { domain, text, taskId? }`：

- 解析、schema 校验、域校验、空数据校验都在 background 完成。
- 作者域（关注/候选）同步合并（`lost:false`，只 upsert 不产丢失结论也不删除本地多余作者），直接返回 `{ ok: true, added, updated, invalid }`（`invalid` 为无 `uid` 的无效条目数）。
- 作品型三域登记 `importData` 任务，**先 ack 再落库**；进度/终态走任务坞。

### 3.2 大文件分块上行

文件字符数 > `IMPORT_TRANSFER_THRESHOLD = 16Mi`：

1. options 用 `FileReader` 按 `IMPORT_TRANSFER_CHUNK = 8Mi` 字符切片，逐块发送 `{ domain, taskId?, transfer: { id, total, seq, text } }`。
2. background 按 `id` 建缓冲；`seq = 0` 初始化；重复块忽略。
3. 收齐后拼回全文，交给同一条 `import()` 路径；解析、对账、分块落库全部不变。
4. 缓冲 5 分钟过期，返回 `IMPORT_TRANSFER_EXPIRED`；每块都过 `BUSY` 守卫，中途同域起任务会让后续块失败，options 中止并清缓冲。

### 3.3 校验与错误

| 错误 | 含义 |
|---|---|
| `IMPORT_PARSE_FAILED` | JSON 解析失败 |
| `IMPORT_SCHEMA_UNSUPPORTED` | 不是 `schemaVersion: 2` |
| `IMPORT_DOMAIN_MISMATCH` | 文件 `domain` 与当前导入域不一致 |
| `IMPORT_EMPTY` | 该域记录数组为空 |
| `IMPORT_TRANSFER_EXPIRED` | 分块缓冲过期 |
| `BUSY` | 同域有任务在跑 |
| `QUEUE_FULL` | 任务队列已满（8） |

跨域备份不允许“靠 itemKey 撞名”落库；`domain` 必须严格匹配。

## 4. 分组对账

导入的分组以本地为权威，文件只提供 id/名称映射与新组：

1. 本地分组先经 `normalizeGroups` 还原 `order` 序（IDB `getAll` 是主键序，直接用会让自定义分组按 UUID 字典序重排）。
2. 固定分组（all / uncategorized）不参与对账。
3. 文件组 id 已存在 → 直接映射。
4. id 不存在但名称已存在 → 映射到本地同名组（避免“同名两组”）。
5. 都不存在 → 追加新组，`order` 排在所有既有分组之后。
6. 记录的分组 id 无法映射 → 回落默认组，并**丢弃 `groupUpdatedAt`**；否则一条指向不存在分组的记录会以新时间戳把本地记录从用户分组拽回默认组。

## 5. 合并语义

作品型三域：`mergeAndSave(..., { source:"import", fileAt })`。

- 内容按 `updatedAt` 取较新；本地有戳、文件无戳 → 本地；本地无戳、文件有戳 → 文件；双方无戳 → 来值优先。
- 文件记录缺 `updatedAt` 时用 `exportedAt` 兜底。
- `savedAt` 恒本地优先：导入不会把已有记录顶到列表最前。
- 分组只有文件 `groupUpdatedAt` 严格更新时才接管。
- 播放链接长效优先，导入的短效 CDN 链不会覆盖本地长效链。

作者域：`mergeAndSaveAuthors(..., { source:"import", fileAt, lost: false })`。

- `awemeCount` / `lastUpdateAt` 为 0 时保留旧值。
- `calibrateStatus` / `calibrateDetail` / `calibratedAt` 仅文件自带合法状态时覆盖，否则保留本地；两侧都没有时不落键。
- 关注与候选域导入统一 `lost:false`：只合并 upsert，不读全表键集算丢失差集、不删除文件之外的本地作者。
- 响应精确只回传前端展示的 `{ ok, added, updated, invalid }`，不携带 `written` / `addedIds` / `lostUids` / `total`。

## 6. 任务与进度

作品型三域导入登记 `importData`：

- 先校验（解析/域/空数据/队列），全部通过才登记任务；校验失败不产生任务坞行。
- `start` 前重查 `isBusy(domain)`，收窄解析期间同域任务入队的竞态。
- 逐块 `mergeAndSave`，块大小 `importChunkSize`（默认 500），块边界即 checkpoint，每块自提交，暂停无需 flush。
- 进度：`processed / total / added / updated / invalid`。
- 终态：`STORE_CHANGED`（裸 bulk）先于 `TASK_DONE`；`added + updated > 0` 才广播。
- 取消：保留已写入块，终态 `cancelled`，任务坞显示 PARTIAL。
- 异常：必须 `finish`，否则 RUNNING 泄漏会永久卡死 `isBusy`。

## 7. 重置

`RESET_DOMAIN { domain }`：

- 清空该域数据表。
- 分组重置为默认两组，`resetCounts:true`，分组计数归零。
- 作者计数表在同一事务清空。
- 不触碰其它四域。

## 8. 不变量

1. 只接受 `schemaVersion: 2`，不写向后兼容分支。
2. 导入域必须与文件 `domain` 一致。
3. 解析/校验在 background；options 不解析大文件。
4. 超过 16Mi 字符必须分块，单块 ≤ 8Mi 字符，避免 64MiB 消息上限。
5. 导入不改变已有记录的 `savedAt`；分组只由 `groupUpdatedAt` 决定。
6. 任务登记后任何路径都必须 `finish`，且 `STORE_CHANGED` 先于 `TASK_DONE`。

## 9. 自动备份

主库不动（仍是 IndexedDB）。自动备份是一条**只读旁路**：数据变化后把五个数据域按 §1 的格式序列化，经 gzip 压缩后写到输出目录（默认浏览器「下载」目录；设置页可选自定义文件夹，见 §10），文件名 `备份-<domain>-<YYYY-MM-DD>.json.gz`，解压后与管理页手动导出逐字节同构，恢复走 §3 的导入（自动识别并解压）。手动导出保持明文 `.json` 不变。

### 9.1 触发与调度

- **标记入口在存储层**：`storage.putBatch / patchBatch / deleteBatch / clear` 与 `putGroups` 实际落库后经 `setWriteListener` 通知 `BackupManager`。写入只有这一个入口，任何写都绕不过。`patchBatch` 全部跳过（内容无变化）的一轮不通知；作者数表不在备份范围。
- **只备脏域**，每个域单独计时，满足安静期条件即备：距最后一次写入满 `backupQuietSec`（默认 60 秒），且该域无未结束任务。
- **长任务写入期避让**：自动轮在调度（`#dueAt`）与逐域写盘前检查 `taskRegistry.isBusy(domain)`（该域是否存在 `QUEUED` / `RUNNING` / `PAUSED` 非终态任务，导入在块边界 `checkpoint` 暂停且未 `finish` 也算 busy）。busy 域本轮跳过、**欠账保留在 `dirty` 与 `pending`** 不清除，排至 `BUSY_RECHECK_MS`（5 秒）后复查；任务 `finish` 且安静期满足后立即落盘。手动「立即备份」（`force: true`）对非 `lost` 域不避让 busy，按显式操作照常执行。
- **单飞与手动 force 合并补跑**：
  - 非 force 调用在一轮进行中到达时复用同一轮 Promise，不多跑。
  - 手动立即备份（`BACKUP_RUN` → `run({ force: true })`）在一轮进行中到达时不丢弃：合并登记为一轮补跑（多个并发 force 请求合并成一次，目标域取并集；任一次未指定 `domains` 则视为全部可导出域），当前轮结束后紧接着补跑一轮。各调用方拿到自己所属轮的 Promise 与结果（复用方拿到补跑轮结果）；补跑轮期间不穿插 `running: false` 广播，整批跑完后统一排程并广播 `running: false`。
- 空域且分组仍是默认两组时不写文件。
- 默认值是初始值而非用户选择；开关（`backupEnabled`）与两个参数（`backupQuietSec` / `backupKeep`）都在设置页「数据管理 → 自动备份」。
- **不登记 `TaskRegistry`、不参与 `BUSY`、不广播 `STORE_CHANGED`**（与 §2.2 同理）。

### 9.2 持久化与冷启动

`chrome.storage.local.backupState`：`{ seen, pending, lastBackupAt, counts, lost, lastError }`。

- `pending` 是欠账（域 → 最后写入时刻），在「干净 → 脏」时立即落盘。SW 被回收后定时器消失，冷启动按欠账补跑，所以不需要 `alarms`。
- 等待期间用 `chrome.storage.local.get("keepalive")` 保活（与 `TaskRegistry` 同一手法）。
- 首次运行（`seen` 为假）没有条数基线：不做丢库判定，立即整体备一轮。

### 9.3 落盘：为什么经过离屏文档

扩展的 Service Worker 做不了两件事（2026-12-20 在 Edge 159 实测）：没有 `URL.createObjectURL`；调用 `chrome.downloads.download` 时 `filename` 被忽略——`blob:` 与 `data:` URL 均如此，文件名变成 UUID 或 `download.json`，延迟、去子目录、改绑定方式都无效。所以由 `background/offscreen/backup-writer.html` 发起页面级下载（`<a download>`）：

```
BackupManager → BackupWriter ──端口 backup-writer──▶ 离屏文档
                 open（等回执）/ chunk… / commit(name, gzip, prune)   拼 Blob（gzip=true 时先压成 .json.gz 字节）→ <a download>.click()
                 ◀ url
                 按 url 在下载历史里找下载项 → 等终态 → release → 关文档
```

- **gzip 压缩在离屏文档的 `commit` 里完成**：`commit` 带 `gzip: true` 时，把收到的分块文本经 `CompressionStream("gzip")` 压成一份 `Uint8Array` 再落盘（页面级下载与自定义目录两条路径相同），不引压缩库、不改 CSP；文本在 SW 侧仍是逐块流式送出，内存峰值仍在离屏文档一侧（分块文本 + 一份压缩字节）。`gzip: false`（缺省）保持原样，按文本分块写出。

- 每个备份文件用一份新的离屏文档：页面级下载受「自动下载」限制（没有用户手势的页面只被允许发起一次），换文档即不受影响。
- 页面级下载只能落在下载目录根部、不能带子目录，所以用 `备份-` 前缀与手动导出的 `<domain>-<日期>.json` 区分。
- 同名文件的处理因浏览器而异（Chrome 加「 (n)」后缀，Edge 159 原地覆盖），由 §9.4 的清理归并。
- 浏览器可能对每次下载弹一次完成提示，扩展关不掉；频率由「只在变化后备份 + 安静期」压低。
- **自定义输出目录**：离屏文档经专用端口收到 `commit` 时先查 `shared/output-dir.js` 里的目录句柄；有句柄就把内容（自动备份为 gzip 压缩后的字节）直接写进该目录（File System Access API 的 `createWritable`，同名覆盖、不产生「 (n)」副本，也没有下载提示与下载历史），并按域清理过期文件，成功后回 `{ saved: true }` 而不是 `blob:` URL。离屏文档没有用户手势，只能 `queryPermission` 不能 `requestPermission`：权限丢失时回明确错误「输出目录未授权…」，由设置页「授权」恢复（§10）。

### 9.4 保留份数

每域只留最近 `backupKeep`（默认 7）天：

1. 默认下载目录：先按**文件路径**归并下载历史。同名覆盖会留下多条指向同一文件的记录，按历史项删会把最新文件一起删掉。
2. 再按日期键归并，每天只留最新一个。
3. 按天保留最近 N 天，其余 `chrome.downloads.removeFile`。删不掉只是多占磁盘。
4. 自定义输出目录：由离屏文档在写完文件后直接枚举目录条目、按同一命名规则清理（不查下载历史；同名覆盖不产生副本，仍按修改时间保留每天最新一个）。只删匹配 `<prefix><domain>-<日期>.json.gz` 的备份文件（同时认旧版未压缩 `.json` 及浏览器的「 (n)」副本，格式切换前的旧备份一并按天收口），不碰手动导出文件与无关文件。恢复默认后旧目录里的已有文件保留不动。

### 9.5 疑似丢库

- 每次成功备份把各域条数记进 `counts`。冷启动时比对：上次 ≥ 20 条且现在不足一半 → 判定疑似丢库，该域进 `lost`。
- 命中后**暂停该域的自动与手动备份**——否则空库会在一个安静期后把好备份覆盖掉。
- 用户主动 `RESET_DOMAIN` 走 `clear` 通知，水位同步清零，不触发判定；已有备份文件保留不动。
- 解除：管理页提醒条「已处理」（`BACKUP_ACK_LOST`），或条数自行回到一半以上时自动解除（用户已导入备份）。两种解除都以当前条数为新水位，并立刻标脏备一轮。
- 自动解除的复查有两条路：**写后尾部去抖复查**（该域每次写入都清掉旧计时器并重排 `RECOVERY_DELAY_MS` = 2 秒的定时器，静默满 2 秒才查一次条数；到点复查时若该域仍有非终态任务则顺延 5 秒再查，不在恢复导入中途/暂停时解除）与**冷启动复查**（已暂停的域启动时再比对一次，SW 可能在写后复查之前就被回收）。任务结束且条数达到水位一半以上才自动解除；若恢复任务被取消或结束且条数仍不足一半（导入了更早、更小的备份），继续保持 `lost` 保护，仍需「已处理」。
- **先恢复再扫描**：扫描会给每条记录盖新的 `savedAt`，而导入时 `savedAt` 恒本地优先（§5），先扫描会让备份里原来的保存顺序永久失效。在 `lost` 域上发起扫描前管理页会确认一次，不硬拦。

### 9.6 不变量

1. 自动备份只读库，不写库；不登记任务、不参与 `BUSY`。
2. 自动备份解压后与手动导出逐字节同构（同一套 `#createExportSession` / `#buildExportFragment`，仅落盘前多一步 gzip）。压缩只发生在离屏文档（原生 `CompressionStream("gzip")`），不改导出文本、不改导入校验；清理正则同时认 `.json.gz` 与旧版 `.json`。
3. Service Worker 不得直接调 `chrome.downloads.download` 写备份——文件名会被忽略；默认下载路径只能由离屏文档发起页面级下载，自定义输出目录只能由离屏文档经目录句柄写入。
4. 清理旧备份必须先按文件路径归并下载历史，再按天保留（默认下载目录）；自定义输出目录按目录条目清理。
5. 疑似丢库的域在解除前不得写备份，手动「立即备份」也不例外；自动备份在该域仍有非终态任务时不落盘（欠账保留）。
6. Cookie 等凭据、设置、作者数索引都不进备份。
7. 自动备份域级忙闲依赖各写库任务登记 `taskRegistry.start({ domain })` 时传入标准存储域 key（`works` / `favorites` / `collections` / `followings` / `candidates`），所有任务路径（含异常）必须以 `taskRegistry.finish` 收口。

## 10. 输出目录

手动整域导出与自动备份共用一个输出目录，设置页「数据管理 → 输出目录」可选：

- **默认**：不保存句柄，导出走浏览器下载、备份走页面级下载，都落在浏览器「下载」目录（原有行为）。
- **自定义**：用户在设置页点「选择目录」，经 `showDirectoryPicker({ mode: "readwrite" })` 选一个文件夹并授权。`FileSystemDirectoryHandle` 只能经 IndexedDB 结构化克隆保存（`chrome.storage` 只存 JSON），存在独立小库 `douyin-saver-files`（`handles` 表的 `outputDir` 键），不碰主库 `douyin-saver` 的版本与表。扩展所有页面同源，设置页保存的句柄离屏文档直接可读；封装统一在 `shared/output-dir.js`。

### 10.1 权限模型

- `showDirectoryPicker` 与 `requestPermission` 都需要用户手势，只能在设置页的点击回调里同步发起（选目录按钮、授权按钮）。
- 浏览器授权弹窗选「每次访问时允许」才会跨浏览器重启保持 `granted`；选「仅本次」或旧版 Chromium，重启后 `queryPermission` 变为 `prompt`：
  - 设置页状态行显示「需要重新授权」，并出现「授权」按钮；点击即 `requestPermission`，成功后立刻把各域排一轮。
  - 离屏文档没有用户手势，`queryPermission` 不是 `granted` 时不写入，返回错误「输出目录未授权：请在设置 → 数据管理 → 输出目录 中重新授权」；该域进入失败退避，设置页状态行显示失败原因。
  - 手动导出在导出按钮的点击手势内检查权限，必要时 `requestPermission`；仍拿不到授权就明确失败，**不静默改写去「下载」目录**。
- 浏览器不暴露所选目录的完整路径，设置页只能显示文件夹名称。
- Chrome/Edge 通常不允许直接选「下载」「文档」「桌面」等系统目录本身（报系统文件受限），需先在其中或别处新建子文件夹再选；`showDirectoryPicker` 不可用时「选择目录」按钮禁用（如 Brave 默认关闭该 API）。
- 页面无法感知目录在磁盘上被删除/改名：写入时报错并进入失败退避，由用户重新选择目录。扩展 IndexedDB 被浏览器清空时句柄随之丢失，行为自动回到默认下载目录，设置页显示默认。

### 10.2 变更与生效

- 选择目录 / 重新授权 / 恢复默认后，设置页发 `BACKUP_OUTPUT_CHANGED`；background 清掉各域失败退避、把非丢库域整体标脏并立刻备一轮（与重新开启备份同一手法），让新目录尽快有备份。旧目录里已有备份不删。
- 输出目录立即生效，不随设置弹窗的「关闭时保存」；备份开关、安静期、保留份数仍在关闭设置时经 `RELOAD_CONFIG` 落库。
- 保存句柄失败（IndexedDB 不可用）时选档不生效并 toast 报错。

### 10.3 不变量

1. 目录句柄只存 IndexedDB；`chrome.storage`、`runtimeConfig` 都不存句柄。
2. Service Worker 不读不写目录句柄（权限方法在 SW 不可用），只消费离屏文档的写入结果；目录写入、权限查询、目录清理只在离屏文档。
3. 权限申请只在设置页用户手势里；离屏文档只查询不申请。
4. 自定义目录写文件用 `createWritable()`（同名覆盖、`close()` 原子替换、失败 `abort()`）；不产生下载项，也不按下载历史清理。
5. 目录未授权/不可写不得静默降级到默认下载目录：手动导出失败，自动备份失败并保持欠账由退避重试，等待用户重新授权。
