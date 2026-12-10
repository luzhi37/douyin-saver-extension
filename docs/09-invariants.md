# 09 · 不变量与陷阱

这份文档只列“改了会坏、且坏得不明显”的地方。每条给出结论和一行原因；机制细节见对应分册。

## 架构

1. **四层边界不能破**：`inject.js` 不用 `chrome.*`；`content.js` 不碰 IndexedDB；`options` 不直接写库；`shared` 不 import background/options。
2. **六域只在 `shared/domains.js` 定义**。存储表、默认分组、idField/idKey/itemKey 都从它派生，禁止第二套域表。
3. **`options/core.js` 是管理页唯一全局容器**。新模块只能 import，不得自建模块级单例。
4. **双模式分流集中在 `App.#byMode`**。业务代码不要散落 `if (independentMode)`；新增能力先决定归 Tab、独立还是双实现。
5. **没有构建步骤**。新增代码必须是浏览器可直接执行的 ESM；不要引入打包器、TS、运行时依赖。

## 存储

6. **所有写入必须经 `storage.putBatch/patchBatch/deleteBatch/clear`**。绕开即写坏分组计数、作者计数与作者视图代际。
7. **`savedAt` 普通写入不变**；只有点赞/收藏全量扫描会按平台列表序重排（任务级 `baseTime − 全局下标`），关注扫描只给新记录取戳。`updatedAt` 只随内容真变化推进；`groupUpdatedAt` 只随实际换组推进。混用会让导入/合并/排序全部失真。
8. **导入的分组只由 `groupUpdatedAt` 决定**；采集/同步永远本地分组优先。否则一次导入会把用户整理好的分组全部冲掉。
9. **作品型三域的 `uid/groupId/awemeId` 必须是字符串，`createTime/savedAt` 必须是数字**。类型混杂会让 `groupId_uid_sort` 把同一作者拆成两个簇。
10. **播放地址长效优先**。`aweme/v1/play/?` 形态不能被短效 CDN 直链覆盖（双向）。
11. **丢失结论只属于完整扫描终态**。分块确认写、暂停、取消都不得产出“已取关/已取消”。
12. **作者计数表只能由 storage 同事务维护或整体重建**。局部手改必然漂移。
13. **作者视图的 `rev`/token 必须校验**。`VIEW_EXPIRED` 要上抛并整轮重载；`AUTHOR_VIEW_INCOMPLETE` 要降级 saved 分页，禁止 `.catch(() => {})` 吞掉。
14. **分组显示序必须经 `normalizeGroups`**。IDB `getAll()` 是主键序，直接显示会让自定义分组按 UUID 排序。
15. **回顾域只存引用**。展示时回源 hydration；不复制完整记录、不参与导入导出；单批上限 500。

## 消息

16. **所有消息经 `App` 实例的 `route()`**。未知 type 返回错误；不要新增旁路监听器处理业务消息。
17. **失败响应统一 `{ error }`**；业务错误带 `code` 时调用方按 code 分支，不要匹配文案。
18. **单条消息硬上限 64MiB**。大文本必须分块：导出 8Mi 字符/块，导入 >16Mi 字符分块、8Mi/块。
19. **`STORE_CHANGED` 只在 `changed > 0` 发**。≤8 条走点载荷（`upserts/addedIds`），超过走裸 bulk；不要把所有变化都整域重载。
20. **`TASK_DONE` 必须在数据落库与 `STORE_CHANGED` 之后发**。否则任务坞显示完成时网格还是旧数据。
21. **TaskSnapshot 不携带 Port**。队列快照是跨页只读数据，不能把控制句柄暴露给 UI。

## 任务

22. **全局单任务 + FIFO 队列（8）**。`TaskRegistry.start` 返回 `null` 即 `QUEUE_FULL`；不要绕过 registry 直接跑长循环。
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
32. **防双注入守卫必须保留**：`__dyManagerFetchHooked` / `__dyManagerXhrHooked` / `__dyManagerRecordStatusBound`。
33. **按钮状态按 `awemeId` 30 秒 TTL 缓存**；页面重新可见时清空，保证从管理页切回立即刷新。

## 独立模式

34. **签名必须基于最终 URL 的完整查询串**（只缺 `a_bogus`），键顺序一致；`msToken`、`uifid`、`odin_tt` 参与签名，不能剔除。
35. **`a_bogus` 与 webSign 必须共用同一个钟差**。两次取时间会让二者跨秒。
36. **UIFID / odin_tt 必须来自当前登录会话的 Cookie**。签名正确但会话参数不一致 = 403 `sign invalid`。
37. **webSign 默认开启**。关闭只用于实测排斥该头的端点；`WEB_SIGN_SALT` 轮换会导致 `Signature Not Found`。
38. **DNR 规则 4/5 不能设置 `Origin`**。真实同源请求不带 Origin，设置了会被 WAF 拦截。
39. **点赞材料不落 `private_key`**；`dtrait` 只能从页面抓取，不能本地生成。
40. **没有可信 msToken 就省略**。不要回退随机值；严格端点不认。

## 管理页

41. **`state.dataVersion` 是视图缓存唯一失效判据**。绕过 store 封装的原地写入必须手动自增。
42. **`getWorksView` / `getAuthorRecordsView` 返回共享数组**，调用方只读；要改序自行拷贝。
43. **活动 DOM ≤ `GRID_MOUNT_MAX`，且 `total ≤ GRID_MOUNT_MAX ⟺ #headTrim === 0`**。后者破坏会让上滚整屏空白。
44. **窗口不得越过已加载条目**（`min(totalSlots, viewItems.length)`）。用首页 total 会冲进无数据尾部，整屏骨架且滚动空间不断前移。
45. **整窗重挂按 key 复用重叠节点**。整窗重克隆会让视口内卡片瞬间回灰骨架。
46. **清空尾部占位不能清掉行高/列数缓存**。窗口重挂与远跳追赶依赖它。
47. **详情导航用 `renderedItems()`**，不是视图函数；网格会话关闭详情才 `restoreGridScroll`，侧栏会话不碰主网格。
48. **网格入口 `openDetail` 必须先清 `#externalList`**；否则旧侧栏快照继续充当导航源，K/N 脱节。
49. **Shift 区间是替换语义，锚点只由普通点击写入**。并集 + 锚点跟走会造成“选 100 得 1000+”。
50. **勾选必须走 `batch.updateCheckboxDOM`**；直接 toggle class 会让图标透明。
51. **图片槽位一律 `div + background-image`，禁止 `<img src>`**；探针成功才提交，失败不落可见节点。
52. **探针可见性只能查 IntersectionObserver 集合**，禁止逐项 `getBoundingClientRect`；每帧必须扫全队列，不能只扫队首。
53. **容器级点击委托绑 `#mainGrid`**；不要绑会被换壳重建的 `#mainContainer`。
54. **临时 `display:none` 的容器内禁止测量并写几何**。详情打开时分组条 `offsetWidth = 0`，滑块必须保留旧几何。
55. **侧栏是跨域常驻工作区**。切域不收起、不清作者上下文、不重置宽度；侧栏与主网格是两套独立浏览上下文。
56. **长操作锁 `state.preventDialogClose` 必须 `try/finally` 释放**；Esc 只由 `main.js` 单点收口，详情不自管 Esc。
