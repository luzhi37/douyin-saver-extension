// ---------- GridRegistry ----------
// 七网格实例注册表（自 SearchBar 的 gridForDomain 拆出）：网格模块在定义实例后向本表
// 登记，消费方（SearchBar / AppShell / Detail / Batch / Sidebar）只查表、不 import 具体
// 网格类，避免「网格 → 详情/侧栏 → 搜索栏 → 网格」的模块环继续扩大。
// 本文件不得 import 任何 grid/component 模块，否则环会重新长回来。

import { dom, state } from "../core.js";

class GridRegistry {
  #grids = new Map();

  register(domain, grid) {
    this.#grids.set(domain, grid);
  }

  // 清场换壳：O(1) 换一个空 .main-container 并让所有网格重指向；返回脱离渲染树的旧壳。
  // 容器级事件委托/RO 都绑在稳定的 #mainGrid 上，换壳不需要重绑。
  replaceContainer() {
    const stale = dom.mainContainer;
    if (!stale || !stale.isConnected || !stale.parentNode) return null;
    const fresh = document.createElement("div");
    fresh.className = "main-container";
    // 保持 #mainContainer 身份（调试、测试与外部样式钩子）；业务定位仍以 dom 引用与 class 为准
    if (stale.id) fresh.id = stale.id;
    stale.replaceWith(fresh);
    dom.mainContainer = fresh;
    for (const grid of this.#grids.values()) grid.attachContainer(fresh);
    return stale;
  }

  // 空闲分批销毁已脱离渲染树的旧壳：每轮 8ms，剩余交 requestIdleCallback，
  // 避免一次同步拆卸 600 卡造成长任务。无 rIC 时 setTimeout 兜底。
  destroyDetached(node) {
    if (!node) return;
    const step = () => {
      const deadline = performance.now() + 8;
      while (node.firstChild && performance.now() < deadline) {
        node.firstChild.remove();
      }
      if (!node.firstChild) return;
      if (window.requestIdleCallback) window.requestIdleCallback(step);
      else setTimeout(step, 16);
    };
    step();
  }

  // 各域 → 网格实例统一映射；未知域回退作品网格（与原 SearchBar.gridForDomain 一致）。
  // 回顾域按 state.reviewKind 在作品批次/作者批次之间二选一
  forDomain(domain = state.domain) {
    if (domain === "review") {
      return state.reviewKind === "authors"
        ? this.#grids.get("reviewAuthors")
        : this.#grids.get("reviewWorks");
    }
    return this.#grids.get(domain) || this.#grids.get("works");
  }

  // 作品型三域 → 对应网格实例（Batch 等外部类也需要按域取网格，公开）
  activeWorkRecordGrid() {
    return this.forDomain();
  }
}

export const gridRegistry = new GridRegistry();
