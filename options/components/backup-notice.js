// ---------- BackupNotice（丢库提醒浮层） ----------
import { config, dom, state, services } from '../core.js';
import { dialog } from './dialog.js';
// 「导入备份」走数据管理页同一入口：ImportExport → appShell → settings 的环由 live binding
// 在点击时才消解（与 settings.js 引 ImportExport 同理）
import { importExport } from '../data/import-export.js';

// background 冷启动发现某域条数不足上次备份的一半（IndexedDB 被浏览器丢弃重建、配置损坏
// 等）时，该域的自动备份被暂停，lost 列表随 BACKUP_STATE 推来。本浮层固定在页面底部居中、
// 不占网格布局：「导入备份」走数据管理页同一导入入口（选文件 → 既有导入流程），「已处理」
// 解除暂停。条数自行恢复（用户已导入）时 background 自动解除，本条随之消失。
// 为什么要求先恢复再扫描见 options/main.js 的 confirmScanOnLostDomain
class BackupNotice {
  #lost = [];

  constructor() {
    this.#bindEvents();
  }

  // 最近一次状态快照里的疑似丢库域：任务发起前的软提示据此判断
  isLost(domain) {
    return this.#lost.includes(domain);
  }

  // BACKUP_STATE 广播 / BACKUP_GET_STATE 应答 → 显隐与文案
  apply(snapshot) {
    if (!dom.backupNotice) return;
    this.#lost = Array.isArray(snapshot?.lost)
      ? snapshot.lost.filter((domain) => config.DOMAINS_META[domain])
      : [];
    dom.backupNotice.classList.toggle("hidden", this.#lost.length === 0);
    if (!this.#lost.length) return;
    const names = this.#lost.map((domain) => config.DOMAINS_META[domain].label).join("、");
    dom.backupNoticeText.textContent =
      `检测到${names}域数据异常：条数不到上次备份的一半。建议先导入备份再扫描——` +
      "先扫描会让备份里原来的保存顺序失效。这些域的自动备份已暂停。";
  }

  #bindEvents() {
    if (!dom.backupNotice) return;
    // 导入目标优先当前域（用户正看着的就是要恢复的），否则取第一个异常域
    dom.backupNoticeImportBtn.addEventListener("click", () => {
      const domain = this.#lost.includes(state.domain) ? state.domain : this.#lost[0];
      if (domain) importExport.pickImportFile(domain);
    });
    // 「已处理」：解除全部异常域的暂停；background 随后广播新状态，本条收起
    dom.backupNoticeDismissBtn.addEventListener("click", async () => {
      dom.backupNoticeDismissBtn.disabled = true;
      try {
        for (const domain of this.#lost) {
          const res = await services.bgMsg({ type: "BACKUP_ACK_LOST", domain });
          if (!res || res.ok !== true) throw new Error(res?.error || "未知错误");
        }
      } catch (err) {
        dialog.showToast("操作失败：" + (err?.message || String(err)), "error");
      } finally {
        dom.backupNoticeDismissBtn.disabled = false;
      }
    });
  }
}
export const backupNotice = new BackupNotice();
