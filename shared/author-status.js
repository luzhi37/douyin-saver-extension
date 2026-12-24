// ---------- 作者校准状态（options / background 共用） ----------
// 纯常量 / 纯函数模块：作者域记录（followings / candidates）的 calibrateStatus 字段口径、
// 错误归类与展示文案在此定案；background 负责写入，options 只读展示，不得各自再写一套映射。
//
// 字段语义（author record）：
// - calibrateStatus: ""（未校准/旧记录）| ok | private | not_found | invisible | error
// - calibrateDetail: 最近一次尝试的细节（如 status_code=2096 / WORKS_EMPTY / TIMEOUT），仅排障用
// - calibratedAt:    最近一次校准尝试完成时间（毫秒）；成功与失败都会推进，供排序/轮转使用
// - 账号级不可见（private/not_found/invisible）落库时 awemeCount/lastUpdateAt 清零；
//   error 仅记录失败状态，旧计数/日期保留不清空。

export const AUTHOR_CALIBRATE = Object.freeze({
  OK: "ok",
  // 平台明确返回隐私不可见（status_code=2096 等）：可能开启了私密、拉黑或账号受限
  PRIVATE: "private",
  // 账号不存在 / 已注销（status_code=3170 等）
  NOT_FOUND: "not_found",
  // 资料可访问但作品第一页为空，且档案/本地记录此前有作品数：作品被隐藏/不可见
  INVISIBLE: "invisible",
  // 请求失败或平台返回其它业务码：本次未取得有效状态，旧值保留
  ERROR: "error",
});

const STATUS_SET = new Set(Object.values(AUTHOR_CALIBRATE));

const STATUS_LABELS = Object.freeze({
  [AUTHOR_CALIBRATE.OK]: "正常",
  [AUTHOR_CALIBRATE.PRIVATE]: "私密不可见",
  [AUTHOR_CALIBRATE.NOT_FOUND]: "账号不存在",
  [AUTHOR_CALIBRATE.INVISIBLE]: "作品不可见",
  [AUTHOR_CALIBRATE.ERROR]: "校准失败",
});

const STATUS_TIPS = Object.freeze({
  [AUTHOR_CALIBRATE.OK]: "",
  [AUTHOR_CALIBRATE.PRIVATE]: "平台返回隐私不可见（可能开启了私密、拉黑了你或账号受限）",
  [AUTHOR_CALIBRATE.NOT_FOUND]: "账号不存在或已注销",
  [AUTHOR_CALIBRATE.INVISIBLE]: "资料可访问，但作品列表为空或取不到（可能开启了私密、拉黑了你或账号受限）",
  [AUTHOR_CALIBRATE.ERROR]: "最近一次校准请求失败，作品数与更新日期仍是旧值",
});

// 记录里的状态归一：未知/缺失返回空串（未校准），绝不把陌生值当异常展示
export function normalizeAuthorCalibrateStatus(value) {
  const s = String(value || "");
  return STATUS_SET.has(s) ? s : "";
}

export function isAbnormalAuthorCalibrateStatus(value) {
  const s = normalizeAuthorCalibrateStatus(value);
  return Boolean(s) && s !== AUTHOR_CALIBRATE.OK;
}

// 账号级不可见（明确拿不到作者/作品）：作品数与最近更新日期按 0 展示并落库清零，
// 这样按作品数/更新日期升序排序时，这些特殊情况会和未校准作者一起浮到最前。
// error（请求失败/未登录/限流等临时错误）不在此列：必须保留旧值，避免一次网络抖动清空整批数据。
export function isInaccessibleAuthorCalibrateStatus(value) {
  const s = normalizeAuthorCalibrateStatus(value);
  return (
    s === AUTHOR_CALIBRATE.PRIVATE ||
    s === AUTHOR_CALIBRATE.NOT_FOUND ||
    s === AUTHOR_CALIBRATE.INVISIBLE
  );
}

// 展示/排序统一口径：账号级不可见时作品数与更新日期按 0 处理（兼容旧记录里尚未清零的残留值）
export function authorDisplayStats(author) {
  if (isInaccessibleAuthorCalibrateStatus(author?.calibrateStatus)) {
    return { awemeCount: 0, lastUpdateAt: 0 };
  }
  return {
    awemeCount: Number(author?.awemeCount) || 0,
    lastUpdateAt: Number(author?.lastUpdateAt) || 0,
  };
}

export function authorCalibrateLabel(value) {
  const s = normalizeAuthorCalibrateStatus(value);
  return s ? STATUS_LABELS[s] || "" : "";
}

export function authorCalibrateTip(value) {
  const s = normalizeAuthorCalibrateStatus(value);
  return s ? STATUS_TIPS[s] || "" : "";
}

// 错误归一（profile/other 与 aweme/post 共用）：
// - 独立模式业务码在 err.statusCode / "API_ERROR(2096)"；Tab 模式在 "API_ERROR: status_code=2096"
// - 2096 → private；3170 → not_found；其余一律 error（detail 保留状态码或错误码前缀）
export function classifyAuthorFetchError(err) {
  const msg = String(err?.message || err || "").trim();
  const m = msg.match(/status_code\s*=\s*(\d+)/) || msg.match(/API_ERROR\((\d+)\)/);
  const code = Number(err?.statusCode || (m ? m[1] : 0));
  const detail = code ? `status_code=${code}` : (msg.split(/[:(\s]/)[0] || "").slice(0, 40);
  if (code === 2096 || /USER_PRIVATE|FOLLOWING_LIST_PRIVATE/.test(msg)) {
    return { status: AUTHOR_CALIBRATE.PRIVATE, detail: detail || "status_code=2096" };
  }
  if (code === 3170 || /UID_NOT_FOUND/.test(msg)) {
    return { status: AUTHOR_CALIBRATE.NOT_FOUND, detail: detail || "status_code=3170" };
  }
  return { status: AUTHOR_CALIBRATE.ERROR, detail };
}

// 一次校准尝试的最终判定（校准循环 / 单条校准共用唯一口径）：
// - profile 失败：直接归类（private / not_found / error）
// - profile 成功：
//   · worksOk 且有作品 → ok
//   · worksOk 但空列表，且档案作品数/本地旧作品数 > 0，或上次状态已是不可见（清零后的后续校准）→ invisible
//   · worksOk 且空列表、此前也没有作品 → ok（真实 0 作品账号）
//   · works 失败 → 同款错误归类；非明确账号级错误归 error
// 注意：账号级不可见状态落库时会把 awemeCount/lastUpdateAt 清零，所以再次校准时 expectedCount 可能为 0，
// 这里用 prevStatus 保持 invisible 的连续性。
export function deriveAuthorCalibrateOutcome({
  profileOk = false,
  profileError = null,
  worksOk = false,
  worksCount = 0,
  worksError = null,
  expectedCount = 0,
  prevStatus = "",
} = {}) {
  if (!profileOk) return classifyAuthorFetchError(profileError || "PROFILE_FETCH_FAILED");
  if (worksOk) {
    if (worksCount > 0) return { status: AUTHOR_CALIBRATE.OK, detail: "" };
    const prev = normalizeAuthorCalibrateStatus(prevStatus);
    if (
      expectedCount > 0 ||
      prev === AUTHOR_CALIBRATE.INVISIBLE ||
      prev === AUTHOR_CALIBRATE.PRIVATE
    ) {
      return { status: AUTHOR_CALIBRATE.INVISIBLE, detail: "WORKS_EMPTY" };
    }
    return { status: AUTHOR_CALIBRATE.OK, detail: "" };
  }
  const out = classifyAuthorFetchError(worksError || "WORKS_FETCH_FAILED");
  if (out.status === AUTHOR_CALIBRATE.PRIVATE || out.status === AUTHOR_CALIBRATE.NOT_FOUND) return out;
  return { status: AUTHOR_CALIBRATE.ERROR, detail: out.detail || "WORKS_FETCH_FAILED" };
}