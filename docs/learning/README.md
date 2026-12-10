# 学习笔记

这层不是契约，也不是 API 参考。

`docs/01-09` 回答“系统现在是什么样、改哪里不会坏”；这里回答“这条链路为什么这样设计、我该按什么顺序读”。**源码才是唯一事实源**，笔记只记录理解、取舍、实验和疑问，允许过期。

## 怎么用

0. 没有前端经验，先读 [00-primer.md](./00-primer.md)；它用单片机/上位机类比补齐 DOM、IndexedDB、fetch/XHR、DNR 这些前置概念。
1. 按下面的推荐路线读，不要从目录结构开始逐个模块看。
2. 打开笔记里列出的源码文件，对着函数读；遇到分叉就停下来记问题。
3. 按“验证/自测”一节跑一遍，确认自己的理解能被运行时行为印证。
4. 把没搞懂的问题写进笔记末尾，下一次阅读时优先解决。

## 推荐路线

```text
第一阶段  基础
  00-primer

第二阶段  一条保存链
  01-save-work

第三阶段  长任务
  02-scan-favorites → 08-task-system

第四阶段  大数据 UI
  03-virtual-grid → 05-group-switch → 06-storage-indexes → 12-ui-shell

第五阶段  网络
  07-tab-mode → 04-signing

第六阶段  数据工具
  09-import-export → 10-review

第七阶段  收尾
  11-performance-playbook

随时查阅
  13-glossary
```

如果你只想先解决两个问题：

- 网格滚动：`00` 的 DOM/渲染 → `03` → `11`
- 切组：`00` 的 IndexedDB → `05` → `06` → `11`

## 目录

| 笔记 | 这条链能学到什么 |
|---|---|
| [00-primer.md](./00-primer.md) | **零基础先读**：扩展四个上下文、DOM/渲染、IndexedDB、fetch/XHR、CORS、DNR、消息和 JS 语法，全部用单片机/上位机类比 |
| [01-save-work.md](./01-save-work.md) | 一次“保存作品”如何穿过主世界、隔离世界、Service Worker、IndexedDB 和管理页；消息、合并、广播、局部更新如何配合 |
| [02-scan-favorites.md](./02-scan-favorites.md) | 扫描点赞如何排队、暂停、取消、分块确认写、退避限流，以及为什么丢失结论只能在完整扫描终态产生 |
| [03-virtual-grid.md](./03-virtual-grid.md) | 几千条作品如何只挂载固定数量的卡：窗口、头部/尾部占位、两段式渲染、换壳、快滚和探针队列 |
| [04-signing.md](./04-signing.md) | 独立模式如何用 Cookie、指纹、`a_bogus`、webSign 和 DNR 直连抖音 API，以及 403 的自愈路径 |
| [05-group-switch.md](./05-group-switch.md) | 点击分组后如何清场、只取 page 0、用索引续页，以及为什么万级数据切组不卡 |
| [06-storage-indexes.md](./06-storage-indexes.md) | IndexedDB 表/复合索引、keyset 分页、三个时间戳、合并规则、计数表、作者数视图与缓存失效 |
| [07-tab-mode.md](./07-tab-mode.md) | 主世界/隔离世界、fetch/XHR hook、签名捕获、请求桥、按钮注入与 Tab 模式失败模式 |
| [08-task-system.md](./08-task-system.md) | 任务队列、状态机、Port 寿命、暂停/取消安全点、RequestGate、批次休息、限流与分块写 |
| [09-import-export.md](./09-import-export.md) | 64MiB 消息上限下的导出会话、8Mi 分块、16Mi 导入阈值、schema v2、分组对账与合并 |
| [10-review.md](./10-review.md) | 回顾域只存引用、hydration、部分 Fisher-Yates 抽样、`reviewSeen` 去重窗口与批次 replace/append |
| [11-performance-playbook.md](./11-performance-playbook.md) | 把全项目的优化按“少做/晚做/分批/复用/可中断”归类，并讲清收益、代价和测量方法 |
| [12-ui-shell.md](./12-ui-shell.md) | 管理页组合根、store、视图模型、七网格、侧栏/详情两套导航、批量选区与图片槽位 |
| [13-glossary.md](./13-glossary.md) | 读代码卡住的术语：扩展、DOM、IndexedDB、网络、任务、项目专有词，一处查完 |

## 按问题查

| 你想弄懂 | 先看 |
|---|---|
| 我只会单片机，DOM/IndexedDB/fetch 是什么 | `00-primer` |
| 保存一条作品经过了哪些层 | `01-save-work` |
| 扫描任务怎么暂停/取消/不丢数据 | `02-scan-favorites` → `08-task-system` |
| 几万条作品滚动为什么不卡 | `03-virtual-grid` → `11-performance-playbook` |
| 切分组为什么快、旧数据为什么不串 | `05-group-switch` |
| IndexedDB 索引、分页、合并、计数 | `06-storage-indexes` |
| fetch 和 XHR 有什么区别、为什么 hook 两个 | `00` 的网络一节 → `07-tab-mode` |
| DNR 规则是什么、为什么能伪装同源 | `00` 的 DNR 一节 → `04-signing` |
| 导入导出为什么分块、怎么对账 | `09-import-export` |
| 回顾域怎么随机、怎么避免重复 | `10-review` |
| 侧栏/详情/批量为什么这样设计 | `12-ui-shell` |
| 读代码遇到不认识的词 | `13-glossary` |
| 项目里到底有哪些优化 | `11-performance-playbook` |

## 覆盖边界

- **已覆盖**：Web 扩展基础、保存链路、扫描/任务、虚拟网格、切组、IndexedDB/索引/合并、Tab 模式、独立模式签名、导入导出、回顾、管理页 UI、性能优化总览、术语速查。
- **不单独成篇**：HTTP/CORS 的完整协议课、Chrome 扩展 API 全表、每个抖音端点的逐字段说明、具体性能基准数字。
- **不追求覆盖每一行代码**：这里只写“按一条链路能学会”的部分；完整字段表、消息表、常量表在 `docs/01-09`，不要搬进来。

## 读完后的目标

读完 00–12（13 当词典随时查），并完成每篇的自测/验证，应该能独立回答：

1. 为什么扩展要分主世界、隔离世界、Service Worker、管理页四层？
2. 一条作品从页面按钮到 IndexedDB 再到网格，经过了哪些消息和合并？
3. 3 万条作品为什么只挂几百个 DOM，滚动时如何换窗口？
4. 切组为什么只取 page 0，为什么不能让旧页混进新组？
5. IndexedDB 复合索引、keyset 分页、计数表、作者视图各自解决什么？
6. 任务为什么单车道、为什么要批次休息、暂停为什么只能在安全点？
7. fetch/XHR、Tab/独立模式、DNR、签名之间的分工是什么？
8. 导入导出为什么必须分块，合并时 `savedAt`/`updatedAt`/`groupUpdatedAt` 谁优先？
9. 回顾域为什么只存引用，随机抽样如何避免重复？
10. 一个性能问题应该先测什么、再看哪段代码？

不能保证“一遍就记住”，但按路线读、对着源码看、跑一遍验证，能把“看懂片段”变成“能解释系统”。

## 动手验证（建议按顺序做）

1. **看数据库**：管理页 DevTools → Application → IndexedDB → `douyin-saver` → `works`，确认 `groupId_savedAt_id` 等索引存在，再看一条记录的时间戳。
2. **看切组**：切一个万级分组，Performance 录一次，Console 找 `[DDM] grid load`，Elements 数 `.work-card` 数量，确认旧 `.main-container` 被换掉。
3. **看任务**：发起一次扫描，点暂停，确认任务坞状态、已写数据还在；再继续/取消，观察 `TASK_DONE` 与数据刷新顺序。
4. **看 Tab 模式**：打开抖音页，在 Console 看 `window.__dyManagerFetchHooked` / `__dyManagerXhrHooked`，再发 `GET_SECURITY_STATUS` 看端点是否 `captured`。
5. **看导入导出**：导出一个小组，检查 `schemaVersion: 2` 和 `groups`；再导入，观察 `savedAt` 是否本地优先、分组是否按 `groupUpdatedAt` 接管。

做完这五个实验，再看 `11-performance-playbook` 的“怎么测量”，会更容易把机制和现象对上。

## 一篇笔记的模板

1. **要解决的问题**：没有它会怎样。
2. **朴素方案为什么不够**：性能、竞态、限流、用户体验。
3. **当前调用链**：入口 → 消息 → handler → 存储 → 广播 → UI。
4. **数据形态**：记录在每一步长什么样。
5. **失败路径**：超时、重复、并发、取消、页面关闭。
6. **优化措施与代价**：优化了什么，牺牲了什么，有没有证据。
7. **怎么验证**：DevTools、IndexedDB、任务坞、测试脚本。
8. **我还没搞懂的问题**：留给下一次阅读。

## 维护约定

- 学习笔记**不是契约**。不要在这里维护完整消息表、字段表或常量表，直接链接到 `docs/03-messaging.md`、`docs/02-storage.md` 等分册。
- 每篇笔记开头写“最后对照的代码版本/日期”；代码大改后，要么更新，要么明确标记“可能已过时”。
- 优化措施必须能说清楚“改前的问题”和“改后的收益”。没有证据的“性能更好”不要写。
- 不要在笔记里复制大段源码；只写函数名、调用关系和关键判断。
