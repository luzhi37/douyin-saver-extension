// background/identity/material-derive.js — ticket-guard 材料纯算（不依赖页面）
//
// 能力边界（已由 tests/pure_compute 验证）：
//   - deriveClientCert(pubPem)      → "pub." + base64(P-256 未压缩点 65B)
//   - deriveEcdhKey(privPem, certPem) → base64(HKDF-SHA256(ECDH(priv, serverPub), 32B))
//   - deriveFavoriteGuardMaterials({...}) → { clientCert, ecdhKey }
//
// 不能纯算、仍需服务端/页面的部分：
//   - ticket / ts_sign：服务端 CA 签名（bd-ticket-guard-server-data）
//   - dtrait：需要 x-tt-session-dtrait-token 等页面/服务端材料
//   - Cookie / uifid / odin_tt / webid / 真 msToken：会话身份或服务端签发
//
// 运行环境：MV3 Service Worker 与 Node 22 共用 WebCrypto；只依赖 atob/btoa/
// TextEncoder/crypto.subtle，不依赖 Buffer、DOM 或 chrome.*。

const PEM_PATTERN = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/;
const OID_EC_PUBLIC_KEY = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01];
const P256_POINT_LENGTH = 65;
const ECDH_BITS = 256;
const HKDF_BITS = 256;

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

function pemToDer(pem, label) {
  const text = String(pem || "");
  const match = text.match(PEM_PATTERN);
  if (!match || (label && match[1] !== label)) {
    throw new Error(`INVALID_PEM:${label || "ANY"}`);
  }
  return base64ToBytes(match[2].replace(/\s+/g, ""));
}

// ---------- 最小 DER 读取（只够从 X.509 中取出 SubjectPublicKeyInfo） ----------

function readTlv(bytes, offset) {
  let i = offset;
  if (i >= bytes.length) throw new Error("DER_TRUNCATED");
  const tag = bytes[i++];
  let len = bytes[i++];
  if (len === undefined) throw new Error("DER_TRUNCATED");
  if (len & 0x80) {
    const n = len & 0x7f;
    if (!n || n > 4) throw new Error("DER_LENGTH_UNSUPPORTED");
    len = 0;
    for (let k = 0; k < n; k++) {
      if (i >= bytes.length) throw new Error("DER_TRUNCATED");
      len = len * 256 + bytes[i++];
    }
  }
  const valueStart = i;
  const valueEnd = i + len;
  if (valueEnd > bytes.length) throw new Error("DER_TRUNCATED");
  return { tag, start: offset, valueStart, valueEnd, end: valueEnd };
}

function readChildren(bytes, node) {
  const out = [];
  let offset = node.valueStart;
  while (offset < node.valueEnd) {
    const child = readTlv(bytes, offset);
    if (child.end > node.valueEnd) throw new Error("DER_CHILD_OVERFLOW");
    out.push(child);
    offset = child.end;
  }
  return out;
}

function bytesEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function isEcPublicKeyAlgorithm(bytes, node) {
  if (node.tag !== 0x30) return false;
  const kids = readChildren(bytes, node);
  return (
    kids.length >= 1 &&
    kids[0].tag === 0x06 &&
    bytesEqual(bytes.subarray(kids[0].valueStart, kids[0].valueEnd), Uint8Array.from(OID_EC_PUBLIC_KEY))
  );
}

// X.501 Certificate → TBSCertificate → SubjectPublicKeyInfo（含 EC 公钥 SPKI）
function extractSpkiFromCert(certDer) {
  const root = readTlv(certDer, 0);
  if (root.tag !== 0x30) throw new Error("CERT_NOT_SEQUENCE");
  const rootKids = readChildren(certDer, root);
  if (!rootKids.length || rootKids[0].tag !== 0x30) throw new Error("CERT_TBS_MISSING");
  const tbsKids = readChildren(certDer, rootKids[0]);
  for (const node of tbsKids) {
    if (node.tag !== 0x30) continue;
    const kids = readChildren(certDer, node);
    if (
      kids.length === 2 &&
      kids[0].tag === 0x30 &&
      kids[1].tag === 0x03 &&
      isEcPublicKeyAlgorithm(certDer, kids[0])
    ) {
      return certDer.subarray(node.start, node.end);
    }
  }
  throw new Error("SPKI_NOT_FOUND");
}

// ---------- 纯算入口 ----------

// 本地 EC 公钥 PEM → "pub." + base64(未压缩点)。等价 s_sdk_cert_key / signKey.client_cert。
async function deriveClientCert(publicKeyPem) {
  const spki = pemToDer(publicKeyPem, "PUBLIC KEY");
  const key = await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "ECDH", namedCurve: "P-256" },
    true,
    [],
  );
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", key));
  if (raw.length !== P256_POINT_LENGTH || raw[0] !== 0x04) {
    throw new Error("NOT_P256_UNCOMPRESSED_POINT");
  }
  return "pub." + bytesToBase64(raw);
}

// 只要 bd-ticket-guard-ree-public-key 头值（不带 "pub." 前缀）时用这个入口。
async function deriveSecurityKey(publicKeyPem) {
  return stripPublicKeyPrefix(await deriveClientCert(publicKeyPem));
}

// 本地 EC 私钥 PEM + 服务端证书 PEM → base64(32B ecdh_key)。
// 例：base64(HKDF-SHA256(ECDH(priv, serverCert.pub), salt="", info="", 256bit))
async function deriveEcdhKey(privateKeyPem, serverCertPem) {
  const pkcs8 = pemToDer(privateKeyPem, "PRIVATE KEY");
  const privateKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );

  const certDer = pemToDer(serverCertPem, "CERTIFICATE");
  const spki = extractSpkiFromCert(certDer);
  const serverKey = await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );

  const secret = new Uint8Array(
    await crypto.subtle.deriveBits({ name: "ECDH", public: serverKey }, privateKey, ECDH_BITS),
  );
  const hkdfKey = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"]);
  const derived = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new Uint8Array(0) },
      hkdfKey,
      HKDF_BITS,
    ),
  );
  return bytesToBase64(derived);
}

// 一次算出 client_cert 与 ecdh_key；缺公钥时 clientCert 返回空串。
async function deriveFavoriteGuardMaterials({ privateKeyPem, serverCertPem, publicKeyPem }) {
  if (!privateKeyPem) throw new Error("NO_PRIVATE_KEY");
  if (!serverCertPem) throw new Error("NO_SERVER_CERT");
  const ecdhKey = await deriveEcdhKey(privateKeyPem, serverCertPem);
  const clientCert = publicKeyPem ? await deriveClientCert(publicKeyPem) : "";
  return { clientCert, ecdhKey };
}

function stripPublicKeyPrefix(value) {
  return String(value || "").replace(/^pub\./, "");
}

export {
  deriveClientCert,
  deriveEcdhKey,
  deriveFavoriteGuardMaterials,
  deriveSecurityKey,
  extractSpkiFromCert,
  stripPublicKeyPrefix,
};
