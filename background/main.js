// background/main.js — 组合根 + 入口：App 类 + 实例化 + 启动（init / onMessage 监听）

import { CONFIG, DOMAIN_CONFIG, utils, runtimeConfig } from "./core.js";
import { credentials } from "./identity/credentials.js";
import { independentClient } from "./identity/independent-client.js";
import { favoriteGuard } from "./identity/favorite-guard.js";
import { tabBridge } from "./identity/tab-bridge.js";
import { worksHandlers, followingsHandlers, favoritesHandlers, collectionsHandlers, candidatesHandlers } from "./data/domain-handlers.js";
import { groups } from "./data/groups.js";
import { dataTools } from "./data/data-tools.js";
import { scanTasks } from "./tasks/scan-tasks.js";
import { independentTasks } from "./tasks/independent-tasks.js";
import { taskRegistry, PORT_NAME } from "./tasks/task-registry.js";
import { storage } from "./data/storage.js";
import { backupManager } from "./data/backup.js";
import { SOURCE_DOMAINS } from "../shared/domains.js";

// 作品型三域 GET 的公共分页参数（消息载荷投影，字段名与 GET_* 协议一致）
const pagingOf = (m) => ({
  groupId: m.groupId,
  page: m.page,
  cursor: m.cursor,
  ascending: m.ascending,
  sort: m.sort,
  direction: m.direction,
});

// 作品型三域处理器：校准取键/分流移动按 domain 分发（缺省 works）
const WORK_HANDLERS = Object.freeze({
  [CONFIG.STORAGE_KEYS.WORKS]: worksHandlers,
  [CONFIG.STORAGE_KEYS.FAVORITES]: favoritesHandlers,
  [CONFIG.STORAGE_KEYS.COLLECTIONS]: collectionsHandlers,
});
const workHandlersOf = (domain) => {
  const key = domain || CONFIG.STORAGE_KEYS.WORKS;
  return Object.prototype.hasOwnProperty.call(WORK_HANDLERS, key) ? WORK_HANDLERS[key] : null;
};

// ---------- App ----------
// 初始化 + 消息路由（吸收原 route 内全部分支）
class App {
  #routes = null;

  constructor() {
    this.#routes = this.#createRoutes();
  }

  async setupDeclarativeNetRequest() {
    const rules = CONFIG.DNR_RULES;

    try {
      const existing = await chrome.declarativeNetRequest.getDynamicRules();
      const existingIds = existing.map((r) => r.id);
      await chrome.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: existingIds,
        addRules: rules,
      });
    } catch (e) {
      console.warn("[DY-Manager] DNR setup failed:", e.message);
    }
  }

  async onInstalled() {
    try {
      await this.setupDeclarativeNetRequest();
      await independentClient.loadMode();
      await runtimeConfig.reload();

      // 各域分组播种：缺组时写入默认组（各域同构，键集中在 DOMAIN_CONFIG；新增域自动纳入）
      for (const cfg of Object.values(DOMAIN_CONFIG)) {
        const groups = await storage.getGroups(cfg.groupsName);
        if (!groups.length) await storage.putGroups(cfg.groupsName, CONFIG.DEFAULT_GROUPS);
      }
    } catch (e) {
      console.warn("[DY] onInstalled partial failure:", e.message);
    }
  }

  init() {
    chrome.runtime.onInstalled.addListener(async () => {
      await this.onInstalled();
    });

    chrome.runtime.onStartup.addListener(() => this.setupDeclarativeNetRequest());

    // 发起页控制端口：任务寿命 = 页面寿命，port 断开即取消（关页/刷新/SW 回收）
    chrome.runtime.onConnect.addListener((port) => {
      if (port.name === PORT_NAME) taskRegistry.bindPort(port);
    });

    chrome.action.onClicked.addListener(() => {
      const url = chrome.runtime.getURL("options/options.html");
      chrome.tabs.query({ url }, (tabs) => {
        if (tabs && tabs.length > 0) {
          chrome.tabs.update(tabs[0].id, { active: true });
        } else {
          chrome.tabs.create({ url });
        }
      });
    });

    // SW 冷启动恢复运行参数：reload 此前仅挂在 onInstalled（装/更新）上，重开扩展
    // 时新 SW 实例按编译期默认值重建 CONFIG，面板已保存的时延/超时/批量/重试参数
    // 会静默失效。这里异步启动、不阻塞消息路由；极早期到达的消息仍可能读到编译期
    // 默认值，reload 完成后即恢复。
    // 自动备份：存储层写通知 → 脏标记。恢复（读欠账、丢库检测）排在运行参数之后——
    // 排程用到设置里的安静期，先读配置再排
    storage.setWriteListener((storeName, kind) => backupManager.markDirty(storeName, kind));
    // 自动备份长任务避让：同域仍有非终态任务（QUEUED / RUNNING / PAUSED）时不自动落盘
    backupManager.setDomainBusyProbe((domain) => taskRegistry.isBusy(domain));
    runtimeConfig
      .reload()
      .catch(() => {})
      .finally(() => backupManager.resume().catch((e) => console.warn("[DY] backup resume failed:", e.message)));
  }

  // 双模路由样板：独立模式优先；两分支以闭包传入，保持各自调用参数不变。
  // 只返回 Promise，异常由 route() 统一兜底（不再内部包 asyncHandler）。
  async #byMode(independentFn, tabFn) {
    const im = await independentClient.loadMode();
    return im ? independentFn() : tabFn();
  }

  // 侧边栏作品卡点赞/收藏状态切换：远端设置成功后才落库（active=true，mergeAndSave
  // 自动补分组/时间戳并广播）或删本地（false），失败保持原状。点赞独立模式走
  // favorite-guard（tg 签名材料 + dtrait），Tab 模式走页面 XHR。
  async #applyReaction(handlers, remote, message, sendResponse) {
    if (!remote?.ok) return sendResponse({ ok: false, error: remote?.error || "FAILED", hint: remote?.hint });
    if (!message.active) return handlers.delete([message.awemeId], sendResponse);
    if (!message.work || !message.work.awemeId) return sendResponse({ ok: false, error: "NO_WORK" });
    return handlers.save([message.work], sendResponse);
  }

  #reactionMessage(message) {
    return { awemeId: message.awemeId, active: message.active === true, timeout: CONFIG.TIMEOUT.REQUEST };
  }

  // 路由表：消息名 → 处理器(message, sendResponse)。消息名保持字面量，便于 grep；
  // 处理器可同步/异步，统一由 route() 包 asyncHandler（异常收口点只剩一处）。
  #createRoutes() {
    return {
      // —— 作品型三域 ——
      SAVE_WORKS: (m, r) => worksHandlers.save(m.works, r),
      GET_WORKS: (m, r) => worksHandlers.get(pagingOf(m), r),
      // 作品型三域主键集（顶栏「校准」用）：带具体 groupId 时只取该分组（"all" 视为整域，
      // 走 groupId 索引）；不带则全库。getAllKeys 不物化记录，由 options 交给 SYNC_WORKS 逐条重取详情。
      // domain 缺省 works；点赞/收藏域同一套链路。
      // 带 sort（saved / authorCount）+ direction + limit 时改走「按当前网格排序取前 N 条」：
      // 校准批次选择跟随用户看到的排序（保存时间升/降、作品数升/降），而不是主键原序
      GET_WORK_IDS: async (m, r) => {
        const handlers = workHandlersOf(m.domain);
        if (!handlers) return r({ error: "BAD_DOMAIN" });
        if (m.sort === "saved" || m.sort === "authorCount") {
          const limit = Number(m.limit) > 0 ? Math.floor(Number(m.limit)) : Number.MAX_SAFE_INTEGER;
          const payload = await handlers.readOrderedKeys({
            groupId: m.groupId,
            sort: m.sort,
            direction: m.direction,
            limit,
          });
          return r({ ok: true, ids: payload.ids, total: payload.total });
        }
        const scoped = m.groupId && m.groupId !== "all";
        const ids = (
          scoped
            ? await handlers.getAllKeysByGroup(m.groupId)
            : await handlers.getAllKeys()
        ).map(String);
        r({ ok: true, ids });
      },
      GET_FAVORITES: (m, r) => favoritesHandlers.get(pagingOf(m), r),
      GET_COLLECTIONS: (m, r) => collectionsHandlers.get(pagingOf(m), r),
      DELETE_WORKS: (m, r) => worksHandlers.delete(m.awemeIds, r),
      DELETE_FAVORITES: (m, r) => favoritesHandlers.delete(m.awemeIds, r),
      DELETE_COLLECTIONS: (m, r) => collectionsHandlers.delete(m.awemeIds, r),
      MOVE_WORKS: (m, r) => worksHandlers.move(m.awemeIds, m.targetGroupId, r),
      // 校准分流：一次事务把「通过」「失效」两组分别移到「校准通过」「稍后删除」。
      // domain 缺省 works；点赞/收藏校准按同一语义在自己的域内移动
      MOVE_WORKS_SPLIT: (m, r) => {
        const handlers = workHandlersOf(m.domain);
        if (!handlers) return r({ ok: false, error: "BAD_DOMAIN" });
        return handlers.moveSplit(
          {
            successIds: m.successIds,
            successGroupId: m.successGroupId,
            invalidIds: m.invalidIds,
            invalidGroupId: m.invalidGroupId,
            sourceGroupId: m.sourceGroupId,
          },
          r,
        );
      },
      MOVE_FAVORITES: (m, r) => favoritesHandlers.move(m.awemeIds, m.targetGroupId, r),
      MOVE_COLLECTIONS: (m, r) => collectionsHandlers.move(m.awemeIds, m.targetGroupId, r),
      // 作品型三域存在性一次判定（详情三态按钮 / 侧栏每页）：单只读事务跨三表 getKey
      // 直取主键，不物化记录；响应按域分列命中主键数组（GET_WORKS_BY_IDS 的三域合批版）
      GET_WORK_PRESENCE: async (m, r) => {
        const keys = (Array.isArray(m.ids) ? m.ids : []).map(String);
        const found = await storage.getExistingKeysMulti(
          [CONFIG.STORAGE_KEYS.WORKS, CONFIG.STORAGE_KEYS.FAVORITES, CONFIG.STORAGE_KEYS.COLLECTIONS],
          keys,
        );
        const pick = (storeName) => (found[storeName] || []).map(String);
        r({
          ok: true,
          works: pick(CONFIG.STORAGE_KEYS.WORKS),
          favorites: pick(CONFIG.STORAGE_KEYS.FAVORITES),
          collections: pick(CONFIG.STORAGE_KEYS.COLLECTIONS),
        });
      },
      // 按 id 集判定存在性（侧栏/详情三域批量判据）：域由消息指定，只读主键
      GET_WORKS_BY_IDS: async (m, r) => {
        const handlers = {
          [CONFIG.STORAGE_KEYS.WORKS]: worksHandlers,
          [CONFIG.STORAGE_KEYS.FAVORITES]: favoritesHandlers,
          [CONFIG.STORAGE_KEYS.COLLECTIONS]: collectionsHandlers,
        }[m.domain];
        if (!handlers) return r({ error: "BAD_DOMAIN" });
        return handlers.getByIds(m.ids, r);
      },
      // 侧栏作者头「入库分布」：作品域内该作者在各分组的记录数（只读索引 count，不物化记录）
      GET_AUTHOR_WORK_GROUPS: (m, r) => worksHandlers.getAuthorWorkGroupCounts(m.uid, r),

      // —— 授权域：关注（账号原生镜像）/ 候选（扩展自建池）——
      // 关注域无 SAVE_*：扫描落库由 background createScanWriter 承接（options 侧无发送方）
      GET_FOLLOWINGS: (m, r) => followingsHandlers.get({ groupId: m.groupId }, r),
      DELETE_FOLLOWINGS: (m, r) => followingsHandlers.delete(m.uids, r),
      MOVE_FOLLOWINGS: (m, r) => followingsHandlers.move(m.uids, m.targetGroupId, r),
      // 关注域校准分流：与 MOVE_CANDIDATES_SPLIT 同语义（通过 →「校准通过」、账号级不可见 →「稍后删除」），
      // 一次事务两组移动，主键为 uid
      MOVE_FOLLOWINGS_SPLIT: (m, r) =>
        followingsHandlers.moveSplit(
          {
            successIds: m.successIds,
            successGroupId: m.successGroupId,
            invalidIds: m.invalidIds,
            invalidGroupId: m.invalidGroupId,
            sourceGroupId: m.sourceGroupId,
          },
          r,
        ),
      GET_CANDIDATES: (m, r) => candidatesHandlers.get({ groupId: m.groupId }, r),
      DELETE_CANDIDATES: (m, r) => candidatesHandlers.delete(m.uids, r),
      MOVE_CANDIDATES: (m, r) => candidatesHandlers.move(m.uids, m.targetGroupId, r),
      // 候选域校准分流：与 MOVE_WORKS_SPLIT 同语义（通过 →「校准通过」、账号级不可见 →「稍后删除」），
      // 一次事务两组移动，主键为 uid
      MOVE_CANDIDATES_SPLIT: (m, r) =>
        candidatesHandlers.moveSplit(
          {
            successIds: m.successIds,
            successGroupId: m.successGroupId,
            invalidIds: m.invalidIds,
            invalidGroupId: m.invalidGroupId,
            sourceGroupId: m.sourceGroupId,
          },
          r,
        ),
      // 作者域成员资格主键集：两域主键并行直取（keyPath=uid），不物化记录；
      // 主键统一转字符串（兼容历史数字主键），与前端 Set.has(String(uid)) 同一口径
      GET_AUTHOR_UID_SETS: async (m, r) => {
        const [followings, candidates] = await Promise.all([
          followingsHandlers.getAllKeys(),
          candidatesHandlers.getAllKeys(),
        ]);
        r({ ok: true, followings: followings.map(String), candidates: candidates.map(String) });
      },
      // 按 uid 直取关注/候选作者档案（侧栏作者头跨域补统计/成员资格）：
      // getByUid 兼容历史数字主键，并在 uid 缺失/未命中时按 secUid 兜底；返回 uid 统一字符串
      GET_AUTHOR_BY_UID: async (m, r) => {
        const uid = m.uid != null ? String(m.uid).trim() : "";
        const secUid = m.secUid != null ? String(m.secUid).trim() : "";
        if (!uid && !secUid) return r({ error: "BAD_PARAMS" });
        const [following, candidate] = await Promise.all([
          followingsHandlers.getByUid(uid, secUid),
          candidatesHandlers.getByUid(uid, secUid),
        ]);
        const norm = (rec) => (rec ? { ...rec, uid: String(rec.uid ?? "") } : null);
        r({ ok: true, followings: norm(following), candidates: norm(candidate) });
      },
      // 侧栏作者头学到的作者统计回写（关注/候选两域）：作品型三域没有作者记录，
      // 打开作者作品栏时把 profile 权威作品数与首屏最近发布时间补进作者域既有记录——
      // 两域并行 update-only、只增不减，见 docs/07-options-ui.md「侧栏」
      PATCH_AUTHOR_STATS: async (m, r) => {
        const uid = String(m.uid || "");
        const stats = {
          awemeCount: Math.floor(Number(m.awemeCount) || 0),
          lastUpdateAt: Math.floor(Number(m.lastUpdateAt) || 0),
        };
        if (!uid || (stats.awemeCount <= 0 && stats.lastUpdateAt <= 0)) {
          return r({ error: "BAD_PARAMS" });
        }
        const [followings, candidates] = await Promise.all([
          followingsHandlers.patchAuthorStats(uid, stats),
          candidatesHandlers.patchAuthorStats(uid, stats),
        ]);
        await Promise.all([
          followingsHandlers.broadcastAuthorPatch(followings),
          candidatesHandlers.broadcastAuthorPatch(candidates),
        ]);
        r({ ok: true, patched: followings.patched + candidates.patched });
      },
      // 单条记录状态（抖音标签页保存按钮角标）：只查主键，不反序列化整条 Work/作者档案
      GET_RECORD_STATUS: async (m, r) => {
        const awemeId = String(m.awemeId || "");
        const uid = String(m.uid || "");
        if (!awemeId && !uid) return r({ ok: false, error: "BAD_PARAMS" });
        const [workKey, candidateKey] = await Promise.all([
          awemeId ? storage.getKey(CONFIG.STORAGE_KEYS.WORKS, awemeId) : null,
          uid ? storage.getKey(CONFIG.STORAGE_KEYS.CANDIDATES, uid) : null,
        ]);
        r({
          ok: true,
          work: { exists: workKey != null },
          author: { uid, candidate: candidateKey != null },
        });
      },

      // —— 分组管理（域感知）——
      GET_GROUPS: (m, r) => groups.get(m.domain, r),
      GET_DOMAIN_GROUPS: (m, r) => groups.getWithStats(m.domain, r),
      ADD_GROUP: (m, r) => groups.add(m.domain, m.name, r),
      RENAME_GROUP: (m, r) => groups.rename(m.domain, m.groupId, m.newName, r),
      DELETE_GROUP: (m, r) => groups.delete(m.domain, m.groupId, r),
      REORDER_GROUPS: (m, r) => groups.reorder(m.domain, m.groupIds, r),

      // —— 数据工具（域感知）——
      // 整域导入/重置与同域同步任务互斥：两者都是整批读改写，并发会让导入的旧快照
      // 覆盖刚刷新的直链、或让重置后的域被 checkpoint 半复活
      IMPORT_DATA: (m, r) => {
        const domain = m.domain || CONFIG.STORAGE_KEYS.WORKS;
        if (taskRegistry.isBusy(domain)) return r({ ok: false, error: "BUSY" });
        if (m.transfer) return dataTools.importChunk(m, r); // 大文件分块上行，末块拼回走 import()
        return dataTools.import(m.text, domain, r, m.taskId); // taskId 透传：options 预建坞行
      },
      // 导出会话式分块拉取：EXPORT_DATA 建会话（键快照 + header/footer），EXPORT_CHUNK
      // 逐块拉文本。导出纯只读，不参与 BUSY 互斥（与导入/重置的整批读改写不同）
      EXPORT_DATA: (m, r) => dataTools.exportStart(m.domain, r),
      EXPORT_CHUNK: (m, r) => dataTools.exportChunk(m, r),
      RESET_DOMAIN: (m, r) => {
        if (taskRegistry.isBusy(m.domain)) return r({ ok: false, error: "BUSY" });
        return dataTools.reset(m.domain, r);
      },

      // —— 自动备份（docs/08 §9）：只读库，不登记任务、不参与 BUSY ——
      // BACKUP_RUN 同步等到本轮结束才应答（管理页据此提示结果）；进行中再点返回同一轮
      BACKUP_RUN: (m, r) => {
        const domains = m.domain ? [String(m.domain)] : null;
        if (domains && !SOURCE_DOMAINS.includes(domains[0])) return r({ error: "BAD_DOMAIN" });
        if (!CONFIG.BACKUP.ENABLED) return r({ ok: false, error: "BACKUP_DISABLED" });
        return backupManager.run({ force: true, domains }).then((result) => r({ ok: true, ...result }));
      },
      BACKUP_GET_STATE: async (m, r) => r({ ok: true, ...(await backupManager.getState()) }),
      // 解除某域的丢库暂停（「已处理」）；条数自行恢复时 background 也会自动解除
      BACKUP_ACK_LOST: async (m, r) => {
        await backupManager.ackLost(String(m.domain || ""));
        r({ ok: true });
      },
      // 输出目录变更（设置页选择 / 恢复默认 / 重新授权）：清退避并把各域标脏备一轮
      BACKUP_OUTPUT_CHANGED: async (m, r) => {
        await backupManager.onOutputDirChanged();
        r({ ok: true, ...(await backupManager.getState()) });
      },

      // —— 扫描 / 校准 / 双模长任务 ——
      FETCH_FOLLOWING: (m, r) =>
        this.#byMode(() => independentTasks.fetchFollowing(m.secUid, r, m.taskId), () => scanTasks.fetchFollowing(m.secUid, r, m.taskId)),
      CALIBRATE_FOLLOWING: (m, r) => scanTasks.calibrateOne(m.uid, m.secUid, CONFIG.STORAGE_KEYS.FOLLOWINGS, r, m.latestCreateTime),
      CALIBRATE_FOLLOWINGS: (m, r) => scanTasks.calibrateAll(CONFIG.STORAGE_KEYS.FOLLOWINGS, r, m.taskId, m.groupId),
      CALIBRATE_CANDIDATE: (m, r) => scanTasks.calibrateOne(m.uid, m.secUid, CONFIG.STORAGE_KEYS.CANDIDATES, r, m.latestCreateTime),
      CALIBRATE_CANDIDATES: (m, r) => scanTasks.calibrateAll(CONFIG.STORAGE_KEYS.CANDIDATES, r, m.taskId, m.groupId),
      // 点赞列表双模：独立模式 sec_user_id + max_cursor 直连分页（预热学 webid），
      // Tab 模式经页面请求；2026-12-09 实测独立扫描无 Turing（见 tests/like_test）
      FETCH_FAVORITES: (m, r) =>
        this.#byMode(
          () => independentTasks.fetchFavorites(m.secUid, m.persist, r, m.taskId),
          () => scanTasks.fetchFavorites(m.secUid, m.persist, r, m.taskId),
        ),
      FETCH_COLLECTION: (m, r) =>
        this.#byMode(() => independentTasks.fetchCollection(m.persist, r, m.taskId), () => scanTasks.fetchCollection(m.persist, r, m.taskId)),
      // 作品详情校准：domain 缺省 works（点赞/收藏域只换落库表与任务 kind）
      SYNC_WORKS: (m, r) =>
        this.#byMode(
          () => independentTasks.syncWorks(m.domain, m.awemeIds, r, m.taskId),
          () => scanTasks.syncWorks(m.domain, m.awemeIds, r, m.taskId),
        ),
      FETCH_WORKS_PAGE: (m, r) =>
        this.#byMode(
          () => independentTasks.fetchWorksPage(m.secUid, m.cursor || "", r),
          () => tabBridge.fetchWorksPage(m, r),
        ),
      IMPORT_USER_WORKS: (m, r) =>
        this.#byMode(() => independentTasks.importUserWorks(m.secUid, r, m.taskId), () => scanTasks.importUserWorks(m.secUid, r, m.taskId)),
      IMPORT_CANDIDATE: (m, r) => scanTasks.importCandidate(m.secUid, r),
      RESOLVE_USER_PROFILE: (m, r) => scanTasks.resolveUserProfile(m.uid, r),
      RESOLVE_PROFILE_BY_UNIQUE_ID: (m, r) => scanTasks.resolveProfileByUniqueId(m.uniqueId, r),
      RESOLVE_AUTHOR_STATS: (m, r) => scanTasks.resolveAuthorStats(m.secUid, r),
      // 点赞取消：独立模式走 tg 签名材料（favorite-guard）+ dtrait 直连 digg；
      // Tab 模式仍走页面 XHR（a_bogus 与 XHR 原型链深度绑定，见 docs/06-tab-mode.md）
      CANCEL_FAVORITES: (m, r) =>
        this.#byMode(
          () => independentTasks.cancelFavorites(m.awemeIds, m.domain, r, m.taskId),
          () => scanTasks.runCancelBatch(m.awemeIds, "CANCEL_ONE_FAVORITES", m.domain, r, m.taskId),
        ),
      CANCEL_COLLECTION: (m, r) =>
        this.#byMode(
          () => independentTasks.cancel(m.awemeIds, m.domain, r, m.taskId),
          () => scanTasks.runCancelBatch(m.awemeIds, "CANCEL_ONE_COLLECTION", m.domain, r, m.taskId),
        ),

      // —— 侧栏单条反应：远端成功后落库/删本地，失败保持原状 ——
      SET_FAVORITES: async (m, r) => {
        if (!m.awemeId) return r({ ok: false, error: "EMPTY" });
        const im = await independentClient.loadMode();
        const remote = im
          ? await independentTasks.setFavorite(m.awemeId, m.active === true)
          : await tabBridge.sendAsync("SET_ONE_FAVORITES", this.#reactionMessage(m));
        await this.#applyReaction(favoritesHandlers, remote, m, r);
      },
      SET_COLLECTION: async (m, r) => {
        if (!m.awemeId) return r({ ok: false, error: "EMPTY" });
        const im = await independentClient.loadMode();
        const remote = im
          ? await independentTasks.setReaction(m.awemeId, m.active === true)
          : await tabBridge.sendAsync("SET_ONE_COLLECTION", this.#reactionMessage(m));
        await this.#applyReaction(collectionsHandlers, remote, m, r);
      },

      // —— 凭据 / 配置 / 同步应答 ——
      GET_SECURITY_STATUS: (m, r) => {
        tabBridge.getSecurityStatus(r);
      },
      // 模式开关是全局行为：队列（含 queued/paused）里的任务启动时按当前模式分流，
      // 切换会让队列语义失真；只要有未终态任务就拒绝，等队列清空再切
      SET_MODE: (m, r) => {
        if (taskRegistry.hasPending()) return r({ ok: false, error: "BUSY" });
        return independentClient.setMode(m, r);
      },
      CAPTURE_BROWSER_FEATURES: (m, r) => credentials.captureBrowserFeatures(m, r),
      GET_COOKIE_INFO: (m, r) => credentials.getCookieInfo(r),
      GET_BROWSER_FEATURES: (m, r) => credentials.getBrowserFeatures(r),
      GET_CACHE_TIMES: (m, r) => credentials.getCacheTimes(r),
      GET_FAVORITE_GUARD: (m, r) => favoriteGuard.getInfo(r),
      REFRESH_FAVORITE_GUARD: (m, r) => favoriteGuard.refresh(r),
      // 页面材料就绪主动推送（打开抖音标签页自动刷新四项签名材料）：与手动刷新共用
      // favorite-guard 的归一化/派生/落库；缺料/过期推送静默忽略，仍可手动刷新兜底
      PUSH_FAVORITE_GUARD: async (m, r) => {
        const info = await favoriteGuard.push(m.payload);
        r({ ok: true, captured: !!info });
      },
      // 页面请求 query 里的 msToken 主动推送：不依赖 bytedance.com Cookie 读取权限，
      // 打开抖音页即可把当前会话的真 token 落库（source=page）。
      PUSH_MSTOKEN: async (m, r) => {
        const captured = await credentials.pushMsToken(m.token);
        r({ ok: true, captured });
      },
      RESOLVE_SEC_UID: async (m, r) => {
        const secUid = await independentClient.resolveSelfSecUid();
        r({ ok: !!secUid, secUid });
      },
      REFRESH_MSTOKEN: (m, r) => credentials.refreshMsToken(r),
      REFRESH_WEBID: (m, r) => credentials.refreshWebId(r),
      REFRESH_BROWSER_FEATURES: (m, r) => credentials.refreshBrowserFeatures(r),
      REFRESH_COOKIE: (m, r) => credentials.refreshCookie(r),
      // 长任务唯一取消入口；在途请求由 TaskRegistry 的请求令牌直接 abort：
      // Tab 侧经 tabBridge 按 requestId 精确中断对应标签页，排队票据由 signal 从 RequestGate 摘除
      CANCEL_TASK: (m, r) => r({ ok: taskRegistry.cancel(m.taskId) }),
      PAUSE_TASK: (m, r) => r({ ok: taskRegistry.pause(m.taskId) }),
      RESUME_TASK: (m, r) => r({ ok: taskRegistry.resume(m.taskId) }),
      GET_TASK_STATE: (m, r) => {
        // 只读观察页接管进度展示：只消费非终态快照（busy/activeId 无消费方，
        // 域级闸门走 taskRegistry.isBusy 直查）
        r({ tasks: taskRegistry.snapshot() });
      },
      RELOAD_CONFIG: async (m, r) => {
        await runtimeConfig.reload();
        backupManager.onConfigChanged();
        r({ ok: true });
      },
    };
  }

  route(message, sendResponse) {
    // B6 任务队列：启动类消息不再 BUSY 拒绝，一律入队排队（全局单任务由
    // TaskRegistry 的单一 active 保证；队满由 start 返回 null 回 QUEUE_FULL，
    // 域互斥闸门——导入/重置/模式切换——仍回 BUSY）
    const handler = this.#routes[message.type];
    if (!handler) {
      sendResponse({ error: "Unknown message type: " + message.type });
      return;
    }
    // async 包裹保证处理器无论同步/异步都返回 Promise（asyncHandler 依赖 .catch）
    return utils.asyncHandler(async () => handler(message, sendResponse), sendResponse);
  }
}

const app = new App();

// ---------- 启动 ----------
app.init();
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => app.route(message, sendResponse));
