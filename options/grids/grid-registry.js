// ---------- GridRegistry ----------
// 五网格实例注册表（自 SearchBar 的 gridForDomain 拆出）：网格模块在定义实例后向本表
// 登记，消费方（SearchBar / AppShell / Detail / Batch / Sidebar）只查表、不 import 具体
// 网格类，避免「网格 → 详情/侧栏 → 搜索栏 → 网格」的模块环继续扩大。
// 本文件不得 import 任何 grid/component 模块，否则环会重新长回来。

import { state } from "../core.js";

class GridRegistry {
  #grids = new Map();

  register(domain, grid) {
    this.#grids.set(domain, grid);
  }

  // 各域 → 网格实例统一映射；未知域回退作品网格（与原 SearchBar.gridForDomain 一致）。
  forDomain(domain = state.domain) {
    return this.#grids.get(domain) || this.#grids.get("works");
  }

  // 作品型三域 → 对应网格实例（Batch 等外部类也需要按域取网格，公开）
  activeWorkRecordGrid() {
    return this.forDomain();
  }
}

export const gridRegistry = new GridRegistry();
