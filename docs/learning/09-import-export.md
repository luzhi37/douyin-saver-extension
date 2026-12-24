# 09 · 导入与导出：为什么备份要分块

> 前置：[00-primer.md](./00-primer.md) 的 IndexedDB、消息两节，[06-storage-indexes.md](./06-storage-indexes.md) 的合并规则。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 一句话

备份文件不是“把整个数据库 `JSON.stringify` 成一条消息发走”，而是：

```text
导出：先建会话 → 按主键快照分块读 → 页面拼 Blob
导入：小文件一次发 → 大文件分块上行 → 后台拼回 → 分块合并落库
```

原因：`chrome.runtime` 单条消息有 **64MiB 硬上限**，而且一次性拼几万条记录会同时顶爆内存和消息序列化。

这和单片机里“固件太大，按 4KB 分块升级”是同一类问题。

## 2. 文件格式：只认 `schemaVersion: 2`

```json
{
  "schemaVersion": 2,
  "domain": "works",
  "exportedAt": "2026-12-10T08:00:00.000Z",
  "works": [
    { "awemeId": "...", "type": "video", "nickname": "..." }
  ],
  "groups": [
    { "id": "all", "name": "全部", "fixed": true },
    { "id": "uncategorized", "name": "未分组", "fixed": true },
    { "id": "custom_...", "name": "自定义", "order": 2 }
  ]
}
```

> 上面只展示关键字段，真实记录还包含封面、播放地址、时间戳等完整字段。

- 只认 `schemaVersion: 2`；v1 的 `likes` / `favorites` 键位已废弃，旧文件返回 `IMPORT_SCHEMA_UNSUPPORTED`。
- `domain` 必须和当前导入域严格匹配，不能靠 `itemKey` 撞名。
- 记录数组的键由 `itemKey` 决定：`works` / `favorites` / `collections` / `followings` / `candidates`。

## 3. 导出：会话式分块

### 3.1 三步

```text
1. EXPORT_DATA { domain }
   → 后台 getAllKeys 取主键快照、读分组
   → 返回 { exportId, total, header, footer }

2. EXPORT_CHUNK { exportId, offset }
   → 每次最多 500 个 key
   → 累计到 8Mi 字符就停
   → 返回 { text, next, done }

3. options 把 header + 各块 + footer 拼成 Blob 下载
```

关键点：

- 后台不拼完整 JSON，只按块返回文本；
- options 不解析、不 `JSON.stringify`，只做字符串拼接；
- 会话 5 分钟滑动过期，过期返回 `EXPORT_SESSION_EXPIRED`；
- 快照后被删除的键跳过，但游标仍按键序号推进；
- 首个非空块才加前导逗号，避免快照头部键全被删除时 JSON 坏掉；
- 最终文件与 `JSON.stringify(obj, null, 2)` 逐字节一致，同版文件可互导。

### 3.2 为什么用主键快照

导出开始时先 `getAllKeys` 拿一份主键列表。后续分块按这份列表读：

- 不会因为导出期间新增记录而漏页/重页；
- 已删除的键直接跳过；
- 游标始终按快照序号推进，不依赖当前表的大小。

### 3.3 导出是只读操作

导出不登记任务、不参与 `BUSY`、不广播 `STORE_CHANGED`。管理页把导出显示为本地任务，只是为了展示传输进度。

## 4. 导入：小文件与大文件

自动备份落盘的是 `.json.gz`（§1 格式 JSON 的 gzip 压缩）：options 按 gzip 魔数（`1F 8B`）识别，用原生 `DecompressionStream("gzip")` 解压回 JSON 文本后，走与手动导出 `.json` 完全相同的导入管线；下面的阈值按解压后的字符数判定。

### 4.1 小文件

`IMPORT_DATA { domain, text, taskId? }`：

- 解析、schema 校验、域校验、空数据校验都在 background 完成；
- 作者域（关注/候选）同步合并，直接返回计数；
- 作品型三域登记 `importData` 任务，**先 ack 再落库**，进度/终态走任务坞。

为什么作者域可以同步？作者记录小、数量相对少；作品型三域可能几万条，必须走任务和分块。

### 4.2 大文件分块上行

文件字符数 > `IMPORT_TRANSFER_THRESHOLD = 16Mi`：

```text
options 用 FileReader 按 8Mi 字符切片
  → 发送 { domain, taskId?, transfer: { id, total, seq, text } }
  → background 按 id 建缓冲
  → seq=0 初始化；重复块忽略
  → 收齐后拼回全文
  → 走同一条 import() 路径
```

缓冲 5 分钟过期，返回 `IMPORT_TRANSFER_EXPIRED`；每块都过 `BUSY` 守卫，中途同域起任务会让后续块失败，options 中止并清缓冲。

## 5. 合并：导入不是“覆盖”

作品型三域导入走 `mergeAndSave(..., { source:"import", fileAt })`：

| 字段 | 规则 |
|---|---|
| 内容 | 按 `updatedAt` 取较新；文件缺戳用 `exportedAt` 兜底 |
| `savedAt` | **恒本地优先**，导入不会把已有记录顶到列表最前 |
| 分组 | 只有文件 `groupUpdatedAt` 严格更新时才接管 |
| 播放链接 | 长效链优先，短效 CDN 链不覆盖本地长效链 |

如果本地有戳、文件无戳 → 本地；本地无戳、文件有戳 → 文件；双方无戳 → 来值优先（兼容旧备份）。

作者域：

- `awemeCount` / `lastUpdateAt` 为 0 时保留旧值；
- 关注域导入 `lost:true` 会计算 `lostUids`；
- 候选域 `lost:false`，不产生“已取关/已删除”结论。

## 6. 分组对账：本地是权威

导入文件里的分组不能直接“按 id 覆盖本地”，否则用户刚整理的分组会被旧备份打乱。对账顺序：

1. 本地分组先经 `normalizeGroups` 还原 `order` 序；
2. 固定分组（`all` / `uncategorized`）不参与对账；
3. 文件组 id 已存在 → 直接映射；
4. id 不存在但名称已存在 → 映射到本地同名组；
5. 都不存在 → 追加新组，`order` 排在最后；
6. 记录的分组 id 无法映射 → 回落默认组，并**丢弃 `groupUpdatedAt`**。

第 6 条很关键：如果保留一个指向不存在分组的新时间戳，下次合并时它会把本地记录从用户分组拽回默认组。

## 7. 任务与进度

作品型三域导入登记 `importData`：

- 先校验（解析/域/空数据/队列），全部通过才登记任务；校验失败不产生任务坞行；
- `start` 前重查 `isBusy(domain)`，收窄解析期间同域任务入队的竞态；
- 逐块 `mergeAndSave`，块大小 `importChunkSize`（默认 500），块边界即 checkpoint；
- 进度：`processed / total / added / updated / invalid`；
- 终态：`STORE_CHANGED`（裸 bulk）先于 `TASK_DONE`；`added + updated > 0` 才广播；
- 取消：保留已写入块，终态 `cancelled`，任务坞显示 `PARTIAL`；
- 异常：必须 `finish`，否则 RUNNING 泄漏会永久卡死 `isBusy`。

## 8. 为什么这些数字是 8Mi / 16Mi

- 单条消息硬上限 64MiB；
- 导出块 8Mi 字符，远低于上限，给 JSON 转义和消息包装留余量；
- 导入超过 16Mi 字符就分块，每块 8Mi，避免一条大消息卡住 SW；
- 500 个 key 一批，控制单次 `getBatch` 的记录数和内存峰值。

数字不是拍脑袋，是“消息上限 + 内存峰值 + 进度粒度”三者的折中。

## 9. 自测：读完应该能回答

1. 为什么导出不在 background 里拼完整 JSON？
2. 导出为什么先取主键快照？
3. 大文件导入的 16Mi/8Mi 分别控制什么？
4. 导入时 `savedAt` 为什么恒本地优先？
5. 分组 id 无法映射时，为什么要丢弃 `groupUpdatedAt`？
6. 为什么 `STORE_CHANGED` 必须先于 `TASK_DONE`？

## 10. 代码索引

| 位置 | 作用 |
|---|---|
| `background/data/data-tools.js` | 导出会话、分块、导入任务循环、进度、终态 |
| `background/data/storage.js` | 批量读写、分组/计数事务 |
| `background/data/domain-store.js` | `mergeWork` / `mergeAndSaveAuthors` |
| `options/data/import-export.js` | 文件读取、分块上行、Blob 下载 |
| `docs/08-import-export.md` | 契约型格式与错误码 |
