// ---------- ProbeQueue ----------
// 媒体探针分帧队列（works-grid 封面 / author-grid 头像 / sidebar 封面三处共用）：
// rAF 按预算逐帧出队、new Image() 离屏探针、alive 校验、成功/失败回调。
// 代际自增（dataset coverGen/fillGen/gen）与失败语义（works 重试一次 / author 首字回退 /
// sidebar 占位兜底）三处各异，由调用方经 task 载荷与回调注入，本模块只收口机械部分。
// div+background-image 无裂图载体：探针成功才提交背景图（docs/07-options-ui.md 媒体体系）。
//
// 出队优先级（可见优先）：传入 isVisible 时视口内的目标先出队，预取带（填充圈内、屏外）
// 的目标只在本帧没有可见目标时按预取并发上限（prefetchCap）放行。理由：一屏预取曾是
// 20 张图集原图（约 7MB），把同 host 的 6 条连接占满，可见封面排在它后面要空等十几秒
// （2Mbps 实测 6 张 note 封面 >30s 才出图）。可见/预取只影响**派发顺序与并发**，不改变
// 代际、失败与重试语义。可见目标的探针标 fetchPriority=high，预取的保持默认（Low）。
//
// 成本约束（2026-11-28）：可见性判定必须由调用方给**内存查表**（core.utils.createOnScreenSet
// 的 IntersectionObserver 集合），禁止在出队循环里逐项 getBoundingClientRect——快速滚动时
// 队列可积压数百项，rect 读与卡片填充/封面提交交替会反复强制同步布局（8s 连续滚动实测占
// 主线程 20%）。查表是 O(1)，因此每帧可以**扫全队列**：只扫队首 N 项会让"队尾的可见目标"
// 永远轮不到（拖滑块远跳实测：落点 15 张封面排在 446 个旧任务之后，17.6s 才一起出图）。
// 队列超过 maxQueue 从队首丢弃（积压的必是派不出去的预取项，其卡片多半已滚出或被复用）。
// maxQueue 由调用方传入 config.PROBE_MAX_QUEUE（固定内部值，2026-12-11 移出设置）。
//
// 停链与唤醒：队里没有可见目标且预取名额已满时 picked 为空，rAF 链会停下（不空转）。此时
// 队列非空但休眠，**可见性变化不会自己唤醒它**——滚动把队内任务带进视口后，调用方必须在
// IO 可见集变化时调用 wake()，否则这些可见任务要等在途预取探针落定（settle）才被派发，
// 封面空等一个预取网络时延。enqueue() 与 settle() 仍各自唤醒，wake() 是第三条显式唤醒入口。
const DEFAULT_MAX_QUEUE = 400;
const DEFAULT_BUDGET = 10;
const DEFAULT_PREFETCH_CAP = 2;

// 探针配额固定为构造参数：调用方在创建队列时直接传 config 值，不再提供运行时热更新。
export function createProbeQueue({
  budget = DEFAULT_BUDGET,
  dequeueCheck = null,
  alive,
  commit,
  fail,
  isVisible = null,
  prefetchCap = DEFAULT_PREFETCH_CAP,
  maxQueue = DEFAULT_MAX_QUEUE,
}) {
  const queue = [];
  let rafId = 0;
  let inflightPrefetch = 0;
  const budgetLimit = Math.max(1, Math.floor(Number(budget) || DEFAULT_BUDGET));
  const prefetchLimit = Math.max(1, Math.floor(Number(prefetchCap) || DEFAULT_PREFETCH_CAP));
  const maxQueueLimit = Math.max(1, Math.floor(Number(maxQueue) || DEFAULT_MAX_QUEUE));

  // 剔除失效项（卡片已卸载/代际已作废）：失效项再派发就是白白下载一张不会显示的图
  function prune() {
    for (let i = queue.length - 1; i >= 0; i--) {
      if (dequeueCheck && !dequeueCheck(queue[i])) queue.splice(i, 1);
    }
  }

  function dispatch(task, visible) {
    const probe = new Image();
    if (visible && "fetchPriority" in probe) probe.fetchPriority = "high";
    if (!visible) inflightPrefetch++;
    const settle = () => {
      if (!visible) inflightPrefetch--;
      // 预取被上限挡住时不空转轮询：每次落定都唤醒队列续派
      if (queue.length) schedule();
    };
    probe.onload = () => {
      settle();
      if (alive(task)) commit(task);
    };
    probe.onerror = () => {
      settle();
      if (alive(task)) fail(task);
    };
    probe.src = task.url;
  }

  function schedule() {
    if (rafId) return;
    rafId = requestAnimationFrame(() => {
      rafId = 0;
      // 每帧一次全队列扫描：先剔除失效项，再按队列序挑出所有可见目标（查表 O(1)）。
      // 派发阶段不再重复扫描，避免 budget 次 × 队列长 的重复判位
      prune();
      const picked = []; // { task, visible }
      let n = 0;
      if (!isVisible) {
        // 无可见性判据（如作者头像）：整队即按序派发，不受预取限流
        for (let i = 0; i < queue.length && n < budgetLimit; i++) {
          picked.push({ task: queue[i], visible: true });
          n++;
        }
      } else {
        for (const task of queue) {
          if (n >= budgetLimit) break;
          if (!isVisible(task)) continue;
          picked.push({ task, visible: true });
          n++;
        }
        // 剩余预算给队首预取，受在途上限约束（本帧已选中的也算在途，故先占位再递减）
        let prefetchLeft = prefetchLimit - inflightPrefetch;
        const taken = new Set(picked.map((p) => p.task));
        for (let i = 0; i < queue.length && n < budgetLimit && prefetchLeft > 0; i++) {
          const task = queue[i];
          if (taken.has(task)) continue;
          picked.push({ task, visible: false });
          taken.add(task);
          prefetchLeft--;
          n++;
        }
      }
      // 统一出队（一次 O(队列长) 过滤，避免逐个 indexOf/splice 的 O(n²)）
      if (picked.length) {
        const taken = new Set(picked.map((p) => p.task));
        const rest = [];
        for (const task of queue) if (!taken.has(task)) rest.push(task);
        queue.length = 0;
        for (const task of rest) queue.push(task);
        for (const p of picked) dispatch(p.task, p.visible);
      }
      if (queue.length && picked.length) schedule();
    });
  }

  return {
    enqueue(task) {
      queue.push(task);
      // 积压上限：滚动越快填充越密，预取项派不出去就会无限堆积——从队首丢最旧的
      if (queue.length > maxQueueLimit) {
        queue.splice(0, queue.length - maxQueueLimit);
      }
      schedule();
    },
    // 可见性变化唤醒：队列休眠时由调用方（IO 可见集 onChange）主动叫醒。
    // 空队列不排帧，队列有项且已有待执行 rAF 时 schedule() 直接返回，不产生空转
    wake() {
      if (queue.length) schedule();
    },
    clear() {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      queue.length = 0;
    },
  };
}
