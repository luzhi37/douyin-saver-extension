// ---------- Sync ----------
import { config, state, services, store, runtimeConfig } from '../core.js';
import { workCalibrateKind } from '../../shared/domains.js';
import { dialog } from '../components/dialog.js';
import { taskDock } from '../components/task-dock.js';
import { batch } from '../data/batch.js';

// ---------- Sync ----------
class Sync {
  // 从点击到登记期间的防重入（findSecUid / GET_WORK_IDS 为异步，双击窗口内不重复排队）
  #followingsStarting = false;
  // 作品型三域各自独立：点赞校准的启动窗口不误挡收藏校准
  #workStartingDomains = new Set();
  #calibratingDomains = new Set();

  // 作品型三域分组校准（顶栏「校准」入口）：主键集经 GET_WORK_IDS（带 domain + groupId +
  // 当前排序）从 background 直取（group 索引 / savedAt 索引 / 作者视图三选一，不物化记录），
  // 按当前网格排序只取前 <域>RunLimit 条交给 SYNC_WORKS——「保存时间升/降」「作品数升/降」
  // 都按可见序先校准。
  // works 沿用 kind syncWorks；点赞/收藏各走 calibrateFavorites/calibrateCollections，
  // 落库表、任务坞行与设置项都按域区分。
  // 校准分流：通过 →「校准通过」、失效 →「稍后删除」、未完成留在源组；三桶只在任务终态
  // 由任务坞「确认移入」一次移动。下一批一律由本入口重新点一次（任务坞不再提供「继续校准」），
  // 未确认前再点会被 hasUnconfirmedCalibrate 拦住，避免重复请求已完成的条目。
  // B6 队列：同 kind 去重（已有同域校准排队/运行时不重复排队，只展开任务坞）；
  // 跨域任务可正常入队（仅队满回 QUEUE_FULL）
  async calibrateWorkDomain(domain, groupId = "") {
    const meta = config.DOMAINS_META[domain] || {};
    if (!meta.canCalibrate) return false;
    const kind = workCalibrateKind(domain);
    if (!kind) return false;
    const label = meta.label;
    if (this.#workStartingDomains.has(domain) || taskDock.isKindBusy(kind)) {
      taskDock.expand();
      dialog.showToast(`${label}域校准任务正在运行`, "info");
      return false;
    }
    // 外部入口补闸：任务坞已无「继续校准」，本入口是唯一续跑通道——同域同源组还有未确认
    // 移入的终态结果时必须先确认，否则新一批会重复请求已完成的条目。
    this.#workStartingDomains.add(domain);
    try {
      const sourceGroupId = String(groupId || "");
      // 「全部」无法确定源组，分流后无法继续下一批；具体分组才走本流程
      if (!sourceGroupId || sourceGroupId === "all") {
        dialog.showToast("请先选择具体分组再校准；「全部」不支持校准分流", "info");
        return false;
      }
      if (taskDock.hasUnconfirmedCalibrate(domain, sourceGroupId)) {
        taskDock.expand();
        dialog.showToast(`上一批还有未确认移入的${label}，请先在任务坞确认`, "info");
        return false;
      }
      const order = this.#calibrateOrder(domain);
      const loaded = await services.loadWorkIds(domain, sourceGroupId, {
        sort: order.sort,
        direction: order.direction,
        limit: order.limit,
      });
      if (loaded.error) {
        dialog.showToast(
          loaded.error === "AUTHOR_VIEW_INCOMPLETE"
            ? "「作品数」排序视图不完整（部分作品缺作者信息），请切回「保存时间」排序后重试"
            : `读取${label}域失败，请稍后重试`,
          "error",
        );
        return false;
      }
      const ids = loaded.ids;
      if (ids.length === 0) {
        dialog.showToast(`当前分组暂无${label}`, "info");
        return false;
      }
      const groups = await services.loadGroups(domain).catch(() => []);
      const sourceGroupName = groups.find((g) => g.id === sourceGroupId)?.name || "当前分组";
      // 两个目标组：校准通过自动建；稍后删除复用现有回收站。源组 = 目标组直接拦截，
      // 否则一次确认会把整组移到自身，计数与网格都会错乱。
      const passGroup = await this.#ensureGroup(domain, config.CALIBRATE_PASS_GROUP_NAME);
      const trashGroup = await this.#ensureGroup(domain, config.TRASH_GROUP_NAME);
      if (!passGroup || !trashGroup) {
        dialog.showToast("无法创建校准目标分组，请稍后重试", "error");
        return false;
      }
      if (sourceGroupId === passGroup.id || sourceGroupId === trashGroup.id) {
        dialog.showToast("源分组不能是「校准通过」或「稍后删除」", "info");
        return false;
      }
      const batchIds = ids.slice(0, this.#calibrateRunLimit(domain));
      const calibrate = {
        domain,
        sourceGroupId,
        sourceGroupName,
        passGroupId: passGroup.id,
        passGroupName: passGroup.name,
        trashGroupId: trashGroup.id,
        trashGroupName: trashGroup.name,
        batch: batchIds,
        onConfirmSplit: (successIds, invalidIds) =>
          this.#confirmCalibrate(
            { domain, sourceGroupId, passGroupId: passGroup.id, trashGroupId: trashGroup.id },
            successIds,
            invalidIds,
          ),
        // 批次续跑不挂任务坞按钮：确认移入后由顶栏「校准」重新取下一批（分组 + 当前排序），
        // 与用户直接点按钮的路径完全一致
      };
      const result = await taskDock.launchRemote({
        begin: {
          kind,
          domain,
          total: batchIds.length,
          hint: `源组「${sourceGroupName}」· 本批 ${batchIds.length} 条 · 按${order.label}`,
          calibrate,
          // 数据/分组收口由校准任务终态的 STORE_CHANGED 管线统一承担（refreshGroups +
          // renderGroupTabs + 无载荷整域重载兜底）；分流移动由确认按钮另行本地收口
        },
        queueFullText: "任务队列已满，请稍后重试",
        payload: { type: "SYNC_WORKS", domain, awemeIds: batchIds },
      });
      if (result.bindFailed) return false;
      if (result.error) {
        dialog.showToast(`校准${label}失败：` + result.error, "error");
        return false;
      }
      return true;
    } finally {
      this.#workStartingDomains.delete(domain);
    }
  }

  // 校准每批处理量：与 <kind>BatchSize（批间休息的请求数）无关，只决定一次 SYNC_WORKS 的条目数。
  // 作品型三域各用独立设置键（works 沿用 calibrateRunLimit）
  #calibrateRunLimit(domain) {
    const key =
      domain === "favorites"
        ? "calibrateFavoritesRunLimit"
        : domain === "collections"
          ? "calibrateCollectionsRunLimit"
          : "calibrateRunLimit";
    const fallback = Math.max(1, Math.floor(Number(runtimeConfig.DEFAULTS[key])));
    const raw = Number(runtimeConfig._cache?.[key]);
    return Number.isFinite(raw) && raw > 0 ? Math.max(1, Math.floor(raw)) : fallback;
  }

  // 批次选择顺序 = 当前网格排序（state.pagingMode 由 SearchBar 按搜索态同步，域切换时已重置）：
  // - saved：ascending 决定方向（true = 「保存时间(升)」从最旧开始，false = 降序从最新开始）
  // - authorCount：direction 决定「作品数(升)/(降)」，簇序翻转、簇内序固定，与网格严格同序
  // 关键词/类型筛选不参与：批次仍覆盖整组，只改变「先校准哪些」
  #calibrateOrder(domain) {
    const limit = this.#calibrateRunLimit(domain);
    const mode = state.pagingMode || {};
    if (mode.sort === "authorCount") {
      const direction = mode.direction === "asc" ? "asc" : "desc";
      return { sort: "authorCount", direction, limit, label: `作品数(${direction === "asc" ? "升" : "降"})` };
    }
    const direction = mode.ascending === true ? "asc" : "desc";
    return { sort: "saved", direction, limit, label: `保存时间(${direction === "asc" ? "升" : "降"})` };
  }

  // 找/建目标分组（ADD_GROUP 与 GET_GROUPS 都走 background 分组表，按域隔离）。
  // GET_GROUPS 失败直接返回 null，不能在读表失败时贸然 ADD_GROUP 造成同名重复组。
  // 新建成功后立即刷新组别条：两个目标组是在任务启动前建好的，组别 tab 只在
  // store.refreshGroups → renderGroupTabs 时重建，不刷就只剩分组弹窗（每次打开实时读表）
  // 能看到它们；终态 STORE_CHANGED 仅在 changed>0 时广播，changed=0（全失败/取消/全失效）
  // 根本不会收口，顶栏会一直缺这两个按钮
  async #ensureGroup(domain, name) {
    const load = async () => {
      const res = await services.bgMsg({ type: "GET_GROUPS", domain }).catch(() => null);
      if (!res || res.error || !Array.isArray(res.groups)) return { ok: false, groups: [] };
      return { ok: true, groups: res.groups };
    };
    const first = await load();
    if (!first.ok) return null;
    const existing = first.groups.find((g) => g.name === name);
    if (existing) return existing;
    const res = await services.bgMsg({ type: "ADD_GROUP", domain, name }).catch(() => null);
    if (res?.ok && res.group) {
      store.refreshGroups();
      return res.group;
    }
    // 并发建组时 ADD_GROUP 可能已成功但响应丢失，重读一次兜底
    const again = await load();
    const found = again.ok ? again.groups.find((g) => g.name === name) || null : null;
    if (found) store.refreshGroups(); // 兜底命中：同样是新建，顶栏需要补一次重建
    return found;
  }

  // 「确认移入」：一次 split 消息单事务移动两桶（作品型三域走 MOVE_WORKS_SPLIT，关注域走
  // MOVE_FOLLOWINGS_SPLIT，候选域走 MOVE_CANDIDATES_SPLIT）；随后按目标组做本地增量收口。
  // 不回读源组剩余——坞行不再显示「源组剩余」（续跑数量看顶栏分组计数）。
  // 任一步失败返回 ok:false，任务坞保留按钮可重试。
  async #confirmCalibrate(calibrate, successIds, invalidIds) {
    const type =
      calibrate.domain === "candidates"
        ? "MOVE_CANDIDATES_SPLIT"
        : calibrate.domain === "followings"
          ? "MOVE_FOLLOWINGS_SPLIT"
          : "MOVE_WORKS_SPLIT";
    const res = await services
      .bgMsg({
        type,
        domain: calibrate.domain,
        successIds,
        successGroupId: calibrate.passGroupId,
        invalidIds,
        invalidGroupId: calibrate.trashGroupId,
        sourceGroupId: calibrate.sourceGroupId,
      })
      .catch((err) => ({ ok: false, error: err?.message || "MOVE_FAILED" }));
    if (!res || res.ok !== true) return { ok: false, error: res?.error || "MOVE_FAILED" };
    // 本地增量：两个目标组分别收口；域不符/正在看目标组时内部退化为整域重载
    if (successIds.length) batch.applyTrashMoveLocal(calibrate.domain, successIds, calibrate.passGroupId);
    if (invalidIds.length) batch.applyTrashMoveLocal(calibrate.domain, invalidIds, calibrate.trashGroupId);
    return {
      ok: true,
      successMoved: Number(res.successMoved) || 0,
      invalidMoved: Number(res.invalidMoved) || 0,
      skipped: Number(res.skipped) || 0,
    };
  }

  // 作者域分组校准（工具菜单「校准」入口）：按当前分组重取作者主页权威作品数/昵称/头像。
  // 关注/候选两域同款分流状态机（与 calibrateWorkDomain 同构）——必须选具体源分组；批次由
  // background 按 calibratedAt 升序轮转选定（终态 TASK_DONE 带 batch uid 序列）；终态任务坞
  // 「确认移入」：通过（calibrateStatus=ok）→「校准通过」、账号级不可见
  // （private/not_found/invisible）→「稍后删除」，error/未完成留在源组等下一批。
  // 「全部」无法确定源组，直接拦截；同域同源组未确认前不可再起一批；源组不能是目标组。
  async calibrateAuthors(domain, groupId = "all") {
    if (domain !== "followings" && domain !== "candidates") return false;
    const label = config.DOMAINS_META[domain].label;
    if (
      this.#calibratingDomains.has(domain) ||
      (domain === "followings" && this.#followingsStarting) ||
      taskDock.isDomainBusy(domain)
    ) {
      taskDock.expand();
      dialog.showToast(`${label}域任务正在运行`, "info");
      return false;
    }
    this.#calibratingDomains.add(domain);
    try {
      const sourceGroupId = String(groupId || "");
      if (!sourceGroupId || sourceGroupId === "all") {
        dialog.showToast("请先选择具体分组再校准；「全部」不支持校准分流", "info");
        return false;
      }
      if (taskDock.hasUnconfirmedCalibrate(domain, sourceGroupId)) {
        taskDock.expand();
        dialog.showToast(`上一批还有未确认移入的${label}，请先在任务坞确认`, "info");
        return false;
      }
      const groups = await services.loadGroups(domain).catch(() => []);
      const sourceGroupName = groups.find((g) => g.id === sourceGroupId)?.name || "当前分组";
      const passGroup = await this.#ensureGroup(domain, config.CALIBRATE_PASS_GROUP_NAME);
      const trashGroup = await this.#ensureGroup(domain, config.TRASH_GROUP_NAME);
      if (!passGroup || !trashGroup) {
        dialog.showToast("无法创建校准目标分组，请稍后重试", "error");
        return false;
      }
      if (sourceGroupId === passGroup.id || sourceGroupId === trashGroup.id) {
        dialog.showToast("源分组不能是「校准通过」或「稍后删除」", "info");
        return false;
      }
      // batch 先置空：作者域批次由 background 从源组按轮转口径选定，终态 TASK_DONE 回传
      // batch（按处理序的 uid 数组）后由任务坞据此切分三桶（见 task-dock onDone）
      const calibrate = {
        domain,
        sourceGroupId,
        sourceGroupName,
        passGroupId: passGroup.id,
        passGroupName: passGroup.name,
        trashGroupId: trashGroup.id,
        trashGroupName: trashGroup.name,
        batch: [],
        onConfirmSplit: (successIds, invalidIds) =>
          this.#confirmCalibrate(
            { domain, sourceGroupId, passGroupId: passGroup.id, trashGroupId: trashGroup.id },
            successIds,
            invalidIds,
          ),
      };
      const result = await taskDock.launchRemote({
        begin: {
          kind: domain === "candidates" ? "calibrateCandidates" : "calibrateFollowings",
          domain,
          total: 0,
          hint: `源组「${sourceGroupName}」· 按最近校准时间轮转`,
          calibrate,
        },
        queueFullText: "任务队列已满，请稍后重试",
        payload: {
          type: domain === "candidates" ? "CALIBRATE_CANDIDATES" : "CALIBRATE_FOLLOWINGS",
          groupId: sourceGroupId,
        },
      });
      if (result.bindFailed) return false;
      if (result.error) {
        if (result.error === "EMPTY") dialog.showToast("当前分组暂无作者", "info");
        else dialog.showToast("校准失败：" + result.error, "error");
        return false;
      }
      return true;
    } finally {
      this.#calibratingDomains.delete(domain);
    }
  }

  // 关注扫描：taskId 前置生成并透传，取消走 CANCEL_TASK + 控制端口；
  // 落库由 background createScanWriter 分块确认写承接（关注域无 SAVE_* 消息）。
  // B6 队列：跨域任务不互斥——校准任务暂停期间仍可入队关注扫描（队首插队）；
  // 仅同域去重（关注扫描/批量校准同属 followings，避免重复排队）。
  async syncFollowings() {
    if (
      this.#followingsStarting ||
      this.#calibratingDomains.has("followings") ||
      taskDock.isDomainBusy("followings")
    ) {
      taskDock.expand();
      dialog.showToast("关注域任务正在运行", "info");
      return false;
    }
    this.#followingsStarting = true;
    try {
      const secUid = await services.findSecUid();
      if (!secUid) {
        dialog.showToast("无法解析本人 sec_uid", "error");
        return false;
      }
      // 登记/发送/失败收口由 launchRemote 托管（bindPort 失败已在坞行 fail 呈现）
      const result = await taskDock.launchRemote({
        begin: {
          kind: "syncFollowings",
          domain: "followings",
          total: 0,
          hint: "关注域",
          onTrash: (ids) => this.moveLostFollowings(ids),
          onDone: (msg) => this.#onFollowingsDone(msg),
        },
        queueFullText: "任务队列已满，请稍后重试",
        payload: { type: "FETCH_FOLLOWING", secUid },
      });
      if (result.bindFailed) return false;
      if (result.error) {
        dialog.showToast("扫描关注失败：" + result.error, "error");
        return false;
      }
      return true;
    } catch (err) {
      dialog.showToast("扫描关注失败：" + (err.message || String(err)), "error");
      return false;
    } finally {
      this.#followingsStarting = false;
    }
  }

  // 终态错误码：NO_SIGNATURE 需弹签名引导层，其余由坞内状态/toast 承载。
  #onFollowingsDone(msg) {
    if (msg.error === "NO_SIGNATURE") {
      dialog.showNoSignatureDialog(
        config.URL_USER_SELF + config.URL_FOLLOWING_TAB,
        "关注",
        "扫描关注列表",
      );
    }
  }

  async moveLostFollowings(lostUids) {
    const group = await services.moveToTrashGroup("followings", (gid) =>
      services.moveAuthorRecords("followings", lostUids, gid),
    );
    if (group) batch.applyTrashMoveLocal("followings", lostUids, group.id);
    return group;
  }
}

export const sync = new Sync();
