// Pixel avatars: a mirrored 5x5 glyph drawn from a seed, on a tinted square in the colour the person chose.
// Same idea as GitHub identicons and Jdenticon, in about forty lines and without a dependency.
// The seed is just random text; it carries no personal data.

export const AVATAR_COLORS = ['#2447f5', '#0f9d7a', '#d6336c', '#e8590c', '#7048e8', '#1098ad', '#c92a2a', '#5c940d'];
const HEX = /^#[0-9a-fA-F]{6}$/;

export function randomSeed() {
  const b = crypto.getRandomValues(new Uint8Array(6));
  return [...b].map((x) => x.toString(36).padStart(2, '0')).join('').slice(0, 10);
}

export function newAvatar() {
  return { s: randomSeed(), c: AVATAR_COLORS[Math.floor(Math.random() * AVATAR_COLORS.length)] };
}

/** Accepts anything from the network or storage and returns a safe avatar, or null. */
export function cleanAvatar(a) {
  if (!a || typeof a !== 'object') return null;
  const s = typeof a.s === 'string' ? a.s.replace(/[^a-z0-9]/gi, '').slice(0, 12) : '';
  if (!s || !HEX.test(a.c || '')) return null;
  return { s, c: a.c.toLowerCase() };
}

// 32-bit FNV-1a, then a xorshift to spread the bits.
function bitsFor(seed, n) {
  let x = 2166136261;
  for (const ch of seed) x = Math.imul(x ^ ch.charCodeAt(0), 16777619) >>> 0;
  const out = [];
  while (out.length < n) {
    x ^= x << 13; x >>>= 0;
    x ^= x >>> 17;
    x ^= x << 5; x >>>= 0;
    for (let i = 0; i < 16 && out.length < n; i++) out.push((x >> i) & 1);
  }
  return out;
}

/** Draws a mirrored glyph from an array of 15 bits (3 columns x 5 rows, mirrored to 5 columns). */
export function glyph(bits, color, size, extraClass = '', margin = 0) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', `${-margin} ${-margin} ${5 + 2 * margin} ${5 + 2 * margin}`);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.setAttribute('class', `glyph ${extraClass}`.trim());
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.style.setProperty('--glyph', color);
  let k = 0;
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      if (!bits[k++ % bits.length]) continue;
      for (const px of x === 2 ? [2] : [x, 4 - x]) {
        const r = document.createElementNS(ns, 'rect');
        r.setAttribute('x', px);
        r.setAttribute('y', y);
        r.setAttribute('width', 1);
        r.setAttribute('height', 1);
        svg.append(r);
      }
    }
  }
  return svg;
}

export function avatarEl(av, size = 40) {
  const a = cleanAvatar(av) || { s: 'guest', c: AVATAR_COLORS[0] };
  return glyph(bitsFor(a.s, 15), a.c, size, 'avatar-glyph', 1);
}
