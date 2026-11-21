/** One process-wide inspection worker; active work owns its slot through cleanup. */
export type InspectionQueueErrorCode = "INSPECTION_ABORTED" | "INSPECTION_QUEUE_TIMEOUT";

export class InspectionQueueError extends Error {
  constructor(readonly code: InspectionQueueErrorCode, message: string) {
    super(message);
    this.name = code === "INSPECTION_ABORTED" ? "AbortError" : "InspectionQueueError";
  }
}

export interface InspectionQueueOptions {
  signal?: AbortSignal;
  /** Queue waiting only; a worker's execution deadline starts when it runs. */
  queueTimeoutMs?: number;
}

const DEFAULT_QUEUE_TIMEOUT_MS = 180_000;
const MAX_QUEUE_TIMEOUT_MS = 300_000;
type Job = {
  state: "queued" | "running" | "finished";
  controller: AbortController;
  timer?: ReturnType<typeof setTimeout>;
  detach: () => void;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
};

const canceled = () => new InspectionQueueError("INSPECTION_ABORTED", "Inspection was canceled");

export class InspectionQueue {
  private pending: Job[] = [];
  private active: Job | null = null;

  get running(): boolean { return this.active !== null; }
  get queued(): number { return this.pending.length; }

  enqueue<T>(work: (signal: AbortSignal) => Promise<T>, options: InspectionQueueOptions = {}): Promise<T> {
    const waitMs = options.queueTimeoutMs ?? DEFAULT_QUEUE_TIMEOUT_MS;
    if (!Number.isFinite(waitMs) || waitMs < 0 || waitMs > MAX_QUEUE_TIMEOUT_MS) {
      return Promise.reject(new RangeError(`Inspection queue timeout must be between 0 and ${MAX_QUEUE_TIMEOUT_MS} ms`));
    }
    if (options.signal?.aborted) return Promise.reject(canceled());

    const controller = new AbortController();
    let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void;
    const result = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    const job: Job = {
      state: "queued", controller, detach: () => {},
      run: () => work(controller.signal),
      resolve: value => resolve(value as T), reject,
    };
    this.pending.push(job);
    job.timer = setTimeout(() => this.cancel(job, new InspectionQueueError("INSPECTION_QUEUE_TIMEOUT", `Inspection waited more than ${waitMs} ms for the browser worker`)), waitMs);
    if (options.signal) {
      const signal = options.signal;
      const abort = () => this.cancel(job, canceled());
      signal.addEventListener("abort", abort, { once: true });
      job.detach = () => signal.removeEventListener("abort", abort);
      // Covers cancellation between the first check and listener registration.
      if (signal.aborted) abort();
    }
    this.pump();
    return result;
  }

  private cancel(job: Job, reason: InspectionQueueError): void {
    if (job.state === "finished") return;
    if (!job.controller.signal.aborted) job.controller.abort(reason);
    if (job.state === "running") {
      // The worker observes its signal and rejects after its own finally block.
      // Never Promise.race here: releasing early could overlap Chrome processes.
      return;
    }
    const index = this.pending.indexOf(job);
    if (index !== -1) this.pending.splice(index, 1);
    this.finish(job);
    job.reject(reason);
    this.pump();
  }

  private finish(job: Job): void {
    job.state = "finished";
    if (job.timer) clearTimeout(job.timer);
    job.timer = undefined;
    job.detach();
  }

  private pump(): void {
    if (this.active) return;
    const job = this.pending.shift();
    if (!job) return;
    this.active = job;
    job.state = "running";
    if (job.timer) clearTimeout(job.timer);
    job.timer = undefined;
    void this.execute(job);
  }

  private async execute(job: Job): Promise<void> {
    try {
      job.controller.signal.throwIfAborted();
      const value = await job.run();
      // A worker that completed concurrently with cancellation must not return
      // a successful stale result to its caller.
      job.controller.signal.throwIfAborted();
      job.resolve(value);
    } catch (error) {
      job.reject(job.controller.signal.aborted ? job.controller.signal.reason : error);
    } finally {
      this.finish(job);
      this.active = null;
      this.pump();
    }
  }
}

/** API preview and agent tools must import this same instance. */
export const inspectionQueue = new InspectionQueue();
