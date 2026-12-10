// ---------- theme（外观：跟随系统 / 浅色 / 深色） ----------
// options 侧纯本地偏好：localStorage 单键，不进 chrome.storage / runtimeConfig。
// theme-boot.js 已在样式表前写了一次 data-theme（防首帧闪色）；此处负责运行期切换、
// 系统外观变化监听与响应式重解析。settings.js 只调用 pref()/set()，不自行读存储。
// 与 theme-boot.js 的 localStorage key 必须一致（classic script 不能 import ESM）
const THEME_KEY = "douyin_ui_theme";
const THEME_PREFS = new Set(["auto", "light", "dark"]);
const themeMedia = window.matchMedia("(prefers-color-scheme: dark)");

function resolveTheme(pref) {
  return pref === "auto" ? (themeMedia.matches ? "dark" : "light") : pref;
}

export const theme = {
  pref() {
    try {
      const saved = localStorage.getItem(THEME_KEY);
      return THEME_PREFS.has(saved) ? saved : "auto";
    } catch {
      return "auto";
    }
  },

  current() {
    return document.documentElement.dataset.theme || resolveTheme(this.pref());
  },

  // 应用并持久化：立即生效（设置页单选不等待关闭弹窗）
  set(pref) {
    const next = THEME_PREFS.has(pref) ? pref : "auto";
    try {
      localStorage.setItem(THEME_KEY, next);
    } catch {
      /* 存储被禁：本次会话仍生效 */
    }
    document.documentElement.dataset.themePref = next;
    document.documentElement.dataset.theme = resolveTheme(next);
  },

  init() {
    this.set(this.pref());
    themeMedia.addEventListener("change", () => {
      if (this.pref() === "auto") this.set("auto");
    });
  },
};
