// background/data/domain-store.js — 域存储封装（mergeWork / mergeAndSave / mergeAndSaveAuthors / facade）

import { CONFIG, DOMAIN_CONFIG, utils } from "../core.js";
import { storage } from "./storage.js";
import {
  isInaccessibleAuthorCalibrateStatus,
  normalizeAuthorCalibrateStatus,
} from "../../shared/author-status.js";

// ---------- DomainStore ----------
// 域存储的封装：store/group 名解析、合并落库（三作品型域通用 + 作者域专用计数保护）。

// 记录级时间戳（毫秒）：
// - updatedAt     内容字段最后一次「真实变化」时间；导入合并按它取较新一侧
// - groupUpdatedAt 分组归属最后一次「用户整理」时间；与内容戳分开，扫描刷新正文不该
//                 让旧分组压过另一台设备上更晚的移动
// 两者都只在真正发生变化时推进；无变化的重复采集/重复入库不得把记录伪装成「刚更新」
//（否则一次扫描就会把整库刷成最新，跨设备合并永远本机赢）。
const UPDATED_AT = "updatedAt";
const GROUP_UPDATED_AT = "groupUpdatedAt";
// 内容比对排除的存储元字段：分组/顺序/两个戳各有独立合并语义，不参与内容判定
const NON_CONTENT_KEYS = new Set([UPDATED_AT, GROUP_UPDATED_AT, "groupId", "savedAt"]);

// 单值比较：记录字段只有原始值与字符串数组两种形态。数组必须逐项比较——
// formatWork 每次采集都会新建 images/imageVideos 数组，引用比较会让所有记录误判为
// 「有变化」（既造成无谓写库，也会把 updatedAt 每次刷成当前时间）
function isSameValue(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

// 逐键浅比较（键取并集）：undefined 与缺失视为不同——旧格式记录缺新字段时判为有变化，
// 借下一次合并一次性补写自愈。用于跳过「内容无变化的重复落库」。
// 四个调用点（mergeAndSave / patchWorks / patchAuthors / mergeAndSaveAuthors）均已保证
// old 非空后才调用。
// 两段 Object.keys 循环直接查值（不再为每条记录建 Set + 展开两份键数组：万级导入合并时
// 每条记录 2 次 Set + 4 个临时数组分配，是落库路径的主要 GC 噪声）
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isSameRecord(a, b) {
  const aKeys = Object.keys(a);
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (!isSameValue(a[k], b[k])) return false;
  }
  const bKeys = Object.keys(b);
  for (let i = 0; i < bKeys.length; i++) {
    const k = bKeys[i];
    if (hasOwn(a, k)) continue;
    if (!isSameValue(undefined, b[k])) return false;
  }
  return true;
}

// 内容是否等价：只比内容字段（排除分组/顺序/两个戳），用于判定 updatedAt 是否推进
function isContentSame(a, b) {
  const aKeys = Object.keys(a);
  for (let i = 0; i < aKeys.length; i++) {
    const k = aKeys[i];
    if (NON_CONTENT_KEYS.has(k)) continue;
    if (!isSameValue(a[k], b[k])) return false;
  }
  const bKeys = Object.keys(b);
  for (let i = 0; i < bKeys.length; i++) {
    const k = bKeys[i];
    if (NON_CONTENT_KEYS.has(k) || hasOwn(a, k)) continue;
    if (!isSameValue(undefined, b[k])) return false;
  }
  return true;
}

// 时间戳归一：非法/缺失 → 0（未知）；未来时间钳到 now——别处时钟超前不得让本机永久判旧
function toStamp(v, now) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.min(n, now) : 0;
}

// 写入戳：>0 写新值；否则保留旧记录原值（含 0）；旧记录也没有就不落该键。
// 不给全量旧记录补写 0——那会让升级后的首次合并把整域误判为 changed 并全量重写
function applyStamp(rec, key, value, old) {
  if (value > 0) rec[key] = value;
  else if (old && key in old) rec[key] = old[key];
  else delete rec[key];
}

class DomainStore {
  storeName(domain) {
    return DOMAIN_CONFIG[domain].storeName;
  }

  groupsName(domain) {
    return DOMAIN_CONFIG[domain].groupsName;
  }

  defaultGroups(domain) {
    return DOMAIN_CONFIG[domain].defaultGroups;
  }

  toStorageId(domain, id) {
    const cfg = DOMAIN_CONFIG[domain];
    return cfg.idToString ? String(id) : id;
  }

  // facade: 把 domain 名称解析成该域的 store 绑定，调用方不硬编码 store 名。
  // 只暴露实际消费的读/写/分组方法；分组默认集走 domainStore.defaultGroups()，
  // 条目键名走 DOMAIN_CONFIG.itemKey，避免在 facade 上复制同源信息
  facade(domain) {
    const cfg = DOMAIN_CONFIG[domain];
    if (!cfg) throw new Error("Unknown domain: " + domain);
    return {
      get: (key) => storage.get(cfg.storeName, key),
      getBatch: (keys) => storage.getBatch(cfg.storeName, keys),
      getAllKeys: () => storage.getAllKeys(cfg.storeName),
      putBatch: (items) => storage.putBatch(cfg.storeName, items),
      deleteBatch: (keys) => storage.deleteBatch(cfg.storeName, keys),
      count: () => storage.count(cfg.storeName),
      getGroups: () => storage.getGroups(cfg.groupsName),
      idField: cfg.idField,
    };
  }

  extractImportItems(data, domain) {
    const cfg = DOMAIN_CONFIG[domain];
    if (data[cfg.itemKey] && Array.isArray(data[cfg.itemKey])) return data[cfg.itemKey];
    return [];
  }

  // 合并单条作品（纯函数）。collect=true 表示来值是「刚采集的真实数据」（扫描/同步/
  // 手动保存/作者入库），内容恒以新值优先；collect=false 表示导入文件，按 updatedAt
  // 取较新一侧——导入不再无条件覆盖本地：
  // - 双方都有戳且本地更新 → 保留本地内容（旧备份不会把本地降级）
  // - 本地有戳、文件无戳（旧格式/未知）→ 保留本地；文件有戳、本地无戳 → 文件胜
  // - 双方都无戳 → 维持旧的「来值优先」（兼容旧备份）
  // 分组归属只看 groupUpdatedAt：文件的整理时间更新才覆盖本地分组；采集/导入缺戳
  // 一律本地优先（用户手工整理不被冲掉）。savedAt 恒本地优先（库内排序锚点，见 docs/02-storage.md）。
  mergeWork(w, old, { collect = true, at = 0, now = Date.now() } = {}) {
    // 类型归一化是 groupId_uid_sort 索引的硬前提：uid/groupId/awemeId 为字符串、
    // createTime/savedAt 为数字。索引对 undefined 分量不建项，字段类型混杂会让同一
    // 作者被拆成数字/字符串两个簇（历史导入 JSON 可能携带数字 uid）
    const uid = w.uid != null && w.uid !== "" ? String(w.uid) : String(old?.uid || "");
    const createTime = Number(w.createTime) || utils.awemeIdCreateTime(w.awemeId) || 0;
    const localAt = toStamp(old?.[UPDATED_AT], now);
    const incomingAt = collect ? now : toStamp(w[UPDATED_AT] || at, now);
    const keepLocal = Boolean(old) && !collect && localAt > 0 && (incomingAt === 0 || localAt > incomingAt);
    const base = keepLocal ? { ...w, ...old } : { ...w };
    // 长效链优先（双向）：旧记录的长效 v1/play 不被短效 CDN 直链降级；文件的长效链
    // 也不因「本地内容较新」被丢掉——两种链接形态的时效性不可比
    if (old) {
      if (utils.isLongLivedVideoUrl(old.video) && !utils.isLongLivedVideoUrl(w.video)) {
        base.video = old.video;
        base.videoExpireAt = old.videoExpireAt || 0;
      } else if (utils.isLongLivedVideoUrl(w.video) && !utils.isLongLivedVideoUrl(old.video)) {
        base.video = w.video;
        base.videoExpireAt = w.videoExpireAt || 0;
      }
    }
    const incomingGroupId = w.groupId != null ? String(w.groupId) : "";
    const localGroupAt = toStamp(old?.[GROUP_UPDATED_AT], now);
    const incomingGroupAt = collect ? 0 : toStamp(w[GROUP_UPDATED_AT], now);
    const adoptGroup =
      Boolean(old) && Boolean(incomingGroupId) && incomingGroupAt > 0
      && (localGroupAt === 0 || incomingGroupAt > localGroupAt);
    const merged = {
      ...base,
      uid,
      createTime,
      groupId: String(
        old
          ? adoptGroup
            ? incomingGroupId
            : old.groupId || incomingGroupId || CONFIG.GROUPS.DEFAULT_ID
          : incomingGroupId || CONFIG.GROUPS.DEFAULT_ID,
      ),
      savedAt: Number(old?.savedAt || w.savedAt) || now, // 首次保存时间不变
    };
    // 内容戳：新记录取来值；无变化不推进（采集保留旧值，导入时旧记录无戳可采纳文件戳
    // 作首次证据）；真变化——采集=now，导入=较新一侧的戳（钳到 now）
    let nextAt;
    if (!old) nextAt = incomingAt || now;
    else if (isContentSame(merged, old)) nextAt = collect ? localAt : localAt || incomingAt;
    else if (keepLocal) nextAt = localAt; // 本地胜 + 仅补进文件独有字段，不算内容更新
    else nextAt = collect ? now : Math.min(Math.max(incomingAt, localAt) || now, now);
    applyStamp(merged, UPDATED_AT, nextAt, old);
    applyStamp(
      merged,
      GROUP_UPDATED_AT,
      !old ? incomingGroupAt : adoptGroup ? incomingGroupAt : localGroupAt,
      old,
    );
    return merged;
  }

  // 作品型三域（works/favorites/collections）共用的合并落库：mergeWork 字段保护 + 时间戳取新 + 长效链优先。
  // changed = 真实变更计数（新增 + 内容有变化的更新）：内容全等的重复入库（重添已有作品）
  // 不写库、不计入 changed——广播方据它决定是否发 STORE_CHANGED，options 不该为 no-op 重载。
  // written = 本次实际写入的合并后记录（点变化广播的 upserts 载荷），addedIds = 其中属于
  // 新增的记录 id（options 区分「原地更新」与「新增插入」）。
  // stamps（扫描分块确认写专用，createScanWriter 传入）：Map<主键, savedAt> 覆盖戳——主页序
  // savedAt 重排要求全部 valid 记录都写（含内容无变化者），写入集扩为全集；changed 仍按
  // 覆盖前的 isSameRecord 口径（在戳覆盖前判定），updated 则统计命中的存量条数（不做内容
  // 差异过滤）。缺省 null = 常规路径，仅写 changed 集
  // source/fileAt（导入专用）：source:"import" 时 mergeWork 按 updatedAt 取新者胜，
  // fileAt = 文件顶层 exportedAt——记录缺 updatedAt 的旧格式备份以文件导出时刻兜底
  async mergeAndSave(domain, works, { stamps = null, source = "collect", fileAt = 0, needTotal = false } = {}) {
    const ds = this.facade(domain);
    const valid = (works || []).filter((w) => w && w[ds.idField]);
    if (valid.length === 0) {
      return {
        added: 0,
        updated: 0,
        changed: 0,
        total: needTotal ? await ds.count() : 0,
        written: [],
        addedIds: [],
      };
    }

    const now = Date.now();
    const collect = source !== "import";
    let added = 0,
      updated = 0,
      changed = 0;
    const written = [];
    const addedIds = [];

    // 单事务 get→merge→put：与用户的 MOVE/DELETE 在同一 store 上串行，避免
    // 「getBatch 旧快照 → 用户移动分组 → putBatch 用旧 groupId 覆盖」；同时省掉
    // putBatch 内部为维护计数而进行的第二次 get。
    await storage.patchBatch(
      this.storeName(domain),
      valid,
      (old, w) => {
        const merged = this.mergeWork(w, old, { collect, at: fileAt, now });
        // isSameRecord 必须在 stamps 覆盖 savedAt 之前判定：戳重排是每条都写的机械结果，不计入 changed
        const unchanged = Boolean(old) && isSameRecord(merged, old);
        if (stamps) merged.savedAt = stamps.get(w[ds.idField]) ?? merged.savedAt;
        if (old) {
          updated++;
        } else {
          added++;
          addedIds.push(w[ds.idField]);
        }
        // changed 只按 pre-stamp 口径计；stamps 路径内容无变化的记录也要写（savedAt 重排），但不计入 changed
        if (!unchanged) changed++;
        if (!stamps && unchanged) return null;
        written.push(merged);
        return merged;
      },
    );

    return {
      added,
      updated,
      changed,
      total: needTotal ? await ds.count() : 0,
      written,
      addedIds,
    };
  }

  // 字段级补丁落库（同步等 update-only 路径）：old 缺失即跳过（删除永远赢），内容无变化
  // 也跳过（不产生无意义写入与广播）。与 mergeAndSave 的差异只有两点：批量 get 与 put
  // 在同一事务内完成、永不新增记录——因此可与用户的删除/移动并发执行而不互相覆盖。
  // 返回 { patched, skipped, keysChanged, ids }（ids 仅含实际写入的主键）
  async patchWorks(domain, works) {
    const ds = this.facade(domain);
    const valid = (works || []).filter((w) => w && w[ds.idField]);
    if (valid.length === 0) return { patched: 0, skipped: 0, keysChanged: false, ids: [] };
    const now = Date.now();
    return storage.patchBatch(
      this.storeName(domain),
      valid,
      (old, w) => {
        if (!old) return null;
        const merged = this.mergeWork(w, old, { now });
        return isSameRecord(merged, old) ? null : merged;
      },
    );
  }

  // 作者域字段级补丁（校准等 update-only 路径）：单事务 get → 合并白名单字段 → put。
  // old 缺失即跳过（删除永远赢）；groupId/savedAt/uid 不参与合并——网络等待期间用户的
  // 分组移动/删除不会被迟到的校准回包覆盖。字段真有变化才推进 updatedAt（内容时间戳）；
  // 返回与 storage.patchBatch 同构。
  async patchAuthors(domain, items, buildFields) {
    const valid = (items || []).filter((x) => x && x.uid != null && x.uid !== "");
    if (valid.length === 0) return { patched: 0, skipped: 0, keysChanged: false, ids: [] };
    const now = Date.now();
    return storage.patchBatch(
      this.storeName(domain),
      valid,
      (old, item) => {
        if (!old) return null;
        const merged = { ...old, ...(buildFields(item, old) || {}) };
        if (isSameRecord(merged, old)) return null;
        return { ...merged, [UPDATED_AT]: now };
      },
    );
  }

  // 作者域（followings/candidates）专用合并落库：计数仅由校准更新，常规列表同步携带的 0
  // 不覆盖已校准旧值。changed 同 mergeAndSave：内容全等的重复收录不写库、不计入 changed。
  // 分组归属：采集/同步恒本地优先；导入按 groupUpdatedAt 取较新整理（与作品型域同口径），
  // 缺戳时仍本地优先——用户手工整理不被采集或旧备份冲掉。
  // lostUids 仅对原生 followings 有意义（candidates 调用方忽略，不据此自动删除）。
  // 旧记录在写事务内逐条 get→merge→put（单事务字段合并），丢失检测经 getAllKeys 键集差。
  // stamps（扫描分块落库专用）：Map<uid, savedAt> 为新记录提供跨块一致的戳——关注同步
  // 分块落库时每块独立调用本函数，块内 Date.now() 漂移会让后抓的作者排到先抓的之前，
  // 调用方用任务级 baseTime − 全局下标预先分配（savedAt desc = 主页关注序）。
  // lost:false（分块确认写专用）：跳过 getAllKeys 与丢失计算——「确认写」每块 upsert，
  // 丢失检测（结论写）由调用方在任务终态用起始键集快照统一执行，分块路径禁止在块边界
  // 产生任何丢失结论。needTotal 默认跟随 lost（关注域完整合并保留旧 total 语义）；
  // lost:false 的单条/导入路径不再为 total 额外 count。
  // source/fileAt：与 mergeAndSave 同口径——source:"import" 时按 updatedAt 取新者胜
  async mergeAndSaveAuthors(domain, items, {
    lost = true,
    needTotal = lost,
    stamps = null,
    source = "collect",
    fileAt = 0,
  } = {}) {
    const ds = this.facade(domain);
    // 同批重复 uid 取首次出现（列表接口不应产生重复；后写覆盖会改动 savedAt，故先去重）
    const incoming = [];
    const incomingUids = new Set();
    for (const f of items || []) {
      if (!f || !f.uid) continue;
      const uid = String(f.uid);
      if (incomingUids.has(uid)) continue;
      incomingUids.add(uid);
      incoming.push({ f, uid });
    }
    // 丢失检测的键集必须在写事务前取（键集反映写前状态）；lost:false 分块路径跳过
    const oldKeys = lost ? await ds.getAllKeys() : [];
    const indexByUid = new Map(incoming.map((x, i) => [x.uid, i]));

    let added = 0,
      updated = 0,
      changed = 0;
    const written = [];
    const addedIds = [];
    const baseTime = Date.now();
    const collect = source !== "import";
    // 单事务 get→merge→put：与用户的 MOVE/DELETE 在同一 store 上串行。
    // 禁止改回「先 getBatch、后 putBatch」的两次事务读改写——大域 getBatch 期间用户
    // 提交的移动会落在读写窗口中间，被本函数用旧 groupId 快照覆盖（表现为卡片刷新回旧组）
    await storage.patchBatch(
      this.storeName(domain),
      incoming.map(({ f, uid }) => ({ ...f, uid })),
      (old, item) => {
        const uid = String(item.uid);
        const i = indexByUid.get(uid) ?? 0;
        // 内容新鲜度：与作品域同口径——导入按 updatedAt 取新者胜，采集恒新；
        // 本地更新或文件无戳（未知）时保留本地全部内容
        const localAt = toStamp(old?.[UPDATED_AT], baseTime);
        const incomingAt = collect ? baseTime : toStamp(item[UPDATED_AT] || fileAt, baseTime);
        const keepLocal = Boolean(old) && !collect && localAt > 0 && (incomingAt === 0 || localAt > incomingAt);
        const base = keepLocal ? { ...item, ...old } : item;
        // 分组归属按整理戳：文件更晚整理才接管；缺戳一律本地优先
        const incomingGroupId = item.groupId != null ? String(item.groupId) : "";
        const localGroupAt = toStamp(old?.[GROUP_UPDATED_AT], baseTime);
        const incomingGroupAt = collect ? 0 : toStamp(item[GROUP_UPDATED_AT], baseTime);
        const adoptGroup =
          Boolean(old) && Boolean(incomingGroupId) && incomingGroupAt > 0
          && (localGroupAt === 0 || incomingGroupAt > localGroupAt);
        // 校准状态（calibrateStatus/calibrateDetail/calibratedAt）只能在来值自带状态时覆盖，
        // 否则保留旧记录：常规关注同步/旧备份都不携带这些字段，不能把校准结论冲掉；
        // 两侧都没有时不落键（避免升级后首次扫描把整域误判为 changed）
        const baseStatus = normalizeAuthorCalibrateStatus(base.calibrateStatus);
        const calibrateStatus = baseStatus || normalizeAuthorCalibrateStatus(old?.calibrateStatus);
        const calibrateDetail = baseStatus
          ? String(base.calibrateDetail || "")
          : String(old?.calibrateDetail || "");
        const calibratedAt = Number(base.calibratedAt) > 0
          ? Number(base.calibratedAt)
          : Number(old?.calibratedAt) || 0;
        // 来值自带账号级不可见状态时，计数/日期与落库口径一致写 0（不复活旧值）；
        // 常规同步/旧备份不带状态，仍走 >0 保护保留旧计数
        const baseInaccessible = isInaccessibleAuthorCalibrateStatus(baseStatus);
        const merged = {
          ...base,
          // 计数仅由校准更新：常规列表同步携带的 0 不覆盖已校准旧值；校准结果/导入快照 >0 时正常写入
          awemeCount: baseInaccessible ? 0 : base.awemeCount > 0 ? base.awemeCount : old?.awemeCount || 0,
          lastUpdateAt: baseInaccessible ? 0 : base.lastUpdateAt > 0 ? base.lastUpdateAt : old?.lastUpdateAt || 0,
          uid,
          // 分组本地优先（含任务期间的用户移动）；仅新记录或文件整理戳更新时采用来值
          groupId: String(
            old
              ? adoptGroup
                ? incomingGroupId
                : old.groupId || incomingGroupId || CONFIG.GROUPS.DEFAULT_ID
              : incomingGroupId || CONFIG.GROUPS.DEFAULT_ID,
          ),
          // 戳序：既有记录保留旧值；新记录取 stamps（分块路径跨块一致），缺省回落块内序
          savedAt: old?.savedAt ?? stamps?.get(uid) ?? baseTime - i,
        };
        if (calibrateStatus || calibrateDetail || calibratedAt) {
          merged.calibrateStatus = calibrateStatus;
          merged.calibrateDetail = calibrateDetail;
          merged.calibratedAt = calibratedAt;
        }
        let nextAt;
        if (!old) nextAt = incomingAt || baseTime;
        else if (isContentSame(merged, old)) nextAt = collect ? localAt : localAt || incomingAt;
        else if (keepLocal) nextAt = localAt;
        else nextAt = collect ? baseTime : Math.min(Math.max(incomingAt, localAt) || baseTime, baseTime);
        applyStamp(merged, UPDATED_AT, nextAt, old);
        applyStamp(
          merged,
          GROUP_UPDATED_AT,
          !old ? incomingGroupAt : adoptGroup ? incomingGroupAt : localGroupAt,
          old,
        );
        if (old) {
          updated++;
          if (isSameRecord(merged, old)) return null;
          changed++;
          written.push(merged);
          return merged;
        }
        added++;
        changed++;
        addedIds.push(uid);
        written.push(merged);
        return merged;
      },
    );

    // Mark users not in new list as 'lost'（仅整批调用：分块确认写 lost:false 不产生结论）
    const lostUids = lost ? oldKeys.filter((uid) => !incomingUids.has(String(uid))) : [];
    const total = needTotal ? (lost ? oldKeys.length + added : await ds.count()) : 0;
    return {
      added,
      updated,
      changed,
      lost: lostUids.length,
      lostUids,
      total,
      written,
      addedIds,
    };
  }
}
const domainStore = new DomainStore();

export { domainStore };
