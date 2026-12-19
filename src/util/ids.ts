import { randomBytes } from 'node:crypto';

// Crockford base32, same alphabet as ULID.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const RAND_LEN = 16;

let lastTime = -1;
let lastRand: number[] = [];

function encodeTime(now: number): string {
  let time = '';
  let t = Math.max(0, now);
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  return time;
}

/**
 * ULID-shaped identifier (26 chars). The first 10 characters encode the
 * creation time, so ids sort lexicographically by creation order — which lets
 * the store use (ts, id) as a stable cursor.
 *
 * Monotonic within a process: ids created in the same millisecond keep
 * increasing, so rows recorded in one burst keep their true order.
 */
export function ulid(now: number = Date.now()): string {
  if (now !== lastTime) {
    if (now > lastTime) {
      const rnd = randomBytes(RAND_LEN);
      lastRand = Array.from(rnd, (b) => b % 32);
    }
    // If the clock went backwards, reuse the previous random part and keep
    // counting so ids stay unique.
    lastTime = now;
  } else {
    for (let i = RAND_LEN - 1; i >= 0; i--) {
      const v = (lastRand[i]! + 1) & 31;
      lastRand[i] = v;
      if (v !== 0) {
        break;
      }
    }
  }
  let rand = '';
  for (let i = 0; i < RAND_LEN; i++) {
    rand += ALPHABET[lastRand[i]!];
  }
  return encodeTime(now) + rand;
}
