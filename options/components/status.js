// ---------- Status ----------
// 状态/快照页：Tab 模式捕获状态。2026-12-01 并入设置弹窗，本类不再拥有独立弹窗：
// render(root) 由 Settings.openPanel 调用，写入设置模板内的状态容器（容器 ID 与原状态弹窗模板一致）。
// 浏览器特征 / Cookie 的只读键值表已移除——「凭据缓存」分区的行展开即显示全文。
import { services } from '../core.js';

// Tab 模式九项（名称 + 提示/描述 + 状态）：设置模板只留容器，此处按表生成。
// 密钥/六类签名为可展开行（面板只放已捕获的值，行首指示三角与凭据缓存一致），
// Fetch/XHR Hook 为静态行（无三角、不可展开，隐藏三角占位保持标签对齐）。
// statusId / valueId 沿用原状态弹窗 ID；key 对应 signatures / hooks 载荷键。
const STATUS_ITEMS = [
  { kind: "key", label: "密钥", statusId: "secKeyStatus", valueId: "secKeyValue" },
  { kind: "sig", key: "detail", label: "详情捕获", statusId: "secSigDetailStatus", valueId: "secSigDetailValue", guidance: "请在抖音页面播放任意作品（触发详情请求）" },
  { kind: "sig", key: "following", label: "关注捕获", statusId: "secSigFollowingStatus", valueId: "secSigFollowingValue", guidance: "请在抖音页面访问关注列表" },
  { kind: "sig", key: "profile", label: "资料捕获", statusId: "secSigProfileStatus", valueId: "secSigProfileValue", guidance: "请在抖音页面访问任意作者主页（触发资料请求）" },
  { kind: "sig", key: "post", label: "作品捕获", statusId: "secSigPostStatus", valueId: "secSigPostValue", guidance: "请在抖音页面访问任意作者主页（触发作品请求）" },
  { kind: "sig", key: "favorite", label: "点赞捕获", statusId: "secSigFavoriteStatus", valueId: "secSigFavoriteValue", guidance: "请在抖音页面访问喜欢列表" },
  { kind: "sig", key: "collection", label: "收藏捕获", statusId: "secSigCollectionStatus", valueId: "secSigCollectionValue", guidance: "请在抖音页面访问收藏列表" },
  { kind: "hook", key: "fetch", label: "Fetch Hook", statusId: "secHookFetch", hint: "已 hook window.fetch，用于捕获接口响应与签名。" },
  { kind: "hook", key: "xhr", label: "XHR Hook", statusId: "secHookXhr", hint: "已 hook XMLHttpRequest，用于捕获接口响应与签名。" },
];

function buildStatusItems() {
  // 占位容器在 <template> content（惰性文档片段）内，document.getElementById 不可达，须经 content 查找
  const container = document
    .getElementById("settingsDialogTemplate")
    ?.content?.getElementById("statusItems");
  if (!container || container.childElementCount > 0) return;
  for (const item of STATUS_ITEMS) {
    // Hook 无可展开内容：走静态行模板（无箭头、无面板）
    const tmplId = item.kind === "hook" ? "statusHookTemplate" : "statusItemTemplate";
    const node = document.getElementById(tmplId).content.firstElementChild.cloneNode(true);
    node.querySelector(".status-label").textContent = item.label;
    node.querySelector(".status-state").id = item.statusId;
    const head = node.querySelector(".status-head");
    const panel = node.querySelector(".status-panel");
    if (head && panel) {
      const panelId = "statusPanel-" + item.statusId;
      head.setAttribute("aria-controls", panelId);
      panel.id = panelId;
    }
    if (item.valueId) node.querySelector(".status-detail-val").id = item.valueId;
    container.appendChild(node);
  }
}

class Status {
  #dialogBody = null;
  // 监听绑定判据：同一面板 clone（root）只绑一次，重开面板（新 clone）才重绑
  #boundRoot = null;

  // 写入设置弹窗的状态容器（root = 设置面板 dialogBody）：绑定展开交互后拉取渲染；
  // 只读无保存逻辑，preventDialogClose 由调用方（Settings.openPanel）统一持有，此处不再自持。
  // 绑定按 root 幂等：面板重开是新 clone（root 变化才重绑），同面板内 refresh() 重查只走
  // 「拉数据 + 填充」，不叠加监听（委托若重复绑定会一次点击触发多次）
  async render(root) {
    if (this.#boundRoot !== root) {
      this.#dialogBody = root;
      this.#bindStatus();
      this.#boundRoot = root;
    }
    await this.#refresh();
  }

  // 同面板内重查最新状态（Settings 在点击目录「Tab 模式诊断」或滚动进入诊断分区时调用）：不重绑监听
  async refresh() {
    if (this.#dialogBody) await this.render(this.#dialogBody);
  }

  #statusTimeStr(updatedAt) {
    return updatedAt ? new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false }) : "";
  }

  #statusItem(root, statusId) {
    return root.querySelector("#" + statusId)?.closest(".status-item") || null;
  }

  #setState(el, text, ok) {
    el.textContent = text;
    el.className = "status-state " + (ok ? "status-ok" : "status-err");
  }

  // 提示/描述始终在头部：空串即隐藏，避免空 flex 项占位
  #setHint(el, text) {
    if (!el) return;
    el.textContent = text || "";
    el.hidden = !text;
  }

  // 单开手风琴：打开一项时收起同卡其它项（与任务调度一致）
  #toggleStatusItem(head) {
    const item = head.closest(".status-item");
    const panel = item.querySelector(".status-panel");
    const willOpen = head.getAttribute("aria-expanded") !== "true";
    for (const other of item.parentElement.querySelectorAll('.status-head[aria-expanded="true"]')) {
      if (other === head) continue;
      other.setAttribute("aria-expanded", "false");
      other.closest(".status-item").querySelector(".status-panel").hidden = true;
    }
    head.setAttribute("aria-expanded", String(willOpen));
    panel.hidden = !willOpen;
  }

  #renderStatusKey(root, key, updatedAt) {
    const item = this.#statusItem(root, "secKeyStatus");
    if (!item) return;
    const state = item.querySelector("#secKeyStatus");
    const detail = item.querySelector(".status-detail");
    const value = item.querySelector("#secKeyValue");
    const hint = item.querySelector(".status-hint");
    if (key) {
      const t = this.#statusTimeStr(updatedAt);
      this.#setState(state, t ? `✅ 可用 · ${t}` : "✅ 可用", true);
      value.textContent = key;
      detail.hidden = false;
      this.#setHint(hint, "");
    } else {
      this.#setState(state, "❌ 不可用", false);
      value.textContent = "";
      detail.hidden = true;
      this.#setHint(hint, "请确保抖音页面已打开且您已登录 → 刷新抖音页面（按 F5） → 等待页面加载完成（约 3-5 秒） → 切走再切回本页查看最新状态");
    }
  }

  #renderStatusSig(root, sig, def) {
    const item = this.#statusItem(root, def.statusId);
    if (!item) return;
    const state = item.querySelector("#" + def.statusId);
    const detail = item.querySelector(".status-detail");
    const value = item.querySelector("#" + def.valueId);
    const hint = item.querySelector(".status-hint");
    // captured 与 value 分离：捕获可能仅含 SDK 签名键（展示值已剥离），此时仍算已捕获
    const captured = Boolean(sig && sig.captured);
    const v = sig?.value || "";
    const t = sig?.updatedAt || 0;
    if (captured) {
      const ts = this.#statusTimeStr(t);
      this.#setState(state, `✅ 已捕获${ts ? " · " + ts : ""}${sig?.webSign ? " · webSign" : ""}`, true);
      value.textContent = v || "（仅含签名键，已由页面包装器代签）";
      detail.hidden = false;
      this.#setHint(hint, "");
    } else {
      this.#setState(state, "❌ 未捕获", false);
      value.textContent = "";
      detail.hidden = true;
      this.#setHint(hint, def.guidance);
    }
  }

  #renderStatusHook(root, def, running) {
    const item = this.#statusItem(root, def.statusId);
    if (!item) return;
    this.#setState(item.querySelector("#" + def.statusId), running ? "✅ 运行中" : "❌ 未运行", running);
    this.#setHint(item.querySelector(".status-hint"), def.hint);
  }

  #renderStatusFailure(root, errMsg) {
    // NO_DOUYIN_TAB 是最常见失败：条目状态保持简短，补操作引导放面板内
    const failText =
      errMsg === "NO_DOUYIN_TAB" ? "❌ 未找到抖音标签页" : `❌ 查询失败：${errMsg}`;
    for (const def of STATUS_ITEMS) {
      const item = this.#statusItem(root, def.statusId);
      if (!item) continue;
      this.#setState(item.querySelector("#" + def.statusId), failText, false);
      const detail = item.querySelector(".status-detail");
      if (detail) detail.hidden = true;
      // 失败态只保留头部状态；重试引导由视图脚注统一承担，不在逐项重复
      this.#setHint(item.querySelector(".status-hint"), "");
    }
  }

  #renderStatus(secRes) {
    const root = this.#dialogBody;
    if (!secRes || !secRes.ok || !secRes.status) {
      this.#renderStatusFailure(root, secRes?.error || "QUERY_FAILED");
      return;
    }
    const s = secRes.status;
    for (const def of STATUS_ITEMS) {
      if (def.kind === "key") this.#renderStatusKey(root, s.key, s.keyUpdatedAt);
      else if (def.kind === "sig") this.#renderStatusSig(root, s.signatures?.[def.key], def);
      else this.#renderStatusHook(root, def, s.hooks?.[def.key]);
    }
  }

  async #refresh() {
    const secRes = await services
      .bgMsg({ type: "GET_SECURITY_STATUS" })
      .catch((err) => ({ ok: false, error: String((err && err.message) || err) }));
    this.#renderStatus(secRes);
  }

  #bindStatus() {
    const root = this.#dialogBody;
    root.addEventListener("click", (e) => {
      const head = e.target.closest(".status-head");
      if (head) this.#toggleStatusItem(head);
    });
  }
}

export const status = new Status();

// ---------- 模板占位填充 ----------
// 模块载入即填充设置模板内的状态容器占位（模板元素本身在文档中、content 片段可查）；
// openPanel 时惰性 clone，生成时机只需早于首次打开设置面板
buildStatusItems();
