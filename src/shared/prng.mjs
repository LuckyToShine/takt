/** FNV-1a: turns any string or number into a 32-bit seed. */
export function hashSeed(value) {
  let h = 0x811c9dc5;
  for (const byte of Buffer.from(String(value))) h = Math.imul(h ^ byte, 0x01000193);
  return h >>> 0;
}

/** mulberry32: returns a function yielding floats in [0, 1). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
