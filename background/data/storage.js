// background/data/storage.js — IndexedDB 封装层（class Storage + 单例）

import { CONFIG, DOMAIN_CONFIG } from "../core.js";
import { authorKeyOf } from "../../shared/author-sort.js";

const DB_NAME = "douyin-saver";
// v13 及之前的库还带 review / review_groups 两张表（已移除的回顾域，只存批次引用、无数据
// 价值）。功能下线没有升版本删表：删表要走 versionchange，之后回滚到旧版会因版本更高打不开
// 库。两张表留在旧库里不可见、无代码触碰，与旧 likes 表同一处理
const DB_VERSION = 13;
// 有 groupId 语义的数据 store（作者域同样需要分组计数）
const DATA_STORES = new Set(["works", "favorites", "collections", "followings", "candidates"]);

// 作品型三域同构：同一套索引，新增索引只改这里
const WORK_INDEXES = ["groupId", "savedAt_id", "groupId_savedAt_id", "groupId_uid_sort", "uid_sort"];

// 作者数计数小表：派生数据，与 *_groups.count 同构，只在 background/data/storage 内维护。
// key = [groupId, authorKey]，authorKey 口径与 shared/author-sort.js 的 authorKeyOf 一致。
const AUTHOR_COUNT_STORES = {
  works: "works_author_counts",
  favorites: "favorites_author_counts",
  collections: "collections_author_counts",
};
const AUTHOR_COUNT_META_GROUP = "__meta__";
const AUTHOR_COUNT_META_KEY = "seed";
const AUTHOR_COUNT_META_REF = [AUTHOR_COUNT_META_GROUP, AUTHOR_COUNT_META_KEY];

const STORES = {
  works: {
    keyPath: "awemeId",
    indexes: WORK_INDEXES,
  },
  works_groups: { keyPath: "id" },
  works_author_counts: { keyPath: ["groupId", "key"] },
  followings: { keyPath: "uid", indexes: ["groupId"] },
  followings_groups: { keyPath: "id" },
  favorites: {
    keyPath: "awemeId",
    indexes: WORK_INDEXES,
  },
  favorites_groups: { keyPath: "id" },
  favorites_author_counts: { keyPath: ["groupId", "key"] },
  collections: {
    keyPath: "awemeId",
    indexes: WORK_INDEXES,
  },
  collections_groups: { keyPath: "id" },
  collections_author_counts: { keyPath: ["groupId", "key"] },
  candidates: { keyPath: "uid", indexes: ["groupId"] },
  candidates_groups: { keyPath: "id" },
};

// 复合索引名 → keyPath（其余同名同路径）。尾部拼主键使索引键全序唯一：
// keyset 翻页的开区间上界不会丢掉同 savedAt 的平级记录（同毫秒批量导入是真实场景）。
// groupId_uid_sort 供作者数安全排序视图：只读索引键即可完成“作者分桶 + 簇内排序”，
// 不反序列化作品记录值（字段类型必须稳定：uid/groupId/awemeId 为字符串、时间为数字）。
// uid_sort 供「全部」分组的作者簇区间查询（groupId_uid_sort 第一列是 groupId，
// 同一作者会被拆到多个分组块，无法用单区间覆盖）
const INDEX_KEY_PATHS = {
  savedAt_id: ["savedAt", "awemeId"],
  groupId_savedAt_id: ["groupId", "savedAt", "awemeId"],
  groupId_uid_sort: ["groupId", "uid", "createTime", "savedAt", "awemeId"],
  uid_sort: ["uid", "createTime", "savedAt", "awemeId"],
};

// 事务失败兜底：显式 abort / deleteDatabase / 回调异常中止只触发 abort 而不触发 error。
// resolve/reject 本身幂等，事务已提交后再 reject 是安全的 no-op；只有 oncomplete 才能确认提交。
function onTxAbort(tx, reject, getError = null) {
  tx.onabort = () => {
    reject((getError && getError()) || tx.error || new Error("TX_ABORTED"));
  };
  tx.onerror = () => {
    reject((getError && getError()) || tx.error || new Error("TX_ERROR"));
  };
}

// ---------- Storage ----------
// IndexedDB 封装层；单例连接以 #db 私有字段持有（首次打开后缓存 Promise）。
class Storage {
  #db = null;
  // 作品型三域的写入代际：SW 生命周期内有效（重启后归零，AuthorViews 内存视图同时清空）。
  // 必须在写事务 oncomplete 之后自增——读取方先取 rev 再开 readonly 事务，允许“视图偏旧”，
  // 禁止“旧快照 + 新 rev”的错误标记
  #revisions = new Map();
  // 作者计数 seed 状态：stats 模式持久化在计数表 meta 行；legacy/incomplete 只按 rev 缓存，
  // 数据修复后可在同一 SW 会话内重新判定（不写 meta，避免永久卡死在旧模式）
  #authorCountsSeeded = new Set();
  #authorCountsDirty = new Map(); // storeName -> { mode, rev }
  #authorCountsSeeding = new Map(); // storeName -> Promise
  // 写后通知回调（setWriteListener 注入，main.js 接到 BackupManager）
  #onWrite = null;

  getRevision(storeName) {
    return this.#revisions.get(storeName) || 0;
  }

  #bumpRevision(storeName) {
    if (!CONFIG.WORK_RECORD_DOMAINS.includes(storeName)) return;
    this.#revisions.set(storeName, this.getRevision(storeName) + 1);
  }

  #groupOf(record) {
    return record && record.groupId ? String(record.groupId) : CONFIG.GROUPS.DEFAULT_ID;
  }

  #addDelta(deltas, groupId, delta) {
    deltas.set(groupId, (deltas.get(groupId) || 0) + delta);
  }

  #authorCountsName(storeName) {
    return AUTHOR_COUNT_STORES[storeName] || null;
  }

  // 作者级差量：Map<groupId, Map<authorKey, delta>>，与分组计数共用同一写事务
  #addAuthorDelta(deltas, groupId, key, delta) {
    let byKey = deltas.get(groupId);
    if (!byKey) {
      byKey = new Map();
      deltas.set(groupId, byKey);
    }
    byKey.set(key, (byKey.get(key) || 0) + delta);
  }

  // 在写事务内把作者计数增量落库；0 行删除，负值钳制并留痕。
  // 计数表是派生数据：绕开 putBatch/patchBatch/deleteBatch/clear 直写数据 store 会让它漂移。
  #applyAuthorDeltas(tx, storeName, deltas) {
    if (deltas.size === 0) return;
    const countsName = this.#authorCountsName(storeName);
    if (!countsName) return;
    const countsStore = tx.objectStore(countsName);
    for (const [groupId, byKey] of deltas) {
      for (const [key, delta] of byKey) {
        if (!delta) continue;
        const req = countsStore.get([groupId, key]);
        req.onsuccess = () => {
          const row = req.result;
          // 未 seed / legacy 模式下计数行可能不存在：孤立负增量静默忽略，
          // 由下一次 seed 整体重建；只有「行存在却减成负数」才是真漂移
          if (!row && delta < 0) return;
          const next = (Number(row?.count) || 0) + delta;
          if (next > 0) {
            countsStore.put({ groupId, key, count: next });
            return;
          }
          if (next < 0) {
            console.warn("[DDM] author count underflow:", storeName, groupId, key, next);
          }
          if (row) countsStore.delete([groupId, key]);
        };
      }
    }
  }

  // 空 uid 记录写入后，stats meta 不再可信：同一事务删 meta，提交后清掉内存 seed 状态。
  // 不清计数行——它们会被下一次 seed / rebuild 整体覆盖，保留可避免额外事务。
  #dropAuthorCountsMeta(tx, storeName) {
    const countsName = this.#authorCountsName(storeName);
    if (!countsName) return;
    tx.objectStore(countsName).delete(AUTHOR_COUNT_META_REF);
  }

  #invalidateAuthorCounts(storeName) {
    this.#authorCountsSeeded.delete(storeName);
    this.#authorCountsDirty.delete(storeName);
  }

  #isAuthorOrphan(record) {
    return !String(record?.uid || "");
  }

  // 在写事务内把分组计数增量写回各 *_groups 的 count 字段；all 的 count 由净增量维护。
  // 缺失分组记录（历史 orphan）按默认组定义或 id 兜底创建，避免计数静默丢失
  #applyCountDeltas(tx, storeName, deltas) {
    if (deltas.size === 0) return;
    const cfg = DOMAIN_CONFIG[storeName];
    // 五域配置保证 groupsName 存在；缺失是开发期错误，不能静默丢计数
    const groupStore = tx.objectStore(cfg.groupsName);
    let net = 0;
    const updateGroup = (groupId, delta) => {
      if (!delta || groupId === "all") return;
      const req = groupStore.get(groupId);
      req.onsuccess = () => {
        let record = req.result;
        if (!record) {
          const def = cfg.defaultGroups.find((g) => g.id === groupId);
          record = def
            ? { ...def, count: 0 }
            : { id: groupId, name: groupId, fixed: false, order: 9999, count: 0 };
        }
        const next = (record.count || 0) + delta;
        if (next < 0) console.warn("[DDM] group count underflow:", storeName, groupId, next);
        record.count = Math.max(0, next);
        groupStore.put(record);
      };
    };
    for (const [groupId, delta] of deltas) {
      net += delta;
      updateGroup(groupId, delta);
    }
    if (net !== 0) {
      const req = groupStore.get("all");
      req.onsuccess = () => {
        let record = req.result;
        if (!record) {
          const def = cfg.defaultGroups.find((g) => g.id === "all");
          record = def
            ? { ...def, count: 0 }
            : { id: "all", name: "全部", fixed: true, order: 0, count: 0 };
        }
        record.count = Math.max(0, (record.count || 0) + net);
        groupStore.put(record);
      };
    }
  }

  // 清空某域所有分组计数（clear/RESET 同事务调用）
  #resetGroupCounts(tx, groupsName) {
    const groupStore = tx.objectStore(groupsName);
    const req = groupStore.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const group = cursor.value;
      if (group.count !== 0) {
        group.count = 0;
        cursor.update(group);
      }
      cursor.continue();
    };
  }

  #openDB() {
    if (this.#db) return this.#db;
    this.#db = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        const tx = e.target.transaction;
        // store 名即域键终态（favorites=点赞、collections=收藏，与 API 关键词一致）。
        // 升级路径只做 schema 收敛（补建缺失 store/索引），不携带数据迁移。
        // 历史布局：v5 之前 favorites 存的是收藏、likes 是点赞；升级后旧 likes 因不在 STORES
        // 而不可见，旧 favorites 会被当点赞读出（favorites_groups 同理变点赞分组）。
        // 两代 likes 已混在同一 store，无法无损自动判定，故只提示、不搬迁：
        // 须回旧版导出备份后清库重导
        for (const [name, cfg] of Object.entries(STORES)) {
          // 已存在的 store（版本升级）经升级事务取出，补建后加的索引；新建 store 直接持引用
          const store = db.objectStoreNames.contains(name)
            ? tx.objectStore(name)
            : db.createObjectStore(name, { keyPath: cfg.keyPath });
          for (const idx of cfg.indexes || []) {
            if (!store.indexNames.contains(idx)) {
              store.createIndex(idx, INDEX_KEY_PATHS[idx] || idx, { unique: false });
            }
          }
        }
      };
      req.onblocked = () => {
        console.warn(
          "[DDM] IndexedDB upgrade blocked: close old extension pages/tabs or reload the extension",
        );
      };
      req.onsuccess = () => {
        const db = req.result;
        // 旧布局检测：v5 起不再写入 likes，其存在即说明本库由旧版本升级而来（favorites 实为收藏）
        if (db.objectStoreNames.contains("likes")) {
          console.warn(
            "[DDM] legacy domain layout detected (likes store present): favorites still holds collections; " +
              "export a backup from the old version, then clear and re-import",
          );
        }
        // 其他上下文升版本时主动让路：否则旧 options/SW 连接会阻塞下一次 DB 升级
        db.onversionchange = () => {
          console.warn("[DDM] IndexedDB versionchange: closing old connection");
          db.close();
          this.#db = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        this.#db = null;
        reject(req.error);
      };
    });
    return this.#db;
  }

  // 对象数组 → key→value 映射
  #toMap(items, keyField) {
    const map = {};
    for (const item of items) {
      if (item[keyField]) map[item[keyField]] = item;
    }
    return map;
  }

  // 只读单请求骨架：readonly 事务内发 build(store) 构造的单个请求，onsuccess 经 transform
  // 归一后 resolve、onerror reject——下方 7 个只读方法共用此壳
  #req(storeName, build, transform = (v) => v) {
    return this.#openDB().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction(storeName, "readonly");
          onTxAbort(tx, reject);
          const req = build(tx.objectStore(storeName));
          req.onsuccess = () => resolve(transform(req.result));
          req.onerror = () => reject(req.error);
        }),
    );
  }

  async getAll(storeName) {
    const keyField = STORES[storeName].keyPath;
    return this.#req(storeName, (store) => store.getAll(), (items) => this.#toMap(items, keyField));
  }

  async get(storeName, key) {
    return this.#req(storeName, (store) => store.get(key), (v) => v || null);
  }

  // 批量主键读取：单事务内发全部 get，结果与入参 keys 严格按下标对位（缺失为 null）。
  // 消灭「Promise.all 逐条 get」每条一事务的模式——万级批量读的事务开销 O(N)→O(1)。
  // 空键集直接返回空数组不开事务
  async getBatch(storeName, keys) {
    if (!keys || keys.length === 0) return [];
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const results = new Array(keys.length);
      keys.forEach((key, i) => {
        const req = store.get(key);
        req.onsuccess = () => {
          results[i] = req.result || null;
        };
      });
      tx.oncomplete = () => resolve(results);
      onTxAbort(tx, reject);
    });
  }

  // 单主键存在性检查：只回主键，不反序列化记录值（侧栏 presence / 播放角标用）
  async getKey(storeName, key) {
    return this.#req(storeName, (store) => store.getKey(key), (v) => (v == null ? null : v));
  }

  // 批量存在性检查：单只读事务逐 key getKey，保留入参首次出现顺序并去重；
  // 返回命中的主键数组，不物化记录值（GET_WORKS_BY_IDS 用）
  async getExistingKeys(storeName, keys) {
    const unique = [];
    const seen = new Set();
    for (const key of keys || []) {
      if (key == null || seen.has(key)) continue;
      seen.add(key);
      unique.push(key);
    }
    if (unique.length === 0) return [];
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const store = tx.objectStore(storeName);
      const found = new Array(unique.length);
      unique.forEach((key, i) => {
        const req = store.getKey(key);
        req.onsuccess = () => {
          found[i] = req.result ?? null;
        };
      });
      tx.oncomplete = () => resolve(found.filter((key) => key != null));
      onTxAbort(tx, reject);
    });
  }

  // 多表存在性批量检查（GET_WORK_PRESENCE 用）：单只读事务跨多个 store 逐 key getKey，
  // 返回 { [storeName]: 命中的主键数组 }（各表保留入参首次出现顺序并去重），不物化记录值
  async getExistingKeysMulti(storeNames, keys) {
    const unique = [];
    const seen = new Set();
    for (const key of keys || []) {
      if (key == null || seen.has(key)) continue;
      seen.add(key);
      unique.push(key);
    }
    const found = {};
    for (const name of storeNames) found[name] = [];
    if (unique.length === 0) return found;
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeNames, "readonly");
      const slotsByStore = {};
      for (const name of storeNames) {
        const slots = new Array(unique.length);
        slotsByStore[name] = slots;
        const store = tx.objectStore(name);
        unique.forEach((key, i) => {
          const req = store.getKey(key);
          req.onsuccess = () => {
            slots[i] = req.result ?? null;
          };
        });
      }
      tx.oncomplete = () => {
        for (const name of storeNames) {
          found[name] = slotsByStore[name].filter((key) => key != null);
        }
        resolve(found);
      };
      onTxAbort(tx, reject);
    });
  }

  // 仅取全部主键（丢失检测等键集差场景）：不反序列化记录值，替代 getAll 后只取 keys 的用法
  async getAllKeys(storeName) {
    return this.#req(storeName, (store) => store.getAllKeys(), (v) => v || []);
  }

  // 按索引区间取主键集合（不物化记录值）：导航轨「校准」按分组取 id、删除分组取组内记录用
  async getAllKeysByIndex(storeName, indexName, range = null) {
    return this.#req(
      storeName,
      (store) => {
        const index = store.index(indexName);
        return range ? index.getAllKeys(range) : index.getAllKeys();
      },
      (v) => v || [],
    );
  }

  // 数据写事务统一骨架：同一事务内维护 *_groups.count；shouldBump 决定提交后是否推进
  // 写入代际（字段补丁未改分页键时跳过，避免打废作者视图）。
  // 失败语义：fail(err)（请求失败 / 合并抛错 / mutate 同步异常）立即 reject 并主动 tx.abort()
  // 整批回滚；显式 abort / deleteDatabase 等外部中止由 onTxAbort 兜底 reject。只有 oncomplete
  // 真正提交后才推进 rev，写后通知也由调用方在 await 成功之后触发（中止/失败绝不标脏）。
  #writeTx(storeName, mutate, { shouldBump = () => true } = {}) {
    const groupsName = DOMAIN_CONFIG[storeName].groupsName;
    const countsName = this.#authorCountsName(storeName);
    return this.#openDB().then(
      (db) =>
        new Promise((resolve, reject) => {
          const names = countsName ? [storeName, groupsName, countsName] : [storeName, groupsName];
          const tx = db.transaction(names, "readwrite");
          let fatalError = null;
          const fail = (err) => {
            if (!fatalError) {
              fatalError = err instanceof Error ? err : new Error(String(err || "TX_ABORTED"));
            }
            reject(fatalError);
            try {
              tx.abort();
            } catch (_) {
              /* 事务已结束或正在中止 */
            }
          };
          onTxAbort(tx, reject, () => fatalError);
          try {
            mutate({
              tx,
              store: tx.objectStore(storeName),
              groupsName,
              countsStore: countsName ? tx.objectStore(countsName) : null,
              fail,
            });
          } catch (err) {
            fail(err);
            return;
          }
          tx.oncomplete = () => {
            if (fatalError) return;
            if (shouldBump()) this.#bumpRevision(storeName);
            resolve();
          };
        }),
    );
  }

  // 写后通知（自动备份的脏标记入口，见 docs/08 §9）：只对实际落库的写触发，由 main.js
  // 接到 BackupManager。放在这里而不是各 STORE_CHANGED 发出点——写入只有本文件这一个
  // 入口，任何写都绕不过；kind 区分 "write"（增删改）/ "clear"（整域清空，合法归零）
  setWriteListener(fn) {
    this.#onWrite = typeof fn === "function" ? fn : null;
  }

  #notifyWrite(storeName, kind) {
    if (this.#onWrite) this.#onWrite(storeName, kind);
  }

  async putBatch(storeName, items) {
    if (!DATA_STORES.has(storeName)) throw new Error("putBatch: unknown data store " + storeName);
    // 同一 key 的重复 put 收敛为最后一条，避免计数被重复 +1
    const keyPath = STORES[storeName].keyPath;
    const unique = new Map();
    for (const item of items) {
      if (item && item[keyPath] != null) unique.set(item[keyPath], item);
    }
    if (unique.size === 0) return;
    const tracksAuthors = Boolean(this.#authorCountsName(storeName));
    let orphanWritten = false;
    await this.#writeTx(storeName, ({ tx, store, fail }) => {
      const deltas = new Map();
      const authorDeltas = new Map();
      let pending = unique.size;
      for (const item of unique.values()) {
        const req = store.get(item[keyPath]);
        req.onsuccess = () => {
          const old = req.result;
          const nextGroup = this.#groupOf(item);
          if (!old) {
            this.#addDelta(deltas, nextGroup, 1);
            if (tracksAuthors) {
              this.#addAuthorDelta(authorDeltas, nextGroup, authorKeyOf(item), 1);
            }
          } else {
            const prevGroup = this.#groupOf(old);
            if (prevGroup !== nextGroup) {
              this.#addDelta(deltas, prevGroup, -1);
              this.#addDelta(deltas, nextGroup, 1);
            }
            if (tracksAuthors) {
              const prevKey = authorKeyOf(old);
              const nextKey = authorKeyOf(item);
              if (prevGroup !== nextGroup || prevKey !== nextKey) {
                this.#addAuthorDelta(authorDeltas, prevGroup, prevKey, -1);
                this.#addAuthorDelta(authorDeltas, nextGroup, nextKey, 1);
              }
            }
          }
          if (tracksAuthors && this.#isAuthorOrphan(item)) {
            orphanWritten = true;
            this.#dropAuthorCountsMeta(tx, storeName);
          }
          store.put(item);
          if (--pending === 0) {
            this.#applyCountDeltas(tx, storeName, deltas);
            this.#applyAuthorDeltas(tx, storeName, authorDeltas);
          }
        };
        req.onerror = () => fail(req.error || new Error("IDB_REQUEST_ERROR"));
      }
    });
    if (orphanWritten) this.#invalidateAuthorCounts(storeName);
    this.#notifyWrite(storeName, "write");
  }

  // 单事务字段级补丁：逐条 get → mergeFn(old, item) → put。
  // - mergeFn 返回 null 表示跳过（update-only 路径用 old 缺失即跳过，删除永远赢）
  // - 分组计数按 old/merged 的 groupId 差量维护；补丁保留 groupId 时增量为 0
  // - 仅当分页键（uid/createTime/groupId/savedAt）变化才推进写入代际：同步刷新直链
  //   不改排序，照常 bump 会让作者数视图在每次 checkpoint 后 VIEW_EXPIRED 整域重载
  // 返回 { patched, skipped, keysChanged, ids }：ids 为实际写入的主键，供增量广播
  async patchBatch(storeName, items, mergeFn) {
    if (!DATA_STORES.has(storeName)) throw new Error("patchBatch: unknown data store " + storeName);
    const keyPath = STORES[storeName].keyPath;
    const unique = new Map();
    for (const item of items || []) {
      if (item && item[keyPath] != null) unique.set(item[keyPath], item);
    }
    const ids = [];
    let patched = 0,
      skipped = 0,
      keysChanged = false;
    if (unique.size === 0) return { patched, skipped, keysChanged, ids };
    const tracksAuthors = Boolean(this.#authorCountsName(storeName));
    let orphanWritten = false;
    await this.#writeTx(
      storeName,
      ({ tx, store, fail }) => {
        const deltas = new Map();
        const authorDeltas = new Map();
        let pending = unique.size;
        let mergeFailed = false;
        const settle = () => {
          if (mergeFailed) return;
          if (--pending === 0) {
            this.#applyCountDeltas(tx, storeName, deltas);
            this.#applyAuthorDeltas(tx, storeName, authorDeltas);
          }
        };
        for (const item of unique.values()) {
          const req = store.get(item[keyPath]);
          req.onsuccess = () => {
            if (mergeFailed) return;
            const old = req.result || null;
            let merged;
            try {
              merged = mergeFn(old, item);
            } catch (err) {
              // mergeFn 抛错 = 整批失败：主动中止事务回滚全部已 put 记录，不再结算计数差量
              mergeFailed = true;
              fail(err);
              return;
            }
            if (!merged) {
              skipped++;
              settle();
              return;
            }
            const prevGroup = this.#groupOf(old);
            const nextGroup = this.#groupOf(merged);
            const prevKey = authorKeyOf(old);
            const nextKey = authorKeyOf(merged);
            if (!old) {
              keysChanged = true;
              this.#addDelta(deltas, nextGroup, 1);
            } else {
              if (prevGroup !== nextGroup) {
                this.#addDelta(deltas, prevGroup, -1);
                this.#addDelta(deltas, nextGroup, 1);
              }
              if (
                old.uid !== merged.uid ||
                old.createTime !== merged.createTime ||
                old.groupId !== merged.groupId ||
                old.savedAt !== merged.savedAt ||
                prevKey !== nextKey
              ) {
                keysChanged = true;
              }
            }
            if (tracksAuthors && (!old || prevGroup !== nextGroup || prevKey !== nextKey)) {
              if (old) this.#addAuthorDelta(authorDeltas, prevGroup, prevKey, -1);
              this.#addAuthorDelta(authorDeltas, nextGroup, nextKey, 1);
            }
            if (tracksAuthors && this.#isAuthorOrphan(merged)) {
              orphanWritten = true;
              this.#dropAuthorCountsMeta(tx, storeName);
            }
            store.put(merged);
            ids.push(merged[keyPath]);
            patched++;
            settle();
          };
          req.onerror = () => {
            if (mergeFailed) return;
            mergeFailed = true;
            fail(req.error || new Error("IDB_REQUEST_ERROR"));
          };
        }
      },
      { shouldBump: () => keysChanged },
    );
    if (orphanWritten) this.#invalidateAuthorCounts(storeName);
    // 只有实际写入才通知：mergeFn 全部返回 null（内容无变化）的一轮不触发备份
    if (patched > 0) this.#notifyWrite(storeName, "write");
    return { patched, skipped, keysChanged, ids };
  }

  async deleteBatch(storeName, keys) {
    if (!DATA_STORES.has(storeName)) throw new Error("deleteBatch: unknown data store " + storeName);
    const unique = [...new Set(keys)];
    if (unique.length === 0) return;
    const tracksAuthors = Boolean(this.#authorCountsName(storeName));
    await this.#writeTx(storeName, ({ tx, store, fail }) => {
      const deltas = new Map();
      const authorDeltas = new Map();
      let pending = unique.length;
      for (const key of unique) {
        const req = store.get(key);
        req.onsuccess = () => {
          const old = req.result;
          if (old) {
            this.#addDelta(deltas, this.#groupOf(old), -1);
            if (tracksAuthors) {
              this.#addAuthorDelta(authorDeltas, this.#groupOf(old), authorKeyOf(old), -1);
            }
          }
          store.delete(key);
          if (--pending === 0) {
            this.#applyCountDeltas(tx, storeName, deltas);
            this.#applyAuthorDeltas(tx, storeName, authorDeltas);
          }
        };
        req.onerror = () => fail(req.error || new Error("IDB_REQUEST_ERROR"));
      }
    });
    this.#notifyWrite(storeName, "write");
  }

  async clear(storeName) {
    if (!DATA_STORES.has(storeName)) throw new Error("clear: unknown data store " + storeName);
    await this.#writeTx(storeName, ({ tx, store, groupsName, countsStore }) => {
      store.clear();
      this.#resetGroupCounts(tx, groupsName);
      if (countsStore) countsStore.clear();
    });
    this.#invalidateAuthorCounts(storeName);
    this.#notifyWrite(storeName, "clear");
  }

  // 索引键游标扫描：不反序列化记录值，逐条回调 (indexKey, primaryKey)。
  // onKey 返回 false 提前结束（分组边界）；空索引/越界范围直接 resolve
  async scanIndexKeys(storeName, indexName, { range = null, direction = "next", onKey } = {}) {
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      onTxAbort(tx, reject);
      const req = tx.objectStore(storeName).index(indexName).openKeyCursor(range, direction);
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve();
          return;
        }
        if (onKey(cursor.key, cursor.primaryKey) === false) {
          resolve();
          return;
        }
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  // ---------- 作者计数表（方案 C：持久计数 + 惰性簇） ----------

  // 返回 { mode: "stats" | "legacy" | "incomplete" }。
  // - stats：计数表可信，AuthorViews 走 rank + 惰性簇；
  // - legacy：空 uid / 索引键类型混杂，回退现有内存视图；
  // - incomplete：索引项数与记录数不符，上层抛 AUTHOR_VIEW_INCOMPLETE。
  // stats 模式持久化 meta；legacy/incomplete 只按 rev 缓存，数据修复后可重新判定。
  // seed/rebuild 共用收口：记录 seeded/dirty，并按 Promise identity 清理 pending。
  // 调用方只负责构造“等待前序 + 执行 seed”的 Promise，状态机单点维护。
  #trackAuthorCountSeed(storeName, run) {
    const promise = run()
      .then((result) => {
        if (result.mode === "stats") {
          this.#authorCountsSeeded.add(storeName);
          this.#authorCountsDirty.delete(storeName);
        } else {
          this.#authorCountsSeeded.delete(storeName);
          this.#authorCountsDirty.set(storeName, {
            mode: result.mode,
            rev: result.rev ?? this.getRevision(storeName),
          });
        }
        return result;
      })
      .finally(() => {
        if (this.#authorCountsSeeding.get(storeName) === promise) {
          this.#authorCountsSeeding.delete(storeName);
        }
      });
    this.#authorCountsSeeding.set(storeName, promise);
    return promise;
  }

  async ensureAuthorCounts(storeName) {
    const countsName = this.#authorCountsName(storeName);
    if (!countsName) return { mode: "legacy" };
    if (this.#authorCountsSeeded.has(storeName)) return { mode: "stats" };
    const dirty = this.#authorCountsDirty.get(storeName);
    if (dirty && dirty.rev === this.getRevision(storeName)) return { mode: dirty.mode };
    const pending = this.#authorCountsSeeding.get(storeName);
    if (pending) return pending;
    return this.#trackAuthorCountSeed(
      storeName,
      () => this.#runAuthorCountSeed(storeName, false),
    );
  }

  // 强制重建：忽略 meta，重扫索引键并整体覆盖计数表。
  // 统计漂移（sum(counts) != 记录数）与运维修复走这里；并发 seed 会串行排队。
  async rebuildAuthorCounts(storeName) {
    const countsName = this.#authorCountsName(storeName);
    if (!countsName) return { mode: "legacy" };
    this.#authorCountsSeeded.delete(storeName);
    this.#authorCountsDirty.delete(storeName);
    const prev = this.#authorCountsSeeding.get(storeName);
    return this.#trackAuthorCountSeed(
      storeName,
      () => (prev ? prev.catch(() => {}) : Promise.resolve())
        .then(() => this.#runAuthorCountSeed(storeName, true)),
    );
  }

  // 单事务 seed：索引键只读扫描 → 类型/空 uid/条目数判定 → 清表 → 写 A 行 + meta。
  // 事务持有数据 store 的 readwrite 锁，seed 期间不会插入并发写；排队写提交后走差量。
  #runAuthorCountSeed(storeName, force) {
    const countsName = this.#authorCountsName(storeName);
    if (!countsName) return Promise.resolve({ mode: "legacy", rev: 0 });
    // 记录 seed 起点的 rev：脏模式缓存绑定它，seed 期间/之后任何写入都会让缓存过期并重新判定
    const revAtStart = this.getRevision(storeName);
    return this.#openDB().then(
      (db) =>
        new Promise((resolve, reject) => {
          const tx = db.transaction([storeName, countsName], "readwrite");
          const dataStore = tx.objectStore(storeName);
          const countsStore = tx.objectStore(countsName);
          let result = null;
          const finish = (mode) => {
            result = { mode };
          };
          const seed = () => {
            const counts = new Map(); // groupId -> Map<authorKey, count>
            let indexed = 0;
            let emptyUid = 0;
            let typeDirty = false;
            let expected = -1;
            const countReq = dataStore.count();
            countReq.onsuccess = () => {
              expected = countReq.result || 0;
            };
            countReq.onerror = () => reject(countReq.error);
            const cursorReq = dataStore.index("groupId_uid_sort").openKeyCursor();
            cursorReq.onsuccess = () => {
              const cursor = cursorReq.result;
              if (cursor) {
                const key = cursor.key;
                indexed++;
                if (
                  typeof key[0] !== "string" ||
                  typeof key[1] !== "string" ||
                  typeof key[2] !== "number" ||
                  typeof key[3] !== "number" ||
                  typeof key[4] !== "string"
                ) {
                  typeDirty = true;
                }
                if (key[1] === "") {
                  emptyUid++;
                } else if (!typeDirty) {
                  let byKey = counts.get(key[0]);
                  if (!byKey) {
                    byKey = new Map();
                    counts.set(key[0], byKey);
                  }
                  byKey.set(key[1], (byKey.get(key[1]) || 0) + 1);
                }
                cursor.continue();
                return;
              }
              const total = expected >= 0 ? expected : countReq.result || 0;
              const mode =
                typeDirty || emptyUid > 0
                  ? "legacy"
                  : indexed !== total
                    ? "incomplete"
                    : "stats";
              countsStore.clear();
              if (mode !== "stats") {
                finish(mode);
                return;
              }
              for (const [gid, byKey] of counts) {
                for (const [key, count] of byKey) {
                  countsStore.put({ groupId: gid, key, count });
                }
              }
              countsStore.put({
                groupId: AUTHOR_COUNT_META_GROUP,
                key: AUTHOR_COUNT_META_KEY,
                count: 1,
                mode: "stats",
                seededAt: Date.now(),
              });
              finish("stats");
            };
            cursorReq.onerror = () => reject(cursorReq.error);
          };
          if (force) {
            seed();
          } else {
            const metaReq = countsStore.get(AUTHOR_COUNT_META_REF);
            metaReq.onsuccess = () => {
              const meta = metaReq.result;
              if (meta && meta.count === 1 && meta.mode === "stats") {
                finish("stats");
                return;
              }
              seed();
            };
            metaReq.onerror = () => reject(metaReq.error);
          }
          tx.oncomplete = () =>
            resolve(result ? { ...result, rev: revAtStart } : { mode: "stats", rev: revAtStart });
          onTxAbort(tx, reject);
        }),
    );
  }

  // 读某组分组的作者计数（"all" 跨组聚合）；调用方保证当前处于 stats 模式。
  async readAuthorCounts(storeName, groupId) {
    const countsName = this.#authorCountsName(storeName);
    if (!countsName) return [];
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(countsName, "readonly");
      onTxAbort(tx, reject);
      const store = tx.objectStore(countsName);
      const req =
        groupId === "all"
          ? store.getAll()
          : store.getAll(IDBKeyRange.bound([groupId], [groupId, []]));
      req.onsuccess = () => {
        const rows = req.result || [];
        if (groupId !== "all") {
          resolve(
            rows
              .filter((row) => row.groupId === groupId)
              .map((row) => ({ key: row.key, count: Number(row.count) || 0 })),
          );
          return;
        }
        const map = new Map();
        for (const row of rows) {
          if (row.groupId === AUTHOR_COUNT_META_GROUP) continue;
          map.set(row.key, (map.get(row.key) || 0) + (Number(row.count) || 0));
        }
        resolve([...map].map(([key, count]) => ({ key, count })));
      };
      req.onerror = () => reject(req.error);
    });
  }

  // 按作者簇惰性读取主键：单 readonly 事务内逐簇 openKeyCursor(prev)，
  // 索引序即簇内序（createTime 降 → savedAt 降 → awemeId 降），不再内存排序。
  // clusters: [{ key, skip, take }]；返回 { ids, short }，short = 实际键数少于 skip + take。
  async readAuthorClusterIds(storeName, groupId, clusters) {
    if (!clusters || clusters.length === 0) return { ids: [], short: false };
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const indexName = groupId === "all" ? "uid_sort" : "groupId_uid_sort";
      const index = tx.objectStore(storeName).index(indexName);
      const ids = [];
      let short = false;
      let cursorIndex = 0;
      const run = () => {
        while (cursorIndex < clusters.length) {
          const cluster = clusters[cursorIndex++];
          const skip = Math.max(0, Number(cluster.skip) || 0);
          const take = Math.max(0, Number(cluster.take) || 0);
          if (take === 0) continue;
          const range =
            groupId === "all"
              ? IDBKeyRange.bound([cluster.key], [cluster.key, []])
              : IDBKeyRange.bound([groupId, cluster.key], [groupId, cluster.key, []]);
          const req = index.openKeyCursor(range, "prev");
          // skip 用 advance 一次跳过（浏览器内部推进，避免逐条 continue 的 JS 回调）；
          // skip=0 时首条即目标，直接进入收集分支
          let skipDone = skip === 0;
          let taken = 0;
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) {
              if (taken < take) short = true;
              run();
              return;
            }
            if (!skipDone) {
              skipDone = true;
              cursor.advance(skip);
              return;
            }
            ids.push(cursor.primaryKey);
            taken++;
            if (taken >= take) {
              run();
              return;
            }
            cursor.continue();
          };
          req.onerror = () => reject(req.error);
          return;
        }
      };
      tx.oncomplete = () => resolve({ ids, short });
      onTxAbort(tx, reject);
      run();
    });
  }

  async count(storeName) {
    return this.#req(storeName, (store) => store.count());
  }

  async getByIndex(storeName, indexName, value) {
    const keyField = STORES[storeName].keyPath;
    return this.#req(
      storeName,
      (store) => store.index(indexName).getAll(value),
      (items) => this.#toMap(items, keyField),
    );
  }

  // 索引 keyset 翻页：direction 方向迭代取 limit 条，多读 1 条探测 hasMore（不物化进结果）。
  // 默认 "prev"（索引键降序，即 savedAt 降序）；"next" 供升序保存时间（从最旧一端分页）。
  // 返回 { items, hasMore, lastKey }，lastKey 为末条索引键（复合键含主键，全序唯一），
  // 调用方作下页开区间边界回传——并发增删不产生页间位移/重复
  async readIndexPage(storeName, indexName, range, limit, direction = "prev") {
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      onTxAbort(tx, reject);
      const req = tx.objectStore(storeName).index(indexName).openCursor(range, direction);
      const items = [];
      let lastKey = null;
      req.onsuccess = () => {
        const cursor = req.result;
        if (!cursor) {
          resolve({ items, hasMore: false, lastKey });
          return;
        }
        if (items.length >= limit) {
          resolve({ items, hasMore: true, lastKey });
          return; // 不再 continue，事务随无挂起请求自动结束
        }
        items.push(cursor.value);
        lastKey = cursor.key;
        cursor.continue();
      };
      req.onerror = () => reject(req.error);
    });
  }

  async countByIndex(storeName, indexName, value) {
    return this.#req(storeName, (store) => store.index(indexName).count(value));
  }

  // 多区间计数（同一 store / 同一索引）：单 readonly 事务内并发发全部 count(range)，
  // 返回与 ranges 严格对位的数字数组。侧栏作者头「入库分组分布」按 groupId_uid_sort
  // 逐组取本作者条数——只读索引、不物化记录；分组数很少（通常 < 10），事务数从 N 收到 1
  async countIndexRanges(storeName, indexName, ranges) {
    if (!ranges || ranges.length === 0) return [];
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      const index = tx.objectStore(storeName).index(indexName);
      const counts = new Array(ranges.length).fill(0);
      ranges.forEach((range, i) => {
        const req = index.count(range);
        req.onsuccess = () => {
          counts[i] = Number(req.result) || 0;
        };
        req.onerror = () => reject(req.error);
      });
      tx.oncomplete = () => resolve(counts);
      onTxAbort(tx, reject);
    });
  }

  // 分组表 + 计数：计数已并入 groups.count，读取只需 groups 一张小表。
  // total 取非 all 分组计数之和（对账口径与 tab 数字一致）
  async getGroupsWithStats(groupsName) {
    const groups = await this.getGroups(groupsName);
    const counts = {};
    let total = 0;
    for (const group of groups) {
      if (group.id === "all") continue;
      const count = Number(group.count) || 0;
      counts[group.id] = count;
      total += count;
    }
    counts.all = total;
    return { groups, counts, total };
  }

  // groups 专用：返回数组
  async getGroups(storeName) {
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readonly");
      onTxAbort(tx, reject);
      const req = tx.objectStore(storeName).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // groups 专用：覆盖整个数组。计数按 id 保留已有值（分组改名/排序/删除不重置计数）；
  // 新分组初始化为 0；resetCounts=true 用于 RESET_DOMAIN 全量清零。
  // 不从入参读取 count——导入 JSON 里的派生计数不可信
  async putGroups(storeName, groups, { resetCounts = false } = {}) {
    const db = await this.#openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(storeName, "readwrite");
      const store = tx.objectStore(storeName);
      const existingReq = store.getAll();
      existingReq.onsuccess = () => {
        const existingCounts = new Map(
          (existingReq.result || []).map((g) => [g.id, Number(g.count) || 0]),
        );
        store.clear();
        for (const g of groups) {
          const count = resetCounts ? 0 : existingCounts.get(g.id) ?? 0;
          store.put({ ...g, count });
        }
      };
      tx.oncomplete = () => resolve();
      onTxAbort(tx, reject);
    }).then(() => this.#notifyWrite(storeName, "groups"));
  }
}
const storage = new Storage();

export { storage };
