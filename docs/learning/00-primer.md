# 00 · 给嵌入式开发者的 Web 扩展入门

> 如果你只写过一点上位机和单片机，先读这篇。它不追求 Web 前端完整体系，只补看懂本项目所需的最小概念。
>
> 最后对照：2026-12-10 工作区源码。

## 0. 先建立一个类比

| 嵌入式/上位机 | 这个项目里的对应物 |
|---|---|
| 显示缓冲区 / 控件树 | DOM |
| 重新计算控件坐标 | layout / reflow |
| 刷屏 | paint / composite |
| 定时器中断 | `requestAnimationFrame` |
| 外部 Flash + 文件系统 | IndexedDB |
| 一次带协议的串口事务 | `fetch` / XHR |
| 协议栈中间改包头 | DNR（`declarativeNetRequest`） |
| 后台任务/中断服务程序 | Service Worker |
| 进程间消息 | `chrome.runtime.sendMessage` |

这些类比不精确，但足够帮你先读懂调用链。

## 1. 扩展不是一个程序，是四个上下文

```text
抖音页面主世界 inject.js
        ↕ DOM CustomEvent
抖音页面隔离世界 content.js
        ↕ chrome.runtime
Service Worker background/
        ↕ chrome.runtime
管理页 options/
```

| 上下文 | 能做什么 | 不能做什么 |
|---|---|---|
| `inject.js` | 改页面 DOM、hook 页面 `fetch`/XHR、读页面 JS 对象 | 不能用 `chrome.*` |
| `content.js` | 用 `chrome.runtime`、操作 DOM、缓存消息 | 不能直接调用页面里的 JS 函数 |
| `background/` | 写 IndexedDB、读写 `chrome.storage`、发独立请求、管任务 | 没有页面 DOM |
| `options/` | 管理页 UI、消息请求数据 | 不直接写库 |

关键点：`inject.js` 和 `content.js` 虽然操作同一个页面 DOM，但运行在**不同的 JS 世界**。它们不能直接互相调用函数，只能通过 `document.dispatchEvent(new CustomEvent(...))` 传消息。

Service Worker 不是“永远常驻”的后台进程：MV3 会在空闲时回收它。所以任务状态只放内存、页面关闭就取消任务，不是偷懒，而是生命周期约束。

## 2. DOM 和渲染：为什么 DOM 多了会卡

浏览器大致分几步：

```text
HTML → DOM 树 → 样式计算 → 布局（算坐标/尺寸）→ 绘制 → 合成
```

- **DOM 节点多**：布局、样式、事件、内存都按节点数增长。
- **读几何**：`getBoundingClientRect()`、`offsetWidth` 会迫使浏览器立刻完成一次布局，这叫强制同步布局。滚动热路径上逐项读，会把主线程拖死。
- **写几何**：改宽高、padding、字体也会让布局失效。
- **rAF**：`requestAnimationFrame(cb)` 让回调在下一帧绘制前执行，适合做动画/分帧任务。
- **IntersectionObserver**：浏览器告诉你“某个元素进入/离开了某个区域”，不需要你逐项算坐标。项目用它做填充圈、卸载圈、封面可见性。
- **`content-visibility: auto`**：能减少屏外绘制，但节点仍在 DOM 里；不能替代“活动 DOM 上限”。

这就是虚拟网格的起点：**不要试图让浏览器布局一万张卡，只让活动 DOM 维持在几百张**。

## 3. 存储：localStorage、chrome.storage、IndexedDB

| 存储 | 特点 | 本项目用途 |
|---|---|---|
| `localStorage` | 同步、小容量、按页面源隔离 | 管理页主题/外观偏好 |
| `chrome.storage.local` | 异步、扩展级、可跨页面 | 配置、Cookie 快照、凭据、模式开关 |
| IndexedDB | 异步、大容量、事务、索引 | 六域业务数据 |

IndexedDB 几个词：

- **object store**：类似一张表；
- **keyPath**：主键字段，例如 `awemeId`；
- **index**：按某个字段排序的索引，例如 `groupId_savedAt_id`；
- **transaction**：一组读写要么一起成功，要么一起失败；
- **cursor / keyset**：从某个索引位置继续读，不需要 `getAll()` 全表加载。

项目里的分页不是 `SELECT * WHERE groupId=? ORDER BY savedAt` 的全表扫描，而是走 `groupId_savedAt_id` 索引的游标读。这是“大数据量切组不卡”的底层原因之一。

## 4. 网络：fetch 和 XHR 到底是什么

### 4.1 一次 HTTP 请求

```text
方法 + URL + 请求头 + 请求体
        ↓
服务器
        ↓
状态码 + 响应头 + 响应体
```

和串口协议类似：不只是“发一串字节”，还有方法、头部、Cookie、来源、签名。抖音服务端会检查：

- Cookie 里的登录身份；
- `Referer` / `Origin` / `Sec-Fetch-*` 像不像页面发的；
- query 里的 `a_bogus` / `x-secsdk-web-signature` 签名；
- 请求频率。

### 4.2 fetch

```js
const resp = await fetch(url, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload),
  credentials: "include",
});
if (!resp.ok) throw new Error("HTTP " + resp.status);
const data = await resp.json();
```

特点：

- 基于 Promise，能 `await`；
- 提供 `Request`/`Response`/`Headers`/流；
- 用 `AbortController` 取消；
- **HTTP 4xx/5xx 不会自动 reject**，要自己检查 `resp.ok`；
- 默认没有上传进度。

### 4.3 XHR

```js
const xhr = new XMLHttpRequest();
xhr.open("GET", url);
xhr.onload = () => { /* xhr.status, xhr.responseText */ };
xhr.onerror = () => { /* 网络错误 */ };
xhr.send();
```

特点：

- 事件回调式，比 fetch 老；
- 有 `upload.onprogress`，历史上适合上传进度；
- 页面里的老 SDK/签名库可能仍用它。

### 4.4 为什么项目里两者都有

- `inject.js` 同时 hook `window.fetch` 和 `XMLHttpRequest.prototype`：因为抖音页面可能用任意一种发 API 请求，签名捕获必须覆盖两条路。
- Tab 模式让页面自己发请求，扩展在旁边捕获签名材料；页面用 fetch 还是 XHR，扩展都要能接住。
- 独立模式在 Service Worker 里用 `fetch` 直连，不经过页面。

### 4.5 CORS 和“禁止头”

CORS 是浏览器限制“网页能不能读取跨源响应”。扩展有 host 权限时，后台请求的跨域行为和普通网页不完全一样，但服务端仍会校验 `Origin`/`Referer`/`Sec-Fetch-*`。

更麻烦的是 **forbidden headers**：浏览器不允许 JS 的 `fetch` 随便设置 `Referer`、`Origin`、`Cookie` 等头。Service Worker 发出的请求，`Origin` 还是 `chrome-extension://...`，和抖音页面不同源。

这就是 DNR 存在的原因。

## 5. DNR：声明式网络规则

DNR 全称 `declarativeNetRequest`，是 Chrome MV3 的扩展 API：你向浏览器声明一组规则，浏览器在发请求前自动匹配并执行，不需要你写每请求的 JS 中间件。

一条规则大致长这样：

```js
{
  id: 3,
  priority: 1,
  condition: {
    urlFilter: "||douyin.com/aweme/v1/web/",
    resourceTypes: ["xmlhttprequest", "other"],
    excludedInitiatorDomains: ["www.douyin.com", "douyin.com"]
  },
  action: {
    type: "modifyHeaders",
    requestHeaders: [
      { header: "Origin", operation: "remove" },
      { header: "Referer", operation: "set", value: "https://www.douyin.com/" }
    ]
  }
}
```

三个核心字段：

- **condition**：匹配哪些 URL、资源类型、发起方；
- **action**：匹配后做什么，常见有 `block`、`redirect`、`modifyHeaders`、`allow`；
- **priority**：多条规则冲突时谁生效。

本项目的规则在 `background/core.js` 的 `DNR_RULES`，由 `background/main.js` 的 `setupDeclarativeNetRequest()` 用 `chrome.declarativeNetRequest.updateDynamicRules()` 注册：

| 规则 | 作用 |
|---|---|
| 1 | 给 `douyinvod.com` 的视频/图片请求补 `Referer`/`Origin` |
| 2 | 给 `douyinpic.com` 的图片请求补 `Referer` |
| 3 | 剥离扩展发起的抖音 API 请求的 `Sec-Fetch-*`/`Origin` 等，伪装页面同源 |
| 4/5 | 给 `listcollection`/`collect` 这两个 POST 端点恢复同源 fetch 头，priority 2 覆盖规则 3 |
| 7 | 给 `mssdk.bytedance.com` 的 msToken 兑换改 `Origin`/`Referer` |

规则 4/5 只补 `Sec-Fetch-*`、`Referer` 等，**不补 `Origin`**：真实同源 POST 本来就不带 `Origin`，硬加会被 WAF 拦。这类细节要回源码看，不能靠“同源就补 Origin”的直觉。

DNR 不是签名，也不是代理：

- 它不能计算 `a_bogus`；
- 它不能读响应体；
- 它只在浏览器网络层改请求/响应头、拦截或重定向；
- 规则匹配和优先级由浏览器执行，扩展不参与每个请求。

查看当前动态规则：打开 Service Worker 检查视图，执行：

```js
chrome.declarativeNetRequest.getDynamicRules().then(console.log)
```

## 6. 异步：为什么代码里到处是 await

- **同步代码**：一条接一条，读完文件才往下走。会阻塞主线程。
- **回调**：`xhr.onload = () => {}`，事情完成后被调用。
- **Promise**：表示“未来会有结果”，用 `.then()` 或 `await` 取。
- **async/await**：写起来像同步，但遇到 `await` 会让出主线程，别的任务可以跑。
- **微任务**：Promise 回调排在当前任务末尾，优先于下一轮宏任务。
- **rAF**：在下一帧绘制前执行，适合分帧渲染。
- **AbortSignal**：取消一个异步操作；项目用它实现暂停/取消任务。

长任务之所以要 `checkpoint`，是因为 `await` 只在 await 点让出主线程；一个长循环里的 await 不一定能在用户点“暂停”时及时停在安全边界，必须显式检查暂停/取消。

## 7. 消息：两种通道

```text
页面主世界 inject.js
  ↕ document.dispatchEvent(CustomEvent)
隔离世界 content.js
  ↕ chrome.runtime.sendMessage
Service Worker
  ↕ chrome.runtime.sendMessage
管理页 options
```

- `CustomEvent`：同一页面的两个 JS 世界之间传数据；不能传函数。
- `chrome.runtime.sendMessage`：扩展页面/内容脚本 ↔ Service Worker；回调或 Promise 拿响应。
- **Port**：长连接，任务控制端口 `task-control` 用它；端口断开就知道页面关了。

消息里能传 JSON 可序列化的东西；不能传 DOM 节点、函数、类实例。

## 8. JS 语法小抄

读本项目最容易卡住的语法：

```js
class Foo {
  #bar = 0;        // # 是私有字段，不是注释
  #baz() {}        // 私有方法
}

const x = obj?.a?.b;       // 可选链：中间为空就返回 undefined
const y = value ?? 0;      // 空值合并：只有 null/undefined 才用默认值
const { a, b } = obj;      // 解构
const [first, ...rest] = arr;
const fn = (x) => x * 2;   // 箭头函数
for (const item of list) {} // 遍历可迭代对象
```

`#headTrim`、`#slots` 这些不是“宏”或“注释”，是类内部私有成员；读的时候当成普通变量即可。

## 9. 建议阅读顺序

```text
00-primer.md（本篇）
  ↓
01-save-work.md        一次保存，理解四层和消息
  ↓
02-scan-favorites.md   长任务、队列、分块写
  ↓
08-task-system.md      任务框架、暂停/取消、限流
  ↓
03-virtual-grid.md     活动 DOM、窗口、占位、探针
  ↓
05-group-switch.md     切组为什么快、旧数据怎么作废
  ↓
06-storage-indexes.md  索引、分页、合并、计数
  ↓
12-ui-shell.md         管理页、侧栏、详情、批量
  ↓
07-tab-mode.md         主世界、fetch/XHR、签名捕获
  ↓
04-signing.md          独立模式、ABogus、webSign、DNR
  ↓
09-import-export.md    分块备份、导入对账
  ↓
10-review.md           随机回顾、reviewSeen
  ↓
11-performance-playbook.md  优化总表、代价与测量

13-glossary.md 随时查术语
```

## 10. 你问的四个问题，分别在哪

| 问题 | 先读 | 再读 |
|---|---|---|
| 大数据量网格滚动为什么不卡 | 本篇 §2 | [03-virtual-grid.md](./03-virtual-grid.md) |
| 大数据量切换分组为什么不卡 | 本篇 §3 | [05-group-switch.md](./05-group-switch.md) |
| DNR 规则是什么 | 本篇 §4–5 | [04-signing.md](./04-signing.md) 的传输上下文 |
| fetch 和 XHR 是什么 | 本篇 §4 | [../06-tab-mode.md](../06-tab-mode.md)、[04-signing.md](./04-signing.md) 的请求链路 |
