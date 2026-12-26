class PauseGate {
  constructor(onPaused = () => {}) {
    this.paused = false;
    this.waiters = new Set();
    this.onPaused = onPaused;
  }

  pause() {
    this.paused = true;
  }

  resume() {
    this.paused = false;
    for (const wake of this.waiters) wake();
  }

  async wait(signal) {
    signal?.throwIfAborted();
    while (this.paused) {
      this.onPaused();
      await new Promise((resolve, reject) => {
        const clear = () => {
          this.waiters.delete(wake);
          signal?.removeEventListener("abort", abort);
        };
        const wake = () => { clear(); resolve(); };
        const abort = () => { clear(); reject(signal.reason); };
        this.waiters.add(wake);
        signal?.addEventListener("abort", abort, { once: true });
        if (signal?.aborted) abort();
      });
      signal?.throwIfAborted();
    }
  }
}

module.exports = { PauseGate };
