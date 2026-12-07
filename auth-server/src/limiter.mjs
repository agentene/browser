// Failed secret attempts per client address: after MAX_FAILURES within
// WINDOW_MS that address gets 429 until the window has passed. A success
// clears its count. In-flight async verifications (scrypt) are counted
// against both the per-address failure budget and a global concurrency cap
// so concurrent bursts cannot bypass MAX_FAILURES or saturate libuv.

export const MAX_FAILURES = 10;
export const WINDOW_MS = 15 * 60 * 1000;
export const MAX_CONCURRENT = 16;

export class Limiter {
  constructor(max = MAX_FAILURES, windowMs = WINDOW_MS, maxConcurrent = MAX_CONCURRENT) {
    this.max = max;
    this.windowMs = windowMs;
    this.maxConcurrent = maxConcurrent;
    this.failures = new Map(); // address -> { count, since }
    this.inFlight = new Map(); // address -> active count
    this.totalInFlight = 0;
  }

  entry(address, now) {
    const e = this.failures.get(address);
    if (e && now - e.since >= this.windowMs) {
      this.failures.delete(address);
      return null;
    }
    return e ?? null;
  }

  // Seconds until the address may try again, 0 = now.
  blockedFor(address, now = Date.now()) {
    const e = this.entry(address, now);
    const active = this.inFlight.get(address) || 0;
    const count = (e?.count || 0) + active;
    if (count < this.max) return 0;
    const since = e?.since ?? now;
    return Math.max(1, Math.ceil((since + this.windowMs - now) / 1000));
  }

  // Reserve a slot before an async verification (e.g. scrypt). Returns
  // `{ wait }` (seconds) when the address is blocked or the global cap is
  // saturated, otherwise `{ release(ok, now?) }` where `ok === true` clears
  // failures, `ok === false` records a failure, and `ok === null` releases
  // without changing the failure count.
  acquire(address, now = Date.now()) {
    const wait = this.blockedFor(address, now);
    if (wait) return { wait };
    if (this.totalInFlight >= this.maxConcurrent) return { wait: 60, busy: true };
    this.inFlight.set(address, (this.inFlight.get(address) || 0) + 1);
    this.totalInFlight += 1;
    let released = false;
    return {
      wait: 0,
      release: (ok, at = Date.now()) => {
        if (released) return;
        released = true;
        const left = (this.inFlight.get(address) || 1) - 1;
        if (left > 0) this.inFlight.set(address, left);
        else this.inFlight.delete(address);
        this.totalInFlight = Math.max(0, this.totalInFlight - 1);
        if (ok === true) this.succeed(address);
        else if (ok === false) this.fail(address, at);
      },
    };
  }

  fail(address, now = Date.now()) {
    const e = this.entry(address, now);
    if (e) e.count += 1;
    else this.failures.set(address, { count: 1, since: now });
    if (this.failures.size > 10_000) this.failures.delete(this.failures.keys().next().value);
  }

  succeed(address) {
    this.failures.delete(address);
  }
}
