# AGENTS.md — 抖音数据管理

Chrome MV3 扩展，统一管理抖音的**作品 / 点赞 / 收藏 / 关注 / 候选**五域数据。

- **没有构建步骤**：仓库根目录就是可加载的扩展目录，`chrome://extensions` → 开发者模式 → 加载已解压。
- 原生 ES Module，无运行时依赖，最低 Chrome 109（自动备份落盘依赖 `offscreen` API）。
- 数据在 IndexedDB；`chrome.storage.local` 存配置与凭据；管理页外观偏好存 `localStorage`。
- 自动备份把五个可导出域 gzip 压缩成 JSON 写到浏览器「下载」目录（`备份-<domain>-<日期>.json.gz`，解压后与手动导出同格式）；契约见 [docs/08](./docs/08-import-export.md) §9。

## 先读哪份文档

| 你要做什么 | 读 |
|---|---|
| 理解分层/双模/启动/配置 | [docs/01-architecture.md](./docs/01-architecture.md) |
| 改记录字段/合并/分组/计数/作者排序 | [docs/02-storage.md](./docs/02-storage.md) |
| 加消息/改分页/改广播 | [docs/03-messaging.md](./docs/03-messaging.md) |
| 加任务/改暂停取消/改批次限流 | [docs/04-tasks.md](./docs/04-tasks.md) |
| 改独立模式请求/签名/凭据/DNR | [docs/05-independent-mode.md](./docs/05-independent-mode.md) |
| 改页面注入/Tab 请求/按钮 | [docs/06-tab-mode.md](./docs/06-tab-mode.md) |
| 改管理页布局/网格/侧栏/详情 | [docs/07-options-ui.md](./docs/07-options-ui.md) |
| 改备份格式/导入导出/自动备份 | [docs/08-import-export.md](./docs/08-import-export.md) |
| 避开已知陷阱 | [docs/09-invariants.md](./docs/09-invariants.md) |
| 按调用链学习实现（非契约） | [docs/learning/README.md](./docs/learning/README.md) |

文档只写契约与“为什么”，实现以源码为准；改契约时同一次改动内更新对应分册。

## 目录

```
manifest.json
background/              Service Worker
  main.js                App 组合根 + route() 唯一消息入口
  core.js                CONFIG / DOMAIN_CONFIG / utils / formatters / runtimeConfig
  identity/              独立模式请求、凭据、加密、点赞材料、Tab 桥、浏览器指纹
  data/                  IndexedDB、五域、分组、作者视图、导入导出、自动备份
  offscreen/             离屏文档：只为自动备份落盘而存在（SW 不能自己写备份文件）
  tasks/                 TaskRegistry、RequestGate、扫描/校准/取消/入库循环
content/
  content.js             隔离世界：请求桥、捕获缓存、状态缓存、保存/候选、Toast
  inject.js              主世界：fetch/XHR hook、签名捕获、页面 API、按钮注入
options/
  core.js                全局 config / dom / state / store / utils / services / appearance
  main.js                组合根：初始化顺序、事件、订阅、首屏
  data/                  视图模型、StoreSync、批量、导入导出、分组、下载
  grids/                 虚拟网格、作品网格、作者网格、探针队列、布局
  components/            壳层、侧栏、详情、搜索、任务坞、弹窗、设置
shared/                  domains / limits / runtime-defaults / author-sort / author-view-core / douyin-urls / output-dir
docs/                    技术分册
```

## 四层边界

```
inject.js（主世界）  ← window CustomEvent →  content.js（隔离世界）
                                                      ↕ chrome.runtime
                                            background/（Service Worker）
                                                      ↕ chrome.runtime
                                              options/（管理页）
```

- `inject.js` 不能用 `chrome.*`；只通过 `document` 事件与 `content.js` 通信。
- `content.js` 不做业务判断、不碰 IndexedDB；只转发、缓存、提示。
- `background/` 是唯一能写库、读写 `chrome.storage.local` 的地方；独立模式网络请求也在这里，Tab 模式的页面请求由 `inject.js` 代发。
- `options/` 只通过消息读写业务数据；例外只有主题与外观 `localStorage`、输出目录句柄（IndexedDB 小库，`shared/output-dir.js`，离屏文档同读）。
- `shared/` 不得 import background 或 options；除 `output-dir.js` 的浏览器 API 薄封装外只放纯常量/纯函数。

## 五域

`shared/domains.js` 是唯一事实源（存储表 / 默认分组 / idField / idKey / itemKey）。

| 域 | 表 | 主键 | 说明 |
|---|---|---|---|
| works | `works` | `awemeId` | 作品主库 |
| favorites | `favorites` | `awemeId` | 点赞镜像 |
| collections | `collections` | `awemeId` | 收藏镜像 |
| followings | `followings` | `uid` | 账号关注镜像 |
| candidates | `candidates` | `uid` | 扩展自建作者池 |

- 作品型域 = works / favorites / collections，共用 `mergeWork` 与作者数索引。
- 作者域 = followings / candidates。
- 默认分组：`all`（全部）、`uncategorized`（未分组）。
- 「回顾」域已下线。旧库（DB v13 及之前）里还留着它的 `review` / `review_groups` 两张表：没有升版本删表（回滚旧版会打不开库），不要再把它们接回 `STORES`。

## 数据契约（最常踩）

1. **所有写入必须经 `storage.putBatch/patchBatch/deleteBatch/clear`**。否则分组计数、作者计数、作者视图代际全部漂移。
2. `savedAt` 普通写入不变；点赞/收藏全量扫描按平台列表序重排、关注扫描只给新记录取戳。`updatedAt` 只随内容真变化推进；`groupUpdatedAt` 只随实际换组推进。
3. 导入内容按 `updatedAt` 取新；`savedAt` 恒本地优先；分组只由 `groupUpdatedAt` 决定。
4. 播放地址长效优先：`aweme/v1/play/?` 形态不能被短效 CDN 直链覆盖。
5. `uid/groupId/awemeId` 必须是字符串，`createTime/savedAt` 必须是数字。
6. 丢失结论只属于完整扫描终态；分块确认写、暂停、取消不得产出。
7. 作者数排序视图的 `VIEW_EXPIRED` 必须上抛由 `appShell` 统一处理（保留网格与选区退避重试 2 次，耗尽降级 saved 分页）；`AUTHOR_VIEW_INCOMPLETE` 降级 saved 分页。
8. 分组显示序必须经 `normalizeGroups`（IDB `getAll` 是主键序）。
9. 自动备份只读库：脏标记挂在 `storage.*` 的写后通知上，不挂在 `STORE_CHANGED` 上；备份默认输出目录走离屏文档页面级下载（SW 直调 `chrome.downloads` 会丢文件名），自定义输出目录由离屏文档经目录句柄写（句柄只存 IndexedDB，SW 不碰；见 docs/08 §10）；疑似丢库的域解除前不写备份，恢复复查走尾部去抖（每次写入重置计时器），且该域有非终态任务（含暂停）时不解除也不自动落盘（欠账保留，手动 force 对非 lost 域不顺延，force 进行中到达合并补跑）。

## 消息与任务

- 所有消息经 `background/main.js` 的 `App` 实例 `route()`；未知 type 返回错误。
- 失败响应 `{ error }`；业务错误可能带 `code`。
- 单条消息硬上限 64MiB：导出 8Mi 字符/块；导入 >16Mi 字符分块、8Mi/块。
- `STORE_CHANGED` 只在 `changed > 0` 发：≤8 条带 `upserts/addedIds`，超过发裸 bulk（批量取消族不发，走 `TASK_DONE.deletedIds` 本地收口）。
- `TASK_DONE` 在数据落库后发送（有 `STORE_CHANGED` 的族先广播后发；批量取消族由 `storeSync.onTaskDone` 先本地摘卡再进 `taskDock.onDone`）。
- 长任务必须登记 `TaskRegistry`：全局单任务 + FIFO 队列（8），Port 是生命周期，暂停/取消都通过 `taskId`。
- 任务循环只允许在 `waitForTurn` 与 `checkpoint` 挂起；所有等待必须可被暂停/取消打断。
- 所有 API 请求走 `RequestGate`（单车道）；批次休息在车道外。
- 自动备份不登记 `TaskRegistry`、不参与 `BUSY`；状态经 `BACKUP_STATE` 广播，读写走 `BACKUP_RUN` / `BACKUP_GET_STATE` / `BACKUP_ACK_LOST` / `BACKUP_OUTPUT_CHANGED`。

## 双模式

- **Tab 模式**：`inject.js` 用页面 `fetch`/`XHR`，复用页面签名；需要打开的抖音标签页。
- **独立模式**：SW 直接 `fetch`，纯 JS 计算 ABogus / webSign；只需要 Cookie 与浏览器指纹。
- 分流集中在 `App.#byMode`，不要散落判断。
- 切换模式要求任务队列为空（`SET_MODE` → `BUSY`）。

## 管理页

- `options/core.js` 的 `store` 是唯一数据总线；`state.dataVersion` 是视图缓存唯一失效判据。
- `worksViewModel.getWorksView()` / `getAuthorRecordsView()` 返回共享缓存数组，调用方只读。
- 虚拟网格：活动 DOM ≤ `GRID_MOUNT_MAX`；`total ≤ GRID_MOUNT_MAX ⟺ #headTrim === 0`。
- 详情导航顺序 = 网格 `renderedItems()`；侧栏打开是独立导航源，关闭不恢复主网格滚动。
- Shift 连选是**替换**语义，锚点只由普通点击写入。
- 图片槽位一律 `div + background-image`，禁止 `<img src>`。
- 侧栏是跨域常驻工作区：切域不收起、不清作者上下文、不重置宽度。

## 代码布局

所有 JS 文件从上到下、先声明后使用：

```
常量 / 配置 → 模块级变量 → 函数（分组注释）→ 类定义 + 紧随的单例 → 事件绑定 → 启动逻辑
```

- `background/` 按职责分子目录，一个类一个文件，kebab-case。
- `options/core.js` 是管理页唯一共享全局容器；其它模块只 import。
- 类内自引用用 `this.xxx()`，不要引用模块级单例。
- 循环 import 依靠 ES live binding，在方法体内引用；不要在模块顶层立即读取对方。
- 不引入构建工具、框架或运行时依赖。

## 改动的标准路径

| 新增… | 必改 |
|---|---|
| 消息 | `background/main.js` 路由 + 03 文档；页面参与再加 `tab-bridge.js` + `content.js` |
| 数据域 | `shared/domains.js` + `storage.js` 表/迁移 + options 导航/设置；不要复制第二套域表 |
| 任务 kind | `tasks/` 循环 + `TaskRegistry.start` + `shared/runtime-defaults.js` 批次键 + 任务坞文案 + 03/04 文档 |
| 设置项 | `shared/runtime-defaults.js` 默认值 + `settings.js` 控件 + 消费方；不要只写 UI |
| 管理页组件 | `options/components/`；共享状态放 `core.js` |
| Tab 端点 | `inject.js` 捕获表/API + `content.js` 桥 + `tab-bridge.js` + 03 文档 |

## 最高频红线

1. 不要绕开 `storage.*` 直接写 object store。
2. 不要复用捕获的签名；只合并业务参数，让页面包装器重签。
3. 独立模式签名必须基于最终完整查询串，`a_bogus` 与 webSign 共用同一个钟差。
4. 点赞/收藏状态设置在 Tab 模式必须走 XHR。
5. 不要用首页 total 当窗口上界；窗口只能到已加载条目。
6. 不要整窗重克隆卡片；重叠区按 key 搬运。
7. 详情不要用 `getWorksView()` 现算导航序；用 `renderedItems()`。
8. Shift 区间不要做并集，锚点不要被 Shift 改写。
9. 不要给图片槽位用 `<img src>`；不要逐项 `getBoundingClientRect` 判可见。
10. 临时 `display:none` 的容器内不要测量并写几何。
11. `TASK_DONE` 不要早于数据落库/广播；任务异常必须 `finish`。
12. 不要恢复“切域收起侧栏/清空作者上下文”的旧行为。

完整清单与原因见 [docs/09-invariants.md](./docs/09-invariants.md)。

## 验证

没有统一 CI；测试目录都是可单独运行的实验/校验脚本：

无浏览器 Node 回归脚本（直接 `node <路径>` 运行，零 npm 依赖）：

- `tests/storage_tx/run.mjs`：存储写事务原子性、`onabort` 兜底与 `mergeFn` 失败整批回滚。
- `tests/task_queue/run.mjs`：TaskRegistry 取消交接、队列上限与 RequestGate 排序/重排/取消退订。
- `tests/cancel_settlement/run.mjs`：批量取消终态本地摘卡、选区修剪与任务坞唯一 toast。
- `tests/backup_schedule/run.mjs`：自动备份调度、尾部去抖、busy 避让与 force 合并补跑无浏览器回归。
- `tests/ui_resilience/run.mjs`：视图 `VIEW_EXPIRED` 退避/降级、隐藏页限速续拉、作者域导入响应瘦身、任务坞字段与按钮注入分批/退避回归。
- `tests/sidebar_membership/run.mjs`：侧栏作者头关注/候选成员 chip 结构与样式、重开播种与跨域常驻、删除/主键集刷新代际保护、`STORE_CHANGED` 全域名主键集节流刷新回归。

其他测试目录与探针（非无浏览器回归主入口）：

- `tests/like_test/`：点赞/收藏签名材料的研究日志与探针脚本。
- `tests/output_dir/smoke.mjs`：自定义输出目录落盘冒烟。
- `tests/apple-design/`：设计样式静态样张。
- `tests/backup_schedule/smoke.mjs`：自动备份真实落盘冒烟（默认 Edge，`SMOKE_FAST=1` 跳过安静期等待）。

改完后的最小验证：

1. `chrome://extensions` 重新加载扩展。
2. 管理页：切五域、切分组、搜索、排序、分页、批量勾选、详情、侧栏。
3. 抖音页：保存按钮、角标、Ctrl/Cmd 点击收录作者。
4. 任务：发起一次扫描/校准，验证进度、暂停、继续、取消、任务坞收尾。
5. 双模式各跑一次单条点赞/收藏状态切换。
