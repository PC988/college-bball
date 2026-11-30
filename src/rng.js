// Seeded RNG (mulberry32). Same seed => same world, which is what keeps saves small.
export function hashString(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function makeRng(seed) {
  let a = (typeof seed === 'string' ? hashString(seed) : seed) >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng = {
    next,
    int: (lo, hi) => lo + Math.floor(next() * (hi - lo + 1)),
    chance: (p) => next() < p,
    pick: (arr) => arr[Math.floor(next() * arr.length)],
    normal: () => {
      let u = 0, v = 0;
      while (u === 0) u = next();
      while (v === 0) v = next();
      return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
    },
    // weighted pick: items [{w, ...}] or parallel weights array
    weighted: (items, weights) => {
      const ws = weights || items.map((i) => i.w);
      let total = 0;
      for (const w of ws) total += Math.max(0, w);
      let r = next() * total;
      for (let i = 0; i < items.length; i++) {
        r -= Math.max(0, ws[i]);
        if (r <= 0) return items[i];
      }
      return items[items.length - 1];
    },
    seedChild: (label) => makeRng(hashString(String(a) + ':' + label)),
    state: () => a,
  };
  return rng;
}

// Array.prototype.sort with a random comparator gives different orders in different JS engines (V8 vs Safari's
// JavaScriptCore), so the same save built different schedules on iPhone and in Chrome. Every shuffle-by-sort goes
// through jscSort: a port of JavaScriptCore's own comparator sort, so every engine matches Safari, where the saves
// were made (checked against real iPhone saves). Sorts in place and returns the array, like .sort().
export function jscSort(array, comparator) { return jscPowerSort(array, comparator); }

// JavaScriptCore's C++ Array.prototype.sort (Powersort with galloping merges, Source/JavaScriptCore/runtime/StableSort.h).
function jscLess(cmp, a, b) { const r = cmp(a, b); return typeof r === 'boolean' ? !r : +r < 0; }
function insSort(a, lo, n, less, sortedHeader) {
  for (let i = sortedHeader + 1; i < n; i++) {
    const v = a[lo + i]; let l = 0, r = i;
    while (l < r) { const m = (l + r) >>> 1; if (!less(v, a[lo + m])) l = m + 1; else r = m; }
    for (let j = i; j > l; j--) a[lo + j] = a[lo + j - 1];
    a[lo + l] = v;
  }
}
function extendRun(a, begin, n, less) {
  let end = begin;
  if (end + 1 >= n) return end;
  if (less(a[end + 1], a[end])) {
    ++end; while (end + 1 < n && less(a[end + 1], a[end])) ++end;
    let i = begin, j = end; while (i < j) { const t = a[i]; a[i] = a[j]; a[j] = t; i++; j--; }
  } else { ++end; while (end + 1 < n && !less(a[end + 1], a[end])) ++end; }
  return end;
}
function gallopLeft(key, base, off, len, hint, less) {
  let last = 0, ofs = 1;
  if (less(base[off + hint], key)) {
    const max = len - hint;
    while (ofs < max) { if (!less(base[off + hint + ofs], key)) break; last = ofs; ofs = Math.min(ofs * 2 + 1, max); }
    last += hint; ofs += hint;
  } else {
    const max = hint + 1;
    while (ofs < max) { if (less(base[off + hint - ofs], key)) break; last = ofs; ofs = Math.min(ofs * 2 + 1, max); }
    const t = last; last = hint - ofs; ofs = hint - t;
  }
  ++last;
  while (last < ofs) { const m = last + ((ofs - last) >> 1); if (less(base[off + m], key)) last = m + 1; else ofs = m; }
  return ofs;
}
function gallopRight(key, base, off, len, hint, less) {
  let last = 0, ofs = 1;
  if (less(key, base[off + hint])) {
    const max = hint + 1;
    while (ofs < max) { if (!less(key, base[off + hint - ofs])) break; last = ofs; ofs = Math.min(ofs * 2 + 1, max); }
    const t = last; last = hint - ofs; ofs = hint - t;
  } else {
    const max = len - hint;
    while (ofs < max) { if (less(key, base[off + hint + ofs])) break; last = ofs; ofs = Math.min(ofs * 2 + 1, max); }
    last += hint; ofs += hint;
  }
  ++last;
  while (last < ofs) { const m = last + ((ofs - last) >> 1); if (less(key, base[off + m])) ofs = m; else last = m + 1; }
  return ofs;
}
function mergeRuns(dst, src, s1, e1, s2, e2, less, mg) {
  let leftLen = e1 - s1, rightLen = e2 - s2;
  if (!leftLen || !rightLen) { for (let i = s1; i < e2; i++) dst[i] = src[i]; return; }
  const skipLeft = gallopRight(src[s2], src, s1, leftLen, 0, less);
  for (let i = 0; i < skipLeft; i++) dst[s1 + i] = src[s1 + i];
  let left = s1 + skipLeft; leftLen -= skipLeft;
  if (!leftLen) { for (let i = s2; i < e2; i++) dst[i] = src[i]; return; }
  const skipRight = rightLen - gallopLeft(src[e1 - 1], src, s2, rightLen, rightLen - 1, less);
  for (let i = e2 - skipRight; i < e2; i++) dst[i] = src[i];
  const rightEnd = e2 - skipRight; rightLen -= skipRight;
  if (!rightLen) { for (let i = left; i < e1; i++) dst[i] = src[i]; return; }
  const leftEnd = e1; let right = s2, d = left, lw = 0, rw = 0;
  outer: for (;;) {
    lw = 0; rw = 0;
    while (lw < mg.v && rw < mg.v) {
      if (right < rightEnd && left < leftEnd) {
        if (less(src[right], src[left])) { dst[d++] = src[right++]; ++rw; lw = 0; } else { dst[d++] = src[left++]; ++lw; rw = 0; }
      } else break outer;
    }
    ++mg.v;
    do {
      if (mg.v > 1) --mg.v;
      if (left >= leftEnd || right >= rightEnd) break outer;
      let k = gallopRight(src[right], src, left, leftEnd - left, 0, less); lw = k;
      for (let i = 0; i < k; i++) dst[d++] = src[left++];
      dst[d++] = src[right++];
      if (left >= leftEnd || right >= rightEnd) break outer;
      k = gallopLeft(src[left], src, right, rightEnd - right, 0, less); rw = k;
      for (let i = 0; i < k; i++) dst[d++] = src[right++];
      dst[d++] = src[left++];
      if (left >= leftEnd || right >= rightEnd) break outer;
    } while (lw >= 7 || rw >= 7);
    ++mg.v;
  }
  while (left < leftEnd) dst[d++] = src[left++];
  while (right < rightEnd) dst[d++] = src[right++];
}
function clz64(x) { let n = 0; for (let b = 63n; b >= 0n; b--) { if ((x >> b) & 1n) return n; n++; } return 64; }
export function jscPowerSort(a, comparator) {
  const n = a.length; if (!n) return a;
  const less = (x, y) => jscLess(comparator, x, y);
  if (n < 8) { insSort(a, 0, n, less, 0); return a; }
  const N = BigInt(n);
  const power = (l, m, r) => { const n1 = BigInt(m - l), n2 = BigInt(r - m + 1); const A = (BigInt(l) * 2n + n1) << 62n, B = (BigInt(m) * 2n + n2) << 62n; return clz64((A / N) ^ (B / N)); };
  const ws = new Array(n), stack = [], mg = { v: 7 };
  const mkRun = (begin) => {
    let end = extendRun(a, begin, n, less);
    if (end - begin < 8) { const size = Math.min(64, n - begin); insSort(a, begin, size, less, end - begin); end = begin + size - 1; }
    while (end + 1 < n && !less(a[end + 1], a[end])) ++end;
    return [begin, end];
  };
  const merge = (lo, run1) => { mergeRuns(ws, a, lo[0], lo[1] + 1, run1[0], run1[1] + 1, less, mg); for (let i = lo[0]; i <= run1[1]; i++) a[i] = ws[i]; run1[0] = lo[0]; };
  let run1 = mkRun(0);
  while (run1[1] + 1 < n) {
    const run2 = mkRun(run1[1] + 1);
    const p = power(run1[0], run2[0], run2[1]);
    while (stack.length && stack[stack.length - 1].p > p) merge(stack.pop().run, run1);
    stack.push({ run: run1, p }); run1 = run2;
  }
  while (stack.length) merge(stack.pop().run, run1);
  return a;
}
