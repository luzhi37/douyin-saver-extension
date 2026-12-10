// ---------- ZIP 打包入口（STORE 模式 + Worker 化） ----------
// 媒体条目（mp4/jpeg/webp）本身已压缩，二次 deflate 收益 ≈0 且是打包的最大 CPU 开销——
// 统一走 STORE（method=0，数据分片直接引用原 Blob，峰值内存从「原 blob + 字节副本 +
// 压缩分片」的 3-4× 降到 ≈1×）。crc32 逐字节循环与组包整体移入 Web Worker（Blob 跨
// postMessage 引用传递零拷贝），主线程只收进度与结果。worker 是唯一实现：本扩展最低
// Chrome 108（manifest minimum_chrome_version；:has() 需 105、100dvh 需 108），
// module worker 自 Chrome 80 起可用，不存在需主线程直算的旧内核场景。

// 取消错误：与 fetch 的 abort 语义同名（AbortError），调用方按 name/token 识别
function createAbortError() {
  return new DOMException("Aborted", "AbortError");
}

// entries = [{ name, blob }]，onProgress(done, total) 可选，signal 可选（取消即终止 worker）。
// 每次调用起一个一次性 worker（启动开销毫秒级，避免跨调用的请求路由与并发串扰），
// done/error/abort 时 terminate 回收
export function createZip(entries, onProgress, signal) {
  if (signal?.aborted) return Promise.reject(createAbortError());
  let worker;
  try {
    worker = new Worker(chrome.runtime.getURL("options/data/zip-worker.js"), { type: "module" });
  } catch (err) {
    return Promise.reject(new Error("打包组件加载失败，请重试", { cause: err }));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal?.removeEventListener("abort", onAbort);
    const succeed = (blob) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      resolve(blob);
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      worker.terminate();
      reject(err);
    };
    const onAbort = () => fail(createAbortError());
    worker.onmessage = (e) => {
      const { type, index, total, blob, message } = e.data;
      if (type === "progress") {
        if (onProgress) onProgress(index, total);
      } else if (type === "done") {
        succeed(blob);
      } else if (type === "error") {
        fail(new Error(message || "ZIP_FAILED"));
      }
    };
    // 脚本级失败（模块加载/运行异常）：不再重跑一套主线程实现，直接由导出任务失败收口
    worker.onerror = (e) => {
      fail(new Error("打包组件加载失败，请重试", { cause: e }));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    // 只传引用载荷（Blob 结构化克隆零拷贝），主线程不留字节副本；同步 postMessage 失败也要收口 worker
    try {
      worker.postMessage({
        entries: entries.map(({ name, blob }) => ({ name, blob })),
      });
    } catch (err) {
      fail(new Error("打包组件加载失败，请重试", { cause: err }));
    }
  });
}
