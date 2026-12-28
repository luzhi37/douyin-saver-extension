// ---------- ImportExport ----------
import { config, dom, state, store, services } from '../core.js';
import { dialog } from '../components/dialog.js';
import { gridRegistry } from '../grids/grid-registry.js';
import { groups } from './groups.js';
import { appShell } from '../components/app-shell.js';
import { taskDock } from '../components/task-dock.js';
import {
  loadOutputDirHandle,
  queryDirPermission,
  requestDirPermission,
  writePartsToDir,
} from '../../shared/output-dir.js';

// 备份矩阵的列（动作）单一来源：列序即 UI 自上而下（导出 → 导入 → 重置），按钮文案由「域名 + 动作」拼成
const IO_ACTIONS = [
  { io: "export", label: "导出" },
  { io: "import", label: "导入" },
  { io: "reset", label: "重置", danger: true },
];

// ---------- ImportExport ----------
// 数据管理页（设置弹窗「数据管理」视图，2026-11-29 由原「维护」弹窗并入、2026-12-01 改按概念稿
// 重排为数据表）：五域（作品/关注/点赞/收藏/候选）× 三动作（导出/导入/重置）聚合为
// 表头（数据域/导出/导入/重置）+ 5 行（每行一个域、行内三个文字动作按钮），显式指定目标域
// 不随当前域自适应。导入经隐藏
// #fileInput 选档，目标域在点击按钮时记入 #pendingImportDomain、change 事件到达时取回；
// 重置确认/进度弹窗经 pushDialog 叠于设置弹窗之上，关闭即回到设置面板。
// 导入分两路：作者域同步弹窗流程；作品型三域落库阶段登记任务坞（importData 长任务）。
// 导出全程走任务坞本地任务（exportData，不经队列/不参与互斥），不占用弹窗进度层。
// 面板本身由 Settings 打开并 clone 模板，本类只负责往矩阵容器里生成表格并绑事件（mount）。
class ImportExport {
  #pendingImportDomain = "";

  // 行 = 数据域（io-name，「XX域」全名）+ 导出/导入/重置三个文字按钮，无表头。
  // 行/按钮结构来自 ioRowTemplate / ioActionTemplate：域清单仍按 DOMAINS_META 生成
  //（避免与 shared/domains.js 双源漂移），本方法只做 clone + 文本/数据集填充
  mount(root) {
    const matrix = root.querySelector("#ioMatrix");
    if (!matrix) return;
    const domains = Object.entries(config.DOMAINS_META).filter(
      // 只列可导出/导入/重置的域（域能力位 canImportExport）
      ([, meta]) => meta.canImportExport !== false,
    );
    if (domains.length === 0) return;
    const rowTmpl = document.getElementById("ioRowTemplate").content;
    const actionTmpl = document.getElementById("ioActionTemplate").content;
    for (const [domain, meta] of domains) {
      const row = rowTmpl.firstElementChild.cloneNode(true);
      row.querySelector(".io-name").textContent = `${meta.label}域`;
      for (const { io, label, danger } of IO_ACTIONS) {
        const btn = actionTmpl.firstElementChild.cloneNode(true);
        btn.textContent = label;
        btn.dataset.io = io;
        btn.dataset.domain = domain;
        btn.classList.toggle("danger", !!danger);
        row.appendChild(btn);
      }
      matrix.appendChild(row);
    }
    // 整域导入/重置与同域任务互斥（background 同样返回 BUSY 兜底）
    for (const btn of matrix.querySelectorAll('[data-io="import"], [data-io="reset"]')) {
      if (!taskDock.isDomainBusy(btn.dataset.domain)) continue;
      btn.disabled = true;
    }
    matrix.addEventListener("click", (e) => {
      const btn = e.target.closest(".io-action");
      if (!btn) return;
      if (btn.dataset.io === "export") this.handleExport(btn.dataset.domain);
      else if (btn.dataset.io === "reset") this.handleReset(btn.dataset.domain);
      else this.pickImportFile(btn.dataset.domain);
    });
  }

  // 选档导入入口：目标域记入 #pendingImportDomain，change 事件到达时取回。
  // 丢库提醒浮层的「导入备份」（backup-notice.js）与数据管理页的「导入」共用
  pickImportFile(domain) {
    this.#pendingImportDomain = domain;
    dom.fileInput.click();
  }

  // 重置目标域：确认/进度/结果层叠于设置弹窗之上，关闭后回到设置面板继续操作
  handleReset(domain) {
    if (taskDock.isDomainBusy(domain)) {
      dialog.showToast("该域任务运行中，暂不能重置该域", "error");
      return;
    }
    const domainName = config.DOMAINS_META[domain].label;
    dialog.confirmTask({
      title: `确认重置${domainName}`,
      message: `确定要清空${domainName}域的所有数据？此操作不可撤销！`,
      actionText: `清空${domainName}数据`,
      push: true,
      progressTitle: "正在重置…",
      progressHtml: "<p>正在清空数据…</p>",
      task: async () => {
        const res = await services.bgMsg({ type: "RESET_DOMAIN", domain });
        if (!res || res.ok !== true) {
          throw new Error(res?.error === "BUSY" ? "该域任务运行中，暂不能重置该域" : res?.error || "未知错误");
        }
        state.selectedIds.clear();
        store.set("batchMode", false);
        store.set(domain, []);
        // 作者域整域清空：主键集同步清空（作品卡作者 chip 立即失效）
        if (config.AUTHOR_RECORD_DOMAINS.includes(domain)) await this.#syncAuthorUids(domain, true);
        await groups.renderGroupTabs();
      },
      successText: `${domainName}数据已清空`,
      failPrefix: "重置失败: ",
    });
  }

  async handleImport(e) {
    const file = e.target.files[0];
    if (!file) return;
    dom.fileInput.value = "";
    const domain = this.#pendingImportDomain;
    this.#pendingImportDomain = "";
    if (!domain) return;
    if (taskDock.isDomainBusy(domain)) {
      dialog.showToast("该域任务运行中，暂不能导入该域", "error");
      return;
    }
    if (config.AUTHOR_RECORD_DOMAINS.includes(domain)) return this.#importAuthorDomain(file, domain);
    return this.#importWorkDomain(file, domain);
  }

  // 文件全文直发 background：主线程不再 JSON.parse 大文件、解析结果不再全量对象
  // clone 过消息通道（字符串 clone 是 memcpy 级）；解析与校验在 SW 侧完成。
  // 自动备份是 gzip 压缩的 JSON（.json.gz）：按 gzip 魔数识别后在这里用原生
  // DecompressionStream 解压回 JSON 文本，后续与手动导出的 .json 走完全同一条管线。
  // 单条消息硬上限 64MiB——超阈值文件（按解压后的字符数判定）切片分块上行（SW 缓冲拼回后
  // 走既有 import()，末块响应即任务 ack）。作品域带 taskId；作者域无 taskId，保持同步响应。
  async #readAndSend(file, domain, taskId) {
    const raw = await this.#readImportText(file);
    if (raw.length > config.IMPORT_TRANSFER_THRESHOLD) {
      return this.#sendImportChunks(raw, domain, taskId);
    }
    dom.dialogTitle.textContent = "正在保存…";
    dom.dialogBody.innerHTML = "<p>正在保存数据…</p>";
    const msg = { type: "IMPORT_DATA", text: raw, domain };
    if (taskId) msg.taskId = taskId;
    return services.bgMsg(msg);
  }

  // 读取导入文件全文：普通 JSON 直接读文本；gzip 文件（自动备份 .json.gz）解压回 JSON 文本。
  // 以魔数 1F 8B 判定而非扩展名——文件被改名/来源不同也照样识别
  async #readImportText(file) {
    const head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
    if (head[0] !== 0x1f || head[1] !== 0x8b) return file.text();
    try {
      const stream = file.stream().pipeThrough(new DecompressionStream("gzip"));
      return await new Response(stream).text();
    } catch (err) {
      throw new Error("压缩备份解压失败（文件可能已损坏）：" + (err?.message || err));
    }
  }

  // 作者域导入：单遍 mergeAndSaveAuthors 秒级完成、无分块/暂停点，保持同步弹窗流程
  //（不登记任务坞）；响应携带计数，主键集与视图在本页直接收口
  async #importAuthorDomain(file, domain) {
    dialog.pushDialog("正在导入…", "<p>正在读取文件…</p>");
    state.preventDialogClose = true;
    try {
      const res = await this.#readAndSend(file, domain);
      dialog.closeDialog();
      if (!res.ok) {
        dialog.showToast(this.#importErrorText(domain, res.error), "error");
        return;
      }
      // 作者域导入（无 STORE_CHANGED 广播）：重取主键集并 patch 作品卡作者 chip
      //（失败保留旧集；非作品型三域时 syncAuthorFlags 自然空转）
      await this.#syncAuthorUids(domain, false);
      // 仅导入目标域为当前域时刷新视图；其余域在下次域切换时自然加载
      if (domain === state.domain) {
        await appShell.loadDomainDataSafe();
        await groups.renderGroupTabs();
      }
      dialog.showToast(`导入完成：新增 ${res.added} · 更新 ${res.updated} · 无效 ${res.invalid || 0}`, "success");
    } catch (err) {
      dialog.closeDialog();
      dialog.showToast("文件解析错误：" + err.message, "error");
    } finally {
      state.preventDialogClose = false;
    }
  }

  // 作品型三域导入：落库阶段登记任务坞（importData 长任务）。坞行先于消息创建
  //（begin-before-send：TASK_DONE 无论多快到达都能命中行，bindPort 预绑定覆盖关页取消）；
  // 传输/解析秒级仍由弹窗承载并锁定，任务登记（ack 到达）后弹窗即收口，进度/终态/刷新
  // 全部移交任务坞（TASK_PROGRESS / TASK_DONE / 裸 STORE_CHANGED 整域重载），此处不碰 store
  async #importWorkDomain(file, domain) {
    const taskId = crypto.randomUUID();
    taskDock.begin({ taskId, kind: "importData", domain, total: 0, hint: file.name });
    taskDock.bindPort(taskId);
    dialog.pushDialog("正在导入…", "<p>正在读取文件…</p>");
    state.preventDialogClose = true;
    try {
      const res = await this.#readAndSend(file, domain, taskId);
      dialog.closeDialog();
      if (!res.ok) {
        // 校验/排队错误不产生后台任务：坞行 fail 收口，toast 同步提示
        const text = this.#importErrorText(domain, res.error);
        taskDock.fail(taskId, text);
        dialog.showToast(text, "error");
      }
    } catch (err) {
      dialog.closeDialog();
      const text = "文件解析错误：" + err.message;
      taskDock.fail(taskId, text);
      dialog.showToast(text, "error");
    } finally {
      state.preventDialogClose = false;
    }
  }

  // 导入错误码 → 用户文案（前置校验职责在 background，专用错误码统一在此映射）
  #importErrorText(domain, error) {
    if (error === "BUSY") return "该域任务运行中，暂不能导入该域";
    if (error === "QUEUE_FULL") return "任务队列已满，请稍后重试";
    const expected = config.DOMAINS_META[domain].label + "数据";
    const messages = {
      IMPORT_EMPTY: `文件内容不是${expected}`,
      IMPORT_DOMAIN_MISMATCH: "备份文件的数据域与当前导入域不一致，请切换到对应域后重试",
      IMPORT_SCHEMA_UNSUPPORTED: "备份版本不受支持：请使用当前版本重新导出（旧版 favorites/likes 键位已废弃）",
      IMPORT_PARSE_FAILED: "文件解析错误：JSON 解析失败，请检查文件格式",
      IMPORT_TRANSFER_EXPIRED: "导入传输中断，请重试",
    };
    return messages[error] || "导入失败: " + (error || "解析失败，请检查文件格式");
  }

  // 作者域整域替换（重置/导入）后的主键集同步：重置直接清空对应集合（零往返），
  // 导入从 background 重取；作品卡 chip 原地 patch，侧栏成员 chip 经 author-uid-sets-changed 同步
  async #syncAuthorUids(domain, cleared) {
    if (cleared) {
      if (domain === "followings") state.followedUids = new Set();
      else state.candidateUids = new Set();
    } else {
      await services.loadAuthorUidSets();
    }
    if (config.WORK_RECORD_DOMAINS.includes(state.domain)) {
      gridRegistry.activeWorkRecordGrid().syncAuthorFlags();
    }
    store.notify("author-uid-sets-changed");
  }

  // 大文件分块上行：逐块 await（SW 按 transferId 缓冲、末块拼回全文走既有 import()）。
  // 任一块非 ok（BUSY / IMPORT_TRANSFER_EXPIRED）即中止，把错误响应交回调用方统一处理；
  // 末块响应 = 作品域任务 ack（taskId 已在坞行上）或作者域同步导入结果
  async #sendImportChunks(raw, domain, taskId = "") {
    const total = Math.ceil(raw.length / config.IMPORT_TRANSFER_CHUNK);
    const transfer = { id: crypto.randomUUID(), total };
    let res = {};
    for (let seq = 0; seq < total; seq++) {
      dom.dialogTitle.textContent = "正在导入…";
      dom.dialogBody.innerHTML = `<p>正在传输 ${seq + 1} / ${total} 块…</p>`;
      res = await services.bgMsg({
        type: "IMPORT_DATA",
        domain,
        taskId,
        transfer: {
          ...transfer,
          seq,
          text: raw.slice(seq * config.IMPORT_TRANSFER_CHUNK, (seq + 1) * config.IMPORT_TRANSFER_CHUNK),
        },
      });
      if (!res.ok) return res;
    }
    return res;
  }

  // 整域导出：任务坞本地任务（batchDownload 同款，不经 background 队列/不占请求车道/
  // 不参与 BUSY 互斥——导出纯只读，background 无循环体可挂 checkpoint，注册队列反而
  // 空占全局单任务位）。拉取循环在 options 侧：暂停=块边界协作让出（挂起等待继续/取消
  // 唤醒）；取消=停止拉取、丢弃已拉文本不保存文件。background 键快照会话 TTL 5min 滑动
  // 续期——暂停超时后恢复，下一块返回 EXPORT_SESSION_EXPIRED，行失败提示重新导出
  async handleExport(domain) {
    const taskId = crypto.randomUUID();
    const task = { paused: false, cancelled: false, wake: null };
    // 块边界挂起点：已请求暂停则翻行走状态，等待继续/取消唤醒
    const hold = async () => {
      if (!task.paused || task.cancelled) return;
      taskDock.setLocalStatus(taskId, "paused");
      await new Promise((resolve) => { task.wake = resolve; });
      task.wake = null;
    };
    const wake = () => {
      const w = task.wake;
      task.wake = null;
      w?.();
    };
    taskDock.begin({
      taskId,
      kind: "exportData",
      domain,
      total: 0,
      hint: config.DOMAINS_META[domain].label,
      onPause: () => { task.paused = true; },
      onResume: () => { task.paused = false; wake(); },
      onCancel: () => {
        if (task.cancelled) return;
        task.cancelled = true;
        wake();
      },
    });
    try {
      // 输出目录：选了自定义目录就直接写进该目录（与自动备份同一目录）；未选择仍走浏览器下载
      const dir = await this.#resolveExportDir();
      if (dir.error) {
        taskDock.onDone({ taskId, ok: false, error: dir.error, processed: 0, total: 0 });
        return;
      }
      // 会话式分块拉取：单条消息硬上限 64MiB——EXPORT_DATA 只回键快照会话 + header/footer，
      // EXPORT_CHUNK 逐块拉记录文本，options 顺序拼接成 Blob（格式知识留在 SW，
      // 不解析不 stringify；空域 total=0 时循环自然跳过，header+footer 即完整文件）
      const start = await services.bgMsg({ type: "EXPORT_DATA", domain });
      if (!start.ok) {
        taskDock.fail(taskId, "导出失败: " + (start.error || "未知错误"));
        return;
      }
      taskDock.onProgress({ taskId, processed: 0, total: start.total });
      const parts = [start.header];
      let offset = 0;
      while (offset < start.total) {
        await hold();
        if (task.cancelled) break;
        const chunk = await services.bgMsg({ type: "EXPORT_CHUNK", exportId: start.exportId, offset });
        if (!chunk.ok) {
          const reason = chunk.error === "EXPORT_SESSION_EXPIRED" ? "导出中断，请重试" : "导出失败: " + (chunk.error || "未知错误");
          parts.length = 0;
          taskDock.onDone({ taskId, ok: false, error: reason, processed: offset, total: start.total });
          return;
        }
        parts.push(chunk.text);
        offset = chunk.next;
        taskDock.onProgress({ taskId, processed: offset, total: start.total });
      }
      if (task.cancelled) {
        parts.length = 0;
        taskDock.onDone({ taskId, ok: true, cancelled: true, processed: offset, total: start.total });
        return;
      }
      parts.push(start.footer);
      const dateStr = new Date().toLocaleDateString("zh-CN").replace(/\//g, "-");
      const filename = `${domain}-${dateStr}.json`;
      if (dir.handle) {
        // 自定义输出目录：同名覆盖（与自动备份共用目录，备份文件带「备份-」前缀互不冲突）
        await writePartsToDir(dir.handle, filename, parts);
        parts.length = 0;
      } else {
        const blob = new Blob(parts, { type: "application/json" });
        parts.length = 0; // Blob 已持有数据，释放分块字符串数组引用
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.click();
        // 延迟 revoke（对齐 detail.triggerDownload）：同步 revoke 在大文件下载启动前
        // 撤源可能截断下载
        setTimeout(() => URL.revokeObjectURL(url), config.BLOB_REVOKE_DELAY);
      }
      taskDock.onDone({ taskId, ok: true, processed: start.total, total: start.total, filename });
    } catch (err) {
      taskDock.onDone({ taskId, ok: false, error: "导出失败: " + (err.message || String(err)) });
    }
  }

  // 导出落点：未选自定义目录 → { handle: null }（浏览器下载）；已选目录但权限失效时在
  // 点击手势内请求授权（导出按钮刚被点击），拒绝或失败给出明确错误，不静默改写去下载目录
  async #resolveExportDir() {
    let handle = null;
    try {
      handle = await loadOutputDirHandle();
    } catch (err) {
      return { handle: null, error: "导出失败: 读取输出目录失败：" + (err?.message || String(err)) };
    }
    if (!handle) return { handle: null };
    let permission = await queryDirPermission(handle);
    if (permission !== "granted") {
      permission = await requestDirPermission(handle);
    }
    if (permission !== "granted") {
      return {
        handle: null,
        error: "导出失败: 输出目录未授权，请在设置 → 数据管理 → 输出目录 中授权或恢复默认",
      };
    }
    return { handle };
  }
}

export const importExport = new ImportExport();
