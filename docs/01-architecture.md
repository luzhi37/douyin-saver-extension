# 01 · 架构

## 1. 运行形态

Chrome Manifest V3 扩展，最低 Chrome 109（自动备份落盘依赖 `offscreen` API），**没有构建步骤**：仓库根目录就是可加载的扩展目录，所有源码以原生 ES Module 直接运行。

| 组成 | 位置 | 说明 |
|---|---|---|
| Service Worker | `background/main.js` | 后台入口（MV3 按需唤醒），负责消息路由、存储、网络、任务 |
| 内容脚本 | `content/content.js` | 隔离世界，`document_start` 注入，生命周期跟随抖音页面 |
| 页面注入脚本 | `content/inject.js` | 主世界，通过 `<script>` 标签注入，能改页面 `fetch`/`XHR` |
| 管理页 | `options/options.html` | 扩展主界面，独立标签页 |
| 离屏文档 | `background/offscreen/backup-writer.html` | 只为自动备份落盘而存在：Service Worker 没有 `URL.createObjectURL`，且它调用下载 API 时文件名会被忽略，所以由离屏文档把导出文本（自动备份先用 `CompressionStream("gzip")` 压成 `.json.gz`）拼成 Blob 并用页面级下载写出；设置页选了自定义输出目录时，离屏文档改为经 File System Access API 直接写该目录并清理旧备份（见 08 分册 §10）。每个备份文件用一份，写完即关 |
| 共享模块 | `shared/*.js` | 跨层共用：纯常量与纯函数为主；`shared/output-dir.js` 是 Output Directory Handle 的 IndexedDB 存取与 File System Access 薄封装（不依赖 `chrome.*` 或 DOM 事件，options / 离屏文档共用） |

清单权限：`storage`、`declarativeNetRequest`、`tabs`、`unlimitedStorage`、`downloads`、`offscreen`、`cookies`、`system.display`。宿主权限覆盖 `*.douyin.com`、`*.douyinvod.com`、`*.douyinpic.com`、`mssdk.bytedance.com`、`bytedance.com`、`*.bytedance.com`、`mcs.zijieapi.com`（`bytedance.com` 用于读取 mssdk 签发的 `msToken` Cookie）。

## 2. 四层结构

```
抖音页面（主世界）
  inject.js
    ├─ hook window.fetch / XMLHttpRequest        → 捕获 a_bogus、webSign、msToken 等签名材料
    ├─ 直接调用页面内接口                         → 作品详情 / 关注列表 / 用户作品页 / 收藏列表
    ├─ 注入「保存」「收录候选」按钮与角标
    └─ 采集页面环境（UA、屏幕、webid、UIFID、localStorage 材料）
        ↕ window CustomEvent（请求/响应/事件）
content.js（隔离世界）
    ├─ 请求转发：background → inject，带超时与取消
    ├─ 捕获材料缓存（签名、浏览器特性）
    ├─ 记录状态短缓存（保存按钮角标）
    └─ chrome.runtime.sendMessage ↔ background
        ↕
background/（Service Worker）
    ├─ main.js        App 组合根 + route()：全部消息的唯一入口
    ├─ identity/      独立模式请求、凭据、加密签名、Tab 桥、点赞签名材料
    ├─ data/          IndexedDB、五域读写、分组、作者视图、导入导出
    └─ tasks/         任务注册表、扫描/校准/取消/入库循环
        ↕ chrome.runtime.sendMessage / Port
options/（管理页）
    ├─ core.js        全局 config / dom / state / store / utils / services / appearance
    ├─ data/          视图模型、批量操作、StoreSync、导入导出、分组、下载
    ├─ grids/         虚拟网格、作品网格、作者网格、布局与封面探针
    └─ components/    壳层、侧栏、详情、搜索、任务坞、弹窗、设置
```

**边界原则**

- `inject.js` 不能使用任何 `chrome.*` API；它只通过 `window` 事件与 `content.js` 通信。
- `content.js` 不直接访问 IndexedDB，也不做业务判断；它只做转发、缓存和页面提示。
- `background/` 是唯一能写库、读写 `chrome.storage.local` 的地方，也是独立模式网络请求的唯一发起方；页面主世界的请求由 `inject.js` 代发。
- `options/` 只通过消息读写数据；唯一例外是外观偏好（`localStorage`）和主题。
- `shared/` 不能 import `background/` 或 `options/`，否则破坏 SW 与页面的加载边界。

## 3. 目录职责

### background

| 路径 | 职责 |
|---|---|
| `main.js` | 组合根。`App` 持有全部路由，`init()` 注册安装、启动、Port、图标点击；`route()` 是唯一消息入口 |
| `core.js` | `CONFIG`（含 DNR、端点、延迟、批次、分页默认值）、`DOMAIN_CONFIG`、`utils`（批次、限流、保活、格式化）、`formatters`、`runtimeConfig` |
| `identity/independent-client.js` | 独立模式判定、统一请求封装（签名、msToken、webid 重试、错误归一） |
| `identity/credentials.js` | Cookie、msToken、webid、UIFID、odin_tt、浏览器特性、时钟偏移、刷新与缓存时间 |
| `identity/crypto.js` | 纯 JS 实现：MD5、HMAC、AES、GZIP、ABogus、webSign 所需的底层算法 |
| `identity/material-derive.js` | 点赞材料的纯算补缺：从私钥 + 服务端证书推导 `ecdh_key`，从 `ec_publicKey` 推导 `client_cert` |
| `identity/favorite-guard.js` | 点赞 tg 签名材料：从页面 `localStorage` 捕获、按需纯算、`bd-ticket-guard-client-data` 生成 |
| `identity/browser-features.js` | 浏览器指纹采集（屏幕、UA、插件、Canvas 等） |
| `identity/tab-bridge.js` | background → content 的请求/响应桥；超时、同标签页取消、错误归一 |
| `data/storage.js` | IndexedDB 封装。所有数据写入的唯一入口，同事务维护分组计数与作者计数 |
| `data/domain-store.js` | 记录级合并：`mergeWork`、作者合并、时间戳、丢失检测、批量写入 |
| `data/domain-handlers.js` | 五域读写：分页、删除、移动、分流移动、作者计数补丁 |
| `data/author-views.js` | 作者数排序视图（持久计数 + 惰性簇 + 游标） |
| `data/groups.js` | 分组增删改序，显示序统一经 `normalizeGroups` |
| `data/data-tools.js` | 整域导入、导出会话、重置 |
| `tasks/task-registry.js` | 全局单任务 + FIFO 队列、状态机、暂停/取消、Port 生命周期 |
| `tasks/request-gate.js` | 全局请求车道：串行、优先级、请求间隔、停止原因 |
| `tasks/scan-tasks.js` | Tab 模式扫描/校准/取消/入库循环 |
| `tasks/independent-tasks.js` | 独立模式扫描/校准/取消/点赞/收藏/作品页 |
| `tasks/author-works-import.js` | 作者主页作品批量入库的请求与分页 |

### options

| 路径 | 职责 |
|---|---|
| `core.js` | 全局单例：`config`、`dom`、`state`、`store`、`utils`、`services`、`appearance`、`runtimeConfig` |
| `main.js` | 组合根：初始化顺序、store 订阅、全局事件、首屏加载 |
| `data/works-view-model.js` | 过滤/排序/分页视图缓存；作品视图三段流水线；作者视图 |
| `data/store-sync.js` | `STORE_CHANGED` 增量收口、首屏后作者主键集、整域重载 |
| `data/batch.js` | 批量勾选、Shift 连选、批量删除/移动/保存/下载 |
| `data/import-export.js` | 导入文件选择、分块上行、导出拉取、重置 |
| `data/groups.js` | 分组 tab、滑块、管理弹窗 |
| `grids/virtual-grid.js` | 虚拟网格基类：槽位、活动窗口、尾部占位、滚动锚定 |
| `grids/works-grid.js` | 作品卡：封面探针、悬停预览、点击路由、作者 chip |
| `grids/author-grid.js` | 作者卡：头像、统计、关注/候选 chip |
| `grids/grid-registry.js` | 按域取网格实例；活动网格切换 |
| `components/app-shell.js` | 域切换、首屏加载、滚动条带、错误态 |
| `components/sidebar.js` | 右侧作者作品栏：虚拟列表、作者头、跨域统计 |
| `components/detail.js` | 作品详情层：媒体、图集、导航、反应同步 |
| `components/task-dock.js` | 右下角任务坞：进度、暂停/继续/取消、终态收口 |
| `components/settings.js` | 设置弹窗：外观、网络、独立模式、数据管理、任务调度、性能、诊断 |
| `components/dialog.js` / `status.js` / `select-menu.js` | 弹窗栈、Toast、统一下拉 |
| `sync/*.js` | 发起扫描/校准、作者域导入、任务进度消费 |

## 4. 双模式

扩展有两种取数方式，同一功能按消息在 `App.#byMode` 处分流：

| | Tab 模式 | 独立模式 |
|---|---|---|
| 请求发起方 | 抖音页面内的 `inject.js` | Service Worker 直接 `fetch` |
| 签名 | 复用页面捕获的 `a_bogus`/`webSign`，或调用页面 `window.fetch` | 纯 JS 计算 ABogus / webSign |
| 依赖 | 必须打开一个抖音标签页 | 只需要 Cookie 与浏览器特性 |
| 典型入口 | `scanTasks.*`、`tabBridge.*` | `independentTasks.*`、`independentClient.request` |

模式存在 `chrome.storage.local.independentMode`。**切换模式要求任务队列为空**（`SET_MODE` 在 `taskRegistry.hasPending()` 时返回 `BUSY`），因为排队中的任务会在启动时按“当前模式”分流，切换会让队列语义失真。

几类操作不分模式：

- 分组、存储、导入导出、重置：永远在 background 直接完成。
- 单条点赞/收藏状态：先看模式，再分别走 `independentTasks.setFavorite` 或 `tabBridge`。
- 作品详情校准（`SYNC_WORKS`，作品/点赞/收藏三域）与作者校准：双模都有实现。
- `GET_SECURITY_STATUS` 只反映 Tab 模式页面注入状态；独立模式不需要它。

## 5. 启动生命周期

### Service Worker

1. 模块求值：`background/core.js` 先读出 `CONFIG`，`runtimeConfig` 从 `chrome.storage.local.runtimeConfig` 叠加。
2. `new App()` 构建路由表（路由是普通对象，构建时不发请求）。
3. `app.init()` 注册：`onInstalled`（写 DNR、读模式、读配置、给五域补默认分组）、`onStartup`（重装 DNR）、`onConnect`（任务控制 Port）、图标点击（打开管理页）。
4. `chrome.runtime.onMessage` 统一交给 `app.route`；未知消息返回 `Unknown message type`。
5. SW 随时可能被回收。所有长任务通过 Port 与发起页绑定：Port 断开即取消任务；等待/退避期间用 `chrome.storage.local.get("keepalive")` 保活。

### 管理页

`options/main.js` 的初始化顺序是硬约束：

1. `theme.init()` 先应用主题，避免首屏闪白。
2. `runtimeConfig.load()` 读回持久化配置。
3. `appearance.apply()` 把卡片尺寸、间隙、预载偏好写入 `config` 与 CSS 变量，必须早于侧栏与首屏渲染。
4. `sidebar.initSidebar()`、`detail.initDetailEvents()`、`toolMenu.init()`。
5. 绑定全局事件：`visibilitychange` 停播、滚动 boost、resize 重排、网格高度观察。
6. 注册 `store.on`：域切换、分组切换、分页回填、批量模式、任务坞收尾、详情 K/N 重锚定。
7. 并行发起首屏：`loadDomainDataSafe()`、`renderGroupTabs()`、首屏后的作者主键集。
8. 通过 `GET_TASK_STATE` 接管另一个管理页可能正在跑的任务进度。

### 内容脚本

1. `content.js` 在 `document_start` 执行，先注入 `inject.js` 到主世界。
2. `inject.js` 安装 `fetch`/`XHR` hook、签名捕获、按钮注入、安全状态采集。
3. 页面 `readyState` 变化后，`content.js` 请求一次安全状态并开始响应按钮状态查询。
4. 抖音标签页关闭或刷新时，background 的在途 Tab 请求以 `NO_DOUYIN_TAB`/`NO_LISTENER` 失败，任务按族语义收尾。

## 6. 代码布局规则

所有 JS 文件遵循**从上到下、先声明后使用**：

```
常量 / 配置
模块级变量
函数（按 // ---------- 分组）
类定义 + 紧随其后的单例实例化
事件绑定 / 消息监听
启动逻辑（IIFE / DOMContentLoaded）
```

- `background/` 按职责分子目录，一个类一个文件，文件名用 kebab-case。
- `options/core.js` 是管理页**唯一**的共享全局容器；其它模块只能 import，不得再建模块级单例。
- 类内自引用用 `this.xxx()`，不要引用模块级单例变量。
- 类与单例之间、跨模块之间的循环 import 依靠 ES live binding，在方法体内引用即可安全求值；不要在模块顶层立即读取对方。
- 不引入打包器、不引入运行时依赖；新代码必须是浏览器可直接执行的 ESM。

## 7. 配置体系

配置分四层，修改时要找对来源：

| 层 | 位置 | 用途 |
|---|---|---|
| 共享常量 | `shared/domains.js`、`shared/limits.js`、`shared/runtime-defaults.js` | 五域事实表、跨层数值上限、运行时可调项的默认值与校验 |
| background `CONFIG` | `background/core.js` | DNR、端点、超时、延迟、批次、分页、签名盐等 |
| 运行时配置 | `chrome.storage.local.runtimeConfig` | 设置页写入；background `runtimeConfig` 与 options `config` 各自读取 |
| 输出目录句柄 | IndexedDB `douyin-saver-files` 库 `handles` 表的 `outputDir` 键 | 设置页经文件夹选择器取得；`FileSystemDirectoryHandle` 不能存进 `chrome.storage`，离屏文档与设置页同源共读（08 分册 §10） |
| 本地外观 | `localStorage` | `douyin_appearance`（卡片尺寸/间隙/预载）、`douyin_ui_theme`、`douyin_sidebar_width` |

`shared/runtime-defaults.js` 是运行时配置的**单一事实源**：键名、默认值、校验、类型都在这里。background 与 options 都从它派生，不要在两边各写一份默认值。

`RELOAD_CONFIG` 让 background 重新读取 `runtimeConfig`；options 在设置保存后发送。部分设置（如网格挂载上限）需要管理页热更新，由 `appShell.applyGridPerformance()` 完成；探针配额是固定内部值，在队列构造时读取，不再运行时热更新。

## 8. 术语

- **域（domain）**：一类数据的集合。五域：works、favorites、collections、followings、candidates。
- **作品型域**：works / favorites / collections，记录结构相同，共用 `mergeWork` 与作者数索引。
- **作者域**：followings（账号原生关注镜像）/ candidates（扩展自建作者池），记录是作者档案。
- **扫描**：从抖音列表接口拉取条目并落库（关注、点赞、收藏）。旧称「同步」，2026-12-12 界面统一改为「扫描」。
- **校准**：对已存记录重新取详情或作者统计。`SYNC_WORKS` 是重取作品详情（作品/点赞/收藏三域共用），不是列表扫描。
- **入库**：把单条作品写入 works 域；跨域入库会剥离源域的 `groupId` 与 `savedAt`。
- **任务**：通过 `TaskRegistry` 登记的 API 长任务，统一出现在任务坞，可暂停/取消。

## 9. 扩展路径

| 要做什么 | 改哪里 |
|---|---|
| 新增消息 | `background/main.js` 路由表 + 本文档 03 分册；需要页面参与的再加 `identity/tab-bridge.js` 与 `content.js` |
| 新增数据域 | `shared/domains.js` 事实表 + `storage.js` 的 `STORES`/迁移 + `DOMAIN_CONFIG` + options 导航/设置；不要复制第二套域表 |
| 新增任务类型 | `tasks/` 新循环 + `TaskRegistry.start` 的 kind、`CONFIG.BATCH`、任务坞 `KIND_CONFIG`、03/04 文档 |
| 新增设置项 | `shared/runtime-defaults.js` 默认值 + `settings.js` 控件 + 消费方读取；不要只写 UI 不写默认值 |
| 新增 UI 组件 | `options/components/`；共享状态放 `core.js`，不要新建全局 | 
