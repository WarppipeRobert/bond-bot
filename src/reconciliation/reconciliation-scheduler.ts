type AsyncJob = () => Promise<void>;

export class ReconciliationScheduler {
  private timer?: NodeJS.Timeout;

  public constructor(
    private readonly job: AsyncJob,
    private readonly intervalMs: number
  ) {}

  public start(): void {
    if (this.timer !== undefined) return;
    this.scheduleNext();
  }

  public stop(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  private scheduleNext(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.runAndReschedule();
    }, this.intervalMs);
    // Allow Node.js to exit if this is the only thing keeping the event loop alive
    this.timer.unref();
  }

  private async runAndReschedule(): Promise<void> {
    try {
      await this.job();
    } catch (error) {
      console.error('[ReconciliationScheduler] Job failed:', error);
    }
    // Reschedule even if job failed
    if (this.timer === undefined) {
      this.scheduleNext();
    }
  }
}
