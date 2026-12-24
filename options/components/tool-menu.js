// ---------- ToolMenu（顶栏右端工具菜单） ----------
// 2026-12-08 由左导航轨「工具」分组迁入顶栏：原三枚图标按钮（校准 / 扫描 / 工具弹窗）
// 收进菜单；2026-12-16 原工具弹窗的「清理」也迁入本菜单（按当前域能力置灰）。
// 触发器弹出纵向动作菜单（浮层与顶栏下拉 .sb-scope-menu 同规格，无勾选图标，菜单项为
// 纯图标按钮），点任一项即收起。本类只管开合、外点关闭与 Esc 收口；菜单项的业务动作仍由
// main.js 组合根绑定（组件不反向 import sync / author-import，避免模块图新增环）。
import { dom } from "../core.js";

const HIDDEN_CLASS = "hidden";

export class ToolMenu {
  #wrap = dom.toolMenu;
  #trigger = dom.btnToolMenu;
  #panel = dom.toolMenuPanel;
  #isOpen = false;
  #bound = false;

  // 绑定时机交给组合根（main.js init）：DOM 事件统一在组合根起手，组件不自启监听
  init() {
    // 结构缺失时静默降级：菜单不存在不影响顶栏其余控件
    if (this.#bound || !this.#wrap || !this.#trigger || !this.#panel) return;
    this.#bound = true;

    this.#trigger.addEventListener("click", () => this.toggle());
    // 面板内任一按钮点下即收起（禁用按钮不派发 click，菜单保持打开供用户看清禁用态）
    this.#panel.addEventListener("click", (e) => {
      if (e.target.closest("button")) this.close();
    });
    // 键盘收口（容器级：事件冒泡到 document 之前截断，不进 main.js 的全局裁决）
    // · Esc —— 菜单是本页最轻的一层，打开时必须先关菜单，不能落到「弹窗 → 详情 → 失焦」；
    //   焦点在开菜单时必然在菜单内（只有点在触发器上才会开）
    // · ↑ ↓ / Home / End —— role="menu" 的键盘契约，在可用项间循环移动焦点；
    //   焦点还在触发器时按方向键直接进入第一枚（纵向菜单，Tab 仍按 DOM 序）
    this.#wrap.addEventListener("keydown", (e) => {
      if (!this.#isOpen) return;
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close({ focus: true });
        return;
      }
      const items = [...this.#panel.querySelectorAll("button:not(:disabled)")];
      if (items.length === 0) return;
      const index = items.indexOf(document.activeElement);
      let next = -1;
      if (e.key === "ArrowDown") next = (index + 1) % items.length;
      else if (e.key === "ArrowUp") next = index <= 0 ? items.length - 1 : index - 1;
      else if (e.key === "Home") next = 0;
      else if (e.key === "End") next = items.length - 1;
      if (next < 0) return;
      e.preventDefault();
      items[next].focus();
    });
    // 文档级外点关闭：触发器与面板都算「内」，其余位置一律收起
    document.addEventListener("click", (e) => {
      if (this.#isOpen && !this.#wrap.contains(e.target)) this.close();
    });
    // 兜底：焦点被 Tab 带出菜单后按 Esc 仍应关菜单（此时 document 监听已先跑完失焦，
    // 这里只做收起，不再夺焦）
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.#isOpen) this.close();
    });

    this.#isOpen = !this.#panel.classList.contains(HIDDEN_CLASS);
    this.#syncState();
  }

  open() {
    if (this.#isOpen) return;
    this.#isOpen = true;
    this.#panel.classList.remove(HIDDEN_CLASS);
    this.#syncState();
  }

  close({ focus = false } = {}) {
    if (!this.#isOpen) {
      if (focus && this.#trigger) this.#trigger.focus({ preventScroll: true });
      return;
    }
    this.#isOpen = false;
    this.#panel.classList.add(HIDDEN_CLASS);
    this.#syncState();
    if (focus) this.#trigger.focus({ preventScroll: true });
  }

  toggle() {
    if (this.#isOpen) this.close();
    else this.open();
  }

  #syncState() {
    if (!this.#trigger) return;
    this.#trigger.setAttribute("aria-expanded", String(this.#isOpen));
    this.#trigger.classList.toggle("is-open", this.#isOpen);
  }
}

export const toolMenu = new ToolMenu();
