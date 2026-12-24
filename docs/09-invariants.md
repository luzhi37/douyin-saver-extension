# 09 · 不变量与陷阱

这份文档只列“改了会坏、且坏得不明显”的地方。每条给出结论和一行原因；机制细节见对应分册。

## 架构

1. **四层边界不能破**：`inject.js` 不用 `chrome.*`；`content.js` 不碰 IndexedDB；`options` 不直接写库；`shared` 不 import background/options。
2. **五域只在 `shared/domains.js` 定义**。存储表、默认分组、idField/idKey/itemKey 都从它派生，禁止第二套域表。
3. **`options/core.js` 是管理页唯一全局容器**。新模块只能 import，不得自建模块级单例。
4. **双模式分流集中在 `App.#byMode`**。业务代码不要散落 `if (independentMode)`；新增能力先决定归 Tab、独立还是双实现。
5. **没有构建步骤**。新增代码必须是浏览器可直接执行的 ESM；不要引入打包器、TS、运行时依赖。

## 存储

6. **所有写入必须经 `storage.putBatch/patchBatch/deleteBatch/clear`**。绕开即写坏分组计数、作者计数与作者视图代际。
7. **`savedAt` 普通写入不变**；只有点赞/收藏全量扫描会按平台列表序重排（任务级 `baseTime − 全局下标`），关注扫描只给新记录取戳。`updatedAt` 只随内容真变化推进；`groupUpdatedAt` 只随实际换组推进。混用会让导入/合并/排序全部失真。
8. **导入的分组只由 `groupUpdatedAt` 决定**；采集/扫描永远本地分组优先。否则一次导入会把用户整理好的分组全部冲掉。
9. **作品型三域的 `uid/groupId/awemeId` 必须是字符串，`createTime/savedAt` 必须是数字**。类型混杂会让 `groupId_uid_sort` 把同一作者拆成两个簇。
10. **播放地址长效优先**。`aweme/v1/play/?` 形态不能被短效 CDN 直链覆盖（双向）。
11. **丢失结论只属于完整扫描终态**。分块确认写、暂停、取消都不得产出“已取关/已取消”。
12. **作者计数表只能由 storage 同事务维护或整体重建**。局部手改必然漂移。
13. **作者视图的 `rev`/token 必须校验**。`VIEW_EXPIRED` 要上抛由 `appShell.loadDomainDataSafe` 统一捕获处理（保留网格与选区按 300ms/800ms 退避重试最多 2 次，退避期已有新加载或切域/切组则放弃；耗尽后降级 saved 分页），禁止 `.catch(() => {})` 吞掉；`AUTHOR_VIEW_INCOMPLETE` 要降级 saved 分页。
14. **分组显示序必须经 `normalizeGroups`**。IDB `getAll()` 是主键序，直接显示会让自定义分组按 UUID 排序。
15. **域的 `idField` / `idKey` / `itemKey` 是三个语义不同的键**（存储主键 / 内存条目键 / 响应数组键），只是五域恰好同值。已下线的回顾域曾三者各异（存批次引用、展示回源记录），按同名合并直接落库会写坏数据——再引入这类「引用型」域时，合并与落库必须按它自己的主键走。

## 消息

16. **所有消息经 `App` 实例的 `route()`**。未知 type 返回错误；不要新增旁路监听器处理业务消息。
17. **失败响应统一 `{ error }`**；业务错误带 `code` 时调用方按 code 分支，不要匹配文案。
18. **单条消息硬上限 64MiB**。大文本必须分块：导出 8Mi 字符/块，导入 >16Mi 字符分块、8Mi/块。
19. **`STORE_CHANGED` 只在 `changed > 0` 发**。≤8 条走点载荷（`upserts/addedIds`），超过走裸 bulk；不要把所有变化都整域重载。取消族（`cancelFavorites`/`cancelCollections`）例外：不发 `STORE_CHANGED`，以 `TASK_DONE.deletedIds` 本地摘卡。
20. **`TASK_DONE` 必须在数据落库之后发，且不得早于该族的 `STORE_CHANGED` 广播（若有）**。否则任务坞显示完成时网格还是旧数据。批量取消族不发 `STORE_CHANGED`，由 options 收到 `TASK_DONE` 时先完成本地摘卡（或登记兜底整域刷新并等其落笔）再更新任务坞。
21. **TaskSnapshot 不携带 Port**。队列快照是跨页只读数据，不能把控制句柄暴露给 UI。

## 任务

22. **全局单任务 + FIFO 队列（8）**。`TaskRegistry.start` 返回 `null` 即 `QUEUE_FULL`；不要绕过 registry 直接跑长循环；取消 active 不提前 pump，active 交接只发生在 `finish`（PAUSED 让出除外）。
23. **长任务只在 `waitForTurn` / `checkpoint` 两点挂起**。循环内的 sleep/请求/批次休息都必须接 `stopReason` 或 `signal`。
24. **暂停先落库再让出**（`onSuspend` → `PAUSED`）；取消保留已写部分，不回滚。
25. **所有 API 请求走 `RequestGate`**。任务并行不等于请求并行；批次休息在车道外等待。
26. **限流退避 5/10/20 秒，连续 3 次熔断**。每次命中立即上报 `rateLimited`。
27. **任务寿命绑定发起页**。Port 断开即取消；不要设计跨页恢复。
28. **登记后任何异常都必须 `finish`**。RUNNING 泄漏会永久卡死同域 `isBusy`。

## Tab 模式

29. **捕获的签名不能复用**。只合并业务/环境参数，签名由页面包装器重新注入；预塞旧 `x-secsdk-web-signature` 会让包装器不再重签。
30. **点赞/收藏状态设置走 XHR**。`a_bogus` 与 XHR 原型链绑定，fetch 路径会被拒。
31. **页面内自请求必须带 `_dyInternal: true`**，否则 hook 递归捕获自己的请求。
32. **防双注入守卫必须保留**：`__dyManagerFetchHooked` / `__dyManagerXhrHooked` / `__dyManagerRecordStatusBound` / `__dyManagerGuardPushStarted`。
33. **按钮状态按 `awemeId` 30 秒 TTL 缓存**；页面重新可见时清空，保证从管理页切回立即刷新。

## 独立模式

34. **签名必须基于最终 URL 的完整查询串**（只缺 `a_bogus`），键顺序一致；`msToken`、`uifid`、`odin_tt` 参与签名，不能剔除。
35. **`a_bogus` 与 webSign 必须共用同一个钟差**。两次取时间会让二者跨秒。
36. **UIFID / odin_tt 必须来自当前登录会话的 Cookie**。签名正确但会话参数不一致 = 403 `sign invalid`。
37. **webSign 默认开启**。关闭只用于实测排斥该头的端点；`WEB_SIGN_SALT` 轮换会导致 `Signature Not Found`。
38. **DNR 规则 4/5 不能设置 `Origin`**。真实同源请求不带 Origin，设置了会被 WAF 拦截。
39. **点赞材料不落 `private_key`**；`dtrait` 只能从页面抓取，不能本地生成。
40. **msToken 只能来自真实来源**。不要回退随机值；严格端点不认。msToken Cookie 的实际域是 `bytedance.com`，manifest 必须含 `*://*.bytedance.com/*`（只申请 `mssdk.bytedance.com` 读不到）；Tab 模式页面 query 里的 token 必须在 `stripSdkKeys` 之前旁路捕获并以 `source: "page"` 落库。

## 管理页

41. **`state.dataVersion` 是视图缓存唯一失效判据**。绕过 store 封装的原地写入必须手动自增。
42. **`getWorksView` / `getAuthorRecordsView` 返回共享数组**，调用方只读；要改序自行拷贝。
43. **活动 DOM ≤ `GRID_MOUNT_MAX`，且 `total ≤ GRID_MOUNT_MAX ⟺ #headTrim === 0`**。后者破坏会让上滚整屏空白。
44. **窗口不得越过已加载条目**（`min(totalSlots, viewItems.length)`）。用首页 total 会冲进无数据尾部，整屏骨架且滚动空间不断前移。
45. **换窗不得整窗重克隆**。增量换窗（`#slideWindow`）重叠区原地保留；对齐校验失配的兜底重建（`#rebuildWindow`）也按 `itemKey` 搬运原节点。整窗重克隆会让视口内卡片瞬间回灰骨架。
46. **清空尾部占位不能清掉行高缓存 `#reserveRowH`**。窗口容量与换窗依赖它；清零会让容量回退硬上限、活动 DOM 停在全量。
47. **详情导航用 `renderedItems()`**，不是视图函数；网格会话关闭详情才 `restoreGridScroll`，侧栏会话不碰主网格。
48. **网格入口 `openDetail` 必须先清 `#externalList`**；否则旧侧栏快照继续充当导航源，K/N 脱节。
49. **Shift 区间是替换语义，锚点只由普通点击写入**。并集 + 锚点跟走会造成“选 100 得 1000+”。
50. **勾选必须走 `batch.updateCheckboxDOM`**；直接 toggle class 会让图标透明。
51. **图片槽位一律 `div + background-image`，禁止 `<img src>`**；探针成功才提交，失败不落可见节点。
52. **探针可见性只能查 IntersectionObserver 集合**，禁止逐项 `getBoundingClientRect`；每帧必须扫全队列，不能只扫队首。
53. **容器级点击委托与 scroll 监听绑 `#mainGrid`**；`#mainContainer` 的内容随时会被清空重铺。清场用同步 `innerHTML = ""`，不要换壳或空闲分批销毁——活动 DOM 只有窗口规模，换壳还要让五个网格实例迁移容器引用。
54. **临时 `display:none` 的容器内禁止测量并写几何**。详情打开时顶栏与分组条隐藏（`offsetWidth = 0`），域切换滑块与分组滑块都必须保留旧几何。
55. **侧栏是跨域常驻工作区**。切域不收起、不清作者上下文、不重置宽度；侧栏与主网格是两套独立浏览上下文。
56. **长操作锁 `state.preventDialogClose` 必须 `try/finally` 释放**；Esc 只由 `main.js` 单点收口，详情不自管 Esc。
57. **停稳收口只有 `#scheduleSettleCheck` 一条通道**；不要给主网格引入「扩容 / 远跳追赶 / 降级圈 / 第二套停稳检测」。窗口容量 + 增量换窗已经覆盖它们的职责，多出来的机制只在几百张卡的窗口上重复劳动、互相抢同一批帧。
58. **填充观察器非空 ⟺ 网格实例活跃**。`render()` 对非空视图必须先建好它：整屏都是复用的已填充卡时没有骨架可观察，靠「有骨架才建」会让重渲后的网格被当成非活跃（改宽被丢、停稳不收口）。

## 自动备份

59. **Service Worker 不能自己写备份文件**。它没有 `URL.createObjectURL`，调 `chrome.downloads.download` 时 `filename` 又会被忽略（`blob:` / `data:` URL 均如此，2026-12-20 Edge 159 实测）。落盘只能由 `background/offscreen/backup-writer.html` 完成：默认输出走页面级下载，自定义输出目录走目录句柄 `createWritable()`；嫌绕而改回 SW 直调，文件名会变成 UUID。
60. **每个备份文件用一份新的离屏文档**。页面级下载受「自动下载」限制，没有用户手势的页面只被允许发起一次；复用同一份文档，一轮里第二个域起会被拦。
61. **清理旧备份先按文件路径归并下载历史**。同名覆盖（Edge）会留下多条指向同一文件的记录，按历史项删会把最新备份一起删掉。
62. **备份的脏标记挂在存储层写入口**，不挂在 `STORE_CHANGED` 上。广播有十几个发出点，写入只有 `#writeTx` 与 `putGroups` 两处；只有真的落库才通知。
63. **疑似丢库的域解除前不写备份**，手动也不例外；水位必须留在 `chrome.storage.local`。
64. **备份不登记 `TaskRegistry`、不参与 `BUSY`**。任务全局串行，备份排队会卡住扫描，反过来也一样。自动轮改为在落盘前用 `taskRegistry.isBusy(domain)` 避让该域未结束任务（含暂停），欠账保留、5 秒复查顺延。
65. **丢库暂停的恢复复查必须是尾部去抖**（每次写入清旧计时器重排，静默满 `RECOVERY_DELAY_MS` 才查；到点时该域仍有非终态任务则顺延 5s 再查，不在恢复导入半途解除），不能「首次写入查一次 + 节流」。整域导入先写分组表、后写数据表：首次写通知到达时记录还没落库，查到的是 0 条，随后真正落库的那次通知再被节流吞掉，提醒条就永远不收（2026-12-20 冒烟抓到）。冷启动也要复查已暂停的域——写后复查靠定时器，SW 在它触发前被回收就没人查了。
66. **一轮备份的收尾广播必须在单飞标记清掉之后发**。`#execute` 返回时 `#running` 仍指向本轮的 Promise，在那里广播出去的 `running` 恒为 `true`，管理页状态行会一直显示「正在备份」、「立即备份」一直禁用。开跑时另推一次 `running:true`，让状态行与按钮如实反映进行中。存在手动 force 补跑轮时 `#running` 直接交接给下一轮，中间不广播 `running:false`。
67. **自动备份是 gzip 压缩的 JSON（`.json.gz`），解压后与手动导出逐字节同构**。压缩只在离屏文档 `commit` 时用原生 `CompressionStream("gzip")` 做（不改导出文本、不引压缩库、不改 CSP、不改导入校验）；导入侧在 options 按 gzip 魔数（`1F 8B`）识别并用 `DecompressionStream("gzip")` 解压回同一导入管线。备份清理正则（下载历史与自定义目录两处）同时认 `.json.gz` 与旧版 `.json`，浏览器「 (n)」副本可能插在 `.json` 后（`foo.json (1).gz`）。
68. **手动 force 在一轮备份进行中到达时不吞请求**。非 force 并发复用同一轮 Promise；`force: true` 进行中到达合并域集合（任一未指定域则全量）在当前轮结束后补跑一轮，`lost` 域在补跑中仍跳过。

## 输出目录

68. **目录句柄只存 IndexedDB**（`douyin-saver-files` 库，`shared/output-dir.js` 封装）。`chrome.storage` 只能存 JSON，存不了 `FileSystemDirectoryHandle`；主库 `douyin-saver` 不升版本加表，避免旧版回滚打不开库。
69. **Service Worker 不碰目录句柄**（权限方法在 SW 不可用）；目录写入、权限查询、清理旧备份只在离屏文档与设置页做。`showDirectoryPicker` / `requestPermission` 需要用户手势，只能在设置页点击回调里发起；离屏文档只 `queryPermission` 不申请。
70. **输出目录未授权不得静默降级到默认下载目录**。手动导出在点击手势内申请，失败就明说；自动备份写失败回错误文案并保留欠账，由设置页「授权」恢复后 `BACKUP_OUTPUT_CHANGED` 清退避、整体标脏立刻备一轮。
71. **自定义输出目录与默认下载目录的清理分开**：自定义目录由离屏文档写完后枚举目录条目清理（同名覆盖无「 (n)」副本、不查下载历史），默认下载目录才按文件路径归并下载历史清理；两条路径都只删当前域的备份前缀文件。
