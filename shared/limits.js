// ---------- 跨层数值上限（background / options 单一来源） ----------
// 纯常量模块：不依赖 chrome.* / DOM。改数值只改这里。

// options 活动 DOM 硬上限默认值；设置「性能 → 加载」可在 [1, LIMIT] 内覆盖
//（runtimeConfig.gridMountMax）。上限按「改一次卡宽仍不落到长任务」的量级取：
// 注释实测 2000 张约 120ms+，600 张约 20ms；再高就会把折叠侧栏/拖宽重新变成卡顿。
export const GRID_MOUNT_MAX = 600;
export const GRID_MOUNT_MAX_LIMIT = 1200;

// background 网格首屏页大小默认值；设置「性能 → 加载」可在 [1, LIMIT] 内覆盖
//（runtimeConfig.gridFirstPageSize）。与活动上限解耦：首屏小于活动上限时首帧
// 可能铺不满骨架，大于则多拉当前挂不下的记录。上限防止单条响应逼近 64MiB 消息硬边界。
export const GRID_FIRST_PAGE_SIZE = 600;
export const GRID_FIRST_PAGE_SIZE_LIMIT = 2000;

// background 网格续页大小默认值；固定内部值，2026-12-11 移出设置。
// 搜索/筛选结果每读完一页就按此条数继续追加，搜索框计数也按该步长增长。
// 2026-12-16：1000 → 2000，减半续页的串行消息/事务往返（单页估算仍在 64MiB 硬边界内，
// 与首屏可配上限同量级；若实测单页读取/克隆耗时占比高，优先调此值而非并行分页）。
export const GRID_PAGE_SIZE = 2000;

// 消息分块：chrome.runtime 单条消息（请求/响应同限）硬上限 64MiB，大文本双向传输必须分块。
// 按字符数计量：CJK 内容序列化后最多 ~3 字节/字符，8M 字符 ≈ 最大 24MB 消息体，留足余量。
// 阈值/块大小两侧必须同值（options 决定切分，background 决定缓冲拼合）。
export const EXPORT_CHUNK_CHARS = 8 * 1024 * 1024;         // 导出每块目标长度（字符）
export const TRANSFER_SESSION_TTL = 5 * 60 * 1000;         // 分块传输会话过期（导出键快照 + 导入缓冲，滑动续期）
export const IMPORT_TRANSFER_THRESHOLD = 16 * 1024 * 1024; // 导入文件超过该字符数时分块上行
export const IMPORT_TRANSFER_CHUNK = 8 * 1024 * 1024;      // 导入单块字符数
export const EXPORT_BATCH_KEYS = 500;                      // 导出块内逐批 getBatch 的键批大小
