// background/identity/favorite-guard.js — ticket-guard 缓存（独立模式点赞）
//
// 背景：点赞/取消点赞端点 /aweme/v1/web/commit/item/digg/ 除 a_bogus/webSign 外，还要求
//   - bd-ticket-guard-client-data：页面侧用 ecdh_key 对 `ticket=<ticket>&path=<path>&timestamp=<ts>`
//     做 HMAC-SHA256 的 base64 JSON（已实测可离线生成，见 tests/like_test/2026-12-09-tg-blob离线生成.md）
//   - x-tt-session-dtrait：页面 DTraitSDK 生成的会话指纹密文（仍由页面抓取复用）
// 本模块负责：
//   1) 经 TabBridge 向抖音页取 localStorage 签名材料 + 最近捕获的 dtrait/csrf；
//   2) 落 chrome.storage.local（favoriteGuard/favoriteGuardTime），供独立模式点赞/取消使用；
//   3) 每次请求按 path + 当前秒现签 client-data，避免抓包 blob 过期。
//
// 存储字段（camelCase）：
//   ticket / tsSign / aesSignSafari / clientCert / ecdhKey / certKey /
//   logId / createTime / origin / dtrait / csrf / referer / signAt / dtraitAt / capturedAt
// 不落 private_key（HMAC 只用 ecdh_key；私钥留在页面 localStorage）。
//
// 纯算能力（2026-12-10）：material-derive.js 可从 private_key + 服务端 cert 推导
// ecdh_key，从 s_sdk_crypt_sdk.ec_publicKey 推导 client_cert；captureRaw/deriveMaterials
// 只在内存使用，headersFor 默认仍走捕获路径，来源策略待定。

import { credentials } from "./credentials.js";
import { tabBridge } from "./tab-bridge.js";
import {
  deriveFavoriteGuardMaterials,
  stripPublicKeyPrefix,
} from "./material-derive.js";

const STORAGE_KEY = "favoriteGuard";
const TIME_KEY = "favoriteGuardTime";
// 材料自动复采间隔：dtrait 实测可复用 29 分钟，取 10 分钟做保守刷新；
// 刷新失败时继续用旧材料（只有完全缺失才报错）。
const CAPTURE_TTL = 10 * 60 * 1000;
const DEFAULT_REFERER = "https://www.douyin.com/";
const DEFAULT_CSRF = "DOWNGRADE";

function base64ToBytes(b64) {
  const bin = atob(String(b64 || ""));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToBase64(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64EncodeUtf8(text) {
  return bytesToBase64(new TextEncoder().encode(text));
}

// localStorage 的轻量值也可能是 { data: "..." } 包装（如 s_sdk_cert_key）
function unwrapStorageValue(raw) {
  const text = String(raw || "");
  try {
    const j = JSON.parse(text);
    if (j && typeof j.data === "string") return j.data;
  } catch {
    // 非 JSON 就当原始值
  }
  return text;
}

// localStorage 的 sign data 是 { data: "<JSON 字符串>", ... } 包装；返回其中的对象。
function unwrapSignData(raw) {
  let wrapper;
  try {
    wrapper = JSON.parse(raw || "{}");
  } catch {
    return null;
  }
  let data = wrapper;
  if (wrapper && typeof wrapper.data === "string") {
    try {
      data = JSON.parse(wrapper.data);
    } catch {
      return null;
    }
  } else if (wrapper && wrapper.data && typeof wrapper.data === "object") {
    data = wrapper.data;
  }
  return data && typeof data === "object" ? data : null;
}

// 完整材料（含 private_key），只供纯算路径在内存中使用，不落库。
function parseSignDataFull(raw) {
  const data = unwrapSignData(raw);
  if (!data) return null;
  return {
    ticket: String(data.ticket || ""),
    tsSign: String(data.ts_sign || ""),
    aesSignSafari: String(data.aes_sign_safari || ""),
    clientCert: String(data.client_cert || ""),
    ecdhKey: String(data.ecdh_key || ""),
    privateKey: String(data.private_key || ""),
    logId: String(data.log_id || ""),
    createTime: Number(data.create_time) || 0,
    origin: String(data.origin || ""),
  };
}

// 捕获落库用的安全子集：不保留 private_key。
function parseSignData(raw) {
  const full = parseSignDataFull(raw);
  if (!full) return null;
  const { privateKey, ...safe } = full;
  if (!safe.ticket || !safe.tsSign || !safe.ecdhKey) return null;
  return safe;
}

// 通用 JSON 解包：容忍 { data: "<json>" } / { data: {...} } / 裸对象 / 裸字符串。
function unwrapJsonValue(raw) {
  const text = String(raw || "");
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed.data === "string") {
      try {
        return JSON.parse(parsed.data);
      } catch {
        return parsed.data;
      }
    }
    if (parsed && parsed.data && typeof parsed.data === "object") return parsed.data;
    return parsed;
  } catch {
    return text;
  }
}

// security-sdk/s_sdk_server_cert_key → PEM（支持 {cert} / {data:{cert}} / 裸 PEM）
function extractServerCertPem(raw) {
  const value = unwrapJsonValue(raw);
  if (!value) return "";
  if (typeof value === "string") {
    if (value.includes("BEGIN CERTIFICATE")) return value;
    try {
      const inner = JSON.parse(value);
      return String(inner?.cert || inner?.data?.cert || "");
    } catch {
      return "";
    }
  }
  return String(value?.cert || value?.data?.cert || "");
}

// security-sdk/s_sdk_crypt_sdk → EC 公钥 PEM（支持 {ec_publicKey} / {data:{...}}）
function extractEcPublicKeyPem(raw) {
  const value = unwrapJsonValue(raw);
  if (!value) return "";
  if (typeof value === "string") {
    if (value.includes("BEGIN PUBLIC KEY")) return value;
    try {
      const inner = JSON.parse(value);
      return String(inner?.ec_publicKey || inner?.data?.ec_publicKey || "");
    } catch {
      return "";
    }
  }
  return String(value?.ec_publicKey || value?.data?.ec_publicKey || "");
}

class FavoriteGuard {
  #cache; // undefined=未加载；null=storage 无值；对象=已加载

  constructor() {
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== "local") return;
      if (STORAGE_KEY in changes) this.#cache = undefined;
    });
  }

  async #read() {
    if (this.#cache === undefined) {
      const stored = await chrome.storage.local.get(STORAGE_KEY);
      this.#cache = stored[STORAGE_KEY] || null;
    }
    return this.#cache;
  }

  async #write(info) {
    const time = Date.now();
    const next = { ...info, capturedAt: time };
    await chrome.storage.local.set({ [STORAGE_KEY]: next, [TIME_KEY]: time });
    this.#cache = next;
    return next;
  }

  #usable(info) {
    return !!(
      info &&
      info.ticket &&
      info.tsSign &&
      info.ecdhKey &&
      info.dtrait &&
      (info.clientCert || info.certKey)
    );
  }

  // 向页面发起一次材料抓取，统一把 bridge 错误映射成设置页可读提示。
  async #requestCapture() {
    const resp = await tabBridge.sendAsync("CAPTURE_FAVORITE_GUARD", { timeout: 8000 });
    if (!resp?.ok) {
      const error = resp?.error || "CAPTURE_FAILED";
      const err = new Error(error);
      err.hint =
        error === "NO_DOUYIN_TAB"
          ? "请先打开抖音页面"
          : error === "NO_LISTENER"
            ? "请刷新抖音页面（扩展更新后旧标签页还没有新的注入脚本）"
          : error === "NO_DTRAIT"
              ? "页面尚未产生 x-tt-session-dtrait，请刷新抖音页面或随便点赞一次后重试"
              : error === "NO_SIGN_KEY"
                ? "页面未生成 s_sdk_sign_data_key，请刷新抖音页面后重试"
                : error === "NO_CERT_KEY"
                  ? "页面未生成 s_sdk_cert_key，请刷新抖音页面后重试"
                  : "请打开抖音页面后重试";
      throw err;
    }
    return resp;
  }

  // 从当前抖音标签页抓一次材料并落库：捕获值优先；缺字段时用同一批
  // private_key / server cert / crypt key 在内存派生补齐，派生值不包含私钥。
  async capture() {
    return this.#ingest(await this.#requestCapture(), { strict: true });
  }

  // 页面材料就绪主动推送的快照（打开抖音标签页自动刷新）：与 capture 共用
  // 归一化/派生/落库。材料不完整、或比已落库材料旧（旧标签页延迟推送）时静默忽略。
  async push(resp) {
    return this.#ingest(resp || {}, { strict: false });
  }

  // strict=true：捕获失败按错误上抛（设置页提示/点赞鉴权）；strict=false：推送缺料
  // 直接返回 null，由下一次页面加载或手动刷新补上。
  async #ingest(resp, { strict }) {
    const full = parseSignDataFull(resp.signKey);
    if (!full || !full.ticket || !full.tsSign) {
      if (!strict) return null;
      const err = new Error("NO_SIGN_KEY");
      err.hint = "页面未生成 s_sdk_sign_data_key，请刷新抖音页面后重试";
      throw err;
    }
    if (!resp.dtrait) {
      if (!strict) return null;
      const err = new Error("NO_DTRAIT");
      err.hint = "页面尚未发出带 dtrait 的请求；请在抖音页面刷新或点赞一次后重试";
      throw err;
    }

    const raw = {
      signRaw: String(resp.signKey || ""),
      certKeyRaw: String(resp.certKey || ""),
      serverCertRaw: String(resp.serverCertKey || ""),
      cryptKeyRaw: String(resp.cryptKey || ""),
      dtrait: String(resp.dtrait || ""),
      csrf: String(resp.csrf || DEFAULT_CSRF),
      referer: DEFAULT_REFERER,
      signAt: Number(resp.signAt) || Date.now(),
      dtraitAt: Number(resp.dtraitAt) || Date.now(),
    };

    // 纯算只做校验和补缺；失败不阻断捕获主流程。
    let derived = null;
    try {
      derived = await this.deriveMaterials(raw);
    } catch (e) {
      console.warn("[DY] favoriteGuard derive failed:", e.message);
    }

    const capturedEcdh = String(full.ecdhKey || "");
    const capturedClientCert = String(full.clientCert || "");
    const capturedCertKey = stripPublicKeyPrefix(
      unwrapStorageValue(resp.certKey) || full.clientCert,
    );
    const derivedEcdh = String(derived?.ecdhKey || "");
    const derivedClientCert = String(derived?.clientCert || "");
    const ecdhKey = capturedEcdh || derivedEcdh;
    const clientCert =
      capturedClientCert ||
      (capturedCertKey ? "pub." + capturedCertKey : "") ||
      derivedClientCert;
    const certKey = capturedCertKey || stripPublicKeyPrefix(clientCert);
    if (!ecdhKey) {
      if (!strict) return null;
      const err = new Error("NO_SIGN_KEY");
      err.hint =
        "页面材料缺少 ecdh_key，且无法从 private_key + 服务端证书派生；请刷新抖音页面后重试";
      throw err;
    }
    if (!clientCert && !certKey) {
      if (!strict) return null;
      const err = new Error("NO_CERT_KEY");
      err.hint =
        "页面未生成 s_sdk_cert_key，且无法从 s_sdk_crypt_sdk 公钥派生；请刷新抖音页面后重试";
      throw err;
    }

    const sources = {
      ecdhKey: capturedEcdh ? "captured" : ecdhKey ? "derived" : "missing",
      clientCert: capturedClientCert
        ? "captured"
        : capturedCertKey
          ? "captured"
          : derivedClientCert
            ? "derived"
            : "missing",
      certKey: capturedCertKey ? "captured" : derivedClientCert ? "derived" : certKey ? "captured" : "missing",
    };
    const usedDerived = Object.values(sources).includes("derived");
    const usedCaptured = Object.values(sources).includes("captured");
    const source = usedDerived ? (usedCaptured ? "mixed" : "derived") : "captured";

    // 推送去旧：多标签/延迟推送可能带回旧 dtrait，不能覆盖更新的一次捕获。
    if (!strict) {
      const stored = await this.#read();
      if (this.#usable(stored) && Number(resp.dtraitAt || 0) < Number(stored.dtraitAt || 0)) {
        return stored;
      }
    }

    return this.#write({
      ticket: full.ticket,
      tsSign: full.tsSign,
      aesSignSafari: full.aesSignSafari,
      clientCert,
      ecdhKey,
      certKey,
      logId: full.logId,
      createTime: full.createTime,
      origin: full.origin,
      dtrait: raw.dtrait,
      csrf: raw.csrf,
      referer: raw.referer,
      signAt: raw.signAt,
      dtraitAt: raw.dtraitAt,
      source,
      sources,
      matchesCaptured: derived?.matchesCaptured ?? null,
      matchDetails: derived?.matchDetails ?? null,
    });
  }

  // 只抓原始材料、不落库：private_key / 服务端证书只在本轮纯算调用期间存在。
  async captureRaw() {
    const resp = await this.#requestCapture();
    if (!resp.signKey) {
      const err = new Error("NO_SIGN_KEY");
      err.hint = "页面未生成 s_sdk_sign_data_key，请刷新抖音页面后重试";
      throw err;
    }
    return {
      signRaw: String(resp.signKey || ""),
      certKeyRaw: String(resp.certKey || ""),
      serverCertRaw: String(resp.serverCertKey || ""),
      cryptKeyRaw: String(resp.cryptKey || ""),
      dtrait: String(resp.dtrait || ""),
      csrf: String(resp.csrf || DEFAULT_CSRF),
      referer: DEFAULT_REFERER,
      signAt: Number(resp.signAt) || Date.now(),
      dtraitAt: Number(resp.dtraitAt) || Date.now(),
    };
  }

  // 纯算 client_cert / ecdh_key（不读 storage、不落库）。
  // raw 可传 captureRaw() 的结果；不传则现场抓一次。
  async deriveMaterials(raw) {
    const source = raw || (await this.captureRaw());
    const full = parseSignDataFull(source.signRaw);
    if (!full) {
      const err = new Error("NO_SIGN_KEY");
      err.hint = "页面未生成 s_sdk_sign_data_key，请刷新抖音页面后重试";
      throw err;
    }
    if (!full.privateKey) {
      const err = new Error("NO_PRIVATE_KEY");
      err.hint = "签名材料里没有 private_key，无法本地推导 ecdh_key";
      throw err;
    }
    const serverCert = extractServerCertPem(source.serverCertRaw);
    if (!serverCert) {
      const err = new Error("NO_SERVER_CERT");
      err.hint = "页面未生成 s_sdk_server_cert_key，无法本地推导 ecdh_key";
      throw err;
    }
    const publicKey = extractEcPublicKeyPem(source.cryptKeyRaw);
    const derived = await deriveFavoriteGuardMaterials({
      privateKeyPem: full.privateKey,
      serverCertPem: serverCert,
      publicKeyPem: publicKey,
    });
    const capturedCertKey = stripPublicKeyPrefix(
      unwrapStorageValue(source.certKeyRaw) || full.clientCert,
    );
    const clientCert = derived.clientCert || full.clientCert || (capturedCertKey ? "pub." + capturedCertKey : "");
    const certKey = stripPublicKeyPrefix(derived.clientCert || clientCert || capturedCertKey);
    const matchDetails = {
      ecdhKey: full.ecdhKey ? derived.ecdhKey === full.ecdhKey : null,
      clientCert: full.clientCert ? clientCert === full.clientCert : null,
      certKey: capturedCertKey ? certKey === capturedCertKey : null,
    };
    const known = Object.values(matchDetails).filter((v) => v !== null);
    const sources = {
      ecdhKey: "derived",
      clientCert: derived.clientCert ? "derived" : full.clientCert ? "captured" : capturedCertKey ? "captured" : "missing",
      certKey: derived.clientCert ? "derived" : capturedCertKey ? "captured" : "missing",
    };
    const mixed = Object.values(sources).includes("captured");
    const { privateKey, ...safe } = full;
    return {
      ...safe,
      clientCert,
      ecdhKey: derived.ecdhKey,
      certKey,
      dtrait: String(source.dtrait || ""),
      csrf: String(source.csrf || DEFAULT_CSRF),
      referer: source.referer || DEFAULT_REFERER,
      signAt: Number(source.signAt) || Date.now(),
      dtraitAt: Number(source.dtraitAt) || Date.now(),
      source: mixed ? "mixed" : "derived",
      sources,
      // 兼容旧调用方：只表示“已知项全部一致”，没有已知项时为 null。
      matchesCaptured: known.length ? known.every(Boolean) : null,
      matchDetails,
    };
  }

  // 双能力入口：auto=捕获优先（capture 内已做派生补缺），captured=只捕获，
  // derived=强制纯算。auto 是请求路径默认值，派生只在捕获缺字段时介入。
  async resolveMaterials({ source = "auto", allowCapture = true } = {}) {
    if (source === "derived") return this.deriveMaterials();
    if (source === "captured") return this.getMaterials({ allowCapture });
    try {
      return await this.getMaterials({ allowCapture });
    } catch (e) {
      // 捕获链路完全不可用时，再尝试直接派生一次；仍失败则保留原始错误。
      if (!allowCapture) throw e;
      try {
        return await this.deriveMaterials();
      } catch {
        throw e;
      }
    }
  }

  // 读取材料：优先内存/存储；缺失或超过 TTL 时尝试从页面自动复采，失败则回退旧材料。
  // 完全不可用时抛 NO_FAVORITE_GUARD（调用方给设置页刷新引导）。
  async getMaterials({ allowCapture = true } = {}) {
    const stored = await this.#read();
    const usable = this.#usable(stored);
    if (usable && Date.now() - (stored.capturedAt || 0) < CAPTURE_TTL) return stored;
    if (allowCapture) {
      try {
        return await this.capture();
      } catch (e) {
        if (usable) return stored;
        const err = new Error(e.message === "NO_FAVORITE_GUARD" ? e.message : "NO_FAVORITE_GUARD");
        err.hint = e.hint || "请在设置 → 独立模式 → 凭据缓存点击「刷新全部」";
        throw err;
      }
    }
    if (usable) return stored;
    const err = new Error("NO_FAVORITE_GUARD");
    err.hint = "请在设置 → 独立模式 → 凭据缓存点击「刷新全部」";
    throw err;
  }

  // 按 path + 当前秒现签 client-data，并返回 digg 端点所需的全部 guard 头。
  // 页面实测字段顺序：ts_sign → req_content → req_sign → aes_sign_safari → timestamp → t_trust。
  async headersFor(path) {
    const info = await this.resolveMaterials({ source: "auto" });
    const timestamp = Math.floor((Date.now() + (await credentials.getClockSkew())) / 1000);
    const msg = `ticket=${info.ticket}&path=${path}&timestamp=${timestamp}`;
    const key = await crypto.subtle.importKey(
      "raw",
      base64ToBytes(info.ecdhKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const signature = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(msg)),
    );
    const payload = {
      ts_sign: info.tsSign,
      req_content: "ticket,path,timestamp",
      req_sign: bytesToBase64(signature),
      ...(info.aesSignSafari ? { aes_sign_safari: info.aesSignSafari } : {}),
      timestamp,
      t_trust: 1,
    };
    const clientData = base64EncodeUtf8(JSON.stringify(payload));
    const cert = String(info.clientCert || info.certKey || "").replace(/^pub\./, "");
    return {
      "bd-ticket-guard-client-data": clientData,
      ...(cert ? { "bd-ticket-guard-ree-public-key": cert } : {}),
      "bd-ticket-guard-version": "2",
      "bd-ticket-guard-web-sign-type": "1",
      "bd-ticket-guard-web-version": "2",
      "x-tt-session-dtrait": info.dtrait,
      "x-secsdk-csrf-token": info.csrf || DEFAULT_CSRF,
    };
  }

  // 收藏端点只需要 bd-ticket-guard-ree-public-key；优先读已落库材料，
  // 允许时再触发一次页面捕获补缺。
  async getSecurityKey({ allowCapture = false } = {}) {
    let info = await this.#read();
    if ((!info?.clientCert && !info?.certKey) && allowCapture) {
      try {
        info = await this.capture();
      } catch {
        // 捕获失败保持空值，由调用方决定是否省略该头。
      }
    }
    return stripPublicKeyPrefix(info?.clientCert || info?.certKey);
  }

  getInfo(sendResponse) {
    this.#read()
      .then((info) => sendResponse({ ok: true, info: info || null }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
  }

  async refresh(sendResponse) {
    try {
      const info = await this.capture();
      sendResponse({ ok: true, info });
    } catch (e) {
      sendResponse({ ok: false, error: e.message, hint: e.hint || "请打开抖音页面后重试" });
    }
  }
}

const favoriteGuard = new FavoriteGuard();

export { favoriteGuard };
