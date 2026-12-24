# 05 · 独立模式

独立模式指 **Service Worker 直接向抖音 Web API 发请求**，不依赖打开的抖音标签页。它需要三样东西：有效 Cookie、可计算的签名、完整的浏览器指纹。

## 1. 请求管线

`background/identity/independent-client.js` 的 `request(apiPath, params, options)` 是唯一入口：

1. 检查 `options.signal` 是否已中止（取消/暂停）。
2. 读取 `savedCookie`；为空直接抛 `NO_COOKIE`。
3. 取 msToken；有则写入 `params.msToken`，没有则删除该键。
4. 取浏览器特性，构造基础参数（`buildBaseParams`）。
5. 取钟差，用 ABogus 对**完整查询串**签名。
6. 默认附加 Argus webSign。
7. 经 `RequestGate` 排队，`fetch` 请求；`credentials: "include"` 携带实时 Cookie。
8. 用响应 `Date` 回填钟差；解析错误、限流、签名失效分别处理。

关键约束：

- **签名必须基于最终 URL 的完整查询串**（只缺 `a_bogus`），键顺序也要一致。`msToken`、`uifid`、`odin_tt` 都参与签名，不能剔除。
- `a_bogus` 的 `startTime` 与 webSign 的 `timestamp` 必须使用同一个钟差。
- 请求默认间隔由调用方通过 `gateInterval` 传入；`resolveSelfSecUid` 等交互链路默认 3–6 秒随机。

## 2. 凭据

### 2.1 Cookie

- 请求本身用 `credentials: "include"` 实时携带 Cookie。
- `savedCookie` 是快照，只用于 `NO_COOKIE` 门禁、msToken 兜底提取、UIFID/odin_tt 回退。
- `REFRESH_COOKIE` 通过 `chrome.cookies` 读取 `douyin.com` 全部 Cookie 并写回快照。

### 2.2 msToken

`getMsToken` 的来源顺序：

1. `chrome.storage.local.savedMsToken`，但必须带可信 `savedMsTokenSource`（`cookie` / `mssdk` / `page`）。
2. 浏览器 `bytedance.com` 的 `msToken` Cookie（页面 SDK 已签发的现成 token，优先复用）。
3. 浏览器 `douyin.com` 的 `msToken` Cookie。
4. `savedCookie` 字符串里的 `msToken=`。
5. 通过 mssdk 静态载荷兑换：先清 `bytedance.com` 旧值，POST `https://mssdk.bytedance.com/web/common`，再从 `bytedance.com` Cookie 读回新值。

> **权限约束**：msToken 的真实域是 `bytedance.com`，不是 `douyin.com`。Chrome 的 `chrome.cookies` API 会按 **Cookie 自身域** 做主机权限校验，只申请 `*://mssdk.bytedance.com/*` 读不到 `Domain=bytedance.com` 的 Cookie；`manifest.json` 必须包含 `*://*.bytedance.com/*`。只改查询参数（`domain` 换 `url`）无效。

Tab 模式还有一条不依赖 Cookie 权限的来源：`inject.js` 在 `stripSdkKeys` 之前从页面请求 query 旁路捕获 `msToken`，经 `PUSH_MSTOKEN` 落库为 `source: "page"`（`MsTokenPush` → `MsTokenPusher`）。打开抖音页面即可刷新，Cookie 读取被三方 Cookie 策略拦截时也可用。

手动 `REFRESH_MSTOKEN` 会先尝试重新读取/兑换；若失败，保留上次可信 token（`cookie` / `mssdk` / `page`），不会把页面已捕获的值清空。无 token 的负缓存 TTL 为 60 秒，避免一次失败锁死整个 SW 生命周期。

没有可信 token 时**省略 msToken**，不再生成随机值；严格端点（listcollection）不认随机值。

### 2.3 webid

`getWebId` 顺序：

1. 浏览器 `douyin.com` 的 `webid` Cookie；若与 `savedWebId` 不同则同步快照。
2. `savedWebId`。
3. 调 `WEBID_API` 申请新 webid，写回 `chrome.storage.local` 并种回 `douyin.com` Cookie。

签名被拒且 `argus_security_code = web_id_sign_invalid` 时，`refreshWebIdChain()` 单飞刷新一次 webid，再用新值重试同一条请求。

### 2.4 UIFID / odin_tt

必须来自**当前登录会话**的 Cookie；签名正确但会话参数不一致会得到 403 `sign invalid`。

- 一次 `chrome.cookies.getAll({domain:"douyin.com"})` 读取三个身份 Cookie（webid / UIFID / odin_tt），内存镜像缓存。
- `cookies.onChanged` 对三个键精确失效；换号/轮换后下一次请求立即读到新值。
- `savedCookie` 只在 jar 缺值时作快照回退。

### 2.5 浏览器特性

`getFeatures()` 合并两份来源：

1. 页面注入采集的 `browserFeatures`（更真实，含 Canvas 等）。
2. SW 本地纯算 `computeLocalBrowserFeatures()` 补齐缺失字段。

`buildBaseParams` 要求以下字段齐全，缺任一抛 `NO_BROWSER_FEATURES`（带缺失字段提示）：

`userAgent`、`platform`、`browserLanguage`、`browserName`、`browserVersion`、`engineName`、`osName`、`cpuCoreNum`、`deviceMemory`、`screenWidth`、`screenHeight`。

不再用 `cpu=8 / 1536x864 / Edge 149` 这类硬编码默认值伪造指纹。

### 2.6 钟差

- 不做联网校时；从每个 API 响应的 `Date` 头学习，往返中点估算本机时刻。
- 1 秒内的抖动忽略；偏移变化 ≥1 秒才更新；每 60 秒落 `chrome.storage.session.clockSkew`。
- 403 时若新偏移与签名时相差 ≥1 秒，自动用新偏移重打一次。

## 3. 签名

### 3.1 ABogus

- `identity/crypto.js` 提供纯 JS 实现（MD5、HMAC、AES、GZIP、ABogus）。
- 输入：完整查询串、HTTP 方法、钟差、浏览器特性（UA/platform 等）。
- 输出：`a_bogus` 参数。

内部算法链（参考 TikTokDownloader，无需改动时不要重写）：

| 步骤 | 算法 |
|---|---|
| params / method 摘要 | SM3(SM3(value + "cus")) → 32 字节 |
| UA 编码 | RC4（key `\x00\x01\x0e`）→ 自定义 Base64 → SM3 → 32 字节 |
| 组装 | `list_4` 模板 + 时间戳 + 三码 + browserInfo |
| 二次加密 | RC4（key `"y"`）→ `string_2`，拼 12 字符随机 `string_1` |
| 输出 | 自定义 Base64（字母表 s4） |

### 3.2 Argus webSign

默认开启（`options.webSign !== false`）：

```
sig = md5(uifid + "_" + tsSec + "_" + SALT + "_" + 待签查询串)
待签查询串 = 最终 query 去掉 x-secsdk-web-signature 自身（含 a_bogus 与 timestamp）
```

同时携带：

- query：`timestamp`、`x-secsdk-web-signature`
- header：`uifid`、`x-secsdk-web-signature`、`x-secsdk-web-expire`

`SALT` 在 `CONFIG.WEB_SIGN_SALT`。服务端验 `a_bogus` 时会剥离整个签名族键，所以无策略端点多带无害；被强制 webSign 的端点（listcollection 常驻、aweme/post 间歇）缺了会 403 `Signature Not Found`。

### 3.3 签名顺序

1. `buildBaseParams` 生成基础参数。
2. 加 msToken。
3. 序列化为查询串 `qs`（不含 a_bogus）。
4. 用 `qs` 签 a_bogus。
5. 拼 `a_bogus`，再按需拼 `timestamp` / webSign。
6. 发请求。

任何一步调换顺序都会导致签名与服务端重算不一致。

## 4. DNR 规则

动态规则在 `onInstalled` / `onStartup` 写入，ID 1–7（无 6）：

| ID | 匹配 | 动作 | 目的 |
|---|---|---|---|
| 1 | `douyinvod.com`（media/image/xhr） | set `Referer`、`Origin` 为抖音 | 允许扩展/页面跨域取视频 |
| 2 | `douyinpic.com`（image/xhr） | set `Referer` | 允许取图 |
| 3 | `||douyin.com/aweme/v1/web/`（xhr/other，排除抖音页面发起） | 移除 `Sec-Fetch-*`、`Origin`、`Accept-Language`；`Accept-Encoding: gzip, deflate`；set `Referer` | 把 SW 跨域请求伪装成页面同源 |
| 4 | `listcollection` | 补同源 `Sec-Fetch-*`、`Accept-Language`、`Referer` | 收藏列表端点要求同源元数据 |
| 5 | `collect` | 同上 | 收藏/取消收藏端点要求同源元数据 |
| 7 | `mssdk.bytedance.com`（排除抖音页面） | set `Origin`、`Referer` | 让 SW 的 msToken 兑换通过服务端校验 |

规则 4/5 的 `priority = 2`，覆盖规则 3 的移除动作。**绝不能给 4/5 设置 `Origin`**：真实同源请求不带 Origin，设置了会被 WAF 拦截。

## 5. 端点

| 业务 | 方法 | 路径 | 关键参数 |
|---|---|---|---|
| 关注列表 | GET | `/aweme/v1/web/user/following/list` | `sec_user_id`、`max_time`/`count`；不传 `user_id`（归属由 Cookie 决定） |
| 作者档案 | GET/POST | `/aweme/v1/web/user/profile/other/` | `sec_user_id`（sec_uid）或 `user_id`（数字 uid） |
| 点赞列表 | GET | `/aweme/v1/web/aweme/favorite/` | `sec_user_id`、`max_cursor`、`count=20` |
| 收藏列表 | POST | `/aweme/v1/web/aweme/listcollection/` | 空 body 或分页参数 |
| 作品详情 | GET | `/aweme/v1/web/aweme/detail/` | `aweme_id` |
| 作者作品 | GET | `/aweme/v1/web/aweme/post/` | `sec_user_id`、`max_cursor`、`count` |
| 点赞/取消 | POST | `/aweme/v1/web/commit/item/digg/` | body `aweme_id=&item_type=0&type=0/1` |
| 收藏/取消 | POST | `/aweme/v1/web/aweme/collect/?aid=6383` | body `action=0/1&aweme_id=&aweme_type=0` |
| uid → sec_uid | POST | `/aweme/v1/web/im/user/info/` | body `sec_user_ids:[sec_uid]`；只认 sec_uid |
| 抖音号 → 主页 | GET | `/web/api/v2/user/info/` | `unique_id`；免签免 Cookie，未登录可用 |

`profile/other` 传数字 uid 时必须用 `user_id`，传 `sec_user_id` 会报 `UserId不合法`。`/web/api/v2/user/info/` 响应 `user_info.sec_uid` 即主页路径；`status_code=5` 表示查无此号；该接口不返回数字 uid。

点赞端点除 ABogus/webSign 外还要求 `bd-ticket-guard-*` 与 `x-tt-session-dtrait`，见下一节。

## 6. 点赞签名材料（favorite-guard）

### 6.1 为什么需要

`commit/item/digg` 端点额外校验：

- `bd-ticket-guard-client-data`：用 `ecdh_key` 对 `ticket=<ticket>&path=<path>&timestamp=<ts>` 做 HMAC-SHA256，再 base64 包成 JSON。
- `x-tt-session-dtrait`：页面 DTraitSDK 生成的会话指纹密文，目前仍从页面抓取复用。

### 6.2 材料来源

材料有两条采集路径：

1. **页面就绪主动推送**：打开/刷新抖音标签页后，页面侧（`GuardPush`）等到 `s_sdk_sign_data_key` 与首个 `d0_` dtrait 齐备，就推一次 `PUSH_FAVORITE_GUARD`；background 用与手动刷新相同的归一化/派生/落库路径写入。每次页面加载最多推一次，旧标签页的过期 dtrait（`dtraitAt` 更小）不会覆盖更新的一次捕获。
2. **手动/惰性拉取**：设置页「刷新全部」走 `REFRESH_FAVORITE_GUARD` → `favorite-guard.capture()` 经 `tabBridge` 取 `CAPTURE_FAVORITE_GUARD`；独立模式点赞请求在材料超过 10 分钟 TTL 时也会自动复采。

两条路径取同一批字段：

- `localStorage.s_sdk_sign_data_key`（ticket、ts_sign、ecdh_key、client_cert、私钥等）
- `s_sdk_cert_key`
- 服务端 cert
- 最近的 `x-tt-session-dtrait` 与 `x-secsdk-csrf-token`

落库字段是安全子集，**不落 `private_key`**。刷新失败继续用旧材料，完全缺失才报错。

`material-derive.js` 支持从 `private_key` + 服务端 cert 推导 `ecdh_key`，从 `s_sdk_crypt_sdk.ec_publicKey` 推导 `client_cert`；纯算只用于补缺/校验，默认仍走捕获。

### 6.3 现签

`headersFor(path)` 每次请求：

1. 取材料；
2. 用当前秒 + 钟差生成 `timestamp`；
3. 拼 `ticket=...&path=...&timestamp=...`；
4. HMAC-SHA256，base64；
5. 生成 `bd-ticket-guard-client-data`（JSON：`ts_sign`、`req_content`、`req_sign`、`aes_sign_safari`、`timestamp`、`t_trust`）；
6. 附加 `bd-ticket-guard-ree-public-key`、`bd-ticket-guard-version: 2`、`bd-ticket-guard-web-sign-type: 1`、`bd-ticket-guard-web-version: 2`、`x-tt-session-dtrait`、`x-secsdk-csrf-token`。

### 6.4 收藏端点的密钥

收藏/取消收藏只需要 `bd-ticket-guard-ree-public-key`：

- `getSecurityKey({ allowCapture })` 先读已落库材料；
- 缺失且允许捕获时触发一次页面采集；
- 返回值去掉 `pub.` 前缀。

## 7. 错误与排查

| 现象 | 原因 | 处理 |
|---|---|---|
| `NO_COOKIE` | `savedCookie` 为空 | 打开抖音页面刷新，或设置里刷新 Cookie |
| `NO_BROWSER_FEATURES` | 缺关键指纹字段 | 打开抖音页面刷新；确认 `system.display` 权限 |
| `HTTP 403: ... sign invalid` | 签名/会话参数不一致 | 先检查钟差自动重试；再检查 UIFID/odin_tt 是否来自当前会话 |
| `HTTP 403: Signature Not Found` | 缺 webSign | 确认默认 webSign 未关闭；检查 `WEB_SIGN_SALT` 是否轮换 |
| `web_id_sign_invalid` | webid 失效 | 客户端会自动刷新 webid 并重试一次 |
| 空 body → `RATE_LIMITED` | 限流/风控 | 任务层退避重试；连续 3 次熔断 |
| `API_ERROR(2096)` | 业务风控 | 停止该批，稍后再试；不要连续重试 |
| `NO_SIGN_KEY` / `NO_CERT_KEY` / `NO_DTRAIT` / `NO_FAVORITE_GUARD` | 页面还没产生点赞材料，或材料完全不可用 | 打开抖音页面刷新，或手动点赞一次 |
| `mssdk` 兑换失败 | Origin/Referer 未改写 | 确认 DNR 规则 7 已安装 |

## 8. 独立模式的能力边界

- 不需要抖音标签页，但**首次使用前仍建议打开一次抖音页面**：页面加载会自动采集浏览器指纹，并在材料就绪后推送点赞签名材料（无需手动刷新）。
- 页面结构变化不影响请求；但端点/签名策略变化需要更新 `crypto.js` / `WEB_SIGN_SALT` / 材料字段。
- 关注、点赞、收藏、详情、作者作品、点赞/收藏状态、取消点赞/收藏都有独立实现。
- Tab 模式独有的页面状态诊断（`GET_SECURITY_STATUS`）在独立模式不适用。
