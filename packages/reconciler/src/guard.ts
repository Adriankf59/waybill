/**
 * What keeps the service usable when it is open to the internet: a limit on
 * how often one client may ask for work, a memory of what the log has said
 * that has an end, and one-time values for webhook requests that cost the
 * service no memory to hand out.
 *
 * Pure, apart from the clock and the key passed in, so it can be tested.
 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { isIPv6 } from "node:net";

/**
 * Who a request counts against. An IPv6 client usually holds a whole /64 and
 * can pick any address in it, so those count together. An IPv4 address
 * written as IPv6 counts as the IPv4 address.
 */
export function clientKey(address: string): string {
  const plain = address.replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i, "$1");
  if (!isIPv6(plain)) return plain;
  // Expand `::` so the first four groups are the /64.
  const [head = "", tail = ""] = plain.toLowerCase().split("::");
  const left = head === "" ? [] : head.split(":");
  const right = plain.includes("::") ? (tail === "" ? [] : tail.split(":")) : [];
  const groups = [...left, ...Array<string>(Math.max(0, 8 - left.length - right.length)).fill("0"), ...right];
  return `${groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, "")).join(":")}::/64`;
}

/**
 * A token bucket per client: `capacity` requests at once, refilled evenly
 * over `windowMs`. Clients with a full bucket are forgotten, and when more
 * than `maxClients` are remembered the ones seen longest ago go first, so
 * memory stays bounded however many addresses ask.
 */
export class RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly capacity: number,
    private readonly windowMs: number,
    private readonly maxClients = 10_000,
  ) {}

  /** Takes one request for `key`. False when it has to wait. */
  take(key: string, now = Date.now()): boolean {
    const bucket = this.buckets.get(key);
    let tokens = this.capacity;
    if (bucket !== undefined) {
      tokens = Math.min(this.capacity, bucket.tokens + ((now - bucket.at) * this.capacity) / this.windowMs);
      this.buckets.delete(key); // re-inserted below, so the map stays in order of last use
    }
    if (tokens < 1) {
      this.buckets.set(key, { tokens, at: now });
      return false;
    }
    this.buckets.set(key, { tokens: tokens - 1, at: now });
    while (this.buckets.size > this.maxClients) {
      const oldest = this.buckets.keys().next().value;
      if (oldest === undefined) break;
      this.buckets.delete(oldest);
    }
    return true;
  }

  /** Clients remembered right now. */
  get size(): number {
    return this.buckets.size;
  }
}

/**
 * What the log has said, so that it says it once. Strangers decide how much
 * there is to say, a line for every transfer they send, so only the newest
 * `most` are remembered: what lies further back could be said again.
 */
export class SaidBefore {
  private readonly said = new Set<string>();

  constructor(private readonly most: number) {}

  /** Whether `what` is new, as far as this goes back. From now on it is not. */
  isNew(what: string): boolean {
    if (this.said.has(what)) return false;
    this.said.add(what);
    const [oldest] = this.said;
    if (this.said.size > this.most && oldest !== undefined) this.said.delete(oldest);
    return true;
  }
}

/**
 * One-time values for webhook requests. A value carries its own expiry and
 * is signed with a key only this process holds, so handing one out stores
 * nothing: no one can fill the service up by asking for many. Only a value
 * that was used in a request the vault's owner signed is remembered, until
 * it expires, so the same signed request cannot be sent twice.
 */
export class Nonces {
  private readonly key: Buffer;
  private readonly used = new Map<string, number>();

  constructor(
    private readonly lifetimeMs: number,
    key: Buffer = randomBytes(32),
  ) {
    this.key = key;
  }

  private mac(vault: string, expires: number, salt: string): string {
    return createHmac("sha256", this.key).update(`${vault}|${expires}|${salt}`).digest("hex");
  }

  /** A value for a request about `vault`, good for the lifetime given. */
  issue(vault: string, now = Date.now()): string {
    const expires = now + this.lifetimeMs;
    const salt = randomBytes(8).toString("hex");
    return `${expires}.${salt}.${this.mac(vault, expires, salt)}`;
  }

  /** Whether `nonce` was issued here for `vault`, has not expired, and was not used yet. */
  valid(nonce: string, vault: string, now = Date.now()): boolean {
    const match = /^(\d{13,15})\.([0-9a-f]{16})\.([0-9a-f]{64})$/.exec(nonce);
    if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return false;
    const expires = Number(match[1]);
    if (expires < now || this.used.has(nonce)) return false;
    const expected = Buffer.from(this.mac(vault, expires, match[2]), "hex");
    return timingSafeEqual(expected, Buffer.from(match[3], "hex"));
  }

  /**
   * Uses `nonce` up, once the request with it has been checked. False when
   * the same request was quicker: it can be sent twice at the same moment, and
   * only one of the two may go on.
   */
  spend(nonce: string, now = Date.now()): boolean {
    for (const [value, expires] of this.used) if (expires < now) this.used.delete(value);
    if (this.used.has(nonce)) return false;
    this.used.set(nonce, Number(nonce.split(".")[0]));
    return true;
  }
}
