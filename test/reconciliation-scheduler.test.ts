import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { ReconciliationScheduler } from '../src/reconciliation/reconciliation-scheduler.js';

describe('ReconciliationScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not run the job before start() is called', () => {
    const job = vi.fn().mockResolvedValue(undefined);
    new ReconciliationScheduler(job, 1000);

    vi.advanceTimersByTime(5000);
    expect(job).not.toHaveBeenCalled();
  });

  it('runs the job periodically after start()', async () => {
    const job = vi.fn().mockResolvedValue(undefined);
    const scheduler = new ReconciliationScheduler(job, 1000);

    scheduler.start();
    expect(job).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1000);
    expect(job).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2000);
    expect(job).toHaveBeenCalledTimes(3);

    scheduler.stop();
  });

  it('stops running job when stop() is called', async () => {
    const job = vi.fn().mockResolvedValue(undefined);
    const scheduler = new ReconciliationScheduler(job, 1000);

    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(job).toHaveBeenCalledTimes(1);

    scheduler.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(job).toHaveBeenCalledTimes(1);
  });

  it('reschedules even if the job fails/throws an error', async () => {
    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const job = vi.fn().mockRejectedValueOnce(new Error('Network error')).mockResolvedValue(undefined);
    const scheduler = new ReconciliationScheduler(job, 1000);

    scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(job).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1000);
    expect(job).toHaveBeenCalledTimes(2);

    scheduler.stop();
    consoleSpy.mockRestore();
  });
});
