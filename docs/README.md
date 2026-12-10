# 文档索引

这套文档只回答三类问题：**系统由哪些部分组成**、**跨模块的契约是什么**、**改哪里不会踩坏已有机制**。具体实现以源码为准，文档不逐行复述代码。

## 阅读顺序

1. [01-architecture.md](./01-architecture.md) — 分层、双模式、目录职责、启动生命周期、配置体系。
2. [02-storage.md](./02-storage.md) — IndexedDB 结构、六域记录、合并语义、时间戳与计数。
3. [03-messaging.md](./03-messaging.md) — 全部消息、分页协议、广播与错误码。
4. [04-tasks.md](./04-tasks.md) — 任务队列、暂停/取消、请求车道、批次休息与限流。
5. [05-independent-mode.md](./05-independent-mode.md) — 独立模式凭据、签名、DNR 与各端点。
6. [06-tab-mode.md](./06-tab-mode.md) — 页面注入、签名捕获、content 桥。
7. [07-options-ui.md](./07-options-ui.md) — 管理页布局、视图模型、虚拟网格、侧栏与详情。
8. [08-import-export.md](./08-import-export.md) — 备份文件格式、分块传输与导入对账。
9. [09-invariants.md](./09-invariants.md) — 必须保持的不变量与高频陷阱。

## 学习层

技术分册是**查阅型**文档；如果你想从一条调用链理解“为什么这样设计”，看 [learning/README.md](./learning/README.md)。学习笔记不是契约，允许过期，源码才是唯一事实源。

已写：

- [learning/00-primer.md](./learning/00-primer.md) — 面向嵌入式背景的 Web 扩展入门：上下文、DOM、IndexedDB、fetch/XHR、DNR。
- [learning/01-save-work.md](./learning/01-save-work.md) — 一条作品从播放器按钮到 IndexedDB，再到管理页网格的完整链路。
- [learning/02-scan-favorites.md](./learning/02-scan-favorites.md) — 扫描点赞的任务队列、暂停/取消、分块确认写与丢失结论。
- [learning/03-virtual-grid.md](./learning/03-virtual-grid.md) — 虚拟网格的窗口、占位、两段式渲染、换壳与探针队列。
- [learning/04-signing.md](./learning/04-signing.md) — 独立模式的 Cookie、指纹、ABogus、webSign 与 DNR。
- [learning/05-group-switch.md](./learning/05-group-switch.md) — 切换分组的清场、page 0、索引续页与活动 DOM 上限。
- [learning/06-storage-indexes.md](./learning/06-storage-indexes.md) — IndexedDB 表/索引、keyset 分页、时间戳、合并、计数与作者视图。
- [learning/07-tab-mode.md](./learning/07-tab-mode.md) — 主世界/隔离世界、fetch/XHR hook、签名捕获、请求桥与按钮注入。
- [learning/08-task-system.md](./learning/08-task-system.md) — 任务队列、Port 寿命、暂停/取消安全点、RequestGate、批次休息与限流。
- [learning/09-import-export.md](./learning/09-import-export.md) — 导出会话、8Mi 分块、16Mi 导入阈值、schema v2、分组对账与合并。
- [learning/10-review.md](./learning/10-review.md) — 回顾域引用、hydration、部分 Fisher-Yates、reviewSeen 窗口与批次替换。
- [learning/11-performance-playbook.md](./learning/11-performance-playbook.md) — 全项目优化按“少做/晚做/分批/复用/可中断”归类，含代价与测量。
- [learning/12-ui-shell.md](./learning/12-ui-shell.md) — 管理页组合根、store、视图模型、七网格、侧栏/详情导航、批量与图片槽位。
- [learning/13-glossary.md](./learning/13-glossary.md) — 扩展、DOM、IndexedDB、网络、任务与项目专有术语速查。

## 维护约定

- **一个事实只写一处。** 例如消息名只在 03 维护，存储字段只在 02 维护，不要在 AGENTS.md 或其它分册重复整表。
- **文档不记录历史。** 不写“某年某月改过什么”、不写已被替换的旧方案；只描述当前行为。历史留在 git。
- **改契约必须同步文档。** 新增消息、变更记录字段、调整任务生命周期、修改导入格式时，同一次改动内更新对应分册与 `AGENTS.md` 的索引。
- **代码注释是第二层文档。** 复杂机制的“为什么”优先写在实现旁边的注释里；分册负责把散落的约束组织成可读的整体。
