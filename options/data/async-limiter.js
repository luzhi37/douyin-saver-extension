// ---------- AsyncLimiter ----------
// 有界并发原语：批量下载的媒体 CDN 请求共用同一队列，避免作品级/图集图片级
// 两层并发叠乘导致瞬时 9–12 路请求。异常会传递到对应 run()，且不阻塞后续任务。
export function createLimiter(limit) {
  const max = Math.max(1, Number(limit) || 1);
  let active = 0;
  const queue = [];

  const pump = () => {
    while (active < max && queue.length > 0) {
      const job = queue.shift();
      active++;
      Promise.resolve()
        .then(job.fn)
        .then(job.resolve, job.reject)
        .finally(() => {
          active--;
          pump();
        });
    }
  };

  return {
    run(fn) {
      return new Promise((resolve, reject) => {
        queue.push({ fn, resolve, reject });
        pump();
      });
    },
  };
}
