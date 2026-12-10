// ---------- 主网格自适应卡宽（纯函数） ----------
// 仅供 VirtualGrid #applyLayout（及外部只读估算）使用：列数/卡宽公式只保留在这里，
// 任何调用方只允许传参数、不得内联复刻。侧边作品栏自 2026-12-04 起使用独立的固定
// 卡宽（SIDEBAR_CARD_SIZE），不再复用本函数。
//
// 规则（与设计红线「容差带搜索」一致）：候选列数 c 的填满卡宽 w(c) = (W − (c−1)·gap) / c
// 随 c 单调递减；可行域 w(c) ∈ [ideal×bandMin, ideal×bandMax]，取 |w − ideal| 最小者，
// 平手取列多者（偏向密度）。可行域外取 hi 列并把卡宽钳到上限 maxW，余量交给
// justify-content: center 均分，绝不向下破下限。
export function computeGridLayout(containerW, idealW, band, gap) {
  if (!(containerW > 0) || !(idealW > 0) || !band || !(gap >= 0)) return null;
  const minW = idealW * band.min;
  const maxW = idealW * band.max;
  const hi = Math.max(1, Math.floor((containerW + gap) / (minW + gap)));
  const lo = Math.max(1, Math.ceil((containerW + gap) / (maxW + gap)));
  let cols = lo;
  if (lo <= hi) {
    let bestDev = Infinity;
    for (let c = lo; c <= hi; c++) {
      const w = (containerW - (c - 1) * gap) / c;
      const dev = Math.abs(w - idealW);
      if (dev < bestDev || (dev === bestDev && c > cols)) {
        cols = c;
        bestDev = dev;
      }
    }
  } else {
    cols = hi;
  }
  // 1/64px（LayoutUnit）向下对齐：杜绝浮点和 > W 的 1e-13 级横向溢出（#mainGrid
  // overflow-y:auto 使 overflow-x 同为 auto，亚像素越界会顶出横向滚动条）
  const cardW = Math.floor(Math.min((containerW - (cols - 1) * gap) / cols, maxW) * 64) / 64;
  return { cols, cardW };
}
