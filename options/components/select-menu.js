// ---------- SelectMenu ----------
// 自绘下拉（.sb-scope）统一交互：鼠标 + 键盘 + ARIA。
// 搜索栏/顶栏下拉 DOM 由 options.html 提供；动态宿主先落选项再实例化。
const FOCUS_CLASS = "is-focus";
const HIDDEN_CLASS = "hidden";
const SVG_NS = "http://www.w3.org/2000/svg";

export class SelectMenu {
  #el;
  #menu;
  #valueEl;
  #options;
  #optionAttr;
  #onSelect;
  #announceValue;
  #baseLabel;
  #activeIndex = 0;
  #isOpen = false;
  #onClickHandler = (e) => this.#onClick(e);
  #onKeydownHandler = (e) => this.#onKeydown(e);
  #onDocumentClick = (e) => {
    if (this.#isOpen && !this.#el.contains(e.target)) this.close();
  };

  constructor(el, onSelect, { optionAttr = "data-value", announceValue = false } = {}) {
    this.#el = el;
    this.#menu = el?.querySelector(".sb-scope-menu") || null;
    this.#valueEl = el?.querySelector(".sb-scope-value") || null;
    this.#options = el ? Array.from(el.querySelectorAll(".sb-scope-option")) : [];
    this.#optionAttr = optionAttr;
    // 图标触发器（顶栏类型/排序）没有可见文案：当前值并入 aria-label 兜住读屏与自动化；
    // 带文案的选择器不开此开关，aria-label 保持 HTML 里写死的只读语义
    this.#announceValue = announceValue === true;
    this.#baseLabel = el?.getAttribute("aria-label") || "";
    // onSelect 可选：本类对外复用，允许只读展示实例不传回调
    this.#onSelect = typeof onSelect === "function" ? onSelect : () => {};
    if (!this.#menu || this.#options.length === 0) return;

    this.#mountCheckIcons();
    this.#initA11y();
    this.#bindEvents();
    this.#isOpen = !this.#menu.classList.contains(HIDDEN_CLASS);
    this.#el.setAttribute("aria-expanded", String(this.#isOpen));
    this.#el.classList.toggle("is-open", this.#isOpen);
  }

  // 按选项属性值同步文案/激活态/aria-selected；值失配时只回退文案
  sync(value, fallback = "") {
    const index = this.#options.findIndex((opt) => opt.getAttribute(this.#optionAttr) === value);
    if (index < 0) {
      if (this.#valueEl) this.#valueEl.textContent = fallback;
      this.#options.forEach((opt) => {
        opt.classList.remove("active");
        opt.setAttribute("aria-selected", "false");
      });
      this.#syncAriaLabel(fallback);
      return;
    }
    this.#activeIndex = index;
    this.#options.forEach((opt, i) => {
      const on = i === index;
      opt.classList.toggle("active", on);
      opt.setAttribute("aria-selected", String(on));
    });
    const text = this.#options[index].textContent.trim();
    if (this.#valueEl) this.#valueEl.textContent = text;
    this.#syncAriaLabel(text);
    if (this.#isOpen) this.#setActive(index);
  }

  open() {
    if (this.#isOpen) return;
    this.#isOpen = true;
    this.#menu.classList.remove(HIDDEN_CLASS);
    this.#el.classList.add("is-open");
    this.#el.setAttribute("aria-expanded", "true");
    const active = this.#options.findIndex(
      (opt) => opt.classList.contains("active") && !opt.classList.contains(HIDDEN_CLASS),
    );
    const visible = this.#visibleOptions();
    this.#activeIndex = active >= 0 ? active : this.#options.indexOf(visible[0] || this.#options[0]);
    this.#setActive(this.#activeIndex);
    if (document.activeElement !== this.#el) this.#el.focus({ preventScroll: true });
  }

  close({ focus = false } = {}) {
    if (!this.#isOpen) {
      if (focus) this.#el.focus({ preventScroll: true });
      return;
    }
    this.#isOpen = false;
    this.#menu.classList.add(HIDDEN_CLASS);
    this.#el.classList.remove("is-open");
    this.#el.setAttribute("aria-expanded", "false");
    this.#el.removeAttribute("aria-activedescendant");
    this.#options.forEach((opt) => opt.classList.remove(FOCUS_CLASS));
    if (focus) this.#el.focus({ preventScroll: true });
  }

  toggle() {
    if (this.#isOpen) this.close();
    else this.open();
  }

  // 图标触发器没有可见文案：把当前值并入 aria-label（「作品类型：视频」），读屏与自动化
  // 仍能读到选中态；带文案的选择器不开此开关，aria-label 维持 HTML 的只读语义
  #syncAriaLabel(text) {
    if (!this.#announceValue || !this.#el || !this.#baseLabel) return;
    this.#el.setAttribute("aria-label", text ? `${this.#baseLabel}：${text}` : this.#baseLabel);
  }

  // 选中勾选走 sprite 图标，不用字体 ✓（字形随字体漂移、贴边且不可控）；
  // 图标无文本节点，valueEl 读取的 option.textContent 仍是纯文案
  #mountCheckIcons() {
    this.#options.forEach((opt) => {
      if (opt.querySelector(".sb-scope-check")) return;
      const svg = document.createElementNS(SVG_NS, "svg");
      svg.setAttribute("class", "sb-scope-check");
      svg.setAttribute("aria-hidden", "true");
      const use = document.createElementNS(SVG_NS, "use");
      use.setAttribute("href", "#icon-check");
      svg.appendChild(use);
      opt.appendChild(svg);
    });
  }

  #initA11y() {
    const base = this.#el.id || "sbSelect";
    if (!this.#menu.id) this.#menu.id = `${base}Menu`;
    this.#el.setAttribute("role", "combobox");
    this.#el.setAttribute("tabindex", "0");
    this.#el.setAttribute("aria-haspopup", "listbox");
    this.#el.setAttribute("aria-controls", this.#menu.id);
    this.#menu.setAttribute("role", "listbox");
    this.#menu.setAttribute("aria-label", `${this.#el.getAttribute("aria-label") || "选项"}选项`);
    this.#options.forEach((opt, i) => {
      opt.setAttribute("role", "option");
      // 选项不进 Tab 序：焦点留在 combobox，用 aria-activedescendant 表达高亮项
      opt.setAttribute("tabindex", "-1");
      if (!opt.id) opt.id = `${base}Opt${i}`;
      opt.setAttribute("aria-selected", String(opt.classList.contains("active")));
    });
    const active = this.#options.findIndex((opt) => opt.classList.contains("active"));
    this.#activeIndex = active >= 0 ? active : 0;
  }

  #bindEvents() {
    this.#el.addEventListener("click", this.#onClickHandler);
    this.#el.addEventListener("keydown", this.#onKeydownHandler);
    document.addEventListener("click", this.#onDocumentClick);
  }

  #onClick(e) {
    const opt = e.target.closest(".sb-scope-option");
    if (opt) {
      this.#select(opt);
      return;
    }
    if (this.#menu.contains(e.target)) return;
    this.toggle();
  }

  #onKeydown(e) {
    if (e.key === "Escape") {
      if (!this.#isOpen) return;
      e.preventDefault();
      e.stopPropagation();
      this.close({ focus: true });
      return;
    }
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!this.#isOpen) this.open();
      else this.#select(this.#options[this.#activeIndex]);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!this.#isOpen) {
        this.open();
        return;
      }
      this.#move(e.key === "ArrowDown" ? 1 : -1);
      return;
    }
    if (e.key === "Home" || e.key === "End") {
      if (!this.#isOpen) return;
      e.preventDefault();
      const visible = this.#visibleOptions();
      if (visible.length === 0) return;
      const target = e.key === "Home" ? visible[0] : visible[visible.length - 1];
      this.#setActive(this.#options.indexOf(target));
      return;
    }
    if (e.key === "Tab" && this.#isOpen) this.close();
  }

  #select(opt) {
    const index = this.#options.indexOf(opt);
    if (index < 0) return;
    this.#options.forEach((item, i) => {
      const on = i === index;
      item.classList.toggle("active", on);
      item.setAttribute("aria-selected", String(on));
    });
    const text = opt.textContent.trim();
    if (this.#valueEl) this.#valueEl.textContent = text;
    this.#syncAriaLabel(text);
    this.#onSelect(opt);
    this.close({ focus: true });
  }

  #move(step) {
    const visible = this.#visibleOptions();
    if (visible.length === 0) return;
    const current = this.#options[this.#activeIndex];
    let pos = visible.indexOf(current);
    if (pos < 0) pos = step > 0 ? -1 : 0;
    const next = visible[(pos + step + visible.length) % visible.length];
    this.#setActive(this.#options.indexOf(next));
  }

  // 键盘导航跳过隐藏选项（按域显隐的控件复用同一套开合逻辑）
  #visibleOptions() {
    return this.#options.filter((opt) => !opt.classList.contains(HIDDEN_CLASS));
  }

  #setActive(index) {
    if (index < 0 || index >= this.#options.length) return;
    this.#activeIndex = index;
    this.#options.forEach((opt, i) => opt.classList.toggle(FOCUS_CLASS, i === index));
    const active = this.#options[index];
    if (active) this.#el.setAttribute("aria-activedescendant", active.id);
  }
}
