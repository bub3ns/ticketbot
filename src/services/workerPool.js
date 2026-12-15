'use strict';

const os = require('node:os');
const path = require('node:path');
const { Worker } = require('node:worker_threads');

const DEFAULT_WORKER_SCRIPT = path.resolve(__dirname, '..', 'workers', 'taskWorker.js');
const DEFAULT_TASK_TIMEOUT_MS = 15_000;
const MAX_QUEUED_TASKS = 500;

function resolveDefaultPoolSize() {
  const envRaw = Number.parseInt(String(process.env.WORKER_THREADS || ''), 10);
  if (Number.isFinite(envRaw) && envRaw >= 1 && envRaw <= 16) {
    return envRaw;
  }
  const cpus = typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length;
  return Math.max(2, Math.min(4, Math.max(1, cpus - 1)));
}

/**
 * Wielowątkowa pula Worker Threads (node:worker_threads) z:
 * - kolejką FIFO i limitem Anti-DoS (MAX_QUEUED_TASKS)
 * - per-zadaniowym timeoutem (ochrona przed zawieszeniem wątku)
 * - automatycznym restartem uszkodzonych / wygasłych wątków
 * - pełną izolacją błędów i bezpiecznym zamykaniem (shutdown).
 */
class WorkerPool {
  constructor({
    size = resolveDefaultPoolSize(),
    workerScript = DEFAULT_WORKER_SCRIPT,
    taskTimeoutMs = DEFAULT_TASK_TIMEOUT_MS,
    logger = null,
  } = {}) {
    this.size = Math.max(1, Math.min(16, Math.floor(Number(size) || 2)));
    this.workerScript = workerScript;
    this.taskTimeoutMs = Math.max(1_000, Number(taskTimeoutMs) || DEFAULT_TASK_TIMEOUT_MS);
    this.logger = logger;

    this.workers = [];
    this.queue = [];
    this.nextTaskId = 1;
    this.shuttingDown = false;

    this.stats = {
      completedTasks: 0,
      failedTasks: 0,
      timedOutTasks: 0,
      restartedWorkers: 0,
    };

    for (let i = 0; i < this.size; i += 1) {
      this.spawnWorker(i);
    }
  }

  spawnWorker(slotIndex) {
    if (this.shuttingDown) return null;

    const worker = new Worker(this.workerScript);
    if (typeof worker.unref === 'function') {
      worker.unref();
    }

    const entry = {
      slotIndex,
      worker,
      busy: false,
      currentTask: null,
      alive: true,
    };

    worker.on('message', (msg) => {
      const task = entry.currentTask;
      if (!task || msg?.id !== task.id) return;

      clearTimeout(task.timer);
      entry.currentTask = null;
      entry.busy = false;

      if (msg.ok) {
        this.stats.completedTasks += 1;
        task.resolve(msg.result);
      } else {
        this.stats.failedTasks += 1;
        task.reject(new Error(msg.error || 'Błąd wykonania zadania w wątku roboczym.'));
      }

      this.dispatchNext();
    });

    worker.on('error', (err) => {
      this.logger?.warn(`Błąd wątku roboczego #${slotIndex}:`, err?.message || err);
      this.handleWorkerFailure(entry, err);
    });

    worker.on('exit', (code) => {
      if (!entry.alive) return;
      entry.alive = false;
      if (!this.shuttingDown) {
        const err = new Error(`Wątek roboczy #${slotIndex} zakończył pracę niespodziewanie (kod: ${code}).`);
        this.handleWorkerFailure(entry, err);
      }
    });

    this.workers[slotIndex] = entry;
    return entry;
  }

  handleWorkerFailure(entry, err) {
    const task = entry.currentTask;
    if (task) {
      clearTimeout(task.timer);
      entry.currentTask = null;
      entry.busy = false;
      this.stats.failedTasks += 1;
      task.reject(err instanceof Error ? err : new Error(String(err)));
    }

    if (entry.alive) {
      entry.alive = false;
      entry.worker.terminate().catch(() => {});
    }

    if (!this.shuttingDown) {
      this.stats.restartedWorkers += 1;
      this.spawnWorker(entry.slotIndex);
      this.dispatchNext();
    }
  }

  run(type, payload = {}, { timeoutMs = this.taskTimeoutMs } = {}) {
    if (this.shuttingDown) {
      return Promise.reject(new Error('Pula wątków roboczych jest w trakcie zamykania.'));
    }
    if (this.queue.length >= MAX_QUEUED_TASKS) {
      return Promise.reject(new Error('Kolejka wątków roboczych jest przepełniona — spróbuj ponownie za chwilę.'));
    }

    return new Promise((resolve, reject) => {
      const task = {
        id: this.nextTaskId++,
        type,
        payload,
        timeoutMs: Math.max(500, Number(timeoutMs) || this.taskTimeoutMs),
        timer: null,
        resolve,
        reject,
      };
      this.queue.push(task);
      this.dispatchNext();
    });
  }

  dispatchNext() {
    if (this.shuttingDown || this.queue.length === 0) return;

    const freeEntry = this.workers.find((w) => w && w.alive && !w.busy);
    if (!freeEntry) return;

    const task = this.queue.shift();
    freeEntry.busy = true;
    freeEntry.currentTask = task;

    task.timer = setTimeout(() => {
      if (freeEntry.currentTask !== task) return;
      this.stats.timedOutTasks += 1;
      const err = new Error(`Przekroczono limit czasu (${task.timeoutMs}ms) zadania "${task.type}" w wątku roboczym.`);
      this.handleWorkerFailure(freeEntry, err);
    }, task.timeoutMs);
    if (typeof task.timer.unref === 'function') {
      task.timer.unref();
    }

    try {
      freeEntry.worker.postMessage({
        id: task.id,
        type: task.type,
        payload: task.payload,
      });
    } catch (err) {
      clearTimeout(task.timer);
      freeEntry.currentTask = null;
      freeEntry.busy = false;
      this.stats.failedTasks += 1;
      task.reject(err);
      this.dispatchNext();
    }
  }

  async ping() {
    const startedAt = Date.now();
    const res = await this.run('health_ping', { echo: startedAt }, { timeoutMs: 3_000 });
    return {
      ok: Boolean(res?.pong),
      latencyMs: Math.max(0, Date.now() - startedAt),
    };
  }

  getStats() {
    const aliveWorkers = this.workers.filter((w) => w && w.alive).length;
    const busyWorkers = this.workers.filter((w) => w && w.alive && w.busy).length;
    return {
      poolSize: this.size,
      aliveWorkers,
      busyWorkers,
      idleWorkers: Math.max(0, aliveWorkers - busyWorkers),
      queuedTasks: this.queue.length,
      completedTasks: this.stats.completedTasks,
      failedTasks: this.stats.failedTasks,
      timedOutTasks: this.stats.timedOutTasks,
      restartedWorkers: this.stats.restartedWorkers,
    };
  }

  async shutdown() {
    if (this.shuttingDown) return;
    this.shuttingDown = true;

    while (this.queue.length > 0) {
      const pending = this.queue.shift();
      pending.reject(new Error('Pula wątków roboczych została zamknięta.'));
    }

    const terminations = [];
    for (const entry of this.workers) {
      if (!entry) continue;
      if (entry.currentTask) {
        clearTimeout(entry.currentTask.timer);
        entry.currentTask.reject(new Error('Pula wątków roboczych została zamknięta.'));
        entry.currentTask = null;
      }
      entry.alive = false;
      entry.busy = false;
      terminations.push(entry.worker.terminate().catch(() => {}));
    }
    this.workers = [];
    await Promise.all(terminations);
  }
}

module.exports = {
  WorkerPool,
  resolveDefaultPoolSize,
};
