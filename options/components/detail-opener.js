// ---------- detailOpener ----------
// 侧栏 → 详情的单向调用桥：Sidebar 不直接 import Detail（避免 detail ↔ sidebar 模块环），
// Detail 在模块初始化时注册打开函数与媒体在播查询；用户交互发生在全部模块装载后。

export const detailOpener = {
  open: null,
  // 详情媒体是否在播（视频播放 / 图集轮播）：详情与侧栏瓜分同屏时，侧栏悬停预览据此
  // 做播放互斥。Detail 在模块初始化时注册（detail-opener.js 不持有详情状态）
  isMediaPlaying: null,
};
