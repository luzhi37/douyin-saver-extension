// background/identity/browser-features.js — browserFeatures 本地纯算（不依赖页面）
//
// 覆盖：UA / platform / 语言 / 浏览器名与版本 / OS / CPU 核数 / 内存 / 屏幕尺寸。
// 屏幕尺寸走 chrome.system.display（manifest 需 "system.display" 权限）；无权限时
// 保持字段缺失，由捕获值补齐。
//
// securityKey 不是浏览器 API 字段：调用方传入 ecPublicKeyPem 时用
// material-derive.deriveSecurityKey 从 s_sdk_crypt_sdk 公钥派生；也可直接传入
// 已捕获/已派生的 securityKey 覆盖。

import { deriveSecurityKey } from "./material-derive.js";

function parseBrowser(userAgent) {
  const ua = String(userAgent || "");
  const edge = ua.match(/Edg\/(\d+)/);
  if (edge) return { name: "Edge", version: edge[1] };
  const chrome = ua.match(/Chrome\/(\d+)/);
  if (chrome) return { name: "Chrome", version: chrome[1] };
  const firefox = ua.match(/Firefox\/(\d+)/);
  if (firefox) return { name: "Firefox", version: firefox[1] };
  return { name: "Unknown", version: "0" };
}

function parseOs(userAgent, platform) {
  const ua = String(userAgent || "");
  const p = String(platform || "");
  if (/Windows NT 10\.0/.test(ua)) return { name: "Windows", version: "10" };
  if (/Windows NT 6\.1/.test(ua)) return { name: "Windows", version: "7" };
  if (/Mac OS X/.test(ua)) return { name: "Mac OS", version: "10" };
  if (/Linux/.test(ua) || /Linux/.test(p)) return { name: "Linux", version: "" };
  if (/Win/.test(p)) return { name: "Windows", version: "10" };
  return { name: "Unknown", version: "" };
}

async function readScreenSize() {
  try {
    if (!globalThis.chrome?.system?.display?.getInfo) return null;
    const displays = await chrome.system.display.getInfo({});
    const display = displays && displays[0];
    if (!display) return null;
    const bounds = display.bounds || display.workArea || {};
    if (!bounds.width || !bounds.height) return null;
    return { width: bounds.width, height: bounds.height };
  } catch {
    return null;
  }
}

// 返回与页面 collectBrowserFeatures 同形的对象；缺失字段由调用方用捕获值补齐。
// securityKey 需要 ecPublicKeyPem（s_sdk_crypt_sdk.ec_publicKey）或直接传入值；
// 两者都没有时保持缺失，由调用方用捕获值补齐。
async function computeLocalBrowserFeatures({ securityKey = "", ecPublicKeyPem = "" } = {}) {
  const userAgent = String(globalThis.navigator?.userAgent || "");
  const platform =
    String(globalThis.navigator?.platform || "") ||
    (/Windows/.test(userAgent) ? "Win32" : /Mac/.test(userAgent) ? "MacIntel" : "Linux x86_64");
  const browser = parseBrowser(userAgent);
  const os = parseOs(userAgent, platform);
  const features = {
    userAgent,
    platform,
    browserLanguage: String(globalThis.navigator?.language || "zh-CN"),
    browserName: browser.name,
    browserVersion: browser.version,
    engineName: "Blink",
    engineVersion: browser.version,
    osName: os.name,
    osVersion: os.version,
    cpuCoreNum: Number(globalThis.navigator?.hardwareConcurrency) || 4,
    deviceMemory: Number(globalThis.navigator?.deviceMemory) || 4,
  };
  const screenSize = await readScreenSize();
  if (screenSize) {
    features.screenWidth = screenSize.width;
    features.screenHeight = screenSize.height;
  }
  const resolvedSecurityKey = String(securityKey || "").replace(/^pub\./, "");
  if (resolvedSecurityKey) {
    features.securityKey = resolvedSecurityKey;
  } else if (ecPublicKeyPem) {
    try {
      features.securityKey = await deriveSecurityKey(ecPublicKeyPem);
    } catch {
      // 公钥格式不对时保持缺失，由捕获值补齐。
    }
  }
  return features;
}

export { computeLocalBrowserFeatures, parseBrowser, parseOs, readScreenSize };
