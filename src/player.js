// Player generation. Skills use Hoopland's 12 categories on a 1-100 scale,
// each stored as { cur, cap }. Physicals (STR/SPD/STM) do not count toward OVR.

import NAMES from '../data/names.json' with { type: 'json' };
import NAMES2 from '../data/names2.json' with { type: 'json' };

// Name pools. v1 = the original ~150 first / ~200 last names; v2 = ~1,500 first / ~3,200 last (SSA boys' names
// 1990-2008 and Census surnames weighted to a D1 roster). Worlds rebuild from the seed, so a save keeps the pool its
// players were made with: the campaign switches pools around generation (see useNames in campaign.js).
// Picking costs one rng draw either way, so the pool never changes ratings, only names.
let POOL = NAMES2;
export function useNames(v) { POOL = v === 1 ? NAMES : NAMES2; }

export const SKILLS = ['LAY', 'DNK', 'INS', 'MID', 'TPT', 'FTS', 'DRB', 'PAS', 'ORE', 'DRE', 'STL', 'BLK'];
export const PHYS = ['STR', 'SPD', 'STM'];
export const POSITIONS = ['PG', 'SG', 'SF', 'PF', 'C'];
export const CLASSES = ['FR', 'SO', 'JR', 'SR'];

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// Height (inches) mean/sd and weight base by position
const BODY = {
  PG: { ht: [74.5, 1.6], wtBase: 180 },
  SG: { ht: [76.5, 1.4], wtBase: 192 },
  SF: { ht: [78.5, 1.3], wtBase: 207 },
  PF: { ht: [80.5, 1.3], wtBase: 225 },
  C: { ht: [83, 1.5], wtBase: 245 },
};

// How far archetype strengths/weaknesses pull a skill from the peak (1.7 made specialists 85+ at 72 OVR).
const ARCH_SPREAD = 0.8;
// Shooting is the hardest thing to be elite at: pull it down, the OVR shift spreads the difference over everything else.
const SKILL_BIAS = { TPT: -7, MID: -5, FTS: -4 };

// OVR weights per position (weighted average of skills => 1-99)
const EQ = { LAY: 1, DNK: 1, INS: 1, MID: 1, TPT: 1, FTS: 1, DRB: 1, PAS: 1, ORE: 1, DRE: 1, STL: 1, BLK: 1 };
const OVR_W = { PG: EQ, SG: EQ, SF: EQ, PF: EQ, C: EQ };

// Archetypes: skill offsets from the player's peak (positive = strength).
// phys offsets for STR/SPD/STM.
const ARCH = {
  PG: {
    floor_general: { s: { PAS: 14, DRB: 10, TPT: 2, MID: 2, STL: 4, LAY: 0, DNK: -30, INS: -30, ORE: -30, DRE: -20, BLK: -35, FTS: 4 }, p: { SPD: 6 } },
    scoring_guard: { s: { TPT: 10, MID: 10, DRB: 8, LAY: 6, PAS: 0, FTS: 8, DNK: -25, INS: -28, ORE: -30, DRE: -22, STL: 0, BLK: -35 }, p: { SPD: 4 } },
    defensive_pest: { s: { STL: 16, DRB: 4, PAS: 6, LAY: 2, TPT: -4, MID: -6, DNK: -24, INS: -30, ORE: -26, DRE: -18, BLK: -30, FTS: -2 }, p: { SPD: 10, STM: 8 } },
    sharpshooter: { s: { TPT: 16, FTS: 12, MID: 6, DRB: 2, PAS: 2, LAY: -6, DNK: -32, INS: -32, ORE: -32, DRE: -24, STL: -4, BLK: -36 }, p: {} },
  },
  SG: {
    sharpshooter: { s: { TPT: 16, FTS: 12, MID: 8, DRB: 0, PAS: -4, LAY: -2, DNK: -22, INS: -26, ORE: -26, DRE: -20, STL: -2, BLK: -30 }, p: {} },
    slasher: { s: { LAY: 14, DNK: 4, DRB: 8, TPT: -6, MID: 0, FTS: 2, PAS: -4, INS: -14, ORE: -16, DRE: -14, STL: 2, BLK: -24 }, p: { SPD: 8, STR: 4 } },
    two_way: { s: { STL: 12, TPT: 6, LAY: 4, MID: 2, DRB: 2, PAS: -2, FTS: 0, DNK: -14, INS: -22, ORE: -20, DRE: -12, BLK: -18 }, p: { SPD: 4, STM: 6 } },
    shot_creator: { s: { MID: 14, DRB: 12, TPT: 6, LAY: 6, FTS: 8, PAS: 2, DNK: -18, INS: -22, ORE: -24, DRE: -18, STL: -4, BLK: -30 }, p: {} },
  },
  SF: {
    wing_scorer: { s: { MID: 10, TPT: 8, LAY: 8, DNK: 2, DRB: 4, FTS: 4, PAS: -4, INS: -10, ORE: -12, DRE: -8, STL: -2, BLK: -14 }, p: {} },
    three_and_d: { s: { TPT: 12, STL: 12, DRE: 0, FTS: 2, LAY: -4, MID: -4, DRB: -8, PAS: -8, DNK: -8, INS: -16, ORE: -14, BLK: -6 }, p: { SPD: 4, STM: 6 } },
    point_forward: { s: { PAS: 12, DRB: 8, MID: 4, LAY: 4, TPT: 0, FTS: 0, DRE: 0, DNK: -6, INS: -10, ORE: -10, STL: 0, BLK: -12 }, p: {} },
    athletic_wing: { s: { DNK: 14, LAY: 10, STL: 4, BLK: 0, ORE: -2, DRE: -4, TPT: -10, MID: -6, FTS: -8, DRB: 0, PAS: -8, INS: -8 }, p: { SPD: 10, STR: 6 } },
  },
  PF: {
    stretch_four: { s: { TPT: 10, MID: 8, FTS: 6, DRE: 2, LAY: -2, DNK: -4, INS: -6, ORE: -8, BLK: -8, DRB: -16, PAS: -12, STL: -12 }, p: {} },
    post_scorer: { s: { INS: 14, LAY: 6, DNK: 4, ORE: 4, DRE: 2, MID: 0, FTS: -4, TPT: -26, DRB: -22, PAS: -10, STL: -16, BLK: -2 }, p: { STR: 10 } },
    glass_cleaner: { s: { ORE: 16, DRE: 16, BLK: 4, DNK: 2, INS: 0, LAY: -4, MID: -16, TPT: -30, FTS: -14, DRB: -26, PAS: -14, STL: -10 }, p: { STR: 8, STM: 6 } },
    athletic_finisher: { s: { DNK: 16, LAY: 6, BLK: 6, ORE: 4, DRE: 0, INS: -2, MID: -14, TPT: -24, FTS: -12, DRB: -16, PAS: -14, STL: -6 }, p: { SPD: 8 } },
  },
  C: {
    rim_protector: { s: { BLK: 18, DRE: 10, DNK: 6, ORE: 2, INS: -4, LAY: -6, MID: -24, TPT: -36, FTS: -18, DRB: -32, PAS: -16, STL: -14 }, p: { STR: 6 } },
    post_scorer: { s: { INS: 16, LAY: 4, DNK: 4, ORE: 4, DRE: 4, FTS: -6, MID: -10, TPT: -34, DRB: -28, PAS: -10, STL: -18, BLK: 0 }, p: { STR: 10 } },
    stretch_five: { s: { TPT: 4, MID: 8, FTS: 4, INS: 4, DRE: 4, BLK: 0, DNK: -2, LAY: -4, ORE: -6, DRB: -24, PAS: -10, STL: -18 }, p: { STR: -4 } },
    rebounder: { s: { ORE: 16, DRE: 16, DNK: 4, BLK: 4, INS: 2, LAY: -4, MID: -22, TPT: -36, FTS: -16, DRB: -30, PAS: -16, STL: -14 }, p: { STR: 10, STM: 4 } },
  },
};

// ---- Generator v2 (v1.35, Preston): 35 archetypes with rarity weights, more outside shooting ----
// Worlds rebuild from the seed, so saves keep the generator their players were made with (see useGen / genFrom in
// campaign.js). v1 above stays exactly as it was. In v2 each archetype's offsets are centred on zero, so big
// weaknesses no longer lift every other skill (that lift made LAY a top-3 skill for almost every guard).
let GEN = 1;
export function useGen(v) { GEN = v; }
const ARCH_SPREAD2 = 0.85, ARCH_MAX2 = 16;
const SKILL_BIAS2 = { TPT: -1, MID: 0, LAY: -1, DNK: -1 };
const A = (w, s, p = {}) => ({ w, s, p });
const ARCH2 = {
  PG: {
    floor_general: A(14, { PAS: 16, DRB: 12, TPT: 4, MID: 4, STL: 4, FTS: 4, LAY: -2, DNK: -14, INS: -14, ORE: -16, DRE: -10, BLK: -18 }, { SPD: 6 }),
    scoring_guard: A(12, { TPT: 12, MID: 12, DRB: 8, FTS: 8, LAY: 2, PAS: 0, STL: 0, DNK: -12, INS: -14, ORE: -16, DRE: -10, BLK: -18 }, { SPD: 4 }),
    combo_guard: A(10, { MID: 10, TPT: 10, DRB: 10, PAS: 8, FTS: 6, LAY: 0, STL: 2, DNK: -12, INS: -14, ORE: -16, DRE: -10, BLK: -18 }, { SPD: 4 }),
    sharpshooter: A(10, { TPT: 18, FTS: 14, MID: 8, DRB: 2, PAS: 2, LAY: -6, STL: -2, DNK: -16, INS: -16, ORE: -16, DRE: -12, BLK: -20 }),
    defensive_pest: A(8, { STL: 18, DRB: 6, PAS: 6, DRE: 0, TPT: 2, MID: -2, LAY: 0, FTS: 0, DNK: -12, INS: -16, ORE: -12, BLK: -14 }, { SPD: 10, STM: 8 }),
    crafty_guard: A(7, { DRB: 16, LAY: 8, PAS: 8, MID: 6, FTS: 6, TPT: 2, STL: 0, DNK: -16, INS: -12, ORE: -16, DRE: -12, BLK: -20 }, { SPD: -2 }),
    three_level: A(6, { LAY: 8, MID: 10, TPT: 10, FTS: 6, DRB: 6, DNK: 0, PAS: -2, STL: -2, INS: -10, ORE: -14, DRE: -10, BLK: -18 }, { SPD: 4 }),
    slasher: A(5, { LAY: 14, DRB: 10, DNK: 6, FTS: 4, MID: 0, STL: 2, PAS: 2, TPT: -4, INS: -10, ORE: -10, DRE: -10, BLK: -18 }, { SPD: 10, STR: 4 }),
  },
  SG: {
    sharpshooter: A(12, { TPT: 18, FTS: 14, MID: 10, DRB: 0, PAS: -4, LAY: -4, STL: 0, DNK: -12, INS: -14, ORE: -14, DRE: -10, BLK: -18 }),
    shot_creator: A(12, { MID: 14, DRB: 12, TPT: 8, FTS: 8, LAY: 4, PAS: 2, STL: -2, DNK: -10, INS: -12, ORE: -14, DRE: -10, BLK: -18 }),
    two_way: A(10, { STL: 14, TPT: 8, DRE: 2, LAY: 2, MID: 2, FTS: 2, DRB: 0, PAS: -2, DNK: -6, INS: -12, ORE: -10, BLK: -8 }, { SPD: 4, STM: 6 }),
    three_level: A(8, { LAY: 8, MID: 10, TPT: 10, FTS: 6, DRB: 6, DNK: 2, PAS: -4, STL: -2, INS: -10, ORE: -12, DRE: -10, BLK: -16 }, { SPD: 4 }),
    slasher: A(8, { LAY: 14, DRB: 8, DNK: 8, FTS: 4, MID: 0, STL: 2, PAS: -4, TPT: -4, INS: -8, ORE: -8, DRE: -8, BLK: -16 }, { SPD: 8, STR: 4 }),
    combo_guard: A(6, { MID: 10, TPT: 10, DRB: 10, PAS: 8, FTS: 6, LAY: 0, STL: 2, DNK: -10, INS: -14, ORE: -14, DRE: -10, BLK: -18 }),
    mid_range: A(6, { MID: 18, FTS: 10, DRB: 8, TPT: 0, LAY: 2, PAS: 0, STL: 0, DNK: -10, INS: -8, ORE: -14, DRE: -10, BLK: -18 }),
    high_flyer: A(5, { DNK: 16, LAY: 10, TPT: 2, FTS: 0, DRB: 4, MID: -2, STL: 2, BLK: 0, ORE: -4, DRE: -6, PAS: -6, INS: -8 }, { SPD: 10, STR: 2 }),
  },
  SF: {
    wing_scorer: A(12, { MID: 10, TPT: 10, LAY: 8, DRB: 4, FTS: 6, DNK: 2, PAS: -4, STL: -2, INS: -6, ORE: -8, DRE: -4, BLK: -10 }),
    three_and_d: A(12, { TPT: 14, STL: 12, DRE: 4, FTS: 4, BLK: 0, LAY: -4, MID: -2, DRB: -8, PAS: -8, DNK: -6, INS: -12, ORE: -10 }, { SPD: 4, STM: 6 }),
    athletic_wing: A(9, { DNK: 14, LAY: 10, STL: 4, BLK: 2, TPT: 0, MID: -2, FTS: -2, DRB: 0, ORE: 0, DRE: -2, PAS: -8, INS: -8 }, { SPD: 10, STR: 6 }),
    perimeter_stopper: A(8, { STL: 16, DRE: 8, BLK: 4, TPT: 4, LAY: 0, FTS: 0, MID: -4, DRB: -4, PAS: -2, DNK: -4, INS: -10, ORE: -6 }, { SPD: 6, STM: 8 }),
    point_forward: A(7, { PAS: 14, DRB: 10, MID: 4, LAY: 4, TPT: 4, FTS: 2, DRE: 2, STL: 0, DNK: -6, INS: -8, ORE: -8, BLK: -12 }),
    slasher: A(6, { LAY: 14, DNK: 10, DRB: 6, FTS: 4, MID: 0, STL: 2, TPT: -2, PAS: -4, ORE: -4, DRE: -6, INS: -6, BLK: -10 }, { SPD: 8, STR: 4 }),
    sharpshooter: A(6, { TPT: 18, FTS: 12, MID: 10, DRE: 0, LAY: -4, DRB: -4, PAS: -6, STL: -2, DNK: -8, INS: -10, ORE: -10, BLK: -8 }),
  },
  PF: {
    stretch_four: A(12, { TPT: 14, MID: 10, FTS: 8, DRE: 4, LAY: -2, DNK: -2, INS: -4, ORE: -6, BLK: -4, DRB: -12, PAS: -8, STL: -10 }),
    post_scorer: A(12, { INS: 16, LAY: 6, DNK: 4, ORE: 4, DRE: 2, MID: 4, FTS: 0, TPT: -14, DRB: -16, PAS: -6, STL: -12, BLK: 0 }, { STR: 10 }),
    glass_cleaner: A(10, { ORE: 16, DRE: 16, BLK: 6, DNK: 2, INS: 2, LAY: -2, MID: -8, TPT: -16, FTS: -8, DRB: -16, PAS: -10, STL: -8 }, { STR: 8, STM: 6 }),
    athletic_finisher: A(9, { DNK: 14, LAY: 8, BLK: 6, ORE: 4, DRE: 2, INS: 0, MID: -6, TPT: -10, FTS: -6, DRB: -10, PAS: -10, STL: -4 }, { SPD: 8 }),
    inside_out: A(7, { INS: 12, TPT: 12, MID: 6, LAY: 4, DRE: 4, FTS: 4, DNK: 0, ORE: -2, BLK: -2, PAS: -8, STL: -10, DRB: -12 }),
    point_forward: A(4, { PAS: 12, DRB: 6, MID: 6, LAY: 4, DRE: 6, TPT: 2, FTS: 2, INS: 0, DNK: -2, ORE: -2, STL: -4, BLK: -6 }),
  },
  C: {
    rim_protector: A(14, { BLK: 18, DRE: 12, DNK: 6, ORE: 4, INS: 0, LAY: -4, MID: -12, TPT: -20, FTS: -10, DRB: -18, PAS: -10, STL: -8 }, { STR: 6 }),
    post_scorer: A(12, { INS: 16, LAY: 4, DNK: 4, ORE: 6, DRE: 4, MID: 0, FTS: -2, TPT: -18, DRB: -16, PAS: -6, STL: -12, BLK: 2 }, { STR: 10 }),
    rim_runner: A(10, { DNK: 18, ORE: 10, LAY: 6, BLK: 6, DRE: 4, INS: 0, FTS: -6, MID: -10, TPT: -20, DRB: -14, PAS: -10, STL: -6 }, { SPD: 10 }),
    rebounder: A(10, { ORE: 16, DRE: 16, BLK: 6, DNK: 4, INS: 4, LAY: -2, MID: -10, TPT: -20, FTS: -8, DRB: -18, PAS: -10, STL: -8 }, { STR: 10, STM: 4 }),
    stretch_five: A(6, { TPT: 12, MID: 10, FTS: 6, INS: 4, DRE: 4, BLK: 2, DNK: -2, LAY: -2, ORE: -4, DRB: -14, PAS: -6, STL: -10 }, { STR: -4 }),
    passing_big: A(5, { PAS: 16, INS: 8, MID: 6, DRE: 6, FTS: 2, LAY: 2, DNK: 0, ORE: 0, BLK: 0, TPT: -6, DRB: -4, STL: -8 }),
  },
};
// centre each archetype on zero and cap the top end, so a strength never runs away to 99 on its own
for (const pos of Object.keys(ARCH2)) for (const a of Object.values(ARCH2[pos])) {
  const mean = SKILLS.reduce((t, k) => t + (a.s[k] || 0), 0) / SKILLS.length;
  a.o = Object.fromEntries(SKILLS.map((k) => [k, Math.min(ARCH_MAX2, ((a.s[k] || 0) - mean) * ARCH_SPREAD2) + (SKILL_BIAS2[k] || 0)]));
}
// every (position, archetype) slot, for spreading archetypes across a recruit class
export const ARCH_SLOTS = Object.entries(ARCH2).flatMap(([pos, as]) => Object.entries(as).map(([k, a]) => [pos, k, a.w]));

// ---- Generator v3 (Preston, Hoopland-style variety): v2's 35 archetypes plus 17 more (52), and A-potential recruits
// blend in a second archetype ("Slashing Sharpshooter"). Layup is pulled down a little more so only finishers max it.
// Saves keep v2 for every class generated before gen3From (see campaign.js), so nothing already made changes.
const SKILL_BIAS3 = { TPT: 0, MID: 0, LAY: -3, DNK: -1, DRB: -1 };
const ARCH3_ADD = {
  PG: {
    ball_hawk: A(6, { STL: 18, DRB: 10, TPT: 4, FTS: 4, LAY: 2, PAS: 4, MID: 0, DRE: -4, DNK: -14, INS: -16, ORE: -14, BLK: -16 }, { SPD: 10 }),
    all_around: A(4, { LAY: 6, DRB: 8, TPT: 8, MID: 6, PAS: 8, FTS: 6, STL: 4, DRE: 2, DNK: -6, INS: -12, ORE: -12, BLK: -14 }),
  },
  SG: {
    three_and_d: A(10, { TPT: 16, STL: 14, DRE: 2, FTS: 6, LAY: -2, MID: 0, DRB: -6, PAS: -8, DNK: -8, INS: -14, ORE: -12, BLK: -10 }, { SPD: 4, STM: 6 }),
    spot_up: A(8, { TPT: 20, FTS: 14, MID: 6, LAY: -4, DRB: -8, PAS: -8, STL: 0, DNK: -12, INS: -14, ORE: -14, DRE: -8, BLK: -18 }),
    perimeter_stopper: A(6, { STL: 16, DRE: 6, TPT: 4, LAY: 2, FTS: 2, DRB: 2, MID: -2, PAS: -2, DNK: -6, INS: -14, ORE: -10, BLK: -8 }, { SPD: 8, STM: 6 }),
    ball_hawk: A(5, { STL: 18, DRB: 8, TPT: 6, FTS: 2, LAY: 2, PAS: 0, MID: 0, DRE: -2, DNK: -10, INS: -14, ORE: -12, BLK: -14 }, { SPD: 10 }),
  },
  SF: {
    spot_up: A(7, { TPT: 20, FTS: 12, MID: 6, DRE: 2, LAY: -4, DRB: -8, PAS: -8, STL: -2, DNK: -8, INS: -10, ORE: -10, BLK: -8 }),
    defensive_specialist: A(6, { STL: 14, BLK: 10, DRE: 10, LAY: 2, PAS: 0, DNK: 2, TPT: -8, MID: -8, FTS: -4, DRB: -8, INS: -6, ORE: 0 }, { SPD: 6, STM: 6 }),
    mid_range: A(5, { MID: 18, FTS: 10, DRB: 6, TPT: 2, LAY: 2, PAS: 0, STL: 0, DNK: -6, INS: -6, ORE: -10, DRE: -4, BLK: -10 }),
    stretch_forward: A(5, { TPT: 16, MID: 12, FTS: 8, DRE: 6, LAY: 0, DNK: -4, DRB: -6, PAS: -6, STL: -4, INS: -6, ORE: -6, BLK: -6 }),
  },
  PF: {
    rim_protector: A(6, { BLK: 18, DRE: 12, DNK: 6, ORE: 4, INS: 2, LAY: -4, MID: -10, TPT: -16, FTS: -8, DRB: -16, PAS: -10, STL: -6 }, { STR: 6 }),
    rim_runner: A(6, { DNK: 18, ORE: 10, LAY: 6, BLK: 6, DRE: 4, INS: 0, FTS: -6, MID: -10, TPT: -16, DRB: -12, PAS: -10, STL: -4 }, { SPD: 8 }),
    interior_defender: A(5, { BLK: 14, DRE: 12, INS: 10, ORE: 4, DNK: 2, LAY: 0, MID: -8, TPT: -18, FTS: -8, DRB: -16, PAS: -10, STL: -6 }, { STR: 10 }),
    high_flyer: A(4, { DNK: 18, LAY: 10, DRB: 4, TPT: 2, FTS: 0, STL: 2, BLK: 2, ORE: 0, DRE: -2, MID: -4, PAS: -8, INS: -6 }, { SPD: 12 }),
  },
  C: {
    interior_defender: A(7, { BLK: 14, DRE: 12, INS: 10, ORE: 4, DNK: 2, LAY: 0, MID: -8, TPT: -20, FTS: -8, DRB: -18, PAS: -10, STL: -8 }, { STR: 10 }),
    inside_out: A(5, { INS: 12, TPT: 12, MID: 6, LAY: 2, DRE: 6, FTS: 4, DNK: 0, ORE: 0, BLK: 0, PAS: -8, STL: -10, DRB: -14 }),
    athletic_finisher: A(5, { DNK: 16, LAY: 8, BLK: 6, ORE: 6, DRE: 4, INS: 0, MID: -8, TPT: -16, FTS: -8, DRB: -12, PAS: -10, STL: -4 }, { SPD: 8 }),
  },
};
const ARCH3 = {};
for (const pos of Object.keys(ARCH2)) {
  ARCH3[pos] = {};
  for (const [k, a] of Object.entries({ ...ARCH2[pos], ...ARCH3_ADD[pos] })) {
    const mean = SKILLS.reduce((t, x) => t + (a.s[x] || 0), 0) / SKILLS.length;
    ARCH3[pos][k] = { w: a.w, s: a.s, p: a.p,
      o: Object.fromEntries(SKILLS.map((x) => [x, Math.min(ARCH_MAX2, ((a.s[x] || 0) - mean) * ARCH_SPREAD2) + (SKILL_BIAS3[x] || 0)])) };
  }
}
// A-potential (90+) recruits blend in a second archetype from their position: 65% primary, 35% second.
const BLEND_POT = 90, BLEND_W = 0.35;
const slotsOf = (t) => Object.entries(t).flatMap(([pos, as]) => Object.entries(as).map(([k, a]) => [pos, k, a.w]));
export const archSlots = (gen) => (gen === 3 ? ARCH3_SLOTS : ARCH_SLOTS);
const ARCH3_SLOTS = slotsOf(ARCH3);
const ARCH_NAMES = { three_and_d: '3-and-D', two_way: '2-way guard', three_level: '3-level scorer', mid_range: 'mid-range specialist',
  inside_out: 'inside-out scorer', stretch_four: 'stretch 4', stretch_five: 'stretch 5', spot_up: 'spot-up shooter' };
// adjective for the blended (second) archetype: "slashing sharpshooter"
const ARCH_ADJ = {
  floor_general: 'playmaking', scoring_guard: 'scoring', combo_guard: 'combo', sharpshooter: 'sharpshooting', defensive_pest: 'pesky',
  crafty_guard: 'crafty', three_level: '3-level', slasher: 'slashing', shot_creator: 'shot-creating', two_way: '2-way',
  mid_range: 'mid-range', high_flyer: 'high-flying', wing_scorer: 'scoring', three_and_d: '3-and-D', athletic_wing: 'athletic',
  perimeter_stopper: 'lockdown', point_forward: 'playmaking', stretch_four: 'stretch', post_scorer: 'post-scoring',
  glass_cleaner: 'glass-cleaning', athletic_finisher: 'athletic', inside_out: 'inside-out', rim_protector: 'rim-protecting',
  rim_runner: 'rim-running', rebounder: 'rebounding', stretch_five: 'stretch', passing_big: 'passing', ball_hawk: 'ball-hawking',
  all_around: 'all-around', spot_up: 'spot-up', defensive_specialist: 'defensive', stretch_forward: 'stretch',
  interior_defender: 'interior',
};
// archetype is a key ("slasher") or, for blended v3 recruits, "primary/second" ("sharpshooter/slasher")
export const archLabel = (k) => {
  const [a, b] = String(k || '').split('/');
  const base = ARCH_NAMES[a] || a.replace(/_/g, ' ');
  return b ? `${ARCH_ADJ[b] || b.replace(/_/g, ' ')} ${base}` : base;
};

// Potential score (1-100) to letter, school grading scale
export function gradeOf(score) {
  const s = Math.round(score);
  if (s >= 97) return 'A+';
  if (s >= 93) return 'A';
  if (s >= 90) return 'A-';
  if (s >= 87) return 'B+';
  if (s >= 83) return 'B';
  if (s >= 80) return 'B-';
  if (s >= 77) return 'C+';
  if (s >= 73) return 'C';
  if (s >= 70) return 'C-';
  if (s >= 67) return 'D+';
  if (s >= 63) return 'D';
  if (s >= 60) return 'D-';
  return 'F';
}

// Peak OVR the player can reach given potential score
// Potential IS the ceiling OVR (school scale: A 90-100, B 80-89, C 70-79, D 60-69).
// Potential IS the ceiling displayed OVR: a 90 potential tops out at 90 OVR (grade A-).
// peakFromPotential gives the skill average that displays as that OVR.
export const OVR_SHIFT = 8; // engine calibration offset only (engine was tuned on skills 8 higher)
export const peakFromPotential = (p) => (p - 16) / (84 / 92);
export const ceilGrade = (capOvr) => gradeOf(capOvr); // capOvr = displayed ceiling OVR
// Grade for a raw potential score (recruit scouting ranges): the grade of the ceiling it implies.
export const potGrade = (pot) => gradeOf(Math.round(pot));
// Share of peak a player shows as a high school senior: better prospects arrive more polished.
// A 97 ceiling arrives ~88, a 74 ~61, a 65 ~53; each college year closes ~38% of the gap to the cap.
export const hsDev = (pot) => Math.max(0.78, Math.min(0.89, 0.79 + (pot - 60) * 0.0024));
const YEARS_IN = { HS: 0, FR: 0, SO: 1, JR: 2, SR: 3 };

// Raw skill average (internal: generation, potential letters).
export function rawOvr(player, which = 'cur') {
  const w = OVR_W[player.pos];
  let sum = 0, wsum = 0;
  for (const k of SKILLS) {
    sum += player.skills[k][which] * w[k];
    wsum += w[k];
  }
  return sum / wsum;
}
// Displayed OVR, Hoopland-style: 16 + 0.913 x average skill, so the best possible player (average ~92) is 100.
export const OVR_BASE = 16, OVR_MULT = 84 / 92;
export const ovrFromAvg = (avg) => clamp(Math.round(OVR_BASE + OVR_MULT * avg), 1, 100);
export function ovr(player, which = 'cur') {
  return ovrFromAvg(rawOvr(player, which));
}

function pickName(rng) {
  return { fn: rng.pick(POOL.first), ln: rng.pick(POOL.last) };
}

function pickHome(rng, biasState) {
  const entries = Object.entries(NAMES.stateWeights);
  const weights = entries.map(([st, w]) => (st === biasState ? w + 12 : w));
  return rng.weighted(entries, weights)[0];
}


export function newPlayerId(rng) {
  return 'p' + rng.int(0, 2 ** 31).toString(36) + rng.int(0, 2 ** 31).toString(36);
}

/**
 * Generate a player.
 * opts: { potential (1-100), pos, cls ('FR'..'SR' or 'HS'), homeBias (state), walkOn (bool) }
 */
export function generatePlayer(rng, opts = {}) {
  const pos = opts.pos || rng.pick(POSITIONS);
  const cls = opts.cls || rng.pick(CLASSES);
  const gen = opts.gen || GEN, table = gen === 3 ? ARCH3 : gen === 2 ? ARCH2 : ARCH;
  const archs = Object.keys(table[pos]);
  const prim = opts.archetype && table[pos][String(opts.archetype).split('/')[0]] ? String(opts.archetype).split('/')[0]
    : gen >= 2 ? rng.weighted(archs, archs.map((k) => table[pos][k].w)) : rng.pick(archs);
  let archetype = prim, arch = table[pos][prim];
  const potential = clamp(Math.round(opts.potential ?? 72 + rng.normal() * 11), 1, 100);
  if (gen === 3 && potential >= BLEND_POT) {
    const others = archs.filter((k) => k !== prim);
    const sec = rng.weighted(others, others.map((k) => table[pos][k].w)), b = table[pos][sec];
    archetype = `${prim}/${sec}`;
    const mix = (x, y) => (1 - BLEND_W) * (x || 0) + BLEND_W * (y || 0);
    arch = { o: Object.fromEntries(SKILLS.map((k) => [k, mix(arch.o[k], b.o[k])])),
      p: Object.fromEntries(PHYS.map((k) => [k, mix(arch.p[k], b.p[k])])) };
  }
  const peak = peakFromPotential(potential);

  // body
  const b = BODY[pos];
  const ht = clamp(Math.round(b.ht[0] + rng.normal() * b.ht[1]), { PG: 70, SG: 73, SF: 75, PF: 77, C: 79 }[pos], 88);
  const wt = Math.round(b.wtBase + (ht - b.ht[0]) * 6 + rng.normal() * 12 + (arch.p.STR || 0) * 1.2);

  // caps: peak + archetype offset + jitter, then shift so OVR(cap) ~= peak
  const skills = {};
  for (const k of SKILLS) {
    const cap = peak + (gen >= 2 ? arch.o[k] : (arch.s[k] || 0) * ARCH_SPREAD + (SKILL_BIAS[k] || 0)) + rng.normal() * 5;
    skills[k] = { cur: 0, cap };
  }
  // shift caps so OVR(cap) ~= peak, accounting for the 99 ceiling on single skills
  const clampedRaw = () => weightedRaw({ pos, skills: Object.fromEntries(SKILLS.map((k) => [k, { cap: clamp(Math.round(skills[k].cap), 1, 99) }])) }, 'cap');
  for (let iter = 0; iter < 8; iter++) {
    const diff = peak - clampedRaw();
    if (Math.abs(diff) < 0.3) break;
    for (const k of SKILLS) skills[k].cap += diff;
  }
  const base = hsDev(potential) + rng.normal() * 0.02;
  const left = Math.pow(0.62, YEARS_IN[cls] ?? 0); // share of the HS gap still to close
  const dev = 1 - (1 - base) * left;
  for (const k of SKILLS) {
    const cap = clamp(Math.round(skills[k].cap), 1, 99);
    const cur = clamp(Math.round(cap * (dev + rng.normal() * 0.025)), 1, cap);
    skills[k] = { cur, cap };
  }

  // physicals, also { cur, cap }
  const physBase = { PG: { STR: 42, SPD: 74, STM: 72 }, SG: { STR: 46, SPD: 70, STM: 72 }, SF: { STR: 54, SPD: 64, STM: 70 },
    PF: { STR: 64, SPD: 56, STM: 68 }, C: { STR: 72, SPD: 48, STM: 66 } }[pos];
  const phys = {};
  for (const k of PHYS) {
    const cap = clamp(Math.round(physBase[k] + (arch.p[k] || 0) + (peak - 75) * 0.25 + rng.normal() * 8), 15, 99);
    const cur = clamp(Math.round(cap * (dev + 0.05)), 10, cap);
    phys[k] = { cur, cap };
  }

  const age = { HS: 17, FR: 18, SO: 19, JR: 20, SR: 21 }[cls] + (rng.chance(0.35) ? 1 : 0);
  const name = pickName(rng);
  const player = {
    id: newPlayerId(rng),
    fn: name.fn,
    ln: name.ln,
    home: pickHome(rng, opts.homeBias),
    cls,
    age,
    redshirt: false,
    pos,
    archetype,
    ht,
    wt,
    num: rng.pick([0, 1, 2, 3, 4, 5, 10, 11, 12, 13, 14, 15, 20, 21, 22, 23, 24, 25, 30, 31, 32, 33, 34, 35, 40, 41, 42, 44, 45, 50, 55]),
    potential,
    grade: null,
    skills,
    phys,
    walkOn: !!opts.walkOn,
    // Hidden recruiting/personality traits (revealed later by phone calls, home visits)
    traits: {
      wantsPlayingTime: rng.int(1, 100),
      wantsNIL: rng.int(1, 100),
      sizePref: rng.pick(['small', 'medium', 'large', 'any']),
      academicFocus: rng.int(1, 100),
      partyFocus: rng.int(1, 100),
      religious: rng.chance(0.2),
      homeLoyalty: rng.int(1, 100),
      workEthic: rng.int(1, 100), // future: training gains
    },
    // Hook for future randomized pixel art. Renderer derives looks from seed; fields can override.
    appearance: { seed: rng.int(1, 2 ** 31 - 1), v: 0 },
  };
  player.grade = ceilGrade(ovr(player, 'cap')); // potential grade = ceiling OVR on the school scale
  return player;
}

function weightedRaw(p, which) {
  const w = OVR_W[p.pos];
  let s = 0, ws = 0;
  for (const k of SKILLS) { s += p.skills[k][which] * w[k]; ws += w[k]; }
  return s / ws;
}

export function walkOn(rng, pos, cls = 'FR') {
  return generatePlayer(rng, { pos, cls, potential: rng.int(68, 74), walkOn: true });
}

export const fmtHeight = (ht) => `${Math.floor(ht / 12)}'${ht % 12}"`;
export const fullName = (p) => `${p.fn} ${p.ln}`;
