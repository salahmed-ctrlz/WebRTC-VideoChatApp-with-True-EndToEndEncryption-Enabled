// A small picture of a key: a mirrored glyph derived from the safety code. Same key, same picture,
// so people can compare it at a glance next to the numbers. It carries no secret: the code is a hash.
import { glyph } from './avatar.js';

export function keyArt(safetyCode, size = 40) {
  const bits = [];
  for (const ch of safetyCode.replace(/\s/g, '')) {
    const n = parseInt(ch, 16);
    for (let i = 3; i >= 0; i--) bits.push((n >> i) & 1);
  }
  return glyph(bits, 'var(--accent)', size, 'keyart');
}
