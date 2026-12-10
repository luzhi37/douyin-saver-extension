// background/tasks/request-gate.js — 全局请求闸门（任务生命周期并行，请求仍单车道）

// ---------- config ----------
// 同时只有一个请求占用车道；下一个请求的开始时刻 ≥ 上一个开始时刻 + 该请求携带的间隔。
// 间隔按「每条请求」取，任务各自的 syncWorks 延迟由此进入；交互式单条传 0，但同样排队。
const DEFAULT_PRIORITY = 2; // 1=后台任务，2=交互式单条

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
        resolve,
        seq: ++this.#seq,
      };
      if (signal) {
        if (signal.aborted) {
          resolve({ error: signalReason(signal) });
          return;
        }
        signal.addEventListener(
          "abort",
          () => this.#drop(ticket, signalReason(signal) || (ticket.stopReason ? ticket.stopReason() : "")),
          { once: true },
        );
      }
      this.#queue.push(ticket);
      // 高优先级插队；同优先级保持先来先服务
      this.#queue.sort((a, b) => b.priority - a.priority || a.seq - b.seq);
      this.#pump();
    });
  }

  // 排队中被中断：摘除票据并唤醒调用方。摘的是队首且间隔计时器在跑时重排计时
  //（新队首的 interval 未必与旧队首一致，不能让旧计时器提前放行）
  #drop(ticket, reason) {
    const idx = this.#queue.indexOf(ticket);
    if (idx < 0) return;
    this.#queue.splice(idx, 1);
    if (idx === 0 && this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    ticket.resolve({ error: reason || "CANCELLED" });
    this.#pump();
  }

  #pump() {
    if (this.#active || this.#queue.length === 0 || this.#timer) return;
    const next = this.#queue[0];
    const wait = Math.max(0, this.#lastStart + next.interval - Date.now());
    this.#timer = setTimeout(() => {
      this.#timer = null;
      const ticket = this.#queue[0];
      if (!ticket) return;
      // 取消/暂停的票据不占车道：回传停止原因让调用方直接放弃本次请求并推进队列
      const reason = ticket.stopReason ? ticket.stopReason() : "";
      if (reason) {
        this.#queue.shift();
        ticket.resolve({ error: reason });
        this.#pump();
        return;
      }
      this.#queue.shift();
      this.#active = ticket;
      this.#lastStart = Date.now();
      ticket.resolve(() => this.#release(ticket));
    }, wait);
  }

  #release(ticket) {
    if (this.#active !== ticket) return;
    this.#active = null;
    this.#pump();
  }
}
const requestGate = new RequestGate();

export { requestGate };
