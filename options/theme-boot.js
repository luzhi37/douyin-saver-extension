// ---------- theme-boot：首帧外观（阻塞式，先于样式表执行） ----------
// MV3 扩展页 CSP 禁止内联脚本，因此用独立 classic script 在 <link rel=stylesheet> 之前
// 读一次本地偏好并写 <html data-theme>，避免「先白闪再变黑」。运行期切换见 theme.js。
(function () {
  var pref = "auto";
  try {
    // 与 theme.js 的 THEME_KEY 必须一致（classic script 不能 import ESM）
    var saved = localStorage.getItem("douyin_ui_theme");
    if (saved === "light" || saved === "dark" || saved === "auto") pref = saved;
  } catch (e) {
    /* 非扩展上下文 / 存储被禁：按跟随系统处理 */
  }
  var dark = false;
  try {
    dark = window.matchMedia("(prefers-color-scheme: dark)").matches;
  } catch (e) {
    /* 老浏览器无 matchMedia：走浅色 */
  }
  var root = document.documentElement;
  root.dataset.themePref = pref;
  root.dataset.theme = pref === "auto" ? (dark ? "dark" : "light") : pref;

  // 左侧导航轨固定收起态（纯图标）：不读旧偏好、不随窗口宽度展开，避免首帧闪动。
  root.dataset.rail = "collapsed";
})();
