# 04 · 独立模式签名：Cookie、ABogus、webSign 和请求闸门

> 目的：理解独立模式为什么“只要 Cookie 和浏览器指纹”就能直连抖音 API，以及一次请求从参数组装到签名的完整顺序。
>
> 最后对照：2026-12-10 工作区源码。签名算法会随平台变化，本文只讲当前代码的契约，不保证长期有效。

## 1. 要解决的问题

Tab 模式依赖打开的抖音页面：页面发请求，扩展在旁边捕获签名并复用。独立模式要在没有抖音标签页的情况下直接请求，需要自己补齐四类东西：

1. **身份**：Cookie、`webid`、`uifid`、`odin_tt`、`msToken`；
2. **环境**：UA、平台、语言、浏览器版本、CPU/内存、屏幕尺寸等指纹；
3. **签名**：`a_bogus` 和 Argus `x-secsdk-web-signature`；
4. **传输上下文**：Referer、Origin、`Sec-Fetch-*` 等浏览器自动头，以及请求间隔/限流。

少任何一类，典型结果都是 403、`Signature Not Found`、`web_id_sign_invalid` 或空响应。

## 2. 朴素方案为什么不够

- **复用页面捕获的 `a_bogus`**：签名绑定完整查询串、方法、时间戳和 UA 指纹；换参数就失效。
- **把参数排序后再签**：服务端按最终 URL 的查询串顺序哈希；排序会改变签名输入。
- **先拼 `a_bogus` 再签**：`a_bogus` 不参与自己的签名；它要签的是“除 `a_bogus` 外的完整查询串”。
- **随机生成 `msToken`**：严格端点不认随机值；当前实现是 Cookie → mssdk 兑换，拿不到就省略，不伪造。
- **忽略响应 `Date`**：本机时钟偏几秒就可能被拒；当前实现用响应头回填钟差，并在拒绝时按新偏移重签一次。
- **只改签名，不管浏览器头**：SW 发出的请求 `Origin` 是 `chrome-extension://...`，`Sec-Fetch-*` 也不是页面同源形态；需要 DNR 改写/剥离。
- **所有请求并发发**：抖音风控按频率/会话风控；当前所有独立请求走全局单车道 `RequestGate`，但请求之间的最小间隔由调用方通过 `gateInterval` 指定，`request()` 自身默认 0（只保证串行，不额外等待）。

## 3. 一次请求的完整管线

以 `IndependentClient.request()` 为主线：

```text
buildBaseParams()            环境参数 + webid + uifid + odin_tt
  ↓
params.msToken = getMsToken() Cookie / mssdk 兑换
  ↓
qs = URLSearchParams(params) 最终查询串（不含 a_bogus）
  ↓
clockSkew = getClockSkew()   本机与服务端的偏移
  ↓
a_bogus = sign(qs, method, clockSkew)
  ↓
urlQuery = qs + "&a_bogus=" + a_bogus
  ↓
webSign: uifid + timestamp + salt + urlQuery → md5 → x-secsdk-web-signature
  ↓
RequestGate.acquire()        优先级/间隔/取消信号
  ↓
fetch(url, { credentials: "include", headers: DNR 处理 })
  ↓
noteServerDate(Date)         回填钟差
  ↓
JSON 解析 / status_code 检查 / 403 自愈重试
```

### 3.1 身份参数：`buildBaseParams`

`credentials.buildBaseParams(extra)` 返回固定环境参数，并附加：

- `webid`：`getWebId()`，优先 Cookie jar，其次 `chrome.storage.local.savedWebId`，最后调 `WEBID_API` 获取；
- `uifid`：`#loadJarIdentity()` 从 `douyin.com` Cookie 读取；缺失时用 `savedCookie` 快照回退；
- `odin_tt`：同上；
- 指纹：`getFeatures()`，页面捕获值优先，缺失字段用 `computeLocalBrowserFeatures()` 纯算补齐。

`required` 列表里任何字段缺失都会抛 `NO_BROWSER_FEATURES`，不再用 `cpu=8 / 1536x864` 这类硬编码默认值伪造。这是有意为之：指纹自相矛盾比缺字段更容易被风控。

### 3.2 `msToken`：不要伪造

`getMsToken()` 的顺序：

1. `savedMsToken`（可信 source：`cookie` / `mssdk` / `page`）；
2. `chrome.cookies` 里 `bytedance.com` 的 `msToken`（页面 SDK 已签发的现成值，需 manifest 含 `*://*.bytedance.com/*`）；
3. `chrome.cookies` 里 `douyin.com` 的 `msToken`；
4. `savedCookie` 快照里的 `msToken`；
5. `mintMsToken()` 走 `mssdk.bytedance.com` 静态载荷兑换，签发到 `bytedance.com` 域，再从 Cookie jar 读回；
6. 都没有 → 返回空串，`request()` 删除 `msToken` 参数；Tab 模式还会从页面请求 query 旁路捕获 `msToken`（`PUSH_MSTOKEN`，`source: "page"`）。

源码注释明确写了：随机兜底 token 服务端不认，严格端点会 403，所以当前不回退随机值。Chrome 的 Cookie API 按 Cookie 自身域校验主机权限，只申请 `mssdk.bytedance.com` 读不到 `Domain=bytedance.com` 的 Cookie。

### 3.3 `a_bogus`：签完整查询串

`credentials.sign(qs, method, skew)` 调用 `ABogus.getValue()`：

- `qs` 是 `new URLSearchParams(params).toString()`，**包含** `msToken`、`uifid`、`odin_tt`、`webid` 等所有最终查询参数；
- **不包含** `a_bogus` 自身；
- `method` 参与签名；
- `clockSkew` 用于 `startTime/endTime`，同一请求内 `a_bogus` 和 webSign 必须用同一个偏移；
- `ABogus` 构造时使用 `userAgent`、平台和指纹，UA/指纹变了要重建实例。

`ABogus` 的内部算法（SM3、RC4、自定义 Base64、UA code、browser code）不展开；学习时先把它当黑盒，重点是**输入边界**：完整查询串、方法、时间、指纹。

### 3.4 webSign：Argus 的第二个签名

`request()` 在 `a_bogus` 之后拼：

```js
let urlQuery = qs + "&a_bogus=" + a_bogus;
const tsSec = Math.floor((Date.now() + clockSkew) / 1000);
urlQuery += "&timestamp=" + tsSec;
const sig = md5(uifid + "_" + tsSec + "_" + CONFIG.WEB_SIGN_SALT + "_" + urlQuery);
urlQuery += "&x-secsdk-web-signature=" + sig;
```

要点：

- 待签串包含 `a_bogus` 和 `timestamp`，但不包含 `x-secsdk-web-signature` 自身；
- `uifid` 为空时跳过 webSign；但 `listcollection`、`collect` 等端点缺少它常直接 403；
- 同时携带 `uifid`、`x-secsdk-web-signature`、`x-secsdk-web-expire` 三个请求头；
- 服务端验 `a_bogus` 时会剥离签名族键，所以多带通常无害；个别端点实测排斥时可传 `webSign: false` 关闭。

### 3.5 传输上下文：DNR 不是可选项

`background/core.js` 的 `DNR_RULES` 里与独立模式直接相关的：

- **规则 3**：扩展发起的 `douyin.com/aweme/v1/web/*` 请求，剥离 `Sec-Fetch-*`、`Origin`、`Accept-Language` 等，伪装成页面同源；
- **规则 4/5**：`listcollection`、`collect` 这两个 POST 端点要求同源 fetch 元数据，priority 2 覆盖规则 3 的 remove，改为 `same-origin` 头；
- **规则 7**：`mssdk.bytedance.com` 兑换 `msToken` 时改写 `Origin`/`Referer`，否则拿不到 Set-Cookie。

这些头不是签名的一部分，但缺少时服务端会在验签前就拒绝。排查 403 时要同时看签名和 DNR。

## 4. 请求闸门与取消

`RequestGate` 是全局单车道：

- `priority: 1` = 后台任务，`priority: 2` = 交互式单条（默认）；
- `interval` 是距上一次请求开始的最小间隔。`request()` 本身默认 0；扫描/校准等任务显式传 `runtimeConfig.randomDelay(kind)`，点赞链路传 `favoriteGap()` 的 3–6s，`resolveSecUidById` 未传时用 `randomGateGap()`；
- 排队期间被取消/暂停，`acquire()` 返回错误，不会发请求；
- 请求本身用 `AbortController`，外部 `signal` 与 30s 超时合并；`PAUSED` / `CANCELLED` 优先于 `TIMEOUT`；
- 闸门只包住网络往返，403 重试递归会重新排队，不持槽等待自己。

这解释了一个常见疑问：**任务并行 ≠ 请求并行**。队列里可以同时有多个任务，但网络请求始终串行。

## 5. 失败自愈：不是简单重试

`IndependentClient.request()` 对几类失败有专门处理：

| 响应 | 处理 |
|---|---|
| 空 body | 抛 `RATE_LIMITED`（限流/风控典型响应） |
| HTTP 403 + `web_id_sign_invalid` / `sign invalid` | `refreshWebIdChain()` 刷新 webid，带新值重试一次 |
| 任意非 2xx，且 `Date` 回填的新钟差与签名时相差 ≥1s | 按新偏移重签一次（`_skewRetried` 防循环） |
| `status_code !== 0` | 抛 `API_ERROR(code)`，保留 `err.statusCode` 供业务判断 |
| `JSON.parse` 失败 | 抛 `INVALID_JSON` |
| `AbortError` | 外部中断优先，否则 `TIMEOUT` |
| 无 Cookie | `NO_COOKIE` |
| 指纹缺失 | `NO_BROWSER_FEATURES` |

注意 403 的两种分支：

- **钟差问题**：先用本次响应的 `Date` 回填偏移；新偏移与签名时差 ≥1s，重签一次；
- **webid 失效**：`argus_security_code=web_id_sign_invalid`，刷新 webid 链，重试一次。

两个重试都有 `_skewRetried` / `_webIdRetried` 标记，避免无限递归。

## 6. 为什么 Tab 模式不需要这套东西

Tab 模式由页面自己发请求：

- 页面有真实 Cookie、真实 UA、真实浏览器头；
- 页面自己的 SDK 生成 `a_bogus` / webSign；
- 扩展只负责捕获签名材料、合并业务参数、让页面包装器重签。

所以 Tab 模式的难点在“捕获和桥接”，独立模式的难点在“凭据、指纹、签名、传输上下文”。两条链路不要互相复用签名：捕获的签名绑定当时的查询串，换参数就失效。

## 7. 常见错误与边界

1. **签名后改参数**：任何 query 改动都必须重签；`request()` 里先加 `msToken` 再签，就是为了避免“签完又补参数”。
2. **`URLSearchParams` 顺序被改写**：服务端按最终 URL 顺序哈希；不要在签名后排序/重建参数。
3. **`uifid` / `odin_tt` 用错会话**：必须来自当前登录会话的 Cookie；换号后 jar 镜像会失效，重新读取。
4. **`webid` 用旧值**：页面轮换后 jar 里的旧值会 403；`refreshWebIdChain()` 是单飞刷新，避免并发任务互相覆盖。
5. **只看 `a_bogus`，忽略 webSign**：`listcollection` 常驻需要 webSign；缺 `x-secsdk-web-signature` 会 `Signature Not Found`。
6. **忽略 DNR**：SW 的 `Origin` 是扩展协议，`Sec-Fetch-*` 也不是页面形态；规则 3/4/5/7 是请求能通的前提。
7. **把 `NO_COOKIE` 当成签名失败**：先检查登录状态/Cookie 权限，再谈签名。
8. **在 SW 冷启动时直接 `sign()`**：`ABogus` 未初始化会抛 `TypeError`；先 `ensureABogus()`。
9. **重试没有上限**：钟差和 webid 各只重试一次；限流退避有最大次数，避免打爆。

## 8. 怎么验证

1. 在管理页切换到独立模式，确认 `independentMode=true` 写入 `chrome.storage.local`。
2. 打开 `chrome://extensions` → Service Worker 检查视图，观察一次收藏扫描：
   - `buildBaseParams` 返回的 `webid/uifid/odin_tt` 是否非空；
   - `request()` 里 `qs` 是否包含 `msToken`，是否不含 `a_bogus`；
   - `urlQuery` 是否在 `a_bogus` 后追加 `timestamp` 和 `x-secsdk-web-signature`。
3. 在 `credentials.noteServerDate()` 打断点，确认响应 `Date` 回填了 `clockSkew`。
4. 人为把系统时间调快/调慢几秒，观察 403 后是否按新钟差重签一次。
5. 清除 `webid` Cookie/缓存，观察 `refreshWebIdChain()` 是否单飞刷新并重试。
6. 用 DevTools → Network 看请求头：`Origin`/`Sec-Fetch-*` 是否符合 DNR 规则；`listcollection` 是否带同源头。
7. 在 `RequestGate.acquire()` 打断点，确认后台任务和交互请求的优先级/间隔不同，但都串行。

## 9. 留给自己的问题

- `a_bogus` 算法依赖 UA 和浏览器指纹；如果用户改了 UA 但没重建 `ABogus`，签名会不自洽。当前 `ensureABogus` 用 `#abOgusFor` 引用判断，是否覆盖所有指纹变更路径？
- `webSign` 的 `uifid` 为空时直接跳过；某些端点是否应该提前报错，而不是等服务端 403？
- 钟差自愈只重试一次；如果服务端 `Date` 本身偏差较大，是否会陷入“重试仍失败”？当前只认 ≥1s 的 material 变化，是否需要更细的阈值？
- DNR 规则 4/5 只覆盖两个 POST 端点；未来新增 POST 端点时，如何避免忘记加同源规则？
- 点赞链路固定 3–6s 间隔，批量任务会更慢；这个安全间隔与用户体验的平衡点是否应可配置？当前是定案值。其他调用方若忘记传 `gateInterval`，`request()` 只串行不等待，是否需要更显式的默认值？

## 10. 关键代码索引

| 位置 | 作用 |
|---|---|
| `background/identity/independent-client.js` `IndependentClient.request` | 组装参数、签名、RequestGate、fetch、403 自愈 |
| `background/identity/credentials.js` `buildBaseParams` | 环境参数、webid/uifid/odin_tt、指纹 |
| `background/identity/credentials.js` `getMsToken` / `mintMsToken` | Cookie → mssdk 兑换，不伪造随机值 |
| `background/identity/credentials.js` `getClockSkew` / `noteServerDate` | 本地校时、响应 Date 回填 |
| `background/identity/credentials.js` `sign` / `ensureABogus` | ABogus 实例与签名入口 |
| `background/identity/crypto.js` `ABogus` | `a_bogus` 算法 |
| `background/identity/browser-features.js` `computeLocalBrowserFeatures` | SW 侧指纹纯算 |
| `background/core.js` `DNR_RULES` | 规则 3/4/5/7：剥离/改写请求头 |
| `background/tasks/request-gate.js` `requestGate` | 全局单车道、优先级、间隔、取消 |
| `background/identity/favorite-guard.js` | 另一套签名材料（点赞 tg），不要和 API 签名混为一谈 |
