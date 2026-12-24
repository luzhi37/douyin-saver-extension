// background/data/backup.js — 自动备份：写后标记 → 安静期调度 → 导出落盘 → 保留份数
//
// 主库仍是 IndexedDB。本模块只读库，把五个可导出域按「与手动导出逐字节同构」的 JSON 经 gzip
// 压缩后（.json.gz）写到输出目录：默认是浏览器「下载」目录根部（浏览器配置目录之外），文件名带
// 「备份-」前缀；用户在设置页选了自定义目录时由离屏文档直接写该目录（句柄与权限见
// shared/output-dir.js）。压缩在离屏文档落盘前完成（原生 CompressionStream），解压后与手动导出
// 逐字节一致。契约见 docs/08 §9：
// - 不登记 TaskRegistry、不参与 BUSY、不广播 STORE_CHANGED（与手动导出同一原则）。
// - 调度：每个域单独计时，距最后一次写入满安静期即备；单飞；备份期间到达的写入留到
//   下一轮。持续写入的长任务（扫描/导入）中途不备，任务结束后安静期到点才备。
// - 持久化：pending / lastBackupAt / counts / lost / lastError 存 chrome.storage.local 的
//   backupState 键——SW 被回收后冷启动补跑欠账，因此不需要 alarms。
// - 疑似丢库：冷启动比对条数快照，命中则暂停该域备份（否则空库会在一个安静期后覆盖
//   好备份），置 lost 等用户处理；条数恢复后自动解除（写后延迟复查 + 冷启动复查）。

import { CONFIG, DOMAIN_CONFIG, utils } from "../core.js";
import { SOURCE_DOMAINS } from "../../shared/domains.js";
import { storage } from "./storage.js";
import { dataTools } from "./data-tools.js";
import { backupWriter } from "./backup-writer.js";

// 持久化键：chrome.storage.local 而非 IndexedDB——2026-12-20 的事故里扩展的 IndexedDB
// 被浏览器整个丢弃重建，chrome.storage.local 完好；丢库检测的水位必须放在能活下来的那边
const STATE_KEY = "backupState";
// 域内仍有未结束任务（含暂停未 finish）时的内部复查步长：自动落盘顺延与丢库恢复复查共用
const BUSY_RECHECK_MS = 5000;

// 数据表 / 分组表 → 备份域；作者数索引不在备份范围，返回空串
const domainOfStore = (storeName) => (SOURCE_DOMAINS.includes(storeName) ? storeName : "");
const domainOfGroups = (groupsName) =>
  SOURCE_DOMAINS.find((domain) => DOMAIN_CONFIG[domain].groupsName === groupsName) || "";

// 持久化态：seen = 已做过首轮（首次运行没有条数基线，不做丢库判定）；pending = 域 → 最后
// 写入时刻（欠账）；lastBackupAt / counts = 各域上次成功备份的时刻与条数；lost = 疑似丢库
// 的域；lastError = 最近一轮首个失败
const emptyState = () => ({ seen: false, pending: {}, lastBackupAt: {}, counts: {}, lost: [], lastError: null });

// 文件名按本地日期：同一天的多次备份由 #prune 归并
function dateStamp(now = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
}

// ---------- BackupManager ----------
class BackupManager {
  #state = null; // 持久化态（chrome.storage.local[backupState]）
  #resuming = null; // resume() 的 Promise（每个 SW 生命周期只执行一次）
  #earlyWrites = []; // 状态加载完成前到达的写通知，加载后回放
  #dirty = new Set(); // 欠账域：有写入待备
  #lastWriteAt = new Map(); // domain → 最后写入时刻（安静期起点）
  #writeSeq = new Map(); // domain → 写入序号（一轮备份期间是否有新写入）
  #attempts = new Map(); // domain → 连续失败次数
  #retryAt = new Map(); // domain → 失败退避到期时刻
  #recoveryTimers = new Map(); // domain → 恢复复查定时器（同一域同时只挂一个）
  #timer = null;
  #keepalive = null;
  #running = null; // 进行中那一轮的 Promise（自动轮单飞复用；force 进行中到达走 #queuedForce 补跑）
  #queuedForce = null; // 进行中到达的手动立即备份合并请求：{ domains: null | string[], promise, resolve }
  #wasEnabled = null;
  #lastResult = null;
  #writer; // 备份写入器（默认模块单例 backupWriter；测试可注入内存写入器隔离）
  #isDomainBusy; // (domain) => boolean：该域是否有非终态任务（QUEUED / RUNNING / PAUSED）

  constructor({ writer = backupWriter, isDomainBusy = null } = {}) {
    this.#writer = writer;
    this.#isDomainBusy = typeof isDomainBusy === "function" ? isDomainBusy : () => false;
  }

  // 注入同域任务忙闲探针（生产接 taskRegistry.isBusy；setter 注入避免 main ↔ taskRegistry 装配耦合）
  setDomainBusyProbe(fn) {
    this.#isDomainBusy = typeof fn === "function" ? fn : () => false;
  }

  // 冷启动恢复：读持久化态 → 疑似丢库检测 → 回放欠账与提前到达的写通知 → 排程。
  // markDirty / run / getState 都先等它；失败也吞掉——备份不能拖垮正常的数据通路
  resume() {
    if (!this.#resuming) this.#resuming = this.#resume();
    return this.#resuming;
  }

  async #resume() {
    // 上个 Service Worker 若在备份中途被回收，离屏文档会留下来：冷启动先收掉
    this.#writer.close().catch(() => {});
    const stored = await chrome.storage.local.get(STATE_KEY).catch(() => ({}));
    const saved = stored[STATE_KEY];
    this.#state = saved && typeof saved === "object" ? { ...emptyState(), ...saved } : emptyState();
    for (const key of ["pending", "lastBackupAt", "counts"]) {
      if (!this.#state[key] || typeof this.#state[key] !== "object") this.#state[key] = {};
    }
    if (!Array.isArray(this.#state.lost)) this.#state.lost = [];
    this.#wasEnabled = CONFIG.BACKUP.ENABLED;
    // 顺序不能反：先判定丢库，再回放欠账——否则被清空的库会先被备一轮，覆盖掉好备份
    if (this.#state.seen) await this.#detectLoss();
    else {
      this.#state.seen = true;
      if (CONFIG.BACKUP.ENABLED) this.#seedAll();
    }
    for (const [domain, at] of Object.entries(this.#state.pending)) {
      this.#mark(domain, Number(at) || Date.now());
    }
    const early = this.#earlyWrites;
    this.#earlyWrites = [];
    for (const [storeName, kind] of early) this.markDirty(storeName, kind);
    await this.#persist();
    this.#schedule();
    this.#broadcast();
  }

  // storage 写后通知入口（main.js 经 setWriteListener 接线）
  markDirty(storeName, kind = "write") {
    if (!this.#state) {
      this.#earlyWrites.push([storeName, kind]);
      return;
    }
    const domain = kind === "groups" ? domainOfGroups(storeName) : domainOfStore(storeName);
    if (!domain) return;
    if (kind === "clear") return this.#noteClear(domain);
    // 关闭期间不欠账：重新开启时整体备一轮
    if (!CONFIG.BACKUP.ENABLED) return;
    // 疑似丢库的域暂停备份：用户确认前不让当前（可能已空）的库覆盖好备份
    if (this.#state.lost.includes(domain)) return this.#checkRecovered(domain);
    const wasPending = Object.prototype.hasOwnProperty.call(this.#state.pending, domain);
    this.#mark(domain, Date.now());
    // 退避到顶后停排的域，来新写入即重新计数
    if ((this.#attempts.get(domain) || 0) >= CONFIG.BACKUP.MAX_ATTEMPTS) {
      this.#attempts.delete(domain);
      this.#retryAt.delete(domain);
    }
    // 只有「干净 → 脏」才立即落盘：扫描期每个分块都会通知，逐次 set 会把 chrome.storage
    // 写成热点；已在欠账里的域只更新内存时刻，落盘留给本轮备份收尾
    if (!wasPending) this.#persist();
    this.#schedule();
  }

  // 变脏登记（内存）：记欠账域与最后写入时刻（安静期起点）
  #mark(domain, at = Date.now()) {
    this.#dirty.add(domain);
    this.#lastWriteAt.set(domain, at);
    this.#writeSeq.set(domain, (this.#writeSeq.get(domain) || 0) + 1);
    this.#state.pending[domain] = at;
  }

  #unmark(domain) {
    this.#dirty.delete(domain);
    this.#lastWriteAt.delete(domain);
    this.#attempts.delete(domain);
    this.#retryAt.delete(domain);
    delete this.#state.pending[domain];
  }

  // 整域清空（RESET_DOMAIN）是用户主动归零：水位同步清零（不触发丢库告警）、不欠账——
  // 空域没有可保护的内容；已有的备份文件保留不动
  #noteClear(domain) {
    this.#unmark(domain);
    this.#state.counts[domain] = 0;
    this.#state.lost = this.#state.lost.filter((d) => d !== domain);
    this.#clearRecoveryTimer(domain);
    this.#persist();
    this.#schedule();
  }

  // 丢库暂停的自动解除：条数回到水位的 LOSS_RATIO 倍以上即视为已恢复（用户导入了备份），
  // 不必再点「已处理」。复查必须跟在写入之后（尾部去抖：每次写入重置计时器，静默满
  // RECOVERY_DELAY_MS 才复查），不能在首次写入时查一次了事：导入先写分组表、后写数据表，
  // 首次通知到达时记录还没落库，查到的是空库。
  // 计时器到点时若该域仍有非终态任务（恢复导入暂停中或仍在块间落库），顺延 BUSY_RECHECK_MS
  // 再复查，不在恢复任务半途解除保护；任务结束后安静期满才由正常调度落盘。
  #checkRecovered(domain, delay = CONFIG.BACKUP.RECOVERY_DELAY_MS) {
    this.#clearRecoveryTimer(domain);
    this.#recoveryTimers.set(
      domain,
      setTimeout(() => {
        this.#recoveryTimers.delete(domain);
        if (!this.#state || !this.#state.lost.includes(domain)) return;
        if (this.#isDomainBusy(domain)) {
          this.#checkRecovered(domain, BUSY_RECHECK_MS);
          return;
        }
        const prev = Number(this.#state.counts[domain]) || 0;
        storage
          .count(DOMAIN_CONFIG[domain].storeName)
          .then((count) => {
            if (
              this.#state &&
              this.#state.lost.includes(domain) &&
              count >= prev * CONFIG.BACKUP.LOSS_RATIO
            ) {
              return this.ackLost(domain);
            }
            return undefined;
          })
          .catch(() => {});
      }, delay),
    );
  }

  #clearRecoveryTimer(domain) {
    const timer = this.#recoveryTimers.get(domain);
    if (timer) clearTimeout(timer);
    this.#recoveryTimers.delete(domain);
  }

  // 解除暂停的公共部分（ackLost 与冷启动复查共用）：以传入的条数为新水位，并立刻标脏
  // 备一轮——确认后的备份反映用户的处理结果（恢复过就落实恢复，没恢复就接受现状）。
  // 不在这里发广播 / 重排：两个调用方收尾时都会做
  #releaseLost(domain, count) {
    this.#state.lost = this.#state.lost.filter((d) => d !== domain);
    this.#clearRecoveryTimer(domain);
    this.#state.counts[domain] = count;
    this.#mark(domain);
  }

  // 疑似丢库检测：条数快照取自上次成功备份。上次不足 LOSS_MIN_COUNT 条不判，避免小库的
  // 正常删减误报；用户主动重置走 clear 通知同步清零水位，不会在这里命中。
  // 已暂停的域也在这里复查：写后复查靠定时器，SW 在那之前被回收就没人查了，恢复后的数据
  // 要等下一次冷启动才能解除。查不到条数（打开数据库失败）时既不判也不解除
  async #detectLoss() {
    for (const domain of SOURCE_DOMAINS) {
      const prev = Number(this.#state.counts[domain]) || 0;
      const suspended = this.#state.lost.includes(domain);
      if (!suspended && prev < CONFIG.BACKUP.LOSS_MIN_COUNT) continue;
      const now = await storage.count(DOMAIN_CONFIG[domain].storeName).catch(() => null);
      if (now === null) continue;
      if (now < prev * CONFIG.BACKUP.LOSS_RATIO) {
        if (!suspended) {
          this.#state.lost.push(domain);
          this.#unmark(domain);
        }
        continue;
      }
      if (suspended) this.#releaseLost(domain, now);
    }
  }

  // 到期时刻：最后一次写入 + QUIET_MS；失败退避到期前不排。返回 null = 该域当前不排
  // （无欠账，或连续失败到顶）。该域有非终态任务时顺延到 BUSY_RECHECK_MS 后复查，欠账不丢。
  #dueAt(domain) {
    if (!this.#dirty.has(domain)) return null;
    const due = this.#lastWriteAt.get(domain) + CONFIG.BACKUP.QUIET_MS;
    const retryAt = this.#retryAt.get(domain);
    if (retryAt !== undefined && (this.#attempts.get(domain) || 0) >= CONFIG.BACKUP.MAX_ATTEMPTS) return null;
    if (!this.#state.lost.includes(domain) && this.#isDomainBusy(domain)) {
      return Math.max(due, retryAt ?? 0, Date.now() + BUSY_RECHECK_MS);
    }
    return Math.max(due, retryAt ?? 0);
  }

  #schedule() {
    this.#clearTimer();
    // 进行中的一轮收尾时会重排
    if (this.#running) return;
    if (!CONFIG.BACKUP.ENABLED) return this.#stopKeepalive();
    let due = Infinity;
    for (const domain of this.#dirty) {
      const at = this.#dueAt(domain);
      if (at !== null) due = Math.min(due, at);
    }
    if (!Number.isFinite(due)) return this.#stopKeepalive();
    // 定时器活不过 SW 回收：等待期间用心跳保活，欠账另有 pending 兜底
    this.#startKeepalive();
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.run().catch(() => {});
    }, Math.max(0, due - Date.now()));
  }

  #clearTimer() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
  }

  // 等待期的 SW 保活：备份只读 IndexedDB、不产生事件，空闲 30 秒会被回收，定时器随之
  // 消失。与 TaskRegistry / sleepWithKeepalive 同一手法：定期碰一次 storage API 重置空闲计时
  #startKeepalive() {
    if (this.#keepalive) return;
    this.#keepalive = setInterval(() => {
      chrome.storage.local.get("keepalive").catch(() => {});
    }, CONFIG.BACKUP.KEEPALIVE_MS);
  }

  #stopKeepalive() {
    if (this.#keepalive) clearInterval(this.#keepalive);
    this.#keepalive = null;
  }

  // 备份一轮。force = 不看脏标记，把指定域（缺省全部）都备一遍（「立即备份」/开启备份后
  // 的首轮）；否则只备脏域。并发规则：
  // - 非 force 进行中再调用：复用当前轮的同一个 Promise（单飞）；
  // - force 进行中到达：合并登记到补跑轮（域取并集，任一次未指定域视为全部可导出域），
  //   当前轮结束后紧接着补跑一轮；所有发起方拿到各自所属轮的 Promise，请求不丢失。
  run(opts = {}) {
    const force = Boolean(opts.force);
    const domains = opts.domains || null;
    if (!this.#running) return this.#startRun(force, domains);
    if (!force) return this.#running;
    if (!this.#queuedForce) {
      let resolve;
      const promise = new Promise((res) => {
        resolve = res;
      });
      this.#queuedForce = {
        domains: domains ? [...new Set(domains)] : null,
        promise,
        resolve,
      };
    } else if (this.#queuedForce.domains !== null) {
      if (!domains) {
        this.#queuedForce.domains = null;
      } else {
        this.#queuedForce.domains = [...new Set([...this.#queuedForce.domains, ...domains])];
      }
    }
    return this.#queuedForce.promise;
  }

  #startRun(force, domains) {
    const current = this.resume()
      .catch(() => {})
      .then(() => this.#execute(force, domains));
    this.#running = current;
    current.then(
      (value) => this.#settleRun(current, null, value),
      (err) => this.#settleRun(current, err || new Error("BACKUP_RUN_FAILED"), null),
    );
    return current;
  }

  #settleRun(current, err, value) {
    if (this.#running === current) this.#running = null;
    const q = this.#queuedForce;
    this.#queuedForce = null;
    if (q) {
      // 有补跑轮时跳过本轮中间的 #schedule：#running 在 #startRun 内已指向新一轮，
      // 下一轮跑完后统一排程与广播，避免设置页「正在备份」中途闪断
      const next = this.#startRun(true, q.domains).catch((e) => ({
        ok: false,
        error: String(e?.message || e),
      }));
      next.then(q.resolve);
      return;
    }
    this.#schedule();
    // 收尾广播只能在 #running 清空后：广播 running 恒为 true 会让管理页一直显示「正在备份」
    this.#broadcast();
  }

  async #execute(force, domains) {
    if (!this.#state) {
      return { ok: false, at: Date.now(), done: [], failed: [], suspended: [], error: "NOT_READY" };
    }
    const lost = new Set(this.#state.lost);
    const targets = (force ? domains || SOURCE_DOMAINS : [...this.#dirty]).filter((domain) =>
      SOURCE_DOMAINS.includes(domain),
    );
    // 自动轮避让仍在写库的域（非终态任务含排队/运行/暂停）；手动 force 只对非 lost 域顺延让路。
    // 全部目标域都 busy 时本轮空转直接返回，不广播 running=true、不清欠账，收尾排 5s 后复查。
    const isBusyTarget = (domain) => !force && !lost.has(domain) && this.#isDomainBusy(domain);
    if (targets.length === 0 || targets.every(isBusyTarget)) {
      this.#lastResult = { ok: true, at: Date.now(), done: [], failed: [], suspended: [] };
      return this.#lastResult;
    }
    this.#clearTimer();
    // 开跑先推一次：设置页状态行显示「正在备份」，「立即备份」在跑完前禁用
    this.#broadcast();
    // done = 已写文件或无需保护（item.skipped）的域；suspended = 因疑似丢库被跳过的域
    const done = [];
    const failed = [];
    const suspended = [];
    for (const domain of targets) {
      // 疑似丢库：自动与手动都不备，等用户处理（ackLost）
      if (lost.has(domain)) {
        suspended.push(domain);
        this.#unmark(domain);
        continue;
      }
      // 逐域复核：轮到该域时若已新起写库任务，跳过并保留欠账（下个周期再备）
      if (isBusyTarget(domain)) continue;
      const seq = this.#writeSeq.get(domain) || 0;
      const result = await this.#backupDomain(domain);
      (result.ok ? done : failed).push(result);
      // 成功且备份期间没有新写入才清脏；失败保持脏标记，由退避重试（#noteFailure）
      if (result.ok && (this.#writeSeq.get(domain) || 0) === seq) this.#unmark(domain);
      if (!result.ok) this.#noteFailure(domain, result.error);
    }
    this.#state.lastError = failed.length
      ? { at: Date.now(), domain: failed[0].domain, error: failed[0].error }
      : null;
    await this.#persist();
    // 自定义输出目录在离屏文档写完后已自行清理该域旧备份；下载目录才需要按下载历史清理
    const downloadDomains = done.filter((item) => item.target === "download").map((item) => item.domain);
    if (downloadDomains.length) await this.#prune(downloadDomains).catch(() => {});
    // 写入器每写一个文件已各自关过文档；这里兜底收掉中途（失败 / 无文件可写）留下的
    await this.#writer.close().catch(() => {});
    this.#lastResult = { ok: failed.length === 0, at: Date.now(), done, failed, suspended };
    return this.#lastResult;
  }

  async #backupDomain(domain) {
    const cfg = DOMAIN_CONFIG[domain];
    try {
      // 空域且分组仍是默认两组：没有可保护的内容（首次安装的默认分组播种、清空之后），
      // 不写文件；水位照常同步
      if ((await storage.count(cfg.storeName)) === 0 && (await this.#hasDefaultGroupsOnly(cfg))) {
        this.#state.counts[domain] = 0;
        return { domain, ok: true, skipped: true, count: 0 };
      }
      const file = `${CONFIG.BACKUP.FILE_PREFIX}${domain}-${dateStamp()}.json.gz`;
      let count = 0;
      // 导出文本不在这里累积：产出一块就送进写入器（离屏文档）一块，内存峰值只在一侧。
      // 写入目标由离屏文档决定：设置了自定义输出目录就写目录并清理该域旧备份，否则走页面级下载；
      // gzip 由离屏文档在落盘前完成（.json.gz）
      const written = await this.#writer.write(
        file,
        "application/gzip",
        async (emit) => {
          count = await dataTools.exportDomain(domain, emit);
        },
        { prefix: CONFIG.BACKUP.FILE_PREFIX, domain, keep: CONFIG.BACKUP.KEEP },
        true,
      );
      if (!written.ok) return { domain, ok: false, error: written.error };
      this.#state.lastBackupAt[domain] = Date.now();
      this.#state.counts[domain] = count;
      return { domain, ok: true, count, file, target: written.target };
    } catch (err) {
      return { domain, ok: false, error: String(err?.message || err) };
    }
  }

  async #hasDefaultGroupsOnly(cfg) {
    const groups = await storage.getGroups(cfg.groupsName);
    const fixed = new Set(CONFIG.DEFAULT_GROUPS.map((g) => g.id));
    return (groups || []).every((g) => fixed.has(g.id));
  }

  // 落盘失败：保留脏标记，按固定间隔退避重试；连续到顶后停排（#dueAt 返回 null）
  #noteFailure(domain, error) {
    this.#attempts.set(domain, (this.#attempts.get(domain) || 0) + 1);
    this.#retryAt.set(domain, Date.now() + CONFIG.BACKUP.RETRY_MS);
    if (error) console.warn(`[DY] backup ${domain} failed (${this.#attempts.get(domain)}): ${error}`);
  }

  // 保留份数：每域只留最近 KEEP 天的文件。备份走页面级下载，同名文件的处理因浏览器而异——
  // Chrome 加「 (n)」后缀（放在最后一个扩展名前：foo.json → foo (1).json、foo.json.gz →
  // foo.json (1).gz）、Edge 159 实测原地覆盖（2026-12-20）——所以先按文件路径归并下载历史
  //（同名覆盖会留下多条指向同一文件的记录，按历史项删会把最新文件一起删掉），再按日期键归并，
  // 每天只留最新一个，最后按天保留最近 KEEP 天；其余删文件（删不掉只是多占磁盘）。
  // 文件名同时认新版 .json.gz 与旧版未压缩 .json（格式切换前留下的旧备份一并按天收口）
  async #prune(domains) {
    for (const domain of domains) {
      const pattern = `${CONFIG.BACKUP.FILE_PREFIX}${domain}-(\\d{4}-\\d{2}-\\d{2})(?: \\(\\d+\\))?\\.json(?:\\.gz| \\(\\d+\\)\\.gz)?$`;
      const dayOf = new RegExp(pattern);
      const items = await chrome.downloads.search({ filenameRegex: pattern, orderBy: ["-startTime"] });
      const newestOfFile = new Map(); // 文件路径 → 最新下载项（items 按开始时间倒序，首次出现即最新）
      for (const item of items) {
        if (item.exists && !newestOfFile.has(item.filename)) newestOfFile.set(item.filename, item);
      }
      const newestOfDay = new Map(); // 日期键 → 该天最新文件
      for (const item of newestOfFile.values()) {
        const day = dayOf.exec(item.filename)?.[1];
        if (!day) continue;
        if (!newestOfDay.has(day)) newestOfDay.set(day, item);
        else await chrome.downloads.removeFile(item.id).catch(() => {});
      }
      for (const item of [...newestOfDay.values()].slice(CONFIG.BACKUP.KEEP)) {
        await chrome.downloads.removeFile(item.id).catch(() => {});
      }
    }
  }

  // 设置变更（RELOAD_CONFIG 后调用）：开关从关到开 → 整体备一轮；开到关 → 停排并清脏
  onConfigChanged() {
    const on = CONFIG.BACKUP.ENABLED;
    if (this.#wasEnabled === on) return this.#schedule();
    this.#wasEnabled = on;
    // 冷启动尚未完成：resume 会按当前开关处理
    if (!this.#state) return;
    if (on) this.#seedAll();
    else for (const domain of [...this.#dirty]) this.#unmark(domain);
    this.#persist();
    this.#schedule();
  }

  // 输出目录变更（设置页选择目录 / 恢复默认 / 重新授权后调用）：落点与权限都变了，清掉
  // 各域失败退避，非丢库域整体标脏立刻备一轮（与重新开启备份同一手法），让新目录尽快有备份
  async onOutputDirChanged() {
    await this.resume().catch(() => {});
    if (!this.#state) return;
    for (const domain of SOURCE_DOMAINS) {
      this.#attempts.delete(domain);
      this.#retryAt.delete(domain);
    }
    if (CONFIG.BACKUP.ENABLED) {
      this.#seedAll();
      await this.#persist();
      this.#schedule();
    }
    this.#broadcast();
  }

  // 整体标脏：首次运行 / 重新开启备份时用，把所有可备域备一轮。起点回拨一个安静期，
  // 首轮立即执行
  #seedAll() {
    const at = Date.now() - CONFIG.BACKUP.QUIET_MS - 1;
    for (const domain of SOURCE_DOMAINS) {
      if (!this.#state.lost.includes(domain)) this.#mark(domain, at);
    }
  }

  async #persist() {
    if (!this.#state) return;
    await chrome.storage.local.set({ [STATE_KEY]: this.#state }).catch(() => {});
  }

  // 只读快照（BACKUP_GET_STATE 与 BACKUP_STATE 广播共用）：只带可序列化字段
  async getState() {
    await this.resume().catch(() => {});
    const state = this.#state || emptyState();
    return {
      enabled: CONFIG.BACKUP.ENABLED,
      running: this.#running !== null,
      pending: [...this.#dirty],
      lost: [...state.lost],
      lastBackupAt: { ...state.lastBackupAt },
      counts: { ...state.counts },
      lastError: state.lastError ? { ...state.lastError } : null,
      prefix: CONFIG.BACKUP.FILE_PREFIX,
    };
  }

  // 用户确认「已处理」：解除该域的丢库暂停，以当前条数为新水位，并立刻标脏备一轮
  async ackLost(domain) {
    await this.resume().catch(() => {});
    if (!this.#state || !SOURCE_DOMAINS.includes(domain)) return;
    this.#releaseLost(domain, await storage.count(DOMAIN_CONFIG[domain].storeName).catch(() => 0));
    await this.#persist();
    this.#schedule();
    this.#broadcast();
  }

  // 状态变化推给管理页（设置页状态行 / 丢库横幅）；没有页面在听时静默
  #broadcast() {
    this.getState()
      .then((state) => utils.sendMessageSafe({ type: "BACKUP_STATE", ...state }))
      .catch(() => {});
  }
}
const backupManager = new BackupManager();

export { backupManager, BackupManager };
