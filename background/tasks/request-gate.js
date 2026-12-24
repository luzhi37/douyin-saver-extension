// background/tasks/request-gate.js — 全局请求闸门（任务生命周期并行，请求仍单车道）

// ---------- config ----------
// 同时只有一个请求占用车道；下一个请求的开始时刻 ≥ 上一个开始时刻 + 该请求携带的间隔。
// 间隔按「每条请求」取，任务各自的 syncWorks 延迟由此进入；交互式单条传 0，但同样排队。
const DEFAULT_PRIORITY = 2; // 数值越大越优先（b.priority - a.priority 降序）：1=后台批量任务，2=交互式单条（默认）

// 外部中断信号的原因（TaskRegistry 以 Error("CANCELLED"/"PAUSED") abort）
export function signalReason(signal) {
  if (!signal || !signal.aborted) return "";
  const r = signal.reason;
  const msg = typeof r === "string" ? r : r && r.message;
  return msg === "PAUSED" || msg === "CANCELLED" ? msg : "CANCELLED";
}

// ---------- RequestGate ----------
class RequestGate {
  #queue = [];
  #active = null;
  #timer = null;
  #timerDue = 0;   // 当前 #timer 预定的触发的 epoch ms（用于判断新队首是否要求提前放行）
  #lastStart = 0;
  #seq = 0;

  // 入队等待一个请求槽位。返回 release 函数，网络往返结束后必须调用（建议 finally）。
  // stopReason() 返回 "CANCELLED"/"PAUSED" 时直接跳过该票据（resolve({ error })，不占车道）；
  // signal 让排队中的票据被立即摘除（任务取消/暂停在中途发起时，不必等车道轮到它）。
  acquire({ priority = DEFAULT_PRIORITY, interval = 0, stopReason = null, signal = null } = {}) {
    return new Promise((resolve) => {
      const ticket = {
        priority,
        interval: Math.max(0, Number(interval) || 0),
        stopReason,
        signal: signal || null,
        onAbort: null,
        resolve,
        seq: ++this.#seq,
      };
      if (signal) {
        if (signal.aborted) {
          resolve({ error: signalReason(signal) });
          return;
        }
        ticket.onAbort = () =>
          this.#drop(ticket, signalReason(signal) || (ticket.stopReason ? ticket.stopReason() : ""));
        signal.addEventListener("abort", ticket.onAbort, { once: true });
      }
      this.#queue.push(ticket);
      // 高优先级插队（数值大者优先）；同优先级保持先来先服务
      this.#queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this.#pump();
    });
  }

  // 票据离开队列（发车、取消或跳过时）统一摘除 signal 监听，避免长任务 signal 累积闭包
  #detachSignal(ticket) {
    if (ticket.signal && ticket.onAbort) {
      ticket.signal.removeEventListener("abort", ticket.onAbort);
      ticket.onAbort = null;
    }
  }

  // 排队中被中断：摘除票据并唤醒调用方，随后由幂等 #pump 按新队首的间隔需求重排计时器
  #drop(ticket, reason) {
    const idx = this.#queue.indexOf(ticket);
    if (idx < 0) return;
    this.#queue.splice(idx, 1);
    this.#detachSignal(ticket);
    ticket.resolve({ error: reason || "CANCELLED" });
    this.#pump();
  }

  // 幂等调度：无 active 且队列非空时，确保 #timer 在「当前队首最早可放行时刻」触发；
  // 新入队的高优先级/短间隔票据若要求更早放行，取消旧 timer 重排；若旧 timer 已够早则保持不动。
  #pump() {
    if (this.#active || this.#queue.length === 0) return;
    const next = this.#queue[0];
    const now = Date.now();
    const due = Math.max(now, this.#lastStart + next.interval);
    if (this.#timer) {
      if (this.#timerDue <= due) return;
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    this.#timerDue = due;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.#timerDue = 0;
      const ticket = this.#queue[0];
      if (!ticket) return;
      // 到期复核：当前队首若要求更长的间隔（例如中间发生过票据替换），重新排到正确时刻
      const remain = this.#lastStart + ticket.interval - Date.now();
      if (remain > 0) {
        this.#pump();
        return;
      }
      // 取消/暂停的票据不占车道：回传停止原因让调用方直接放弃本次请求并推进队列
      const reason = ticket.stopReason ? ticket.stopReason() : "";
      this.#queue.shift();
      this.#detachSignal(ticket);
      if (reason) {
        ticket.resolve({ error: reason });
        this.#pump();
        return;
      }
      this.#active = ticket;
      this.#lastStart = Date.now();
      ticket.resolve(() => this.#release(ticket));
    }, Math.max(0, due - now));
  }

  #release(ticket) {
    if (this.#active !== ticket) return;
    this.#active = null;
    this.#pump();
  }
}
const requestGate = new RequestGate();

export { requestGate };
