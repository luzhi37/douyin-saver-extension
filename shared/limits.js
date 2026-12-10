// ---------- 跨层数值上限（background / options 单一来源） ----------
// 纯常量模块：不依赖 chrome.* / DOM。改数值只改这里。

// options 活动 DOM 硬上限默认值；运行时可经设置「网格 → 挂载」覆盖
//（runtimeConfig.gridMountMax，只校验 ≥1，不设上下限）。
export const GRID_MOUNT_MAX = 600;

// background 网格首屏页大小默认值；运行时可经设置「网格 → 分页」覆盖
//（runtimeConfig.gridFirstPageSize，只校验 ≥1，不设上下限）。与活动上限解耦：
// 首屏小于活动上限时首帧可能铺不满骨架，大于则多拉当前挂不下的记录。
export const GRID_FIRST_PAGE_SIZE = 600;

// background 网格续页大小默认值；搜索/筛选结果每读完一页就按此条数继续追加，
// 搜索框计数也按该步长增长。运行时可经设置「网格 → 分页」覆盖
//（runtimeConfig.gridPageSize，只校验 ≥1，不设上下限）。
export const GRID_PAGE_SIZE = 1000;

// options 滚近底部单次扩容槽位上限默认值；运行时可经设置「网格 → 挂载」覆盖
//（runtimeConfig.gridExtendStep，只校验 ≥1，不设上下限）。实际单步还受活动窗口
// 上限与已加载条数截断。
export const GRID_EXTEND_STEP = 1000;

// 回顾：默认抽取数量 / 单批上限 / 排除集上限。
// options 用于设置面板与抽取钳制，background 用于抽样与落库截断，两侧必须同值。
export const REVIEW_DEFAULT_COUNT = 20;
export const REVIEW_MAX_COUNT = 500;
export const REVIEW_MAX_EXCLUDE = 2000;

// 回顾去重记忆窗口（方案 A：跨批次的「已看过」主键集）：默认值。
// 两个主键空间（作品三域共享 awemeId、作者两域共享 uid）各存一份，只存主键串；
// 8000 条约 176KB（chrome.storage.local 单键，远低于配额）。可配值不设上下限，
// 由设置页提示「过大占存储、过小去重效果弱」的风险。
export const REVIEW_SEEN_MAX_DEFAULT = 8000;

// 消息分块：chrome.runtime 单条消息（请求/响应同限）硬上限 64MiB，大文本双向传输必须分块。
// 按字符数计量：CJK 内容序列化后最多 ~3 字节/字符，8M 字符 ≈ 最大 24MB 消息体，留足余量。
// 阈值/块大小两侧必须同值（options 决定切分，background 决定缓冲拼合）。
export const EXPORT_CHUNK_CHARS = 8 * 1024 * 1024;         // 导出每块目标长度（字符）
export const TRANSFER_SESSION_TTL = 5 * 60 * 1000;         // 分块传输会话过期（导出键快照 + 导入缓冲，滑动续期）
export const IMPORT_TRANSFER_THRESHOLD = 16 * 1024 * 1024; // 导入文件超过该字符数时分块上行
export const IMPORT_TRANSFER_CHUNK = 8 * 1024 * 1024;      // 导入单块字符数
export const EXPORT_BATCH_KEYS = 500;                      // 导出块内逐批 getBatch 的键批大小
