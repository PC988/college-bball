// Prestige must be zero-sum: 30 offseasons of rich-get-richer results never change the league total.
import { readFileSync } from 'node:fs';
import { zeroSumDeltas } from '../src/recruiting/campaign.js';
import { makeRng } from '../src/rng.js';

const schools = JSON.parse(readFileSync(new URL('../data/schools.json', import.meta.url))).schools;
const rng = makeRng(7);
const p = schools.map((s) => s.prestige), base = p.slice();
const total0 = p.reduce((a, b) => a + b, 0);
for (let y = 1; y <= 30; y++) {
  // top programs win, go deep in March, sign the best classes and send players to the draft every year
  const pull = p.map((v, i) => (base[i] - v) * (v > base[i] ? 0.15 : 0.08));
  const d = zeroSumDeltas(p.map((v, i) => ({ p: v, pull: pull[i], raw: (rng.next() - 0.5) * 8 + (v >= 85 ? 9 : v >= 70 ? 4 : 0) + pull[i] })));
  d.forEach((x, i) => { p[i] += x; });
  const total = p.reduce((a, b) => a + b, 0);
  if (total !== total0) throw new Error(`year ${y}: total ${total} != ${total0}`);
  if (Math.min(...p) < 1 || Math.max(...p) > 99) throw new Error(`year ${y}: prestige out of 1..99`);
  if (d.some((x) => Math.abs(x) > 6 || !Number.isInteger(x))) throw new Error(`year ${y}: bad delta`);
}
const at99 = p.filter((v) => v >= 99).length, top = p.slice().sort((a, b) => b - a).slice(0, 10);
console.log(`30 seasons: total ${total0} constant, ${at99} at 99, top 10 ${top.join(',')}`);
if (at99 > 3) throw new Error(`${at99} schools at 99`);
// a leaked total heals toward the target without overshooting
const leak = zeroSumDeltas(p.map((v) => ({ p: v, raw: 0 })), 60).reduce((a, b) => a + b, 0);
if (leak !== 60) throw new Error(`heal step ${leak} != 60`);
console.log('ok');
