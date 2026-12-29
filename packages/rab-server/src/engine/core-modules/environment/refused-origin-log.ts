/**
 * BUG-001 (owner, L1; Twenty logs each refused credentialed origin once): the first refusal of each distinct Origin is
 * logged, later ones are not. Memory is bounded: at most REFUSED_ORIGIN_LOG_CAP distinct origins are remembered, then one
 * line says that further refused origins are no longer logged individually (an attacker sending endless distinct Origin
 * values can neither grow memory nor flood the log). A missing Origin (non-browser clients, same-origin GETs) is never
 * logged. The value is attacker-chosen: it is truncated and JSON-quoted, so it cannot break or forge a log line.
 */
export const REFUSED_ORIGIN_LOG_CAP = 256;
export const REFUSED_ORIGIN_MAX_LENGTH = 200;

export class RefusedOriginLog {
  private readonly seen = new Set<string>();
  private capReported = false;

  constructor(
    private readonly warn: (line: string) => void,
    private readonly cap: number = REFUSED_ORIGIN_LOG_CAP,
  ) {}

  note(origin: string | undefined | null): void {
    if (origin === undefined || origin === null || origin === '') return;
    const key = origin.slice(0, REFUSED_ORIGIN_MAX_LENGTH);
    if (this.seen.has(key)) return;
    if (this.seen.size >= this.cap) {
      if (!this.capReported) {
        this.capReported = true;
        this.warn(`refused-origin log is full (${this.cap} distinct origins): further refused origins are not logged individually`);
      }
      return;
    }
    this.seen.add(key);
    this.warn(`refused untrusted Origin ${JSON.stringify(key)} (logged once per origin)`);
  }

  get size(): number {
    return this.seen.size;
  }
}
