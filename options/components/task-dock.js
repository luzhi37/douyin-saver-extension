// ---------- TaskDock ----------
// 非模态任务面板：固定右下角，不遮罩、不抢焦点、不参与 Esc 层级。
// 数据只来自任务消息（TASK_PROGRESS / TASK_DONE）与 GET_TASK_STATE，不写 store、不触发网格重渲。
import { dom, services } from "../core.js";
import { dialog } from "./dialog.js";

const n = (v) => Number(v || 0).toLocaleString("zh-CN");

// 行首右上角的紧凑指标：已处理 / 总数（无总数时只报已处理数）
const ratio = (d) => {
  const cur = n(d.collected ?? d.processed);
  return Number(d.total) > 0 ? `${cur} / ${n(d.total)}` : cur;
};

const STATE_TEXT = {
  queued: "QUEUED",
  running: "SCANNING",
  paused: "PAUSED",
  done: "DONE",
  partial: "PARTIAL",
  cancelled: "CANCELLED",
  failed: "ERROR",
};

// 终态集合：行保留到用户点「关闭」；非终态（queued/running/paused）受任务坞生命周期管理
const DONE_STATUSES = new Set(["done", "partial", "cancelled", "failed"]);

// 每类任务的行内摘要 = 一条「数字模板」+ 全局状态后缀。running 与终态共用同一模板，
// 不再逐状态手写长句；「为什么没跑完 / 为什么停下」统一由 statusSuffix 表达，而「保留原计数 /
// 其余未处理保留」这类机制解释留在 docs，不占坞行。
const isTerminalStatus = (d) => DONE_STATUSES.has(d.status);

const statusSuffix = (d) => {
  const parts = [];
  if (d.status === "failed") parts.push(`中断：${d.error || "未知错误"}`);
  else if (d.status === "cancelled" || d.status === "partial") parts.push("未跑完");
  // 限流是唯一的运行态增量：追加在末尾，不换掉数字
  if (d.status === "running" && d.rateLimited) parts.push("已触发限流");
  return parts.join(" · ");
};

const summarize = (template) => (d) => {
  const body = template(d) || "";
  return [body, statusSuffix(d)].filter(Boolean).join(" · ");
};

// 数字只在有结论时出现：非终态不写计数（进度由行首指标承担），避免「新增 0 · 更新 0」误导
const doneDigits = (template) => (d) => (isTerminalStatus(d) ? template(d) : "");

// 扫描族终态数字（点赞/收藏共用；丢失结论仅完整扫描产出，取消时 trashIds 为空）。
// trashIds 在 onDone 内于首次终态渲染与 toast 之前由 pickTrashIds(msg.lostUids) 赋值
const scanDigits = (d) => {
  const saved = d.saved || {};
  const parts = [`新增 ${n(saved.added)}`, `更新 ${n(saved.updated)}`];
  if (d.trashIds?.length) parts.push(`已取消 ${n(d.trashIds.length)} 个`);
  return parts.join(" · ");
};

const genericToast = (label, doneText) => (d) => {
  if (d.status === "failed") return `${label}失败：${d.error || "未知错误"}`;
  if (d.status === "cancelled") return `已取消${label}`;
  if (d.status === "partial") return `已中途取消，${doneText(d)}`;
  return doneText(d);
};

// 扫描/校准/取消三族的成对条目仅文案差：工厂生成，逐字保留原文案（docs/09-invariants.md 红线）
const makeScanKind = (label, toastLabel) => ({
  label,
  progress: (d) => `已扫描 ${n(d.collected ?? d.processed)}`,
  summary: summarize(doneDigits(scanDigits)),
  pickTrashIds: (m) => m.lostUids || [],
  partialOnCancel: true,
  toast: genericToast(toastLabel, scanDigits),
});

const makeCancelKind = (label, doneNoun) => ({
  label,
  progress: ratio,
  summary: summarize(
    doneDigits((d) => {
      const parts = [`已${doneNoun} ${n(d.refreshed)} 个`];
      if (Number(d.failed) > 0) parts.push(`保留 ${n(d.failed)} 个`);
      return parts.join(" · ");
    }),
  ),
  toast: (d) => {
    if (d.status === "failed") {
      return `${label}中断：已${doneNoun} ${n(d.refreshed)} 个，其余保留${d.error ? `（${d.error}）` : ""}`;
    }
    if (d.status === "cancelled") {
      return `${label}已中止：已${doneNoun} ${n(d.refreshed)} 个，其余保留`;
    }
    if (d.status === "partial") {
      return `${label}部分完成：已${doneNoun} ${n(d.refreshed)} 个，其余保留`;
    }
    return Number(d.failed) > 0
      ? `${label}完成：已${doneNoun} ${n(d.refreshed)} 个，${n(d.failed)} 个失败保留`
      : `${label}完成：已${doneNoun} ${n(d.refreshed)} 个`;
  },
});

// 校准分流三桶（运行中/暂停与终态同构，随进度实时变化）：
// 通过 = ok（终态读 TASK_DONE 的 refreshed）；失效 = 详情为空（作品型三域）/ 账号级不可见
// （作者域）子集（progress.invalid / 终态 invalidAwemeIds）；未完成 = 总数 − 通过 − 失效
// （未判定 + 请求异常条目，都留在源组重试）。
// 暂停行保留最后一次 TASK_PROGRESS 快照，因此与运行中同读进度字段——若按终态口径读
// refreshed/invalidAwemeIds 会全归零，表现为暂停后「0 / N · 通过 0 · 失效 0」
const calibrateBuckets = (d) => {
  const inFlight = d.status === "running" || d.status === "paused";
  const success = Number(inFlight ? d.ok : d.refreshed) || 0;
  const invalid = inFlight
    ? Number(d.invalid) || 0
    : Array.isArray(d.invalidAwemeIds)
      ? d.invalidAwemeIds.length
      : 0;
  const pending = Math.max(0, (Number(d.total) || 0) - success - invalid);
  return { success, invalid, pending };
};

// 作品型三域 + 作者域（关注/候选）校准共用一套三桶配置：works=syncWorks（历史 kind），
// 点赞/收藏=calibrateFavorites/calibrateCollections，关注/候选=calibrateFollowings/
// calibrateCandidates；文案随域标签变化。作者域的三桶语义：通过=ok、失效=账号级不可见、
// 未完成=error/未判定
const makeWorkCalibrateKind = (label) => ({
  label,
  // 行首指标口径 = 「已判定」（通过 + 失效），与三桶同源。不能用 processed：请求异常/超时的
  // 条目也算「处理过」，会出现「180 / 180」还有「未完成 2」的自相矛盾（那 2 条没有结论、
  // 留在源组等下一轮重试）。用已判定占比后恒有 指标数 = 通过 + 失效，未完成即缺口。
  progress: (d) => {
    const { success, invalid } = calibrateBuckets(d);
    const judged = success + invalid;
    return Number(d.total) > 0 ? `${n(judged)} / ${n(d.total)}` : n(judged);
  },
  // 运行中与终态用同一套三桶文本；限流与失败原因由 statusSuffix 统一追加在末尾
  // 已确认移入后不再显示「源组剩余 N 条」：续跑的下批数量以顶栏分组计数为准
  summary: summarize((d) => {
    const { success, invalid, pending } = calibrateBuckets(d);
    const parts = [`通过 ${n(success)}`, `失效 ${n(invalid)}`, `未完成 ${n(pending)}`];
    if (d.calibrateMoveError) parts.push(`移入失败：${d.calibrateMoveError}`);
    return parts.join(" · ");
  }),
  toast: (d) => {
    const success = Number(d.refreshed) || 0;
    const invalid = Array.isArray(d.invalidAwemeIds) ? d.invalidAwemeIds.length : 0;
    const pending = Math.max(0, (Number(d.total) || 0) - success - invalid);
    const tail = `通过 ${n(success)} · 失效 ${n(invalid)} · 未完成 ${n(pending)}`;
    // 只读观察页（另一 options 页发起）没有「确认移入」按钮，不要提示本页用户去确认
    const confirmHint = !d.external && success + invalid > 0 ? "，请确认移入" : "";
    if (d.status === "failed") return `校准中断：${d.error || "未知错误"}（${tail}）${confirmHint}`;
    if (d.status === "cancelled" || d.status === "partial") {
      return `已取消校准：${tail}${confirmHint}`;
    }
    return `校准完成：${tail}${confirmHint}`;
  },
});

const KIND_CONFIG = {
  syncWorks: makeWorkCalibrateKind("校准作品"),
  calibrateFavorites: makeWorkCalibrateKind("校准点赞"),
  calibrateCollections: makeWorkCalibrateKind("校准收藏"),
  scanFavorites: makeScanKind("扫描点赞", "扫描点赞"),
  scanCollections: makeScanKind("扫描收藏", "扫描收藏"),
  syncFollowings: {
    label: "扫描关注",
    progress: ratio,
    // 取消关注数只作完整扫描的结论：未跑完时它恒为 0，由 statusSuffix 的「未跑完」承担口径，
    // 不再另写一句「取消关注结论未产出」
    summary: summarize(
      doneDigits((d) =>
        Number(d.lost) > 0
          ? `新增关注 ${n(d.added)} · 取消关注 ${n(d.lost)}`
          : `新增关注 ${n(d.added)}`,
      ),
    ),
    pickTrashIds: (m) => m.lostUids || [],
    toast: genericToast("扫描关注", (d) => `新增关注 ${n(d.added)}，取消关注 ${n(d.lost)}`),
  },
  calibrateFollowings: makeWorkCalibrateKind("校准关注数据"),
  calibrateCandidates: makeWorkCalibrateKind("校准候选数据"),
  importWorks: {
    label: "导入作者作品",
    // 总数是平台给出的约数：用「/ 约 N」保留口径
    progress: (d) => (Number(d.total) > 0 ? `${n(d.collected ?? d.processed)} / 约 ${n(d.total)}` : n(d.collected ?? d.processed)),
    summary: summarize(doneDigits((d) => `新增 ${n(d.added)} · 更新 ${n(d.updated)}`)),
    partialOnCancel: true,
    toast: genericToast("作品域入库", (d) => `新增 ${n(d.added)} · 更新 ${n(d.updated)}`),
  },
  importData: {
    label: "整域导入",
    progress: ratio,
    summary: summarize(
      doneDigits(
        (d) =>
          `新增 ${n(d.added)} · 更新 ${n(d.updated)}${d.invalid ? ` · 无效 ${n(d.invalid)}` : ""}`,
      ),
    ),
    // 取消 = 保留已写入部分（对齐校准族）：timedOut + partialOnCancel → 行状态 PARTIAL
    partialOnCancel: true,
    toast: genericToast("整域导入", (d) => `新增 ${n(d.added)} · 更新 ${n(d.updated)}`),
  },
  // 本地任务（不经 background 队列，batchDownload 同款宿主回调自理）
  exportData: {
    label: "整域导出",
    progress: ratio,
    // 未跑完/失败不发文件，原因交给 statusSuffix；只有成功才报已保存条数
    summary: summarize((d) => (d.status === "done" ? `已保存 ${n(d.processed)} 条记录` : "")),
    toast: (d) =>
      d.status === "failed"
        ? d.error || "导出失败"
        : d.status === "cancelled" || d.status === "partial"
          ? "已取消导出，未保存文件"
          : `导出完成，已保存 ${d.filename || "文件"}`,
  },
  batchDownload: {
    label: "批量下载",
    progress: ratio,
    summary: summarize((d) => {
      if (d.status === "running") {
        return d.phase === "zip" ? `打包 zip ${n(d.zipDone)} / ${n(d.zipTotal)}` : "获取媒体流";
      }
      if (d.status === "cancelled") return `已获取 ${n(d.processed)} 条未打包`;
      const parts = [`已保存 ${n(d.processed)} 条`];
      if (d.failed > 0) parts.push(`失败 ${n(d.failed)}`);
      if (d.unavailable > 0) parts.push(`不可用 ${n(d.unavailable)}`);
      if (d.skipped > 0) parts.push(`无链接 ${n(d.skipped)}`);
      return parts.join(" · ");
    }),
    toast: (d) => {
      if (d.status === "failed") return `批量下载失败：${d.error || "未知错误"}`;
      if (d.status === "cancelled") return `已取消批量下载，已获取 ${n(d.processed)} 条媒体未打包`;
      const parts = [`已保存 ${n(d.processed)} 个作品 zip`];
      if (d.failed > 0) parts.push(`${d.failed} 个失败：${d.failedIds || ""}`);
      if (d.unavailable > 0) parts.push(`${d.unavailable} 个不可用跳过`);
      if (d.skipped > 0) parts.push(`${d.skipped} 个无链接跳过`);
      return parts.join("，");
    },
  },
  cancelFavorites: makeCancelKind("取消点赞", "移除"),
  cancelCollections: makeCancelKind("取消收藏", "移除"),
};

// 本地任务：不经 background TaskRegistry，不参与 SET_MODE 的 BUSY 判定
const LOCAL_KINDS = new Set(["batchDownload", "exportData"]);

// 进度消息附加字段（各族超集，按存在与否合并，不覆盖核心状态字段）
const PROGRESS_FIELDS = [
  "ok", "failed", "skipped", "changed", "refreshed", "collected", "invalid",
  "phase", "savedCount", "elapsed",
  "zipDone", "zipTotal", "rateLimited",
];
// 终态消息附加字段（常驻行 d 只留渲染/toast/后续交互要读的字段：
// deletedIds 由 StoreSync.onTaskDone 从原始 message 直接消费，lostUids 已并入 trashIds，
// failedAwemeIds 在 onDone 内读完并入 calibrateSuccessIds，三者不重复挂到行对象；
// invalidAwemeIds 仍被 calibrateBuckets 与校准 toast 读取，必须保留）
const DONE_FIELDS = [
  "refreshed", "failed", "skipped", "changed", "saved", "lost",
  "added", "updated", "collected", "elapsed",
  "unavailable", "failedIds", "invalid", "filename",
  "invalidAwemeIds",
  "okCount", "abnormalCount", "processed", "total",
];

function makeButton(text, cls, onClick) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = `dy-btn dy-btn-sm ${cls}`;
  btn.textContent = text;
  btn.addEventListener("click", onClick);
  return btn;
}

function configOf(kind) {
  const cfg = KIND_CONFIG[kind];
  if (cfg) return cfg;
  console.error("[DDM] unknown task kind:", kind);
  return {
    label: "未知任务",
    progress: () => "",
    summary: () => "",
    toast: () => "任务类型未知，请刷新页面",
  };
}

class TaskDock {
  #items = new Map(); // taskId -> { data, els, onTrash, onDone, actionSig }
  #pipSig = "";
  #port = null;
  #portTaskIds = new Set();
  // 非终态 kind/status 签名（设置锁按任务类型细分，布尔 running 不够）
  #taskStateSig = "";
  #taskStateListeners = new Set();
  // 终态收口等待器（main.js 组合根注入）：返回该域 flush（整域重载）落笔的 Promise
  #settleWaiter = null;

  constructor() {
    // 坞头 ×：隐藏整坞（不取消任务、不清行）；重新打开走顶栏「任务」入口
    dom.taskDockToggle.addEventListener("click", () => this.hide());
    // 顶栏右侧「任务」入口：开 / 合悬浮坞
    dom.btnTaskDock.addEventListener("click", () => this.toggle());
  }

  // 注入终态收口等待器：onDone 据此把终态展示推迟到本域 STORE_CHANGED flush 落笔之后，
  // 保证「关闭」出现（坞可消失）时网格已同步
  setSettleWaiter(fn) {
    this.#settleWaiter = fn;
  }

  // 非终态任务（queued/running/paused）判定：全局单任务 + 队列语义下的「忙」
  hasPendingIn(domain = null) {
    for (const { data } of this.#items.values()) {
      if (!DONE_STATUSES.has(data.status) && (!domain || data.domain === domain)) return true;
    }
    return false;
  }

  isDomainBusy(domain) {
    return this.hasPendingIn(domain);
  }

  // 同 kind 去重：该类型存在非终态任务（queued/running/paused）即忙
  isKindBusy(kind) {
    for (const { data } of this.#items.values()) {
      if (!DONE_STATUSES.has(data.status) && data.kind === kind) return true;
    }
    return false;
  }

  // 多 kind 任一忙（设置锁按 API 任务族/任务卡逐类判断）
  isAnyKindBusy(kinds) {
    const wanted = kinds instanceof Set ? kinds : new Set(kinds);
    for (const { data } of this.#items.values()) {
      if (!DONE_STATUSES.has(data.status) && wanted.has(data.kind)) return true;
    }
    return false;
  }

  // 后台长任务忙：排除本地导出/批量下载，SET_MODE 只对 TaskRegistry 内的任务回 BUSY
  isBackgroundBusy() {
    for (const { data } of this.#items.values()) {
      if (!DONE_STATUSES.has(data.status) && !LOCAL_KINDS.has(data.kind)) return true;
    }
    return false;
  }

  // 顶栏「校准」入口的补闸：同域同源组存在终态但尚未「确认移入」的校准行时，
  // 不允许直接再起一批（否则本批已完成的通过/失效条目会被重复请求；批次续跑本身
  // 也只走顶栏入口，任务坞不再提供「继续校准」）。
  // 必须带 domain：点赞/收藏校准分别在各自域内建目标组，组 id 虽全局唯一，但按域
  // 限定可避免跨域任务互相误挡
  hasUnconfirmedCalibrate(domain, sourceGroupId = null) {
    for (const item of this.#items.values()) {
      if (!item.calibrate || !DONE_STATUSES.has(item.data.status)) continue;
      if (domain && item.data.domain !== domain) continue;
      if (sourceGroupId && item.calibrate.sourceGroupId !== sourceGroupId) continue;
      const d = item.data;
      if (d.calibrateConfirmed) continue;
      if ((d.calibrateSuccessIds?.length || 0) + (d.calibrateInvalidIds?.length || 0) > 0) return true;
    }
    return false;
  }

  // 非终态 kind/status 签名变化订阅：设置锁按任务类型细分，一个任务结束、另一个接上
  // （busy 仍为 true）时也必须由本订阅刷新。
  onTasksChange(fn) {
    this.#taskStateListeners.add(fn);
    fn();
    return () => this.#taskStateListeners.delete(fn);
  }

  // 本页发起且未终态的任务（排除另一个 options 页的只读任务）：beforeunload 提示用
  hasOwnPending() {
    for (const { data } of this.#items.values()) {
      if (!DONE_STATUSES.has(data.status) && !data.external) return true;
    }
    return false;
  }

  // 发起页登记任务并渲染行；返回 item（外部页面用 applyQueue 走同一入口）。
  // status 允许直接以 queued 登记（同步发起时若已有任务在跑）。
  // 本地任务（不经 background 队列，如批量下载）传入 onPause/onResume/onCancel，
  // 行按钮改走宿主回调而非 PAUSE_TASK/RESUME_TASK/CANCEL_TASK 消息。
  begin({ taskId, kind = "syncWorks", domain = "works", total = 0, hint = "",
          status = "running", autoShow = true,
          onTrash = null, onDone = null, calibrate = null,
          onPause = null, onResume = null, onCancel = null }) {
    const template = document.getElementById("taskDockItemTemplate");
    const root = template.content.firstElementChild.cloneNode(true);
    const item = {
      data: {
        taskId: String(taskId),
        kind,
        domain,
        label: configOf(kind).label,
        hint: String(hint || ""),
        total: Number(total) || 0,
        processed: 0,
        ok: 0,
        failed: 0,
        invalid: 0,
        skipped: 0,
        changed: 0,
        refreshed: 0,
        collected: 0,
        status,
        startedAt: Date.now(),
        finishedAt: 0,
        error: "",
        trashIds: [],
        cancelling: false,
        pausing: false,
        external: false,
        trashing: false,
        trashed: false,
        settling: false,
        // 校准分流：终态由 onDone 从 batch + failedAwemeIds/invalidAwemeIds 算出两桶；
        // 确认移入后由 sync.js 回填实际移动数（源组剩余不再进坞，续跑看顶栏分组计数）
        calibrateSuccessIds: [],
        calibrateInvalidIds: [],
        calibrateSuccessMoved: 0,
        calibrateInvalidMoved: 0,
        calibrateConfirmed: false,
        calibrateTrashing: false,
        calibrateMoveError: "",
      },
      els: {
        root,
        head: root.querySelector(".task-dock-item-head"),
        label: root.querySelector(".task-dock-item-label"),
        count: root.querySelector(".sync-count"),
        summary: root.querySelector(".sync-summary"),
        status: root.querySelector(".task-dock-item-status"),
        statusMain: root.querySelector(".task-dock-item-status .sync-status-main"),
        statusSuffix: root.querySelector(".task-dock-item-status .sync-status-suffix"),
        actions: root.querySelector(".task-dock-actions"),
      },
      onTrash,
      onDone,
      calibrate,
      onPause,
      onResume,
      onCancel,
      actionSig: "",
    };
    this.#items.set(item.data.taskId, item);
    dom.taskDockBody.appendChild(root);
    // 本页新起的任务自动弹坞；手动隐藏只对当前这批任务生效（新任务仍弹，作为操作反馈）
    if (autoShow) this.#setVisible(true);
    // 条目数变化会切换坞头点阵显隐，整批重渲
    this.#renderAll();
    return item;
  }

  // 控制端口：单 port 复用，可为多个排队任务各发一次 BIND_TASK；
  // port 断开 = 页面关闭/刷新/SW 回收，后台把该端口绑定的全部任务按 PAGE_CLOSED 取消
  bindPort(taskId) {
    const id = String(taskId);
    try {
      if (!this.#port) {
        this.#port = chrome.runtime.connect({ name: "task-control" });
        this.#port.onDisconnect.addListener(() => {
          // 关页/刷新/SW 回收：后台已按 PAGE_CLOSED 取消全部绑定任务，这里只收口 UI
          const ids = [...this.#portTaskIds];
          this.#port = null;
          this.#portTaskIds.clear();
          for (const tid of ids) {
            const item = this.#items.get(tid);
            if (item && !DONE_STATUSES.has(item.data.status)) {
              item.data.status = "failed";
              item.data.error = item.data.error || "连接已断开（后台可能被回收）";
              item.data.finishedAt = Date.now();
              this.#render(item);
            }
          }
        });
      }
      this.#port.postMessage({ type: "BIND_TASK", taskId: id });
      this.#portTaskIds.add(id);
      return true;
    } catch (err) {
      const item = this.#items.get(id);
      if (item) {
        item.data.status = "failed";
        item.data.error = err.message || "无法连接后台";
        this.#render(item);
      }
      return false;
    }
  }

  // 队列同步：GET_TASK_STATE（init）与 TASK_QUEUE_CHANGED（实时广播）共用。
  // 非终态任务逐个登记/更新行（本页发起的行保留回调与 local 语义），并按队列序重排 DOM；
  // 终态任务不建行（由 TASK_DONE 收口，行保留到用户点「关闭」）。
  applyQueue(tasks = []) {
    for (const t of tasks || []) {
      if (!t || DONE_STATUSES.has(t.status)) continue;
      const id = String(t.taskId);
      const existing = this.#items.get(id);
      if (existing) {
        Object.assign(existing.data, {
          status: t.status,
          hint: t.hint || existing.data.hint,
          pausing: t.pauseRequested === true && t.status === "running",
          processed: Number(t.processed) || 0,
          total: Number(t.total) || existing.data.total,
        });
        this.#render(existing);
      } else {
        const item = this.begin({
          taskId: id,
          kind: t.kind || "syncWorks",
          domain: t.domain || "works",
          total: t.total,
          status: t.status,
          autoShow: false,
        });
        item.data.external = true;
        Object.assign(item.data, {
          processed: Number(t.processed) || 0,
          collected: Number(t.processed) || 0,
          ok: Number(t.ok) || 0,
          failed: Number(t.failed) || 0,
          skipped: Number(t.skipped) || 0,
          changed: Number(t.changed) || 0,
          invalid: Number(t.invalid) || 0,
          startedAt: t.startedAt || Date.now(),
        });
        this.#render(item);
      }
    }
    // 按队列顺序重排 DOM（复用节点，不重建）
    for (const t of tasks || []) {
      if (!t || DONE_STATUSES.has(t.status)) continue;
      const item = this.#items.get(String(t.taskId));
      if (item) dom.taskDockBody.appendChild(item.els.root);
    }
  }

  onProgress(msg) {
    const item = this.#items.get(String(msg?.taskId || ""));
    if (!item || item.data.status !== "running") return;
    const d = item.data;
    d.processed = Math.max(d.processed, Number(msg.processed) || 0);
    d.total = Number(msg.total) || d.total;
    for (const key of PROGRESS_FIELDS) {
      if (msg[key] !== undefined) d[key] = msg[key];
    }
    if (d.collected < d.processed) d.collected = d.processed;
    this.#render(item);
  }

  onDone(msg) {
    const id = String(msg?.taskId || "");
    const item = this.#items.get(id);
    if (!item) return;
    const cfg = configOf(item.data.kind);
    const partial = Boolean(msg.timedOut) && cfg.partialOnCancel === true;
    const status = !msg.ok ? "failed" : partial ? "partial" : msg.cancelled ? "cancelled" : "done";
    const d = item.data;
    d.status = status;
    d.processed =
      Number(msg.processed) || Number(msg.collected) ||
      (Number(msg.refreshed) || 0) + (Number(msg.failed) || 0) || // skipped=未判定，不计入已判定
      d.processed;
    d.total = Number(msg.total) || d.total;
    d.collected = Number(msg.collected) || d.processed;
    for (const key of DONE_FIELDS) {
      if (msg[key] !== undefined) d[key] = msg[key];
    }
    d.trashIds = cfg.pickTrashIds ? cfg.pickTrashIds(msg) : [];
    // 校准分流三桶：成功 = 已判定前缀 − 全部失败；失效 = 详情为空子集（failedAwemeIds 里
    // 的异常/超时条目不算失效，留源组等下一轮重试）；未完成 = 总数 − 通过 − 失效
    if (item.calibrate) {
      // 作者域校准的批次由 background 从源组选定并在 TASK_DONE 回传 batch（按处理序的 uid
      // 序列）；作品型三域沿用 options 预取的 awemeIds 批次（msg.batch 缺省）
      const batch = (
        Array.isArray(msg.batch) && msg.batch.length > 0 ? msg.batch : item.calibrate.batch || []
      ).map(String);
      const processed = Math.min(Number(msg.processed) || 0, batch.length);
      const prefix = batch.slice(0, processed);
      const failedSet = new Set((msg.failedAwemeIds || []).map(String));
      const prefixSet = new Set(prefix);
      d.calibrateSuccessIds = prefix.filter((id) => !failedSet.has(id));
      d.calibrateInvalidIds = (msg.invalidAwemeIds || [])
        .map(String)
        .filter((id) => prefixSet.has(id));
      d.calibrateSuccessMoved = 0;
      d.calibrateInvalidMoved = 0;
      d.calibrateConfirmed = false;
      d.calibrateTrashing = false;
      d.calibrateMoveError = "";
    }
    d.error = msg.error || "";
    d.finishedAt = Date.now();
    d.cancelling = false;

    // 终态与 UI 刷新原子同步：先等本域待落笔刷新落笔再翻终态（取消族已在上游 onTaskDone 同步摘卡，
    // 本地摘卡路径无在途 flush 立即放行；兜底整域刷新路径等待本轮重载完成），期间摘要即终态结果、徽标右侧追加「· UPDATING」且不渲染任何按钮（「关闭」尚不存在
    // → 刷新前坞不可能消失）。changed=0 的任务无广播，waiter 查表落空立即放行
    d.settling = true;
    this.#render(item);
    Promise.resolve(this.#settleWaiter?.(d.domain)).then(() => {
      d.settling = false;
      this.#render(item);
      const toast = cfg.toast(d);
      if (toast) {
        const type = status === "failed" ? "error" : status === "done" ? "success" : "info";
        dialog.showToast(toast, type);
      }
      // 本地发起行才执行该族的后置处理（刷新网格/分组、NO_SIGNATURE 引导、trash 注册等）
      if (!d.external && typeof item.onDone === "function") item.onDone(msg, item);
      this.#maybeClosePort();
    });
  }

  // 启动失败（QUEUE_FULL / BUSY / NO_DOUYIN_TAB / 异常）：直接把行置为 failed，不再弹模态
  fail(taskId, error) {
    const item = this.#items.get(String(taskId));
    if (!item) return;
    item.data.status = "failed";
    item.data.error = error || "未知错误";
    item.data.finishedAt = Date.now();
    this.#render(item);
    this.#maybeClosePort();
  }

  // 远端任务登记统一入口：begin → bindPort → bgMsg → 失败收口（六处发起点共用骨架：
  // sync×2 / domain-scan / author-import×2 / batch 取消）。payload 可为对象或 async 函数
  //（domain-scan-sync 的条件 await secUid 在载荷构造内完成）；closeFirst=true 绑定端口后
  // 先关确认弹窗再发送（batch 取消入口的时序约定）。返回 { taskId, bindFailed, error?, response? }
  // 供需要返回值的调用点映射各自约定（各域扫描入口的 {error}/{taskId}、startWorksImportFor 的 null）
  async launchRemote({ taskId = crypto.randomUUID(), begin, payload, queueFullText = "已有任务在运行", closeFirst = false }) {
    this.begin({ taskId, ...begin });
    // 控制端口绑不上就不启动：无端口的任务无法在关页时取消，会变成静默幽灵任务
    if (!this.bindPort(taskId)) return { taskId, bindFailed: true };
    if (closeFirst) dialog.closeDialog();
    try {
      const body = typeof payload === "function" ? await payload() : payload;
      const res = await services.bgMsg({ taskId, ...body });
      if (!res || res.error) {
        const err = res && res.error === "QUEUE_FULL" ? queueFullText : (res && res.error) || "UNKNOWN";
        // 后台可带 hint（如独立模式 ticket-guard 缓存缺失）：任务坞错误文案直接给可操作提示
        this.fail(taskId, res?.hint ? `${err}：${res.hint}` : err);
        return { taskId, error: err, hint: res?.hint };
      }
      return { taskId, response: res };
    } catch (err) {
      const msg = err.message || String(err);
      this.fail(taskId, msg);
      return { taskId, error: msg };
    }
  }

  // 取消（无二次确认）：running/paused/queued 均可取消，后台确认后由 TASK_DONE 收尾
  async cancel(taskId) {
    const item = this.#items.get(String(taskId));
    if (!item || item.data.external || DONE_STATUSES.has(item.data.status)) return;
    item.data.cancelling = true;
    this.#render(item);
    const res = await services.bgMsg({ type: "CANCEL_TASK", taskId }).catch(() => null);
    if (!res || res.ok !== true) {
      item.data.cancelling = false;
      this.#render(item);
      dialog.showToast("取消请求未生效（任务可能已结束）", "error");
    }
  }

  // —— 队列动作：暂停 / 继续（仅本地行；反馈由 TASK_QUEUE_CHANGED 广播驱动） ——
  // running=协作暂停；queued=直接挂起（不再自动启动，恢复后保留原队位）。
  // 发送失败（SW 回收等）不会有任何广播，补一条提示避免按钮停在原态无解释（对齐 cancel）
  pause(taskId) {
    const item = this.#items.get(String(taskId));
    if (!item || item.data.external) return;
    if (item.data.status !== "running" && item.data.status !== "queued") return;
    services.bgMsg({ type: "PAUSE_TASK", taskId }).catch(() => {
      dialog.showToast("暂停请求未生效（后台暂不可达）", "error");
    });
  }

  resume(taskId) {
    const item = this.#items.get(String(taskId));
    if (!item || item.data.external || item.data.status !== "paused") return;
    services.bgMsg({ type: "RESUME_TASK", taskId }).catch(() => {
      dialog.showToast("继续请求未生效（后台暂不可达）", "error");
    });
  }

  // 行内动作分发：本地任务（begin 时注册了 onPause/onResume/onCancel）由宿主自理，
  // 后台队列任务仍走 PAUSE_TASK / RESUME_TASK / CANCEL_TASK
  #actionPause(item) {
    if (typeof item.onPause === "function") {
      item.data.pausing = true;
      this.#render(item);
      item.onPause(item.data.taskId);
      return;
    }
    this.pause(item.data.taskId);
  }

  #actionResume(item) {
    if (typeof item.onResume === "function") {
      item.data.status = "running";
      item.data.pausing = false;
      this.#render(item);
      item.onResume(item.data.taskId);
      return;
    }
    this.resume(item.data.taskId);
  }

  #actionCancel(item) {
    if (typeof item.onCancel === "function") {
      item.data.cancelling = true;
      this.#render(item);
      item.onCancel(item.data.taskId);
      return;
    }
    this.cancel(item.data.taskId);
  }

  // 本地任务状态同步：宿主循环在真正到达挂起点（在途工作收尾后）调用，
  // 行由 PAUSING 翻为 PAUSED；恢复由 #actionResume 直接翻回 RUNNING
  setLocalStatus(taskId, status) {
    const item = this.#items.get(String(taskId));
    if (!item || DONE_STATUSES.has(item.data.status)) return;
    if (item.data.status === status) return;
    item.data.status = status;
    item.data.pausing = false;
    this.#render(item);
  }

  close(taskId) {
    const item = this.#items.get(String(taskId));
    if (!item) return;
    item.els.root.remove();
    this.#items.delete(String(taskId));
    if (this.#items.size === 0) {
      this.#closePort();
      // 空表：隐坞 + 入口置灰 + 角标归零
      this.#renderHead();
    } else {
      // 条目数变化要切换坞头点阵显隐，整批重渲
      this.#renderAll();
    }
  }

  // 坞头 ×：隐藏整坞（行数据保留，重新打开走顶栏「任务」入口）
  hide() {
    if (this.#items.size === 0) return;
    this.#setVisible(false);
  }

  // 顶栏「任务」入口：隐藏 → 立即显示；可见 → 立即隐藏。
  toggle() {
    if (this.#items.size === 0) return;
    this.#setVisible(dom.taskDock.classList.contains("hidden"));
  }

  // 域操作入口（工具菜单校准/扫描等）在任务运行中改作「显示任务坞」入口
  expand() {
    if (this.#items.size === 0) return;
    this.#setVisible(true);
  }

  // 坞显隐同步 body 标记：批量条据此让出右下角坞所占空间（坞本身位置不变）。
  // 显隐即时切换（无过渡动画）：直接 toggle .hidden，不挂中间态。
  #setVisible(visible) {
    const dock = dom.taskDock;
    const items = [...this.#items.values()];
    if (visible) {
      dock.classList.remove("hidden");
      document.body.classList.add("task-dock-open");
      this.#syncTaskEntry(items);
      return;
    }
    if (dock.classList.contains("hidden")) {
      this.#syncTaskEntry(items);
      return;
    }
    dock.classList.add("hidden");
    document.body.classList.remove("task-dock-open");
    this.#syncTaskEntry(items);
  }

  // 非终态 kind/status 签名：status 变化也要通知（queued→running→paused 的锁条件相同，
  // 但行级锁定/解除以 busy 集合为准；签名保留 status，便于未来按状态细分）。
  #syncTaskState(items) {
    const sig = items
      .filter((item) => !DONE_STATUSES.has(item.data.status))
      .map((item) => `${item.data.kind}:${item.data.status}`)
      .sort()
      .join("|");
    if (sig === this.#taskStateSig) return;
    this.#taskStateSig = sig;
    for (const fn of this.#taskStateListeners) fn();
  }

  #closePort() {
    const port = this.#port;
    this.#port = null;
    this.#portTaskIds.clear();
    try {
      port?.disconnect();
    } catch {
      /* 已断开 */
    }
  }

  // 所有本页绑定端口的任务都已终态（或行已关闭）才断开控制端口
  #maybeClosePort() {
    if (!this.#port) return;
    for (const tid of this.#portTaskIds) {
      const item = this.#items.get(tid);
      if (item && !DONE_STATUSES.has(item.data.status)) return;
    }
    this.#closePort();
  }

  #renderAll() {
    for (const item of this.#items.values()) this.#render(item);
  }

  // 状态词：大写英文，settling 时由后缀单独挂「· UPDATING」
  #statusLabel(data) {
    return data.cancelling
      ? "CANCELLING"
      : data.pausing
        ? "PAUSING"
        : STATE_TEXT[data.status] || data.status;
  }

  #render(item) {
    const data = item.data;
    const cfg = configOf(data.kind);
    item.els.root.dataset.status = data.status;
    item.els.label.textContent = data.label;
    // 队列态摘要：显示排队/暂停信息与任务目标（避免「忘记导入的是谁」）；
    // 终态收口期摘要即终态结果（结果文本先于按钮出现，界面收尾由状态词后缀表征）
    const queueNote = data.status === "queued"
      ? `排队等待${data.hint ? ` · ${data.hint}` : "…"}`
      : data.status === "paused"
        ? `已暂停${data.hint ? ` · ${data.hint}` : ""}`
        : data.pausing
          ? "正在暂停…"
          : null;
    // 限流不再单独换掉摘要：由 statusSuffix 以「· 已触发限流」形式追加在所有 kind 的末尾，
    // 保证退避期间计数仍可见（下一条普通上报复位 rateLimited）
    let summary = queueNote ?? cfg.summary(data) ?? "";
    // 兜底：模板没带出失败原因时补上（statusSuffix 已带 error 的不会重复）
    if (data.status === "failed" && data.error && !String(summary).includes(data.error)) {
      summary = summary ? `${summary} · ${data.error}` : data.error;
    }
    const metric = cfg.progress ? cfg.progress(data) : ratio(data);

    // 行首恒为「任务名 + 状态词 + 右侧计数」，摘要独占下一行；坞头不承载任务详情，
    // 1 个与多个任务共用同一套行结构，条目数变化只切换坞头点阵，不跳版
    item.els.count.textContent = metric;
    item.els.summary.textContent = summary;

    item.els.statusMain.textContent = this.#statusLabel(data);
    item.els.statusSuffix.textContent = data.settling ? " · UPDATING" : "";

    this.#renderActions(item);
    this.#renderHead();
  }

  #renderActions(item) {
    const data = item.data;
    const failed = data.trashIds.length;
    const successCount = data.calibrateSuccessIds?.length || 0;
    const invalidCount = data.calibrateInvalidIds?.length || 0;
    // 待确认：本批有通过/失效条目，且尚未执行「确认移入」。确认前不允许再起下一批，
    // 否则下一批会把还没移走的通过/失效作品再请求一遍。
    const calibratePending =
      Boolean(item.calibrate) && !data.calibrateConfirmed && (successCount > 0 || invalidCount > 0);
    const sig = [
      data.status, data.pausing, data.cancelling, data.external, data.settling,
      failed, data.trashing, data.trashed,
      successCount, invalidCount, data.calibrateConfirmed, data.calibrateTrashing,
      data.calibrateMoveError, calibratePending,
    ].join("|");
    if (sig === item.actionSig) return;
    item.actionSig = sig;
    item.els.actions.textContent = "";

    // 终态收口期：动作区留空（「稍后删除」「关闭」等刷新落笔后出现）
    if (data.settling) return;

    // 非终态：按状态给出队列动作；外部只读行仅显示来源提示
    if (data.status === "running") {
      if (!data.external) {
        const pauseBtn = makeButton(data.cancelling ? "正在取消…" : data.pausing ? "正在暂停…" : "暂停", "dy-btn-ghost",
          () => this.#actionPause(item));
        pauseBtn.disabled = data.pausing || data.cancelling;
        item.els.actions.appendChild(pauseBtn);
        const cancelBtn = makeButton("取消", "dy-btn-ghost dy-btn-danger", () => this.#actionCancel(item));
        cancelBtn.disabled = data.cancelling;
        item.els.actions.appendChild(cancelBtn);
      } else {
        this.#renderExternalActions(item);
      }
      return;
    }
    if (data.status === "paused" || data.status === "queued") {
      if (!data.external) {
        const nextBtn = data.status === "paused"
          ? makeButton("继续", "dy-btn-ghost", () => this.#actionResume(item))
          : makeButton("暂停", "dy-btn-ghost", () => this.#actionPause(item));
        item.els.actions.appendChild(nextBtn);
        const cancelBtn = makeButton("取消", "dy-btn-ghost dy-btn-danger", () => this.#actionCancel(item));
        item.els.actions.appendChild(cancelBtn);
      } else {
        this.#renderExternalActions(item);
      }
      return;
    }

    // 与旧扫描弹窗一致：失败/丢失条目直接给「移入稍后删除」，不提供额外的列表弹窗
    if (failed > 0 && !data.trashed && typeof item.onTrash === "function") {
      const moveBtn = makeButton("移入稍后删除", "dy-btn-ghost dy-btn-danger", () => this.#trashFailed(item));
      moveBtn.disabled = data.trashing;
      item.els.actions.appendChild(moveBtn);
    }
    // 校准分流：一次确认同时移「通过 → 校准通过」「失效 → 稍后删除」；确认前再起一批会把
    // 本批已完成的条目重复请求（顶栏入口另由 hasUnconfirmedCalibrate 拦截）。
    // 未完成（skipped/可重试错误）不动，仍留在源分组。
    // 批次续跑不设按钮：确认移入后直接回顶栏「校准」取下一批（分组与排序都按点击时状态），
    // 这里只留一行剩余数量的被动提示，避免任务坞里出现第二套入口语义
    if (item.calibrate) {
      if (calibratePending) {
        // 数量不写进按钮：三桶明细已在摘要行，按钮只承担动作语义
        const moveBtn = makeButton("确认移入", "dy-btn-ghost", () => this.#confirmCalibrate(item));
        moveBtn.disabled = data.calibrateTrashing;
        item.els.actions.appendChild(moveBtn);
      }
    }
    const closeBtn = makeButton("关闭", "dy-btn-ghost", () => this.close(data.taskId));
    // trash/分流移动在途期间禁用关闭：防「点完立刻关闭」抢跑本地收口
    closeBtn.disabled = data.trashing || data.calibrateTrashing;
    item.els.actions.appendChild(closeBtn);
  }

  // 「确认移入」：一次移两组（通过 → 校准通过；失效 → 稍后删除）。失败保留原按钮，
  // 由于移动是幂等的，重试会跳过已移走的条目；部分成功也会如实回填移动数。
  async #confirmCalibrate(item) {
    const data = item.data;
    if (!item.calibrate || data.calibrateTrashing || data.calibrateConfirmed) return;
    const successIds = data.calibrateSuccessIds || [];
    const invalidIds = data.calibrateInvalidIds || [];
    if (successIds.length === 0 && invalidIds.length === 0) return;
    data.calibrateTrashing = true;
    data.calibrateMoveError = "";
    this.#renderActions(item);
    let result = null;
    try {
      result = await item.calibrate.onConfirmSplit(successIds, invalidIds);
    } catch (err) {
      result = { ok: false, error: err?.message || String(err) };
    }
    data.calibrateTrashing = false;
    if (result?.ok) {
      data.calibrateConfirmed = true;
      data.calibrateSuccessMoved = Number(result.successMoved) || 0;
      data.calibrateInvalidMoved = Number(result.invalidMoved) || 0;
      const moved = [];
      if (data.calibrateSuccessMoved > 0) {
        moved.push(`通过 ${n(data.calibrateSuccessMoved)} →「${item.calibrate.passGroupName}」`);
      }
      if (data.calibrateInvalidMoved > 0) {
        moved.push(`失效 ${n(data.calibrateInvalidMoved)} →「${item.calibrate.trashGroupName}」`);
      }
      dialog.showToast(`已移入：${moved.join("；") || "0 条"}`, "success");
    } else {
      data.calibrateMoveError = result?.error || "MOVE_FAILED";
      dialog.showToast(`确认移入失败：${data.calibrateMoveError}`, "error");
    }
    this.#render(item);
  }

  // 外部只读行动作：来源提示 + 禁用取消（任务归发起页控制端口管，本页只能观察）
  #renderExternalActions(item) {
    const data = item.data;
    const note = document.createElement("span");
    note.className = "task-dock-external";
    note.textContent = "由另一个页面发起";
    item.els.actions.appendChild(note);
    const cancelBtn = makeButton("取消", "dy-btn-ghost dy-btn-danger", () => this.cancel(data.taskId));
    cancelBtn.disabled = true;
    item.els.actions.appendChild(cancelBtn);
  }

  async #trashFailed(item) {
    const ids = item.data.trashIds || [];
    if (ids.length === 0 || item.data.trashing || item.data.trashed) return;
    if (typeof item.onTrash !== "function") return;
    item.data.trashing = true;
    this.#renderActions(item);
    let group = null;
    try {
      group = await item.onTrash(ids);
    } catch {
      group = null;
    }
    item.data.trashing = false;
    item.data.trashed = Boolean(group);
    this.#renderActions(item);
    if (group) dialog.showToast(`已移入「稍后删除」${n(ids.length)} 条`, "success");
    else dialog.showToast("移入「稍后删除」失败", "error");
  }

  #renderHead() {
    const items = [...this.#items.values()];
    if (items.length === 0) {
      this.#setVisible(false);
      this.#syncTaskState(items);
      this.#syncTaskEntry(items);
      return;
    }
    // 非终态（queued/running/paused）即「有活跃任务」：驱动设置锁等外围守卫
    this.#syncTaskState(items);
    const single = items.length === 1;
    dom.taskDock.classList.toggle("single", single);
    // 坞头恒为通用「任务」：任务名、状态词与进度全在条目行内，单任务只隐藏任务点阵
    dom.taskDockTitle.textContent = "任务";
    this.#renderPips(items);
    this.#syncTaskEntry(items);
  }

  // 坞头任务点阵：一任务一颗，颜色即状态；超过 8 条先铺 8 颗再挂 +N
  #renderPips(items) {
    const sig = items.map((item) => `${item.data.status}${item.data.settling ? "+" : ""}`).join("|");
    if (sig === this.#pipSig) return;
    this.#pipSig = sig;
    dom.taskDockPips.textContent = "";
    if (items.length <= 1) return;
    for (const item of items.slice(0, 8)) {
      const pip = document.createElement("i");
      pip.className = "task-dock-pip";
      pip.dataset.status = item.data.settling ? "settling" : item.data.status;
      dom.taskDockPips.appendChild(pip);
    }
    if (items.length > 8) {
      const more = document.createElement("span");
      more.className = "task-dock-pip-more";
      more.textContent = `+${items.length - 8}`;
      dom.taskDockPips.appendChild(more);
    }
  }

  // 顶栏任务入口状态：角标 = 未收尾任务数（运行/排队/暂停/结算中），终态未关闭不计
  #syncTaskEntry(items) {
    const pending = items.filter((item) => !DONE_STATUSES.has(item.data.status) || item.data.settling).length;
    const open = !dom.taskDock.classList.contains("hidden");
    dom.btnTaskDock.disabled = items.length === 0;
    dom.btnTaskDock.classList.toggle("is-open", open);
    dom.btnTaskDock.setAttribute("aria-expanded", String(open));
    dom.taskBadge.textContent = pending > 99 ? "99+" : String(pending);
    dom.taskBadge.classList.toggle("hidden", pending === 0);
  }
}

export const taskDock = new TaskDock();
