# 06 · Tab 模式

Tab 模式通过抖音页面自身的 `fetch`/`XHR` 发请求，复用页面的签名能力。它适合端点多、签名变化快、页面上下文重要的场景；代价是必须有一个打开的抖音标签页。

## 1. 注入链

```
manifest content_scripts
  content/content.js（隔离世界，document_start）
    └─ 创建 <script src="chrome-extension://.../content/inject.js">
         inject.js（主世界，能改 window.fetch / XMLHttpRequest）
```

- `content.js` 是唯一注册 `chrome.runtime.onMessage` 的内容脚本。
- `inject.js` 不能访问 `chrome.*`；它用 `document.dispatchEvent(new CustomEvent(...))` 与 `content.js` 交换数据。
- 扩展重载会在同一文档二次注入，`window.__dyManagerFetchHooked` / `__dyManagerXhrHooked` / `__dyManagerRecordStatusBound` 是防双注入守卫，必须保留。

## 2. inject.js 的五个子系统

### 2.1 SignatureCapture

按端点缓存页面真实请求的查询参数：

| 缓存键 | 端点 |
|---|---|
| `following` | `/aweme/v1/web/user/following/list` |
| `profile` | `/aweme/v1/web/user/profile/other/` |
| `post` | `/aweme/v1/web/aweme/post/` |
| `collection` | `/aweme/v1/web/aweme/listcollection/` |
| `favorite` | `/aweme/v1/web/aweme/favorite/` |
| `detail` | `/aweme/v1/web/aweme/detail/` |

只缓存业务与环境参数，不缓存签名值：

- `stripSdkKeys` 移除 `a_bogus`、`timestamp`、`x-secsdk-web-signature`、`msToken`、`verifyFp`、`fp`、`uifid`。
- `stripPageKeys` 移除 `offset`、`count`、`cursor*`、`max_*`、`min_*`。

`msToken` 在 `stripSdkKeys` 之前由 `MsTokenPush` 旁路捕获：只要 `/aweme/v1/web/` 请求 query 带 `msToken`，就节流派发 `DY_CAPTURE_MSTOKEN_PUSH`，由 `content.js` 转 `PUSH_MSTOKEN` 落库。它是页面当前会话正在使用的真 token，不依赖 `bytedance.com` Cookie 读取权限。

**捕获的签名不能复用。** 预塞旧 `x-secsdk-web-signature` 会让页面包装器认为“已签”，不再重签，服务端按过期签名拒绝。正确做法是只合并业务/环境参数，让页面 `fetch` 包装器注入新签名。

端点族兜底：`profile` 无专属捕获时按 `profile → following → post → favorite → collection` 取签名源；每一环都必须 `stripSdkKeys`。

### 2.2 GuardCapture

被动记录页面请求头里的：

- `x-tt-session-dtrait`（只接受 `d0_` 前缀、抖音主站 URL）
- `x-secsdk-csrf-token`

供 background 的独立模式点赞材料复用。抓头失败绝不影响页面请求。

`GuardCapture.readMaterials()` 把 localStorage 四项签名材料与最近 dtrait/csrf 拼成同一份快照，`CAPTURE_FAVORITE_GUARD` 响应与页面就绪推送共用该口径（推送流程见 [05](./05-independent-mode.md) 6.2）。

### 2.3 ApiClient

所有页面内请求都走 `window.fetch(..., { _dyInternal: true })`：

- `_dyInternal` 标记让 hook 跳过自己的请求，避免递归捕获。
- 统一合并设备参数、捕获参数、超时与外部 `AbortSignal`。
- 六个端点函数：详情、关注分页、作者档案、作者作品、点赞分页、收藏分页。
- 空 body 抛 `RATE_LIMITED`；`status_code != 0` 抛 `API_ERROR: status_code=X`。

**点赞/收藏状态设置走 XHR，不走 fetch。** `a_bogus` 与 XHR 原型链绑定，fetch 路径签名会被拒。`ReactionHandler.#postOne` 是唯一实现：

- POST `application/x-www-form-urlencoded; charset=UTF-8`
- `withCredentials = true`
- 带 `bd-ticket-guard-ree-public-key`（页面 `localStorage` 的 `s_sdk_cert_key`，去 `pub.` 前缀）
- 401/403 → `AUTH_FAILED`

### 2.4 SecurityStatus

`GET_SECURITY_STATUS` 返回：

```js
{
  key,                    // 收藏安全密钥
  keyUpdatedAt,
  signatures: {
    following/profile/post/collection/favorite/detail: {
      value,               // 剥离 SDK 键后的参数串
      updatedAt,
      captured,
      webSign              // 捕获里是否含 x-secsdk-web-signature
    }
  },
  hooks: { fetch, xhr }
}
```

这是诊断“为什么 Tab 模式取不到数”的主要依据：端点未捕获、hook 未安装、webSign 策略变化都会在这里体现。

### 2.5 ButtonInjector

在播放器右侧 `xg-right-grid` 注入“保存”按钮：

- `MutationObserver` 监听 `.basePlayerContainer`，防抖 100ms；连续未命中按 100/250/500ms 退避，2s 兜底补扫。
- 注入后用 `align-self: center` 做基线居中，再量同排原生图标可见图形（`svg/img`）的垂直中心，以内联 `top` 补齐差值（搜索页原生图标比 40px 行几何中心低约 5px）。
- 从 React fiber 找 `awemeInfo`；找不到再向上找容器 fiber。
- 按钮点击派发 `DY_BUTTON_CLICK`，由 `WorkSaver` 处理。
- 按钮还承载记录状态角标：
  - 作品域已存 → `is-work-saved`
  - 作者在候选域 → `is-author-candidate`
  - 状态查询按 `awemeId` 30 秒 TTL、200 条 LRU、in-flight 去重。
- 页面隐藏再可见时清空状态缓存，保证从管理页改完数据切回来立即刷新。

## 3. 消息桥

`content.js` 的 `ContentBridge` 把 background 消息映射成页面事件：

| background 消息 | 页面请求事件 | 页面结果事件 | 超时 |
|---|---|---|---|
| `FETCH_WORK_DETAIL` | `DY_FETCH_WORK_DETAIL_REQUEST` | `DY_FETCH_WORK_DETAIL_RESULT` | 由消息传入 |
| `FETCH_FOLLOWING_PAGE` | `DY_FETCH_FOLLOWING_PAGE_REQUEST` | `DY_FETCH_FOLLOWING_PAGE_RESULT` | 由消息传入 |
| `FETCH_PROFILE_OTHER` | `DY_FETCH_PROFILE_OTHER_REQUEST` | `DY_FETCH_PROFILE_OTHER_RESULT` | 由消息传入 |
| `FETCH_WORKS_PAGE` | `DY_FETCH_WORKS_PAGE_REQUEST` | `DY_FETCH_WORKS_PAGE_RESULT` | 内容侧监听 60s（背景 30s 已判无效） |
| `FETCH_FAVORITES_PAGE` | `DY_FETCH_FAVORITES_PAGE_REQUEST` | `DY_FETCH_FAVORITES_PAGE_RESULT` | 由消息传入 |
| `FETCH_COLLECTION_PAGE` | `DY_FETCH_COLLECTION_PAGE_REQUEST` | `DY_FETCH_COLLECTION_PAGE_RESULT` | 由消息传入 |
| `SET_ONE_FAVORITES` / `CANCEL_ONE_FAVORITES` | `DY_SET_ONE_FAVORITES_REQUEST` / `DY_CANCEL_ONE_FAVORITES_REQUEST` | 对应 `*_RESULT` | 30s |
| `SET_ONE_COLLECTION` / `CANCEL_ONE_COLLECTION` | 对应 `*_REQUEST` | 对应 `*_RESULT` | 30s |
| `GET_SECURITY_STATUS` | `DY_GET_SECURITY_STATUS_REQUEST` | `DY_GET_SECURITY_STATUS_RESULT` | 5s |
| `REQUEST_CAPTURE_BROWSER_FEATURES` | `DY_REQUEST_BROWSER_FEATURES` | `DY_CAPTURE_BROWSER_FEATURES_REFRESH` | 10s |
| `CAPTURE_FAVORITE_GUARD` | `DY_CAPTURE_FAVORITE_GUARD_REQUEST` | `DY_CAPTURE_FAVORITE_GUARD_RESULT` | 8s |
| `CANCEL_REQUEST` | `DY_CANCEL_REQUEST` | — | — |

约定：

- 每条请求带唯一 `requestId`；结果事件只回匹配的 `requestId`。
- 超时先摘 listener，再回 `{ ok:false, error:"TIMEOUT" }`。
- 长任务（作者作品分页、关注/点赞/收藏分页、取消）在 `inject.js` 侧登记 `TaskController`，可通过 `CANCEL_REQUEST` 精确中断在途页。
- 反向推送：页面 `DY_CAPTURE_FAVORITE_GUARD_PUSH` → `content.js` 的 `GuardPusher` → `PUSH_FAVORITE_GUARD`（无 `requestId`，用于打开抖音页后自动刷新签名材料）。
- 反向推送：页面 `DY_CAPTURE_MSTOKEN_PUSH` → `content.js` 的 `MsTokenPusher` → `PUSH_MSTOKEN`（无 `requestId`，用于把页面请求 query 里的真 msToken 落库）。

## 4. content.js 的职责

| 模块 | 职责 |
|---|---|
| `ContentBridge` | 消息 ↔ 页面事件；`CANCEL_REQUEST` 精确中断 |
| `GuardPusher` | 页面材料就绪推送：`DY_CAPTURE_FAVORITE_GUARD_PUSH` → `PUSH_FAVORITE_GUARD` |
| `MsTokenPusher` | 页面 msToken 旁路推送：`DY_CAPTURE_MSTOKEN_PUSH` → `PUSH_MSTOKEN` |
| `CaptureCache` | 页面捕获作品 LRU（200 条，裁到 150），按 `awemeId` 补全保存信息 |
| `RecordStatus` | 状态查询 30s TTL、200 条 LRU、in-flight 去重；保存/候选成功即时回写 |
| `WorkSaver` | 点击保存：补视频链接 → `SAVE_WORKS` → toast + 本地缓存标记 |
| `CandidateSaver` | Ctrl/Cmd+点击保存按钮 → `IMPORT_CANDIDATE`，按 secUid 去重 |
| `Toast` | 顶部轻提示；尺寸与管理页 `.toast` 保持一致 |

保存流程的特殊点：

- 页面 fiber 可能缺视频直链；缺链时先请求一次详情，最多等 5s。
- `SAVE_WORKS` 响应里的 `added > 0` 决定“已保存”还是“作品已在作品域”的文案。
- 保存成功后 `RecordStatus.markSaved` 立即把角标改为已存。

## 5. Tab 模式的失败模式

| 错误 | 含义 | 处理 |
|---|---|---|
| `NO_DOUYIN_TAB` | 没有可用的抖音标签页 | 打开/刷新抖音页面 |
| `NO_LISTENER` | 页面没有 content script 监听（未注入/被禁用） | 刷新页面；检查扩展是否在该标签页启用 |
| `TAB_QUERY_FAILED` | `chrome.tabs.query` 失败 | 重试；检查 tabs 权限 |
| `NO_SIGNATURE` | 目标端点还没被页面请求过，捕获为空 | 在页面打开对应列表/详情，或改用独立模式 |
| `TIMEOUT` | 页面请求超时 | 检查网络与页面是否卡死 |
| `AUTH_FAILED` | 点赞/收藏端点 401/403 | 确认登录态；必要时刷新页面 |
| `RATE_LIMITED` | 空 body | 任务层退避；避免高频 |
| `EMPTY_RESPONSE` | 页面返回空 | 同上 |

**Tab 模式的能力依赖于页面先“走过”该端点。** 全新打开的抖音首页可能没有 `profile/other`、`listcollection` 的捕获；此时先打开一次对应页面（作者主页/收藏页），或切独立模式。

## 6. 与独立模式的分工

| 能力 | Tab | 独立 |
|---|---|---|
| 关注列表 | 页面 fetch | 直连 + ABogus |
| 点赞列表 | 页面 fetch | 直连 + ABogus |
| 收藏列表 | 页面 POST | 直连 + webSign |
| 作品详情 / 作者作品 | 页面 fetch | 直连 + ABogus |
| 点赞/取消 | 页面 XHR | favorite-guard + dtrait |
| 收藏/取消 | 页面 XHR | collect + ree key |
| 页面按钮/角标 | 独有 | 无 |
| 安全状态诊断 | 独有 | 无 |

新增 Tab 能力时的最低要求：

1. `inject.js` 的 `CAPTURE_FIELDS` / `API` 加端点；
2. `ApiClient` 加请求函数；
3. `content.js` 的 `BRIDGE` 加映射；
4. `background/identity/tab-bridge.js` 加转发方法；
5. 在 03 分册登记消息。
