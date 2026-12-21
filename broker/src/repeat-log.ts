/** An unchanged report is written again only after this. */
export const REPORT_REPEAT_MS = 24 * 3_600_000;

/**
 * Remembers which reports were written for a session, so a condition that
 * recurs on every reaper sweep is logged once per interval. Every distinct cause
 * is kept: two causes can alternate, and a "last cause" memory would then report
 * both forever. In-process only, so a broker restart reports once more.
 */
export class RepeatLog {
  private readonly seen = new Map<string, Map<string, number>>();

  constructor(
    private readonly repeatMs: number = REPORT_REPEAT_MS,
    private readonly clock: () => number = Date.now,
  ) {}

  /**
   * Run `write` unless the same report was written within the interval. It is
   * recorded only after `write` returns, so a report that a failing logger
   * dropped is tried again.
   */
  once(sessionID: string, cause: string, write: () => void): void {
    const now = this.clock();
    const reports = this.seen.get(sessionID) ?? new Map<string, number>();
    const last = reports.get(cause);
    if (last !== undefined && now - last < this.repeatMs) return;
    for (const [old, at] of reports) if (now - at >= this.repeatMs) reports.delete(old);
    write();
    reports.set(cause, now);
    this.seen.set(sessionID, reports);
  }

  /** The condition ended: the same cause is news again. */
  clear(sessionID: string): void {
    this.seen.delete(sessionID);
  }
}
