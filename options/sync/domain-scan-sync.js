// ---------- DomainScanSync（点赞/收藏域同步） ----------
import { config, services } from '../core.js';
import { dialog } from '../components/dialog.js';
import { taskDock } from '../components/task-dock.js';
import { batch } from '../data/batch.js';

// ---------- 点赞/收藏域同步（DomainScanSync） ----------
// 扫描结果由 background 直接合并落库 + 丢失检测；本类只负责登记任务坞、收口后置处理。
class DomainScanSync {
  // 从点击到登记期间的防重入（isIndependentMode/findSecUid 为异步，双击窗口内不重复排队）；
  // 按域独立，避免点赞扫描的启动窗口误挡收藏扫描
  #startingDomains = new Set();

  async syncDomain(domain) {
    // B6 队列：同域去重（扫描进行中/暂停中不再重复排队），跨域任务正常入队
    if (this.#startingDomains.has(domain) || taskDock.isDomainBusy(domain)) {
      taskDock.expand();
      dialog.showToast(`${config.DOMAINS_META[domain].label}域任务正在运行`, "info");
      return false;
    }

    this.#startingDomains.add(domain);
    try {
      // favorites 独立模式已支持：sec_user_id + max_cursor 直连分页（2026-12-09 实测）；
      // 载荷内仍条件解析 secUid，Tab 模式走页面请求
      const result = await taskDock.launchRemote({
        begin: {
          kind: domain === "favorites" ? "scanFavorites" : "scanCollections",
          domain,
          total: 0,
          hint: config.DOMAINS_META[domain].label,
          onTrash: (ids) => this.moveLostToTrash(domain, ids),
          onDone: (msg) => this.#onDone(domain, msg),
        },
        queueFullText: "任务队列已满，请稍后重试",
        payload: async () => ({
          type: domain === "favorites" ? "FETCH_FAVORITES" : "FETCH_COLLECTION",
          persist: domain,
          ...(domain === "favorites" ? { secUid: await services.findSecUid() } : {}),
        }),
      });
      if (result.bindFailed) return false;
      if (result.error) {
        dialog.showToast(`同步${config.DOMAINS_META[domain].label}失败：${result.error}`, "error");
        return false;
      }
      return true;
    } catch (err) {
      dialog.showToast(`同步失败：${err.message || String(err)}`, "error");
      return false;
    } finally {
      this.#startingDomains.delete(domain);
    }
  }

  // 终态后置处理：网格/分组刷新由 background 的 STORE_CHANGED（changed>0）统一承担，
  // 这里只做必须弹窗的 NO_SIGNATURE 引导（坞内不承载）。
  #onDone(domain, msg) {
    if (msg.error !== "NO_SIGNATURE") return;
    const url = config.URL_USER_SELF + (domain === "favorites" ? config.URL_FAVORITE_TAB : config.URL_COLLECTION_TAB);
    dialog.showNoSignatureDialog(url, config.DOMAINS_META[domain].label, `同步${config.DOMAINS_META[domain].label}列表`);
  }

  // 丢失条目移入本域「稍后删除」分组（分组按需创建，与关注域 moveLostFollowings 同款；
  // 网格增量收口见 batch.applyTrashMoveLocal——不再整域重载）
  async moveLostToTrash(domain, lostIds) {
    const group = await services.moveToTrashGroup(domain, (gid) => services.moveWorkRecord(domain, lostIds, gid));
    if (group) batch.applyTrashMoveLocal(domain, lostIds, group.id);
    return group;
  }
}

export const domainScanSync = new DomainScanSync();
