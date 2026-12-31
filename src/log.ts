/**
 * The only module in this project that writes to the console.
 *
 * Salon content must never reach a log. Whole error objects are the usual way
 * it leaks: discord.js attaches the message body it failed to send to the
 * error it throws, and API errors carry response bodies. So log() accepts only
 * a fixed event name plus numbers, booleans and short code-like strings, and
 * callers reduce errors with errorCode() instead of passing them along.
 */
export type LogValue = number | boolean | string;

const EVENT = /^[a-z][a-z0-9_.]{0,59}$/;
const CODE = /^[A-Za-z0-9_.:-]{1,48}$/;

export function log(event: string, fields: Record<string, LogValue> = {}): void {
  const parts = [new Date().toISOString(), EVENT.test(event) ? event : 'invalid_event'];
  for (const [key, value] of Object.entries(fields)) {
    const safe = typeof value === 'string' && !CODE.test(value) ? 'redacted' : value;
    parts.push(`${key}=${safe}`);
  }
  console.log(parts.join(' '));
}

/** Reduce any thrown value to a status or code. Never reads the message text. */
export function errorCode(err: unknown): string {
  if (typeof err !== 'object' || err === null) return 'unknown';
  const e = err as { status?: unknown; code?: unknown; name?: unknown };
  for (const candidate of [e.code, e.status, e.name]) {
    if (typeof candidate === 'number') return String(candidate);
    if (typeof candidate === 'string' && CODE.test(candidate)) return candidate;
  }
  return 'unknown';
}
