# 07 · Tab 模式：页面里到底发生了什么

> 前置：[00-primer.md](./00-primer.md) 的四个上下文、fetch/XHR 两节。
>
> 最后对照：2026-12-10 工作区源码。

## 1. 一句话

Tab 模式不是“扩展自己发请求”，而是：

```text
扩展让抖音页面自己发请求 → 扩展在旁边偷看/复用页面的签名能力
```

代价是必须有一个打开的抖音标签页，而且页面得先“走过”对应端点。

## 2. 为什么要绕到页面里

抖音 API 不只校验 Cookie，还校验：

- `a_bogus` / `x-secsdk-web-signature` 等签名；
- `Referer` / `Origin` / `Sec-Fetch-*` 等请求头；
- 设备指纹、`msToken`、`uifid`、`webid`；
- 请求频率。

这些签名算法在页面 JS 里，扩展的 Service Worker 里没有同一套运行环境。与其在扩展里重写一套随时会过期的算法，不如让页面用它自己的 `fetch`/XHR 发请求。

## 3. 两个 JS 世界：为什么不能直接调用

```text
页面主世界（inject.js）
  ├─ 能改 window.fetch / XMLHttpRequest
  ├─ 能读页面 JS 对象、React fiber
  └─ 不能用 chrome.*

页面隔离世界（content.js）
  ├─ 能用 chrome.runtime
  ├─ 能操作 DOM
  └─ 不能直接调用主世界的函数
```

两个世界像同一块板子上的两个核：共享外设（DOM），但变量空间不共享。只能通过 `document.dispatchEvent(new CustomEvent(...))` 传消息。

所以注入链是：

```text
manifest content_scripts
  → content/content.js（隔离世界，document_start）
      → 创建 <script src="chrome-extension://.../content/inject.js">
          → inject.js（主世界）
```

`inject.js` 不能访问 `chrome.*`；它把捕获结果用 DOM 事件发给 `content.js`，再由 `content.js` 用 `chrome.runtime` 发给 background。

## 4. `inject.js` 的五个子系统

### 4.1 SignatureCapture：只偷参数，不偷签名

它按端点缓存页面真实请求的查询参数：

| 缓存键 | 端点 |
|---|---|
| `following` | 关注列表 |
| `profile` | 作者档案 |
| `post` | 作者作品 |
| `collection` | 收藏列表 |
| `favorite` | 点赞列表 |
| `detail` | 作品详情 |

缓存前会剥掉两类键：

- **SDK 键**：`a_bogus`、`timestamp`、`x-secsdk-web-signature`、`msToken`、`verifyFp`、`fp`、`uifid`；
- **分页键**：`offset`、`count`、`cursor*`、`max_*`、`min_*`。

只保留业务/环境参数，例如 `device_platform`、`aid`、`sec_user_id`。

### 4.2 为什么不能复用捕获的签名

这是最容易讲错的地方：

```text
错误：把上次捕获的 x-secsdk-web-signature 原样塞进新请求
结果：页面的 fetch 包装器以为“已经签过了”，不再重签
服务端：签名过期/不匹配 → 403
```

正确做法是**只合并业务参数，让页面包装器重新签名**。签名不是静态 token，它和 URL、时间、请求体、浏览器环境绑定。

### 4.3 GuardCapture：顺手记录请求头

被动记录页面请求头里的：

- `x-tt-session-dtrait`（只接受 `d0_` 前缀、抖音主站 URL）；
- `x-secsdk-csrf-token`。

这些材料供独立模式的点赞/取消使用。抓头失败不影响页面请求。

### 4.4 ApiClient：页面内请求统一出口

ApiClient 的页面内请求都走：

```js
window.fetch(url, { _dyInternal: true, ... })
```

`_dyInternal` 是给 hook 看的标记：**这是扩展自己发的，不要再捕获**，否则递归。

统一处理：

- 合并设备参数、捕获参数；
- 超时；
- 外部 `AbortSignal`；
- 空 body → `RATE_LIMITED`；
- `status_code != 0` → `API_ERROR`。

### 4.5 点赞/收藏状态设置必须走 XHR

这是项目里一个很具体的坑：

- `a_bogus` 与 XHR 原型链绑定；
- 用 fetch 路径设置点赞/收藏状态，签名会被拒；
- 所以 `ReactionHandler.#postOne` 用 `XMLHttpRequest`，带 `withCredentials`、`bd-ticket-guard-ree-public-key` 等材料。

也就是说，“fetch 更现代”不等于“所有请求都该用 fetch”。要看服务端认哪条签名路径。

## 5. content.js 的消息桥

`ContentBridge` 把 background 消息映射成页面事件：

```text
background: FETCH_WORK_DETAIL
  → page: DY_FETCH_WORK_DETAIL_REQUEST
  → inject.js 发请求
  → page: DY_FETCH_WORK_DETAIL_RESULT
  → content.js 回 background
```

关键约定：

- 每条请求带唯一 `requestId`；
- 结果事件只回匹配的 `requestId`；
- 超时先摘 listener，再回 `{ ok:false, error:"TIMEOUT" }`；
- 长任务在 `inject.js` 侧登记 `TaskController`，`CANCEL_REQUEST` 可以精确中断在途页。

这像一个带序号的应用层协议：请求和响应必须配对，不能靠“全局最后一个结果”。

## 6. 按钮注入与状态缓存

`ButtonInjector` 在播放器右侧注入“保存”按钮：

- `MutationObserver` 监听 `.basePlayerContainer`，防抖 100ms；
- 连续未命中按 100/250/500ms 退避，2s 兜底补扫；
- 从 React fiber 找 `awemeInfo`；
- 点击派发 `DY_BUTTON_CLICK`，由 `WorkSaver` 处理。

按钮还承载角标：

- 作品域已存 → `is-work-saved`；
- 作者在候选域 → `is-author-candidate`；
- 状态查询按 `awemeId` 30 秒 TTL、200 条 LRU、in-flight 去重；
- 页面隐藏再可见时清空状态缓存，保证从管理页改完数据切回来立即刷新。

为什么需要 LRU/TTL？因为抖音页面会不断换卡，状态查询不能每次点击都发一条消息；但缓存太久又会显示旧状态。

## 7. Tab 模式的失败模式

| 错误 | 含义 | 处理 |
|---|---|---|
| `NO_DOUYIN_TAB` | 没有可用抖音标签页 | 打开/刷新抖音页面 |
| `NO_LISTENER` | 页面没有 content script 监听 | 刷新页面；检查扩展是否启用 |
| `NO_SIGNATURE` | 目标端点还没被页面请求过 | 先打开对应列表/详情，或切独立模式 |
| `TIMEOUT` | 页面请求超时 | 检查网络与页面 |
| `AUTH_FAILED` | 点赞/收藏 401/403 | 确认登录态 |
| `RATE_LIMITED` | 空 body | 任务层退避 |
| `EMPTY_RESPONSE` | 页面返回空 | 同上 |

Tab 模式的能力依赖页面“走过”端点。全新打开的抖音首页可能没有 `profile/other`、`listcollection` 的捕获；先打开一次作者主页/收藏页，或切独立模式。

## 8. 和独立模式的分工

| 能力 | Tab | 独立 |
|---|---|---|
| 关注/点赞/收藏列表 | 页面 fetch/XHR | SW 直连 + 签名 |
| 作品详情/作者作品 | 页面 fetch | SW 直连 |
| 点赞/取消 | 页面 XHR | favorite-guard + dtrait |
| 收藏/取消 | 页面 XHR | collect + ree key |
| 页面按钮/角标 | 独有 | 无 |
| 安全状态诊断 | 独有 | 无 |

一句话：**Tab 模式借页面的“手”，独立模式自己造“手”**。后者不依赖标签页，但需要自己维护签名、Cookie、指纹和 DNR。

## 9. 怎么调试 Tab 模式

1. 打开抖音页面，确认扩展已注入。
2. 在页面 Console 执行：

```js
window.__dyManagerFetchHooked
window.__dyManagerXhrHooked
```

两个都应为真。

3. 发一条 `GET_SECURITY_STATUS`，看：
   - `hooks.fetch` / `hooks.xhr` 是否安装；
   - 目标端点的 `captured` 是否为真；
   - `webSign` 是否存在。
4. 如果 `NO_SIGNATURE`：先在页面上打开一次对应列表/详情，让页面自己发一次真实请求。
5. 如果 403：看 `AUTH_FAILED` 还是签名过期；不要复用旧签名。

## 10. 自测：读完应该能回答

1. `inject.js` 为什么不能用 `chrome.runtime`？
2. 为什么捕获了签名却不能直接复用？
3. fetch 和 XHR 在这个项目里各自负责什么？
4. `requestId` 解决了什么问题？
5. 为什么点赞/收藏状态设置走 XHR，而不是 fetch？
6. `NO_SIGNATURE` 和 `AUTH_FAILED` 的处理有什么不同？

## 11. 代码索引

| 位置 | 作用 |
|---|---|
| `content/inject.js` | 主世界 hook、SignatureCapture、ApiClient、ButtonInjector |
| `content/content.js` | 隔离世界桥、CaptureCache、RecordStatus、WorkSaver |
| `background/identity/tab-bridge.js` | background → content 的请求转发 |
| `background/main.js` `#byMode` | Tab/独立模式分流 |
| `docs/06-tab-mode.md` | 契约型细节（消息表、端点、超时） |
