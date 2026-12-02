// Recruiting campaign: one day per game (32 days), 20 action points per day shared with
// training (training not built yet). Scout travels the map; rivals recruit in parallel.
// Pure logic, no DOM: the browser UI and Node tests both drive it.
import US from '../../data/us-states.json' with { type: 'json' };
import { makeRng, jscSort } from '../rng.js';
import { createWorld, SCHOOL_DATA } from '../world.js';
import { newSeasonState, simRounds, teamSchedule, standings, compactResult, recordGame, teamOf } from '../season.js';
import { Game } from '../engine/game.js';
import { packPlayer, unpackPlayer } from '../pack.js';
import { DRILLS, TRAIN_COST, trainPlayer, applyTraining } from '../training.js';
import { advanceRoster, openScholarships, MAX_ROSTER } from '../roster.js';
import { ovr, rawOvr, fullName, SKILLS, OVR_SHIFT, useNames, useGen } from '../player.js';
import { generateRecruitClass, CLASS_SIZE } from './recruits.js';
import { computeAwards } from '../awards.js';
import * as T from '../tourney.js';
import { runCombine } from '../combine.js';
import { hsStats } from '../hsstats.js';
import { initialKnowledge, applyFilm, applyExact, applyLive, revealTraits, TRAIT_LABELS, describeTrait } from './scouting.js';

export const DAYS = 32;
export const MAX_OFFERS = 10;
export const AP_PER_DAY = 20;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

export const COSTS = { film: 1, exact: 4, phone: 1, visit: 5, offer: 1, lodging: 0, event: 6 };

export const EVENTS = [
  { id: 'all-american', day: 10, name: "McDonald's All American Game", state: 'TX', top: 20, strength: 1 },
  { id: 'holiday-showcase', day: 20, name: 'Holiday Hoops Showcase', state: 'NV', top: 60, strength: 0.8 },
];
// Star ratings and national rankings come out at the end of this day.
export const SKILL_LABEL = { LAY: 'Layup', DNK: 'Dunk', INS: 'Inside scoring', MID: 'Mid-range', TPT: 'Three-point', FTS: 'Free throw', DRB: 'Ball handling', PAS: 'Passing', ORE: 'Offensive rebound', DRE: 'Defensive rebound', STL: 'Steal', BLK: 'Block' };
export const STAR_RELEASE_DAY = 3;
export const starsKnown = (ctx) => !!ctx.state.over || ctx.state.day > STAR_RELEASE_DAY;
const tag = (ctx, r) => (starsKnown(ctx) ? `#${r.rank} ` : '');

// ---------- geography ----------
export const STATES = US.states;
const toRad = (d) => (d * Math.PI) / 180;
const MILES = new Map();
export function milesBetween(a, b) {
  if (a === b) return 0;
  const key = a < b ? a + b : b + a;
  const hit = MILES.get(key); if (hit !== undefined) return hit;
  const v = milesRaw(a, b); MILES.set(key, v); return v;
}
function milesRaw(a, b) {
  if (a === 'INTL' || b === 'INTL') return 2000; // one long flight, priced like a cross-country trip
  const [lon1, lat1] = STATES[a].lonlat, [lon2, lat2] = STATES[b].lonlat;
  const dLat = toRad(lat2 - lat1), dLon = toRad(lon2 - lon1);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(3959 * 2 * Math.asin(Math.sqrt(h)));
}

// ---------- scouts ----------
const SCOUT_FIRST = ['Earl', 'Gus', 'Tammy', 'Ray', 'Dot', 'Lou', 'Marv', 'Bev', 'Hank', 'Rhonda', 'Sal', 'Vic', 'June', 'Otis', 'Pearl'];
const SCOUT_LAST = ['Haskins', 'Pruett', 'Delgado', 'Whitfield', 'Kowalski', 'Burrell', 'Okonkwo', 'Lindqvist', 'Marchetti', 'Coyle', 'Ybarra', 'Fenwick'];
export function generateScouts(seed) {
  const rng = makeRng(`${seed}:scouts`);
  return [0, 1, 2].map((i) => {
    // 220 points spread across 4 stats so every scout has a tradeoff
    const w = [rng.next(), rng.next(), rng.next(), rng.next()].map((x) => x + 0.35);
    const tot = w.reduce((a, b) => a + b, 0);
    const [accuracy, efficiency, charisma, speed] = w.map((x) => clamp(Math.round((x / tot) * 220), 25, 95));
    return { id: i, name: `${rng.pick(SCOUT_FIRST)} ${rng.pick(SCOUT_LAST)}`, accuracy, efficiency, charisma, speed };
  });
}

export function travelCost(scout, from, to) {
  const miles = milesBetween(from, to);
  if (!miles) return 0;
  return Math.max(1, Math.round((miles / 280) * (1.25 - scout.speed / 200)));
}
const effCost = (scout, base) => Math.max(1, Math.round(base * (1.2 - scout.efficiency / 250)));

// ---------- fit: how much a recruit likes a school (uses TRUE hidden traits) ----------
const FIT = new WeakMap();
export function fit(recruit, school) {
  let m = FIT.get(recruit); if (!m) FIT.set(recruit, (m = new Map()));
  let v = m.get(school.id); if (v === undefined) { v = fitRaw(recruit, school); m.set(school.id, v); }
  return v;
}
function fitRaw(recruit, school) {
  const t = recruit.traits;
  let f = 0.55 + (school.prestige / 100) * (0.45 + recruit.stars * 0.12);
  if (t.sizePref !== 'any') f += t.sizePref === school.size ? 0.15 : -0.08;
  f += (t.academicFocus / 100) * ((school.academic - 65) / 100);
  f += (t.partyFocus / 100) * ((school.party - 50) / 120);
  if (t.religious) f += school.religious ? 0.2 : -0.05;
  const miles = milesBetween(recruit.state, school.state);
  f += recruit.state === school.state ? (t.homeLoyalty / 100) * 0.45 : -(t.homeLoyalty / 100) * Math.min(1, miles / 2500) * 0.35;
  f += (t.wantsNIL / 100) * Math.min(1, school.nilBudget / 2000) * 0.35;
  return clamp(f, 0.3, 2.2) * prestigeGate(recruit, school);
}

// How well YOUR school matches one personality trait: 0 = poor fit (red) .. 1 = strong fit (green), plus a short why.
// A trait he barely cares about fits any school. Work ethic is about him, not you, so it has no fit (null).
export function traitFit(ctx, r, key) {
  const t = r.traits, sc = ctx.school;
  const care = (v) => clamp((v / 100 - 0.15) / 0.65, 0, 1); // below ~15 he does not care, ~80+ it is everything
  const blend = (w, m) => clamp(1 - w * (1 - m), 0, 1);
  switch (key) {
    case 'sizePref': return t.sizePref === 'any' ? { v: 0.8, why: 'Any size works' } : { v: t.sizePref === sc.size ? 1 : 0.1, why: `You are a ${sc.size} school` };
    case 'academicFocus': return { v: blend(care(t.academicFocus), clamp((sc.academic - 40) / 50, 0, 1)), why: `Your academics: ${sc.academic}` };
    case 'partyFocus': return { v: blend(care(t.partyFocus), clamp(sc.party / 90, 0, 1)), why: `Your social life: ${sc.party}` };
    case 'religious': return t.religious ? { v: sc.religious ? 1 : 0.05, why: sc.religious ? 'You are a religious school' : 'You are not a religious school' } : { v: 0.85, why: "Doesn't matter to him" };
    case 'homeLoyalty': {
      const same = r.state === sc.state, miles = same ? 0 : milesBetween(r.state, sc.state);
      return { v: blend(care(t.homeLoyalty), same ? 1 : 1 - Math.min(1, miles / 2000)), why: same ? 'Same state as you' : `${Math.round(miles / 10) * 10} miles from you` };
    }
    case 'wantsNIL': return { v: blend(care(t.wantsNIL), Math.min(1, sc.nilBudget / 2000)), why: `Your NIL budget: $${sc.nilBudget >= 1000 ? (sc.nilBudget / 1000).toFixed(1) + 'M' : sc.nilBudget + 'K'}` };
    case 'wantsPlayingTime': {
      const n = ctx.world.teams[ctx.state.schoolId].roster.filter((p) => !p.walkOn && p.cls !== 'SR' && p.pos === r.pos).length;
      return { v: blend(care(t.wantsPlayingTime), n <= 1 ? 1 : n === 2 ? 0.55 : 0.2), why: `You return ${n} ${r.pos}${n === 1 ? '' : 's'}` };
    }
    default: return null;
  }
}

// Recruits far above a school's level barely listen to it.
export function prestigeGate(recruit, school) {
  const c = desiredRank(school.prestige) * 0.2;
  return recruit.rank >= c ? 1 : Math.max(0.12, Math.pow(recruit.rank / c, 0.5));
}

// ---------- campaign ----------
export const DEFAULT_TACTICS = { tempo: 'normal', defense: 'man', focus: 'balanced', depth: 8, rotation: null };

function freshSeasonState(base) {
  return {
    v: 2, gainV: 4, seed: base.seed, schoolId: base.schoolId, scout: base.scout, year: base.year, rosters: base.rosters || null,
    tactics: base.tactics || { ...DEFAULT_TACTICS }, history: base.history || [],
    day: 1, ap: AP_PER_DAY, apMax: AP_PER_DAY, lodgingDue: 0, gamePlayed: false,
    scoutAt: null, gameToday: null, burned: [], knowledge: {}, interest: {}, offers: {}, commits: {},
    visits: {}, phonedToday: [], calls: {}, aiTargets: {}, log: [], over: false, userGames: {},
    train: {}, trainedToday: [], teamTrainedToday: false,
    namesFrom: base.namesFrom, // name pool switch (see hydrate); carried across seasons
    genFrom: base.genFrom, // player generator v2 from this class year on (v1.35); 0 = everything
    sigFrom: base.sigFrom, // signature 100 skills in recruit classes from this class year on (v1.44); 0 = everything
    gen3From: base.gen3From, // generator v3 (52 archetypes + blends) from this class year on; 0 = everything
    // online codes, series in progress, unsent results and the All-Time team outlive the season (v1.36: a new season
    // used to drop them, so the next post made a second code for the same save)
    online: base.online, onlineL: base.onlineL, series: base.series, seriesPending: base.seriesPending, legTeam: base.legTeam,
    careers: base.careers || {}, // pid -> season rows, see recordCareers
    highs: base.highs || {}, // pid -> career single-game highs [PTS, REB, AST, STL, BLK, 3PM]
    alumni: base.alumni || {}, // pid -> 'Name|POS' for everyone who played for you (names outlive the roster)
    prestige: base.prestige || {}, tiers: base.tiers || {}, // per-school prestige/tier that moved off the base data
    hof: base.hof || null, // sid -> top departed players [pid, name, pos, ht, face, legacy, y1, y2, GP, PTS, REB, AST, ratings|''], see induct
    scouted: base.scouted || {}, // pid -> 1 once you've seen his potential (in person); kept across seasons
  };
}

export function createCampaign({ seed = 2026, schoolId, scout }) {
  const state = freshSeasonState({ seed, schoolId, scout, year: 2026 });
  state.namesFrom = 0; // new careers use the big name pool everywhere
  state.genFrom = 0; // and the v2 generator (35 archetypes)
  state.gen3From = 0; // and v3 (52 archetypes, blended elite recruits)
  state.sigFrom = 0; // and signature 100 skills in every class
  const ctx = hydrate(state);
  state.scoutAt = ctx.school.state;
  setupAI(ctx);
  log(ctx, `Welcome to ${ctx.school.name}. Your scout ${scout.name} is based in ${STATES[ctx.school.state].name}. You have ${ctx.slots} open scholarships.`);
  return ctx;
}

// Rebuild everything derivable from the seed around a saved state.
export function hydrate(state) {
  // Saves made before the big name pool keep every name they already have: their starting world and every recruit
  // class already generated use the old pool. Recruit classes from the season after next (namesFrom) use the new one.
  if (state.namesFrom == null) state.namesFrom = (state.year || 2026) + 2;
  const oldWorld = state.namesFrom !== 0;
  // Same idea for the v2 generator (v1.35): saves from before it keep their world and current class exactly;
  // the class generated after next season's rollover is the first with the 35 archetypes.
  if (state.genFrom == null) state.genFrom = (state.year || 2026) + 2;
  useNames(oldWorld ? 1 : 2);
  // v3 (52 archetypes + blends): same rule, first used by the class generated after next season's rollover
  if (state.gen3From == null) state.gen3From = (state.year || 2026) + 2;
  // signature 100 skills (v1.44): same rule, the class you're already recruiting stays exactly as it was
  if (state.sigFrom == null) state.sigFrom = (state.year || 2026) + 2;
  useGen(state.gen3From === 0 ? 3 : state.genFrom === 0 ? 2 : 1);
  const world = createWorld(state.seed);
  useNames(2);
  if (state.year) world.year = state.year;
  if (state.rosters) {
    for (const [id, arr] of Object.entries(state.rosters)) if (world.teams[id]) world.teams[id].roster = arr.map(unpackPlayer);
  }
  // Prestige and tier move each offseason (see applyPrestige). Each team gets its own copy of its school so the
  // static data stays untouched; starting rosters above were already built from the base values.
  state.prestige ||= {}; state.tiers ||= {};
  for (const [id, t] of Object.entries(world.teams)) t.school = { ...t.school, prestige: state.prestige[id] ?? t.school.prestige, tier: state.tiers[id] ?? t.school.tier };
  state.year = world.year;
  state.tactics ||= { ...DEFAULT_TACTICS };
  state.userGames ||= {};
  state.history ||= [];
  world.teams[state.schoolId].tactics = state.tactics;
  state.train ||= {}; state.trainedToday ||= []; state.trainLog ||= []; state.trainLast ||= [];
  applyTraining(world.teams[state.schoolId].roster, state.train);
  const season = newSeasonState(world, state.seed);
  const school = world.teams[state.schoolId].school;
  useNames(state.namesFrom && world.year + 1 < state.namesFrom ? 1 : 2);
  const clsGen = world.year + 1 >= state.gen3From ? 3 : world.year + 1 >= state.genFrom ? 2 : 1;
  useGen(clsGen);
  const cls = generateRecruitClass(state.seed, world.year + 1, clsGen, world.year + 1 >= state.sigFrom);
  useNames(2); // anything generated from here on (walk-ons, new players) uses the big pool
  const byId = Object.fromEntries(cls.recruits.map((r) => [r.id, r]));
  const schools = Object.fromEntries(SCHOOL_DATA.schools.map((s) => [s.id, world.teams[s.id]?.school || s]));
  const slotsFor = (id) => openScholarships(world.teams[id].roster);
  const ctx = { state, world, season, school, recruits: cls.recruits, byId, hsTeams: cls.teams, byState: cls.byState, schools, slotsFor };
  ctx.slots = slotsFor(state.schoolId);
  ctx.schedule = teamSchedule(world, season, state.schoolId);
  // replay games already played (deterministic)
  const played = state.over ? DAYS : state.day - 1;
  if (played > 0) simRounds(world, season, ctx.schedule[played - 1].round, { fixed: state.userGames });
  const today = !state.over && ctx.schedule[state.day - 1];
  if (today && state.userGames[today.gi]) {
    simRounds(world, season, today.round - 1, { fixed: state.userGames });
    recordGame(world, season, today.gi, state.userGames[today.gi]);
  }
  ctx.schedule = teamSchedule(world, season, state.schoolId);
  return ctx;
}

export const serializeCampaign = (ctx) => JSON.stringify(ctx.state);
export const loadCampaign = (json) => migrateGain(hydrate(JSON.parse(json)));
// v1.12: rivals now gain interest at your rate. Saves from before carry rival interest built at the old, faster rate:
// scale it once by the same factor your own interest always had, so the race in progress stays fair.
function migrateGain(ctx) {
  const st = ctx.state;
  if (st.gainV === 4) return ctx;
  for (const [rid, m] of Object.entries(st.interest || {})) {
    const r = ctx.byId[rid];
    if (!r) continue;
    // before v1.12 rivals skipped GAIN; v1.13 scaled everyone by SCALE_V3 (same factor as the commit bars, which
    // moved with it). v1.14 bars stay put, so only the v1.13 step is replayed for older saves.
    const f = st.gainV === 3 ? 1 : SCALE_V3(r);
    for (const sid of Object.keys(m)) m[sid] = Math.round(m[sid] * (st.gainV !== 2 && st.gainV !== 3 && sid !== st.schoolId ? GAIN(r) : 1) * f * 10) / 10;
  }
  st.gainV = 4;
  return ctx;
}

function log(ctx, text, kind = 'info') {
  ctx.state.log.unshift({ day: ctx.state.day, text, kind });
  if (ctx.state.log.length > 300) ctx.state.log.length = 300;
}

const rngFor = (ctx, label) => makeRng(`${ctx.state.seed}:${label}:${ctx.state.day}:${ctx.state.log.length}`);

// How much scouting you've put into a recruit (for sorting the Scouted board).
export function scoutDepth(ctx, rid) {
  const k = ctx.state.knowledge[rid];
  if (!k) return null;
  const seen = SKILLS.filter((s) => k.r[s]).length, exact = SKILLS.filter((s) => k.r[s] && k.r[s][0] === k.r[s][1]).length;
  const visits = ctx.state.visits[rid] || 0, calls = (ctx.state.calls || {})[rid] || 0;
  return { seen, exact, live: !!k.pot, at: k.at || null, traits: k.traits.length, visits, calls,
    score: seen + exact * 2 + (k.pot ? 4 : 0) + k.traits.length + visits * 2 + Math.min(calls, 5) };
}
// Have you scouted this (college) player's potential, now or in a past recruiting cycle?
export const potScouted = (ctx, pid) => !!(ctx.state.scouted || {})[pid] || !!ctx.state.knowledge[pid]?.pot;
// Full scouting report on a college player (opponent): 1 AP reveals ceiling, potential and every rating. Kept across seasons.
export const fullScouted = (ctx, pid) => (ctx.state.scouted || {})[pid] === 2;
export const PLAYER_SCOUT_COST = 1;
export function scoutPlayer(ctx, pid, name = 'him') {
  if (fullScouted(ctx, pid)) return fail('You already have a full report on him.');
  const err = spend(ctx, PLAYER_SCOUT_COST); if (err) return fail(err);
  (ctx.state.scouted ||= {})[pid] = 2;
  return okMsg(ctx, `Scouted ${name} (${PLAYER_SCOUT_COST} AP). Ceiling, potential and every rating revealed.`, 'scout');
}
export function knowledgeOf(ctx, rid) {
  const k = ctx.state.knowledge[rid];
  if (k) return k;
  return initialKnowledge(makeRng(`${ctx.state.seed}:k:${rid}`), ctx.byId[rid]);
}
function touchKnowledge(ctx, rid) {
  return (ctx.state.knowledge[rid] ||= initialKnowledge(makeRng(`${ctx.state.seed}:k:${rid}`), ctx.byId[rid]));
}

export const isBurned = (ctx, rid) => (ctx.state.burned || []).includes(rid);
// Interest your staff earns per action (before fit and the 0.8 user factor). In person counts most.
export const INTEREST = { visit: 10, game: 8, event: 4, phone: 3, film: 1, exact: 1, offer: 9 };
// Every program, yours and every rival, gains interest at the same rate (v1.12: rivals used to gain ~2.5x faster on elite kids).
const GAIN = (r) => 0.8 * (r.rank <= 25 ? 0.5 : r.rank <= 50 ? 0.8 : 1);
// v1.13: bigger, readable numbers. Every school's gains on a recruit are multiplied by the same SCALE as his commit
// bar, so races and timing are unchanged but one good visit shows up as real progress.
const SCALE_V3 = (r) => (r.rank <= 25 ? 2 : r.rank <= 150 ? 1.5 : 1.25); // v1.13, kept for save migration
// v1.14: actions count for more on everyone (commit bars unchanged), so elite races move faster for all programs.
const SCALE = (r) => (r.rank <= 25 ? 3.5 : r.rank <= 50 ? 2.4 : r.rank <= 150 ? 1.8 : 1.25);
// How much fit moves interest gains: +-15% at most, same for every program (fit itself runs 0.05 to 2+).
// Fit still decides close races (tie-breaks) and who a recruit lists as favorites.
export const pull = (r, s) => clamp(Math.sqrt(fit(r, s)), 0.85, 1.15);
// Elite recruits are hard to move: everyone's actions count for less, and they commit later.
export const hardness = (r) => (r.rank <= 25 ? 0.4 : r.rank <= 50 ? 0.55 : r.rank <= 150 ? 0.8 : 1);
export const commitBar = (r) => (r.rank <= 25 ? 80 : r.rank <= 50 ? 78 : r.rank <= 150 ? 60 : 15);
function addInterest(ctx, rid, schoolId, amount) {
  const r = ctx.byId[rid];
  amount *= hardness(r) * GAIN(r) * SCALE(r); // everyone moves an elite kid slowly, at the same rate
  if (schoolId === ctx.state.schoolId && isBurned(ctx, rid)) return;
  const m = (ctx.state.interest[rid] ||= {});
  m[schoolId] = Math.round(((m[schoolId] || 0) + amount) * 10) / 10; // no cap (v1.15): more work, bigger lead
}

// Training stays open through March Madness while your team is still playing (v1.38, Preston): AP refills every round.
export function canTrain(ctx) {
  const st = ctx.state, mm = st.mm, me = st.schoolId;
  if (!st.over) return true;
  if (!mm || mm.champ || !mm.field.some((f) => f.sid === me)) return false;
  return !mm.games.some((g) => g.s && (g.a === me || g.b === me) && T.gameWinner(g) !== me); // still alive
}
function newTrainDay(st) {
  st.ap = st.apMax; st.trainedToday = []; st.teamTrainedToday = false;
  if (st.trainLog?.length) st.trainLast = st.trainLog;
  st.trainLog = [];
}
function spend(ctx, cost, training = false) {
  if (ctx.state.over && !(training && canTrain(ctx))) return 'The recruiting period is over.';
  if (ctx.state.ap < cost) return `Not enough AP (need ${cost}, have ${ctx.state.ap}).`;
  ctx.state.ap -= cost;
  return null;
}

export function commitsFor(ctx, schoolId) {
  return Object.entries(ctx.state.commits).filter(([, s]) => s === schoolId).map(([rid]) => rid);
}
export const userOffers = (ctx) => Object.entries(ctx.state.offers).filter(([, l]) => l.includes(ctx.state.schoolId)).map(([rid]) => rid);

// ---------- daily high school games ----------
export function gamesToday(ctx, st) {
  // every high school team in the state plays every day; an odd team out faces a non-recruit opponent
  const teams = Object.values(ctx.hsTeams).filter((t) => t.state === st);
  if (!teams.length) return [];
  const rng = makeRng(`${ctx.state.seed}:hsgames:${st}:${ctx.state.day}`);
  const shuffled = jscSort(teams.slice(), () => rng.next() - 0.5);
  const games = [];
  for (let i = 0; i < shuffled.length; i += 2) {
    const a = shuffled[i], b = shuffled[i + 1];
    const players = b ? [...a.players, ...b.players] : [...a.players];
    const starPower = players.reduce((s, id) => s + ctx.byId[id].stars, 0);
    const top = Math.min(...players.map((id) => ctx.byId[id].rank));
    const base = clamp(1 + Math.round(starPower / 3) + (top <= 25 ? 2 : top <= 100 ? 1 : 0), 2, 8);
    games.push({ id: `${st}:${ctx.state.day}:${i / 2}`, state: st, hid: a.id, aid: b ? b.id : null, home: a.name, away: b ? b.name : 'Visiting Prep', players, cost: effCost(ctx.state.scout, base), starPower });
  }
  return games.sort((x, y) => y.starPower - x.starPower);
}
export const gameFor = (ctx, rid) => gamesToday(ctx, ctx.byId[rid].state).find((g) => g.players.includes(rid)) || null;

export function eventToday(ctx) {
  return EVENTS.find((e) => e.day === ctx.state.day) || null;
}
// McDonald's All Americans: the top 20 in the class, shown once rankings are out
export const isMcd = (ctx, r) => starsKnown(ctx) && r.rank <= 20;
export const eventPlayers = (ctx, ev) => ctx.recruits.slice(0, ev.top).map((r) => r.id);

// ---------- user actions (each returns { ok, msg }) ----------
const fail = (msg) => ({ ok: false, msg });
const okMsg = (ctx, msg, kind) => { log(ctx, msg, kind); return { ok: true, msg }; };

export function actionCosts(ctx, rid) {
  const r = rid ? ctx.byId[rid] : null;
  return {
    film: effCost(ctx.state.scout, COSTS.film),
    exact: COSTS.exact,
    phone: COSTS.phone,
    visit: effCost(ctx.state.scout, COSTS.visit),
    offer: COSTS.offer,
    travelTo: (st) => travelCost(ctx.state.scout, ctx.state.scoutAt, st),
    inState: r ? r.state === ctx.state.scoutAt : false,
  };
}

export function travel(ctx, st) {
  if (st === ctx.state.scoutAt) return fail('Scout is already there.');
  const cost = travelCost(ctx.state.scout, ctx.state.scoutAt, st);
  const err = spend(ctx, cost); if (err) return fail(err);
  const from = ctx.state.scoutAt;
  ctx.state.scoutAt = st;
  const name = st === 'INTL' ? 'overseas' : STATES[st].name;
  return okMsg(ctx, `${ctx.state.scout.name} traveled ${milesBetween(from, st).toLocaleString()} miles to ${name} (${cost} AP).`, 'travel');
}

export const filmDone = (ctx, rid) => { const k = ctx.state.knowledge[rid]; return !!k && SKILLS.every((s) => k.r[s]); };
export function watchFilm(ctx, rid) {
  if (filmDone(ctx, rid)) return fail('Film has shown you everything. Use Exact skill or watch him in person.');
  const cost = effCost(ctx.state.scout, COSTS.film);
  const err = spend(ctx, cost); if (err) return fail(err);
  const r = ctx.byId[rid];
  const picks = applyFilm(rngFor(ctx, 'film' + rid), touchKnowledge(ctx, rid), r, ctx.state.scout.accuracy);
  addInterest(ctx, rid, ctx.state.schoolId, INTEREST.film * pull(r, ctx.school));
  const what = picks.length ? `Got a read on ${picks.map((s) => SKILL_LABEL[s]).join(' and ')}.` : 'Nothing new: every skill is already exact.';
  return okMsg(ctx, `Watched game film on ${fullName(r)} (${cost} AP). ${what}`, 'scout');
}

export function scoutExact(ctx, rid, skill) {
  if (!SKILL_LABEL[skill]) return fail('Pick a skill.');
  const k = touchKnowledge(ctx, rid);
  if (k.r[skill] && k.r[skill][0] === k.r[skill][1]) return fail('You already know that one exactly.');
  const err = spend(ctx, COSTS.exact); if (err) return fail(err);
  const r = ctx.byId[rid];
  applyExact(k, r, skill);
  addInterest(ctx, rid, ctx.state.schoolId, INTEREST.exact * pull(r, ctx.school));
  return okMsg(ctx, `Scouted ${fullName(r)}'s ${SKILL_LABEL[skill]} (${COSTS.exact} AP): ${r.skills[skill].cur}/100.`, 'scout');
}

export function attendGame(ctx, gameId) {
  if (ctx.state.gameToday) return fail('Your scout already attended a game today.');
  const g = gamesToday(ctx, ctx.state.scoutAt).find((x) => x.id === gameId);
  if (!g) return fail('That game is not in the state your scout is in today.');
  const err = spend(ctx, g.cost); if (err) return fail(err);
  ctx.state.gameToday = gameId;
  const rng = rngFor(ctx, 'live' + gameId);
  for (const id of g.players) {
    const k = touchKnowledge(ctx, id);
    applyLive(rng, k, ctx.byId[id], ctx.state.scout.accuracy);
    k.at = `${g.away} at ${g.home}, day ${ctx.state.day}`;
    addInterest(ctx, id, ctx.state.schoolId, INTEREST.game * pull(ctx.byId[id], ctx.school));
  }
  return okMsg(ctx, `Scouted ${g.away} at ${g.home} in person (${g.cost} AP). Potential revealed for ${g.players.map((id) => fullName(ctx.byId[id])).join(', ')}.`, 'scout');
}

export function attendEvent(ctx) {
  const ev = eventToday(ctx);
  if (!ev) return fail('No event today.');
  if (ctx.state.gameToday) return fail('Your scout already attended a game today.');
  if (ctx.state.scoutAt !== ev.state) return fail(`The ${ev.name} is in ${STATES[ev.state].name}.`);
  const cost = effCost(ctx.state.scout, COSTS.event);
  const err = spend(ctx, cost); if (err) return fail(err);
  ctx.state.gameToday = ev.id;
  const rng = rngFor(ctx, 'event');
  for (const id of eventPlayers(ctx, ev)) { const k = touchKnowledge(ctx, id); applyLive(rng, k, ctx.byId[id], ctx.state.scout.accuracy, ev.strength); k.at = `${ev.name}, day ${ctx.state.day}`; addInterest(ctx, id, ctx.state.schoolId, INTEREST.event * pull(ctx.byId[id], ctx.school)); }
  return okMsg(ctx, `Scouted the ${ev.name} (${cost} AP). Potential revealed for the top ${ev.top} recruits in the class.`, 'event');
}

// The McDonald's All American Game itself: East vs West, watchable live once your scout is in the gym.
export function mcdGame(ctx) {
  const ev = EVENTS.find((e) => e.id === 'all-american');
  const ids = eventPlayers(ctx, ev);
  const side = (k, name, abbr, color) => ({ school: { id: `mcd-${abbr}`, name, abbr, color }, roster: ids.filter((_, i) => i % 2 === k).map((id) => ctx.byId[id]), tactics: { tempo: 'fast', depth: 10 } });
  const gm = new Game(side(0, 'East All-Americans', 'EAST', '#c62828'), side(1, 'West All-Americans', 'WEST', '#1565c0'), { seed: `${ctx.state.seed}:${ctx.state.year}:mcdgame`, neutral: true });
  gm.userSide = 'home';
  gm.exhibition = true;
  return gm;
}
export function finishMcdGame(ctx, gm) {
  const res = gm.result();
  const all = [...res.home.players.map((p) => ({ ...p, t: 'East' })), ...res.away.players.map((p) => ({ ...p, t: 'West' }))];
  const gs = (l) => l.PTS + 0.4 * l.FGM - 0.7 * l.FGA + 0.5 * (l.ORB + l.DRB) + 0.7 * l.AST + l.STL + 0.7 * l.BLK - l.TO;
  const winT = res.home.score > res.away.score ? 'East' : 'West';
  const mvp = all.filter((p) => p.t === winT).sort((a, b) => gs(b) - gs(a))[0];
  const again = ctx.state.mcd?.year === ctx.state.year;
  ctx.state.mcd = { year: ctx.state.year, s: [res.home.score, res.away.score], mvp: mvp && { pid: mvp.id, line: `${mvp.PTS} pts, ${mvp.ORB + mvp.DRB} reb, ${mvp.AST} ast` } };
  if (!again) log(ctx, `McDonald's All American Game: ${winT} wins ${Math.max(res.home.score, res.away.score)}-${Math.min(res.home.score, res.away.score)}. MVP ${mvp ? fullName(ctx.byId[mvp.id]) + ' (' + ctx.state.mcd.mvp.line + ')' : ''}.`, 'event');
  return res;
}

export function phoneCall(ctx, rid) {
  if (ctx.state.phonedToday.includes(rid)) return fail('Already called this recruit today.');
  if (ctx.state.commits[rid]) return fail('This recruit has committed.');
  const err = spend(ctx, COSTS.phone); if (err) return fail(err);
  ctx.state.phonedToday.push(rid);
  const calls = (ctx.state.calls ||= {});
  calls[rid] = (calls[rid] || 0) + 1;
  const r = ctx.byId[rid];
  const rng = rngFor(ctx, 'phone' + rid);
  const n = rng.chance(ctx.state.scout.charisma / 250) ? 2 : 1;
  const got = revealTraits(rng, touchKnowledge(ctx, rid), n);
  addInterest(ctx, rid, ctx.state.schoolId, (INTEREST.phone * pull(r, ctx.school)) / (1 + (calls[rid] - 1) / 2));
  const what = got.length ? ` Learned: ${got.map((t) => `${TRAIT_LABELS[t]}: ${describeTrait(t, r.traits[t])}`).join('; ')}.` : ' Nothing new learned.';
  return okMsg(ctx, `Phone call with ${fullName(r)} (1 AP).${what}`, 'contact');
}

export function homeVisit(ctx, rid) {
  const r = ctx.byId[rid];
  if (r.state !== ctx.state.scoutAt) return fail(`Your scout must be in ${r.state === 'INTL' ? 'the International region' : STATES[r.state].name} for a home visit.`);
  if (ctx.state.commits[rid]) return fail('This recruit has committed.');
  if ((ctx.state.visitedToday ||= []).includes(rid)) return fail('One home visit per recruit per day. Come back tomorrow.');
  const cost = effCost(ctx.state.scout, COSTS.visit);
  const err = spend(ctx, cost); if (err) return fail(err);
  ctx.state.visits[rid] = (ctx.state.visits[rid] || 0) + 1;
  ctx.state.visitedToday.push(rid);
  const rng = rngFor(ctx, 'visit' + rid);
  const n = 2 + (rng.chance(ctx.state.scout.charisma / 120) ? 1 : 0);
  const got = revealTraits(rng, touchKnowledge(ctx, rid), n);
  const gain = INTEREST.visit * pull(r, ctx.school) * (0.8 + ctx.state.scout.charisma / 250);
  addInterest(ctx, rid, ctx.state.schoolId, gain);
  const what = got.length ? ` Learned: ${got.map((t) => `${TRAIT_LABELS[t]}: ${describeTrait(t, r.traits[t])}`).join('; ')}.` : '';
  return okMsg(ctx, `Home visit with ${fullName(r)} (${cost} AP). Interest up.${what}`, 'contact');
}

export function makeOffer(ctx, rid) {
  const offers = (ctx.state.offers[rid] ||= []);
  if (offers.includes(ctx.state.schoolId)) return fail('Already offered.');
  if (isBurned(ctx, rid)) return fail('He wants nothing to do with you after you pulled his offer.');
  if (ctx.state.commits[rid]) return fail('This recruit has committed.');
  const open = ctx.slots - commitsFor(ctx, ctx.state.schoolId).length;
  if (open <= 0) return fail('No open scholarships left.');
  if (userOffers(ctx).filter((id) => !ctx.state.commits[id]).length >= MAX_OFFERS) return fail(`Offer limit reached (${MAX_OFFERS} outstanding).`);
  const err = spend(ctx, COSTS.offer); if (err) return fail(err);
  offers.push(ctx.state.schoolId);
  addInterest(ctx, rid, ctx.state.schoolId, INTEREST.offer * pull(ctx.byId[rid], ctx.school));
  return okMsg(ctx, `Offered a scholarship to ${fullName(ctx.byId[rid])} (1 AP).`, 'offer');
}

// Release a kid who committed to you, to free his scholarship before signing day. He's burned for good
// (he won't sign with you again) and goes back on the board for everyone else.
export function releaseCommit(ctx, rid) {
  const st = ctx.state, me = st.schoolId;
  if (st.over) return fail('Signing day has passed. Classes are final.');
  if (st.commits[rid] !== me) return fail('He is not committed to you.');
  const r = ctx.byId[rid];
  delete st.commits[rid];
  st.offers[rid] = (st.offers[rid] || []).filter((s) => s !== me);
  (st.burned ||= []).includes(rid) || st.burned.push(rid);
  if (st.interest[rid]) st.interest[rid][me] = 0;
  ctx.slots = ctx.slotsFor(me);
  return okMsg(ctx, `Released ${fullName(r)} from his commitment. His scholarship is open again, and he will never play for ${ctx.school.name}.`, 'offer');
}
export function pullOffer(ctx, rid) {
  const offers = ctx.state.offers[rid] || [];
  if (!offers.includes(ctx.state.schoolId)) return fail('No offer to pull.');
  ctx.state.offers[rid] = offers.filter((s) => s !== ctx.state.schoolId);
  (ctx.state.burned ||= []).push(rid);
  if (ctx.state.interest[rid]) ctx.state.interest[rid][ctx.state.schoolId] = 0;
  return okMsg(ctx, `Pulled your offer to ${fullName(ctx.byId[rid])}. He will never play for ${ctx.school.name} now.`, 'offer');
}

// ---------- rival AI ----------
export function desiredRank(prestige) { return Math.max(3, CLASS_SIZE * Math.pow(1 - prestige / 100, 2)); }

// AI class shape by tier: how many A / B ceilings a program goes after per class (lifted late in the cycle).
const LETTER = (r) => (r._L ||= ((c) => (c >= 90 ? 'A' : c >= 80 ? 'B' : c >= 70 ? 'C' : 'D'))(ovr(r, 'cap')));
const CAP_LIFT_DAY = 24;
function classCaps(ctx, sid) {
  const s = ctx.schools[sid];
  const rng = makeRng(`${ctx.state.seed}:caps:${sid}:${ctx.state.year}`);
  if (s.tier === 'BB') return { A: 1, B: 5, D: 0 };
  if (s.tier === 'HM') return { A: rng.chance(clamp((s.prestige - 65) / 40, 0.05, 0.6)) ? 1 : 0, B: rng.chance(0.5) ? 2 : 1, D: 0 };
  if (s.tier === 'MM') return { A: 0, B: rng.chance(0.6) ? 2 : 1, D: 0 };
  return { A: 0, B: rng.chance(0.3) ? 1 : 0, D: 0 };
}
function aiWants(ctx, sid, r, caps = classCaps(ctx, sid)) {
  const L = LETTER(r);
  if (L === 'C') return true;
  if (ctx.state.day >= CAP_LIFT_DAY && L !== 'D' && ctx.schools[sid].tier !== 'BB') return true;
  const have = commitsFor(ctx, sid).filter((id) => LETTER(ctx.byId[id]) === L).length;
  return have < (caps[L] ?? 99);
}

// Can this AI program land him? A-ceiling kids only while the program is under its A quota (HM: one).
function canLand(ctx, sid, r) {
  if (sid === ctx.state.schoolId || LETTER(r) !== 'A') return true;
  // 5-stars are never quota'd out: a program that already landed a lesser A still chases a top-25 kid
  // (up to two 5-stars for a blue blood, one for anyone else, so they don't all pile into three schools)
  if (r.rank <= 25) return commitsFor(ctx, sid).filter((id) => ctx.byId[id].rank <= 25).length < (ctx.schools[sid].tier === 'BB' ? 2 : 1);
  const s = ctx.schools[sid];
  const haveA = commitsFor(ctx, sid).filter((id) => LETTER(ctx.byId[id]) === 'A').length;
  if (haveA < (s.tier === 'HM' ? 1 : classCaps(ctx, sid).A)) return true;
  // over quota: a blue blood still takes an elite kid who has it clearly on top (one extra at most)
  return s.tier === 'BB' && haveA < classCaps(ctx, sid).A + 1 && leads(ctx, sid, r.id, 1.15);
}

function leads(ctx, sid, rid, margin = 1) {
  const m = ctx.state.interest[rid] || {};
  const mine = m[sid] || 0;
  return mine > 0 && (ctx.state.offers[rid] || []).every((o) => o === sid || (m[o] || 0) * margin <= mine);
}

function pickTargets(ctx, sid, count) {
  const s = ctx.schools[sid];
  const caps = classCaps(ctx, sid);
  const rng = makeRng(`${ctx.state.seed}:targets:${sid}:${ctx.state.day}`);
  const c = desiredRank(s.prestige);
  const lo = Math.max(1, Math.floor(c * 0.35)), hi = Math.ceil(c * 1.8 + 40);
  const taken = new Set(ctx.state.aiTargets[sid] || []);
  void lo;
  let pool = ctx.recruits.filter((r) => r.rank <= hi && !ctx.state.commits[r.id] && !taken.has(r.id) && aiWants(ctx, sid, r, caps));
  if (pool.length < count) pool = ctx.recruits.filter((r) => !ctx.state.commits[r.id] && !taken.has(r.id) && aiWants(ctx, sid, r, caps)).slice(0, count * 3);
  const out = [];
  for (let i = 0; i < count && pool.length; i++) {
    const r = rng.weighted(pool, pool.map((x) => fit(x, s) ** 2 * Math.sqrt(hi / x.rank)));
    pool.splice(pool.indexOf(r), 1);
    out.push(r.id);
  }
  return out;
}

// Every recruit starts with a few favorite programs (fit, prestige, a little luck): a head start you must overcome.
function seedFavorites(ctx) {
  const ids = Object.keys(ctx.world.teams);
  for (const r of ctx.recruits) {
    const rng = makeRng(`${ctx.state.seed}:fav:${r.id}`);
    const scored = ids.map((sid) => [sid, pull(r, ctx.schools[sid]) * (0.6 + rng.next() * 0.8)]).sort((a, b) => b[1] - a[1]).slice(0, 3);
    scored.forEach(([sid, f], i) => addInterest(ctx, r.id, sid, (22 - i * 6) * f));
  }
}

function setupAI(ctx) {
  seedFavorites(ctx);
  for (const sid of Object.keys(ctx.world.teams)) {
    if (sid === ctx.state.schoolId) continue;
    ctx.state.aiTargets[sid] = pickTargets(ctx, sid, ctx.slotsFor(sid) * 4);
  }
}

// How many scholarship offers a program keeps out at once (offers are cheap, effort is not).
const AI_OFFERS = { BB: 18, HM: 16, MM: 15, LM: 14 };
function offerWave(ctx, sid, outCount) {
  const s = ctx.schools[sid];
  const out = outCount[sid] || 0;
  const want = (AI_OFFERS[s.tier] || 10) - out;
  if (want <= 0) return;
  const c = desiredRank(s.prestige);
  const late = ctx.state.day >= 25 ? 2 : 1; // late in the cycle, unfilled programs widen their search
  const lo = Math.max(1, Math.floor(c * 0.04)), hi = Math.ceil((c * 1.6 + 30) * late);
  const caps = classCaps(ctx, sid);
  const rng = makeRng(`${ctx.state.seed}:wave:${sid}:${ctx.state.day}`);
  const pool = ctx.recruits.slice(lo - 1, hi).filter((r) => r.rank >= lo && r.rank <= hi && !ctx.state.commits[r.id] && !(ctx.state.offers[r.id] || []).includes(sid) && LETTER(r) !== 'D' && canLand(ctx, sid, r));
  void caps;
  for (let i = 0; i < Math.min(want, 4) && pool.length; i++) {
    const r = rng.weighted(pool, pool.map((x) => Math.sqrt(fit(x, s) / prestigeGate(x, s)) * Math.pow(hi / x.rank, 0.9)));
    pool.splice(pool.indexOf(r), 1);
    (ctx.state.offers[r.id] ||= []).push(sid);
    addInterest(ctx, r.id, sid, 7 * pull(r, s));
    if ((r.rank <= 25 && starsKnown(ctx)) || ctx.state.offers[r.id].includes(ctx.state.schoolId)) log(ctx, `${s.name} offered ${tag(ctx, r)}${fullName(r)} (${r.pos}, ${r.state}).`, 'rival');
  }
}

// Signing day leftovers: a top-100 kid nobody could take goes to the best-fitting program that still has a spot.
function placeLeftovers(ctx) {
  const st = ctx.state, user = st.schoolId;
  for (const r of ctx.recruits.slice(0, 100)) {
    if (st.commits[r.id]) continue;
    const room = Object.values(ctx.schools).filter((s) => s.id !== user && ctx.slotsFor(s.id) - commitsFor(ctx, s.id).length > 0);
    if (!room.length) return;
    const best = room.sort((a, b) => b.prestige * fit(r, b) - a.prestige * fit(r, a))[0];
    (st.offers[r.id] ||= []).includes(best.id) || st.offers[r.id].push(best.id);
    st.commits[r.id] = best.id;
    if (r.rank <= 50 && starsKnown(ctx)) log(ctx, `#${r.rank} ${fullName(r)} committed to ${best.name}.`, 'rival');
  }
}

// Late in the cycle, a top-100 kid with fewer than three live offers draws offers from any program with a spot,
// best first, regardless of class quotas, so he signs somewhere real instead of waiting for leftovers.
function lateSuitors(ctx) {
  if (ctx.state.day < 20) return;
  const user = ctx.state.schoolId;
  const pool = Object.values(ctx.schools).filter((s) => s.id !== user).sort((a, b) => b.prestige - a.prestige);
  const room = (sid) => ctx.slotsFor(sid) - commitsFor(ctx, sid).length > 0;
  for (const r of ctx.recruits.slice(0, 100)) {
    if (ctx.state.commits[r.id]) continue;
    const offers = (ctx.state.offers[r.id] ||= []);
    let add = Math.min(2, 3 - offers.filter((sid) => sid !== user && room(sid)).length);
    for (const s of pool) {
      if (add <= 0) break;
      if (offers.includes(s.id) || !room(s.id)) continue;
      offers.push(s.id);
      addInterest(ctx, r.id, s.id, 25 * pull(r, s));
      if (starsKnown(ctx) && (r.rank <= 25 || offers.includes(user))) log(ctx, `${s.name} offered ${tag(ctx, r)}${fullName(r)} (${r.pos}, ${r.state}).`, 'rival');
      add--;
    }
  }
}

// The elite never run short of suitors: a 5-star keeps ~10 live offers from programs that can actually take him,
// the rest of the top 50 keep ~6. Programs that fill up or hit their quota get replaced by the next in line.
function topUpElite(ctx, commitCount) {
  if (ctx.state.day < 2) return;
  const user = ctx.state.schoolId;
  const hasRoom = (sid) => ctx.slotsFor(sid) - (commitCount[sid] || 0) > 0;
  const pool = Object.values(ctx.schools).filter((s) => s.id !== user && (s.tier === 'BB' || s.tier === 'HM' || s.tier === 'MM')).sort((a, b) => b.prestige - a.prestige);
  for (const r of ctx.recruits.slice(0, 50)) {
    if (ctx.state.commits[r.id]) continue;
    const need = r.rank <= 25 ? 10 : 6;
    const offers = (ctx.state.offers[r.id] ||= []);
    const live = offers.filter((sid) => sid !== user && hasRoom(sid) && canLand(ctx, sid, r)).length;
    let add = Math.min(3, need - live);
    for (const s of pool) {
      if (add <= 0) break;
      if (offers.includes(s.id) || !hasRoom(s.id) || !canLand(ctx, s.id, r)) continue;
      if (r.rank <= 25 && s.tier === 'MM') continue;
      offers.push(s.id);
      addInterest(ctx, r.id, s.id, 7 * pull(r, s));
      if (starsKnown(ctx) && (r.rank <= 25 || offers.includes(user))) log(ctx, `${s.name} offered ${tag(ctx, r)}${fullName(r)} (${r.pos}, ${r.state}).`, 'rival');
      add--;
    }
  }
}

function runAI(ctx) {
  const day = ctx.state.day;
  const outCount = {}, commitCount = {};
  for (const sid of Object.values(ctx.state.commits)) commitCount[sid] = (commitCount[sid] || 0) + 1;
  for (const [rid, l] of Object.entries(ctx.state.offers)) if (!ctx.state.commits[rid]) for (const sid of l) outCount[sid] = (outCount[sid] || 0) + 1;
  for (const sid of Object.keys(ctx.state.aiTargets)) if (ctx.slotsFor(sid) - (commitCount[sid] || 0) > 0) offerWave(ctx, sid, outCount);
  topUpElite(ctx, commitCount);
  lateSuitors(ctx);
  for (const [sid, targets] of Object.entries(ctx.state.aiTargets)) {
    const s = ctx.schools[sid];
    const slots = ctx.slotsFor(sid);
    const open = slots - commitsFor(ctx, sid).length;
    if (open <= 0) { ctx.state.aiTargets[sid] = []; continue; }
    const caps = classCaps(ctx, sid);
    let live = targets.filter((id) => !ctx.state.commits[id] && aiWants(ctx, sid, ctx.byId[id], caps));
    if (live.length < open * 2) live = live.concat(pickTargets(ctx, sid, open * 3 - live.length));
    ctx.state.aiTargets[sid] = live;
    // hidden budget: prestige-scaled points per day, no travel cost
    const budget = 2 + (s.prestige * s.prestige) / 700;
    const rng = makeRng(`${ctx.state.seed}:ai:${sid}:${day}`);
    const want = (id) => ((ctx.state.interest[id]?.[sid] || 0) + 10) * Math.pow(200 / ctx.byId[id].rank, 0.35) * (canLand(ctx, sid, ctx.byId[id]) ? 1 : 0);
    const focus = live.filter((id) => want(id) > 0).sort((a, b) => want(b) - want(a)).slice(0, open + 2);
    for (const id of focus) {
      const r = ctx.byId[id];
      const offers = (ctx.state.offers[id] ||= []);
      if (!offers.includes(sid) && rng.chance(0.5)) {
        offers.push(sid);
        addInterest(ctx, id, sid, 12 * pull(r, s));
        if ((r.rank <= 25 && starsKnown(ctx)) || offers.includes(ctx.state.schoolId)) log(ctx, `${s.name} offered ${tag(ctx, r)}${fullName(r)} (${r.pos}, ${r.state}).`, 'rival');
      }
      if (r.rank > 50) addInterest(ctx, id, sid, (budget / focus.length) * 1.6 * pull(r, s) * (0.7 + rng.next() * 0.6));
    }
  }
  eliteSuitors(ctx, commitCount);
}

// Top-50 recruits: the five best-fitting programs with a live offer are his serious suitors. Each adds about what
// you can add in a day (a blue blood slightly more). Rivals aren't limited by AP, so they work many kids at once.
function eliteSuitors(ctx, commitCount) {
  const user = ctx.state.schoolId;
  for (const r of ctx.recruits.slice(0, 50)) {
    if (ctx.state.commits[r.id]) continue;
    const m = ctx.state.interest[r.id] || {};
    const suitors = (ctx.state.offers[r.id] || []).filter((sid) => sid !== user && ctx.slotsFor(sid) - (commitCount[sid] || 0) > 0 && canLand(ctx, sid, r))
      .map((sid) => ctx.schools[sid]).sort((a, b) => b.prestige * fit(r, b) - a.prestige * fit(r, a)).slice(0, 5);
    const rng = makeRng(`${ctx.state.seed}:suit:${r.id}:${ctx.state.day}`);
    for (const s of suitors) {
      // about what you can add to one kid in a day (home visit + call, ~10), the best programs about 10% more, never a lot
      const pace = 10.5 * (0.9 + s.prestige / 500) * pull(r, s) * (0.85 + rng.next() * 0.3); // x hardness, gain inside addInterest
      addInterest(ctx, r.id, s.id, pace);
    }
  }
}

export function decisionDay(ctx, r) {
  if (r._dd) return r._dd;
  const u = makeRng(`${ctx.state.seed}:dday:${r.id}`).next();
  // 5-stars (and the McDonald's All Americans among them) decide first, before programs fill their classes
  return (r._dd = r.rank <= 25 ? 12 + Math.floor(u * 9) : r.rank <= 100 ? 10 + Math.floor(u * 13) : 6 + Math.floor(u * 22));
}
// Spots an AI program is holding for top-50 recruits it is still in on (top two by interest among his offers).
// A program won't fill those spots with lesser recruits, so elite kids still have somewhere to go late in the cycle.
// Two levels: spots held for 5-stars (top 25) block anyone ranked below 25; spots held for the top 50 block anyone below 50.
function heldSpots(ctx) {
  const h25 = {}, h50 = {}, user = ctx.state.schoolId;
  for (const r of ctx.recruits.slice(0, 50)) {
    if (ctx.state.commits[r.id]) continue;
    const m = ctx.state.interest[r.id] || {};
    const ai = (ctx.state.offers[r.id] || []).filter((sid) => sid !== user && ctx.slotsFor(sid) - commitsFor(ctx, sid).length > 0).sort((a, b) => (m[b] || 0) - (m[a] || 0)).slice(0, 3);
    for (const sid of ai) { h50[sid] = (h50[sid] || 0) + 1; if (r.rank <= 25) h25[sid] = (h25[sid] || 0) + 1; }
  }
  return { h25, h50 };
}
// Signing day: you can't sign a kid who barely knows you. Half his commit bar, capped at 40 interest.
export const userSignFloor = (r) => Math.min(40, commitBar(r) * 0.5);
function resolveCommitments(ctx, signingDay) {
  const day = ctx.state.day, user = ctx.state.schoolId;
  const held = signingDay ? { h25: {}, h50: {} } : heldSpots(ctx);
  for (const [rid, offers] of Object.entries(ctx.state.offers)) {
    if (ctx.state.commits[rid] || !offers.length) continue;
    const r = ctx.byId[rid];
    const m = ctx.state.interest[rid] || {};
    // signing day: any program with a spot can take him, quotas or not (no elite kid goes unsigned)
    const open = offers.filter((sid) => {
      const room = ctx.slotsFor(sid) - commitsFor(ctx, sid).length;
      if (room <= 0) return false;
      if (sid === user) return !signingDay || (m[sid] || 0) >= userSignFloor(r);
      if (r.rank > 25 && room <= (r.rank > 50 ? held.h50[sid] || 0 : held.h25[sid] || 0)) return false;
      return signingDay || canLand(ctx, sid, r);
    });
    if (!open.length) continue;
    // offered schools get a little passive interest each day
    for (const sid of open) addInterest(ctx, rid, sid, 0.4 * pull(r, ctx.schools[sid]));
    const ranked = open.map((sid) => [sid, m[sid] || 0]).sort((a, b) => b[1] - a[1]);
    let [lead, lv] = ranked[0];
    let sv = ranked[1]?.[1] || 0;
    const rng = makeRng(`${ctx.state.seed}:commit:${rid}:${day}`);
    // Interest has no cap, so the program that works hardest builds the biggest lead. A race still within 5 points
    // a few days past his decision day is a dead heat: he breaks it himself (best fit first, prestige next, luck).
    const tied = ranked.filter(([, v]) => v >= lv - 5);
    if (tied.length > 1 && day > decisionDay(ctx, r) + 2) {
      const pick = makeRng(`${ctx.state.seed}:tie:${rid}:${day}`);
      lead = pick.weighted(tied.map(([sid]) => sid), tied.map(([sid]) => fit(r, ctx.schools[sid]) ** 3 * (0.5 + ctx.schools[sid].prestige / 100)));
      sv = 0;
    }
    // Each recruit has a hidden decision day spread through the season (top recruits tend to wait longer).
    // From then on he commits to whoever clearly leads. A runaway leader can get him earlier.
    const dd = decisionDay(ctx, r);
    const ready = (signingDay && lv > 0)
      || (day >= (r.rank <= 50 ? Math.max(10, dd - 4) : 5) && lv >= Math.max(70, commitBar(r) + 5) && lv - sv >= 15 && rng.chance(0.5))
      // past his day, his standards drop (5 a day) toward whoever is still offering: no elite kid sits unsigned for weeks
      || (day >= dd && lv >= Math.max(40, commitBar(r) - 5 * (day - dd)) && lv - sv >= Math.max(1, 10 - (day - dd) * 2) && rng.chance(0.6));
    if (!ready) continue;
    ctx.state.commits[rid] = lead;
    if (ctx.slotsFor(lead) - commitsFor(ctx, lead).length <= 0) {
      // class full: that school's other offers come off the table
      for (const [orid, list] of Object.entries(ctx.state.offers)) if (orid !== rid && !ctx.state.commits[orid] && list.includes(lead)) ctx.state.offers[orid] = list.filter((x) => x !== lead);
      if (lead === ctx.state.schoolId) log(ctx, 'Your class is full. Remaining offers were pulled.', 'offer');
    }
    // AI class shape: once a program hits its A/B quota, its other offers at that level come off
    if (lead !== ctx.state.schoolId) {
      const caps = classCaps(ctx, lead);
      for (const [orid, list] of Object.entries(ctx.state.offers)) if (!ctx.state.commits[orid] && list.includes(lead) && !aiWants(ctx, lead, ctx.byId[orid], caps) && !canLand(ctx, lead, ctx.byId[orid])) ctx.state.offers[orid] = list.filter((x) => x !== lead);
    }
    const mine = lead === ctx.state.schoolId;
    const lostByUs = !mine && offers.includes(ctx.state.schoolId);
    if (mine) log(ctx, `COMMIT! ${tag(ctx, r)}${fullName(r)} (${starsKnown(ctx) ? `${r.stars}★ ` : ''}${r.pos}) committed to ${ctx.school.name}.`, 'commit');
    else if (lostByUs) log(ctx, `Lost ${tag(ctx, r)}${fullName(r)} to ${ctx.schools[lead].name}.`, 'lost');
    else if (r.rank <= 50 && starsKnown(ctx)) log(ctx, `#${r.rank} ${fullName(r)} committed to ${ctx.schools[lead].name}.`, 'rival');
  }
}

// ---------- end of day: stay or return home, play the game, rivals act ----------
export function endDay(ctx, choice = 'stay') {
  const st = ctx.state;
  if (st.over) return fail('The recruiting period is over.');
  const home = ctx.school.state;
  if (choice === 'home' && st.scoutAt !== home) { st.scoutAt = home; st.lodgingDue = 0; log(ctx, `${st.scout.name} flew home to ${STATES[home].name}.`, 'travel'); }
  else if (st.scoutAt !== home) { st.lodgingDue = 0; log(ctx, `${st.scout.name} stays on the road in ${st.scoutAt === 'INTL' ? 'the International region' : STATES[st.scoutAt].name} (no lodging cost).`, 'travel'); }
  else st.lodgingDue = 0; // staying away from home is free (Preston's rule, 2026-11-25)

  // today's game: play it with your tactics if you haven't, then the rest of the round
  const g = ctx.schedule[st.day - 1];
  if (!st.userGames[g.gi]) finishUserGame(ctx, prepareUserGame(ctx).sim2());
  simRounds(ctx.world, ctx.season, g.round, { fixed: st.userGames });
  ctx.schedule = teamSchedule(ctx.world, ctx.season, st.schoolId);

  runAI(ctx);
  const signing = st.day >= DAYS;
  resolveCommitments(ctx, signing);
  if (signing) placeLeftovers(ctx);

  if (signing) {
    st.over = true;
    const rec = standings(ctx.world, ctx.season)[st.schoolId];
    const awards = computeAwards(ctx.world, ctx.season);
    st.history.push({ year: st.year, W: rec.W, L: rec.L, cW: rec.cW, cL: rec.cL, signed: commitsFor(ctx, st.schoolId).length, slots: ctx.slots, awards });
    const poy = awards.find((a) => a.award === 'National Player of the Year');
    if (poy) log(ctx, `Awards are out. National Player of the Year: ${poy.name} (${poy.school}). ${awards.filter((a) => a.sid === st.schoolId && a.group !== 'final').length} honors for ${ctx.school.name}.`, 'event');
    const mine = commitsFor(ctx, st.schoolId);
    const walkOns = Math.max(0, ctx.slots - mine.length);
    declareForDraft(ctx);
    const mineDeclared = Object.values(st.draft).filter((d) => d.tid === st.schoolId).length;
    if (mineDeclared) log(ctx, `${mineDeclared} of your players declared for the draft. Open the offseason to try to keep them.`, 'event');
    log(ctx, `Signing day. You signed ${mine.length} of ${ctx.slots} spots.${walkOns ? ` ${walkOns} spot(s) will be filled by walk-ons.` : ''}`, 'commit');
    const mm = T.startTourney(ctx);
    newTrainDay(st); // fresh AP for the tournament
    const me = mm.field.find((f) => f.sid === st.schoolId);
    log(ctx, me ? `Selection Sunday: you're in! ${me.seed} seed${me.region >= 0 ? ` in the ${T.REGIONS[me.region]}` : ' in the First Four'}.` : 'Selection Sunday: your name was not called. March Madness goes on without you.', 'event');
    return { ok: true, msg: 'Season over' };
  }
  st.day++;
  st.gamePlayed = false;
  st.ap = st.apMax; st.lodgingDue = 0;
  st.gameToday = null;
  st.phonedToday = [];
  st.visitedToday = [];
  st.trainedToday = [];
  st.teamTrainedToday = false;
  // remember today's sessions for "Repeat yesterday" (a day with no training keeps the older plan)
  if (st.trainLog?.length) st.trainLast = st.trainLog;
  st.trainLog = [];
  if (st.day === STAR_RELEASE_DAY + 1) log(ctx, 'Star ratings and national rankings are out. Check the Board.', 'event');
  const ev = eventToday(ctx);
  if (ev) log(ctx, `Today: ${ev.name} in ${STATES[ev.state].name}, featuring the top ${ev.top} recruits.`, 'event');
  return { ok: true, msg: `Day ${st.day}` };
}

// ---------- your games ----------
export const todaysGame = (ctx) => (ctx.state.over ? null : ctx.schedule[ctx.state.day - 1]);

// Build tonight's Game (not yet played). Every other game before this round is simmed first.
export function prepareUserGame(ctx) {
  const g = todaysGame(ctx);
  simRounds(ctx.world, ctx.season, g.round - 1, { fixed: ctx.state.userGames });
  const game = ctx.season.games[g.gi];
  const side = (id) => ({ ...teamOf(ctx.world, id), tactics: id === ctx.state.schoolId ? { ...ctx.state.tactics } : {} });
  const gm = new Game(side(game.home), side(game.away), { seed: `${ctx.world.seed}:${ctx.world.year}:g${g.gi}` });
  gm.userSide = game.home === ctx.state.schoolId ? 'home' : 'away';
  gm.gi = g.gi;
  gm.sim2 = () => { gm.sim(); return gm; };
  return gm;
}

// Record a finished Game as tonight's result (box score kept in the save).
export function finishUserGame(ctx, gm) {
  const res = gm.result();
  const c = compactResult(res, true);
  ctx.state.userGames[gm.gi] = c;
  recordGame(ctx.world, ctx.season, gm.gi, c);
  ctx.state.gamePlayed = true;
  ctx.lastGame = res;
  ctx.schedule = teamSchedule(ctx.world, ctx.season, ctx.state.schoolId);
  const played = ctx.schedule[ctx.state.day - 1];
  const rec = standings(ctx.world, ctx.season)[ctx.state.schoolId];
  log(ctx, `Game ${ctx.state.day}: ${played.home ? 'vs' : '@'} ${played.opp}: ${played.result}. Record ${rec.W}-${rec.L}.`, played.result.startsWith('W') ? 'win' : 'loss');
  return res;
}

export function setTactics(ctx, patch) {
  Object.assign(ctx.state.tactics, patch);
  ctx.world.teams[ctx.state.schoolId].tactics = ctx.state.tactics;
}

// ---------- training (same AP pool as recruiting) ----------
const trainRec = (st, pid) => (st.train[pid] ||= { xp: {}, up: {} });
export function trainSolo(ctx, pid, drill) {
  const st = ctx.state;
  if (!canTrain(ctx)) return fail(st.over ? 'Training is closed: your season is over.' : 'The season is over.');
  if (!DRILLS[drill]) return fail('Pick a drill.');
  const p = ctx.world.teams[st.schoolId].roster.find((x) => x.id === pid);
  if (!p) return fail('Player not found.');
  if (st.trainedToday.includes(pid)) return fail(`${fullName(p)} already had a session today.`);
  const err = spend(ctx, TRAIN_COST.solo, true); if (err) return fail(err);
  st.trainedToday.push(pid);
  (st.trainLog ||= []).push([pid, drill]);
  const ups = trainPlayer(p, trainRec(st, pid), drill, 'solo');
  return okMsg(ctx, `${fullName(p)}: ${DRILLS[drill].label} session (${TRAIN_COST.solo} AP).${ups.length ? ` Level up: ${ups.map((k) => '+1 ' + k).join(', ')}!` : ''}`, 'train');
}
// Repeat the last day you trained: the same team drill and the same solo sessions, for players still on the roster
// and not yet trained today. All or nothing: it only runs if you have the AP for every session.
export function repeatPlan(ctx) {
  const st = ctx.state, roster = ctx.world.teams[st.schoolId].roster;
  const items = (st.trainLast || []).filter(([who]) => (who === 'team' ? !st.teamTrainedToday : roster.some((p) => p.id === who) && !st.trainedToday.includes(who)));
  const cost = items.reduce((a, [who]) => a + (who === 'team' ? TRAIN_COST.team : TRAIN_COST.solo), 0);
  return { items, cost, team: items.find(([w]) => w === 'team')?.[1], solo: items.filter(([w]) => w !== 'team').length };
}
export function repeatTraining(ctx) {
  const st = ctx.state;
  if (!canTrain(ctx)) return fail('Training is closed: your season is over.');
  const plan = repeatPlan(ctx);
  if (!plan.items.length) return fail('Nothing to repeat.');
  if (st.ap < plan.cost) return fail(`You need ${plan.cost} AP to repeat it (you have ${st.ap}).`);
  const msgs = [];
  for (const [who, drill] of plan.items) { const r = who === 'team' ? trainTeam(ctx, drill) : trainSolo(ctx, who, drill); if (r.ok === false) return r; msgs.push(r.msg); }
  return { ok: true, msg: `Repeated yesterday's training (${plan.cost} AP).` };
}
export function trainTeam(ctx, drill) {
  const st = ctx.state;
  if (!canTrain(ctx)) return fail(st.over ? 'Training is closed: your season is over.' : 'The season is over.');
  if (!DRILLS[drill]) return fail('Pick a drill.');
  if (st.teamTrainedToday) return fail('The team already practiced today.');
  const err = spend(ctx, TRAIN_COST.team, true); if (err) return fail(err);
  st.teamTrainedToday = true;
  (st.trainLog ||= []).push(['team', drill]);
  let ups = 0;
  for (const p of ctx.world.teams[st.schoolId].roster) ups += trainPlayer(p, trainRec(st, p.id), drill, 'team').length;
  return okMsg(ctx, `Team practice: ${DRILLS[drill].label} (${TRAIN_COST.team} AP).${ups ? ` ${ups} level-up${ups > 1 ? 's' : ''}!` : ''}`, 'train');
}

// ---------- draft: underclassmen with big OVR may declare at season's end ----------
export const DRAFT_OVR = 90; // displayed OVR
function declareForDraft(ctx) {
  // underclassmen look at where they'd go: a projected lottery pick almost always leaves, a fringe second-rounder rarely does
  const st = ctx.state;
  st.draft = {};
  // Underclassmen declare only when they project as real picks. Young guys with upside who project late stay in school.
  let rank = 0;
  for (const { p, sid } of T.bigBoard(ctx.world, T.draftPerf(ctx))) {
    rank++;
    if (p.cls === 'SR') continue;
    if (rank > 50) break;
    const rng = makeRng(`${st.seed}:draft:${st.year}:${p.id}`);
    const tbl = rank <= 20 ? { FR: 0.8, SO: 0.85, JR: 0.9 } : rank <= 35 ? { FR: 0.15, SO: 0.4, JR: 0.55 } : { FR: 0, SO: 0.08, JR: 0.25 };
    if (!rng.chance(tbl[p.cls] || 0)) continue;
    st.draft[p.id] = { tid: sid, proj: rank, status: sid === st.schoolId ? 'declared' : rng.chance(0.2) ? 'stay' : 'gone' };
  }
}
export function draftFor(ctx) {
  if (ctx.state.over && !ctx.state.draft) declareForDraft(ctx);
  const team = ctx.world.teams[ctx.state.schoolId];
  return Object.entries(ctx.state.draft || {}).filter(([, d]) => d.tid === ctx.state.schoolId)
    .map(([pid, d]) => ({ ...d, pid, p: team.roster.find((x) => x.id === pid) })).filter((x) => x.p);
}
export function convinceToStay(ctx, pid) {
  const d = ctx.state.draft?.[pid];
  if (!d || d.tid !== ctx.state.schoolId) return fail('He has not declared.');
  if (d.status !== 'declared') return fail('His decision is already made.');
  const p = ctx.world.teams[ctx.state.schoolId].roster.find((x) => x.id === pid);
  const o = ovr(p);
  const t = p.traits || {};
  const chance = stayChance(ctx, pid);
  const stays = makeRng(`${ctx.state.seed}:stay:${ctx.state.year}:${pid}`).chance(chance);
  d.status = stays ? 'stay' : 'gone';
  return okMsg(ctx, stays ? `${fullName(p)} is coming back for another year!` : `${fullName(p)} is staying in the draft. He's gone.`, stays ? 'commit' : 'lost');
}
export function letGo(ctx, pid) {
  const d = ctx.state.draft?.[pid];
  if (!d || d.status !== 'declared') return fail('Nothing to decide.');
  d.status = 'gone';
  return { ok: true, msg: 'Wished him luck in the draft.' };
}

// ---------- March Madness ----------
export const userMMGame = (ctx) => T.userMMGame(ctx);
export const prepareMMGame = (ctx) => T.mmGame(ctx, T.userMMGame(ctx));
export function finishMMGame(ctx, gm) {
  const res = T.recordMM(ctx, gm);
  ctx.lastGame = res;
  const g = ctx.state.mm.games[gm.mmIdx];
  const won = T.gameWinner(g) === ctx.state.schoolId;
  const opp = ctx.world.teams[g.a === ctx.state.schoolId ? g.b : g.a].school.name;
  const my = g.a === ctx.state.schoolId ? g.s[0] : g.s[1], their = g.a === ctx.state.schoolId ? g.s[1] : g.s[0];
  log(ctx, `${T.ROUND_NAMES[g.r]}: ${won ? 'beat' : 'lost to'} ${opp} ${my}-${their}.`, won ? 'win' : 'loss');
  return res;
}
// Sim the rest of the current round (your game too, if you haven't played it).
export function simMMRound(ctx) {
  const mm = ctx.state.mm;
  if (!mm || mm.champ) return fail('The tournament is over.');
  const ui = T.userMMGame(ctx);
  if (ui != null && !mm.games[ui].s) finishMMGame(ctx, T.mmGame(ctx, ui).sim2());
  const r = mm.round;
  T.playRound(ctx);
  newTrainDay(ctx.state); // every round is a new day: AP refills
  if (mm.champ) {
    const name = ctx.world.teams[mm.champ].school.name;
    const h = ctx.state.history.at(-1);
    if (h) { h.mmR = mmRounds(mm); h.mm = T.tourneyResult(mm, ctx.state.schoolId); h.champ = name; Object.assign(h, T.seasonRecord(ctx)); h.mmAw = T.mmAwards(ctx); }
    log(ctx, `${name} are national champions!${mm.champ === ctx.state.schoolId ? ' That is YOUR program. Cut down the nets.' : ''}`, 'event');
  }
  return { ok: true, msg: mm.champ ? 'Tournament over' : `${T.ROUND_NAMES[r]} done` };
}
// ---------- recruiting class rankings ----------
// Points per signee fall off steeply with rank, so one 5-star outweighs a pile of 3-stars,
// but every good player still adds: a 5-star plus a 4-star beats the same 5-star alone.
export const recruitPoints = (rank) => 100 * Math.pow(21 / (rank + 20), 1.5);
export function classRankings(ctx) {
  const by = {};
  for (const r of ctx.recruits) {
    const sid = ctx.state.commits[r.id];
    if (!sid) continue;
    const c = (by[sid] ||= { sid, name: ctx.schools[sid]?.name || sid, score: 0, n: 0, stars: [0, 0, 0, 0, 0, 0], best: r.rank });
    c.score += recruitPoints(r.rank); c.n++; c.stars[r.stars]++; c.best = Math.min(c.best, r.rank);
  }
  return Object.values(by).sort((a, b) => b.score - a.score).map((c, i) => ({ ...c, score: Math.round(c.score * 10) / 10, place: i + 1 }));
}
// Where the top recruits signed: [rank, name, pos, stars, sid or null].
export const topSignings = (ctx, n = 50) => ctx.recruits.slice(0, n).map((r) => [r.rank, fullName(r), r.pos, r.stars, ctx.state.commits[r.id] || null, r.id]);
function recordSignings(ctx, h) {
  if (!h || h.classTop) return;
  h.classTop = classRankings(ctx).slice(0, 10).map((c) => [c.sid, c.name, c.score, c.n, c.stars.slice(3).reverse().join('/')]);
  h.recTop = topSignings(ctx, 10).map(([rank, name, pos, stars, sid]) => [rank, name, pos, stars, sid ? ctx.schools[sid].name : null]);
}

// History rows, with the finished season filled in for saves made before the History page recorded it.
export function leagueHistory(ctx) {
  const st = ctx.state, h = st.history.at(-1);
  if (h && st.mm?.champ && h.year === st.year && !h.ff) { Object.assign(h, T.seasonRecord(ctx)); h.mmAw = T.mmAwards(ctx); }
  if (h && st.over && h.year === st.year) recordSignings(ctx, h);
  return st.history;
}
export function simMMAll(ctx) { while (ctx.state.mm && !ctx.state.mm.champ) simMMRound(ctx); return { ok: true, msg: 'Tournament over' }; }

// ---------- NBA draft ----------
export function stayChance(ctx, pid) {
  const p = ctx.world.teams[ctx.state.schoolId].roster.find((x) => x.id === pid);
  if (!p) return 0;
  const t = p.traits || {};
  const proj = ctx.state.draft?.[pid]?.proj ?? 30;
  // projected #1 pick: ~5%; projected late second-rounder: ~55%
  return clamp(0.05 + 0.5 * (proj - 1) / 59 + ((t.homeLoyalty ?? 50) - 50) / 250 - ((t.wantsNIL ?? 50) - 50) / 300 + ctx.school.prestige / 600, 0.05, 0.6);
}
// NBA Combine: after the title game, before decision day.
export const combineDone = (ctx) => ctx.state.combine?.year === ctx.state.year;
export function nbaCombine(ctx) {
  const st = ctx.state;
  if (!st.mm?.champ) return fail('Finish March Madness first.');
  if (combineDone(ctx)) return { ok: true, msg: 'The combine is done' };
  draftFor(ctx);
  runCombine(ctx);
  const mine = Object.values(st.combine.res).filter((r) => r.sid === st.schoolId).length;
  log(ctx, `NBA Combine: ${Object.keys(st.combine.res).length} prospects tested. ${mine} of your players were invited.`, 'event');
  return { ok: true, msg: 'NBA Combine results are in' };
}
export function startDraft(ctx) {
  const st = ctx.state;
  if (!st.mm?.champ) return fail('Finish March Madness first.');
  if (draftFor(ctx).some((d) => d.status === 'declared')) return fail('Decide on every declared player first.');
  if (!st.nba) {
    if (!combineDone(ctx)) { draftFor(ctx); runCombine(ctx); }
    T.runDraft(ctx);
    // early entrants: picked = gone to the NBA; not picked = back with his college team
    const picked = new Set(st.nba.map((x) => x.pid));
    for (const [pid, d] of Object.entries(st.draft || {})) if (d.status === 'gone') d.status = picked.has(pid) ? 'drafted' : 'back';
    for (const x of st.nba) if (st.draft?.[x.pid]) st.draft[x.pid].pick = x.pick;
    const mine = st.nba.filter((x) => x.sid === st.schoolId);
    const h = st.history.at(-1);
    if (h) { h.nba = mine.map((x) => `#${x.pick} ${x.name} (${x.team})`); h.picks = st.nba.map((x) => [x.pick, x.name, x.pos, x.sid, x.team]); }
    log(ctx, `NBA Draft: ${st.nba[0].name} (${st.nba[0].school}) goes #1 to the ${st.nba[0].team}. ${mine.length} of your players were drafted.`, 'event');
  }
  return { ok: true, msg: 'The draft is on' };
}

// What next year's roster looks like before you start it: returning players, signees, needed cuts.
export function offseasonPreview(ctx, cuts = []) {
  const roster = ctx.world.teams[ctx.state.schoolId].roster;
  const draft = Object.fromEntries(draftFor(ctx).map((d) => [d.pid, d.status]));
  const seniors = roster.filter((p) => p.cls === 'SR');
  const drafted = roster.filter((p) => draft[p.id] === 'gone' || draft[p.id] === 'drafted');
  const pending = roster.filter((p) => draft[p.id] === 'declared');
  const returning = roster.filter((p) => p.cls !== 'SR' && draft[p.id] !== 'gone' && draft[p.id] !== 'drafted' && !cuts.includes(p.id));
  const signees = commitsFor(ctx, ctx.state.schoolId).map((id) => ctx.byId[id]);
  const total = returning.length + signees.length;
  return { seniors, drafted, pending, returning, signees, total, needCut: Math.max(0, total - MAX_ROSTER), walkOns: roster.filter((p) => p.walkOn && p.cls !== 'SR') };
}

// ---------- offseason: graduation, draft, cuts, signees join, walk-ons, next season ----------
// ---------- career stats ----------
// state.careers[pid] = rows, oldest first. College row: [year, GP, MIN, PTS, REB, AST, STL, BLK, FGM, FGA, TPM, TPA, FTM, FTA, mine]
// (season totals, ints; mine = 1 if he played it for you). HS row: ['HS', GP, PPG*10, RPG*10, APG*10, SPG*10, BPG*10, FG%, 3P% or -1, FT%].
// Written at the end of each season. Players who leave college are dropped unless they played for you, to keep the save small.
export const CAREER_HS = 'HS';
function hsRow(ctx, r) {
  const mates = (ctx.hsTeams[r.hsTeam]?.players || []).filter((id) => id !== r.id).map((id) => ctx.byId[id]).filter(Boolean);
  const h = hsStats(r, mates, 32);
  const t = (v) => Math.round(v * 10);
  return [CAREER_HS, h.gp, t(h.ppg), t(h.rpg), t(h.apg), t(h.spg), t(h.bpg), Math.round(h.fg * 100), h.tp == null ? -1 : Math.round(h.tp * 100), Math.round(h.ft * 100)];
}
function recordCareers(ctx) {
  const st = ctx.state;
  st.careers ||= {};
  const ps = ctx.season.playerStats || {};
  for (const [sid, t] of Object.entries(ctx.world.teams)) for (const p of t.roster) {
    const s = ps[p.id];
    if (!s || !s.GP) continue;
    const rows = (st.careers[p.id] ||= []);
    if (rows.some((r) => r[0] === st.year)) continue;
    rows.push([st.year, s.GP, Math.round(s.MIN), s.PTS, s.ORB + s.DRB, s.AST, s.STL, s.BLK, s.FGM, s.FGA, s.TPM, s.TPA, s.FTM, s.FTA, sid === st.schoolId ? 1 : 0]);
  }
  // career single-game highs (regular season), carried across seasons
  st.highs ||= {};
  for (const [pid, s] of Object.entries(ps)) if (s.hi && st.careers[pid]) {
    const h = (st.highs[pid] ||= [0, 0, 0, 0, 0, 0]);
    s.hi.forEach((v, i) => { if (v > h[i]) h[i] = v; });
  }
  noteAlumni(ctx);
  // incoming freshmen bring their HS senior year
  for (const sid of Object.keys(ctx.world.teams)) for (const rid of commitsFor(ctx, sid)) {
    const r = ctx.byId[rid];
    if (r && !st.careers[rid]) st.careers[rid] = [hsRow(ctx, r)];
  }
}
function pruneCareers(ctx) {
  const st = ctx.state;
  const live = new Set();
  for (const t of Object.values(ctx.world.teams)) for (const p of t.roster) live.add(p.id);
  for (const [pid, rows] of Object.entries(st.careers || {})) if (!live.has(pid) && !rows.some((r) => r[14] === 1)) delete st.careers[pid];
  for (const pid of Object.keys(st.highs || {})) if (!st.careers[pid]) delete st.highs[pid];
}
// Career single-game highs: past seasons plus the season in progress. [PTS, REB, AST, STL, BLK, 3PM] or null.
export function careerHighs(ctx, pid) {
  const past = ctx.state.highs?.[pid], now = (ctx.season.playerStats || {})[pid]?.hi;
  if (!past && !now) return null;
  return [0, 1, 2, 3, 4, 5].map((i) => Math.max(past?.[i] || 0, now?.[i] || 0));
}
function noteAlumni(ctx) {
  const st = ctx.state;
  st.alumni ||= {};
  for (const p of ctx.world.teams[st.schoolId].roster) st.alumni[p.id] = `${fullName(p)}|${p.pos}`;
}

// ---------- prestige: programs rise and fall ----------
// Each offseason every school's prestige moves on what it did: wins against what its prestige expects, how far it went
// in March, its recruiting class, players drafted, and a slow pull back toward its historical level. Changes are
// zero-sum (zeroSumDeltas): the league's total prestige never changes. Tier counts never change (6 BB, 74 HM, 71 MM, 214 LM): at each
// tier line, up to two climbers swap places with two sliders when the climber now has the higher prestige.
const TIER_ORDER = ['BB', 'HM', 'MM', 'LM'];
const MM_PTS = { 'National champion': 9, 'Lost in the National Championship': 7.5, 'Lost in the Final Four': 6.5, 'Lost in the Elite Eight': 5, 'Lost in the Sweet 16': 3.5, 'Lost in the Round of 32': 2, 'Lost in the Round of 64': 1, 'Lost in the First Four': 0.5 };
const baseSchool = (sid) => SCHOOL_DATA.schools.find((s) => s.id === sid);
export function prestigeReport(ctx) {
  const st = ctx.state;
  if (ctx._prestige?.year === st.year && ctx._prestige.n === Object.keys(st.commits).length + (st.nba?.length || 0) + (st.mm?.champ ? 1 : 0)) return ctx._prestige.r;
  const rec = standings(ctx.world, ctx.season);
  const classRank = Object.fromEntries(classRankings(ctx).map((c) => [c.sid, c.place]));
  const nba = {}; for (const x of st.nba || []) nba[x.sid] = (nba[x.sid] || 0) + 1;
  const rows = Object.entries(ctx.world.teams).map(([sid, t]) => {
    const p = t.school.prestige, base = baseSchool(sid)?.prestige ?? p;
    const r = rec[sid] || { W: 0, L: 0 };
    const w = r.W + r.L ? r.W / (r.W + r.L) : 0.5;
    const exp = clamp(0.25 + p / 160, 0.3, 0.85);
    const mmRes = st.mm ? T.tourneyResult(st.mm, sid) : null;
    const parts = {
      record: (w - exp) * 16,
      march: mmRes ? MM_PTS[mmRes] ?? 1 : p >= 75 ? -2 : p >= 60 ? -1 : 0,
      recruiting: classRank[sid] <= 5 ? 2 : classRank[sid] <= 15 ? 1.5 : classRank[sid] <= 30 ? 1 : 0,
      draft: Math.min(2.5, 0.7 * (nba[sid] || 0)),
      history: (base - p) * (p > base ? 0.15 : 0.08), // programs far above their history get pulled back harder
    };
    return { sid, name: t.school.name, tier: t.school.tier, p, W: r.W, L: r.L, mm: mmRes, cls: classRank[sid] || null, picks: nba[sid] || 0, parts, raw: Object.values(parts).reduce((a, b) => a + b, 0) };
  });
  // Zero-sum: the league total only moves back toward the base total (old saves that leaked heal a little each year).
  const baseTotal = rows.reduce((a, x) => a + (baseSchool(x.sid)?.prestige ?? x.p), 0), total = rows.reduce((a, x) => a + x.p, 0);
  const deltas = zeroSumDeltas(rows.map((x) => ({ p: x.p, raw: x.raw, pull: x.parts.history })), clamp(baseTotal - total, -60, 60));
  rows.forEach((x, i) => {
    x.delta = deltas[i];
    x.next = x.p + x.delta;
    x.nextTier = x.tier;
  });
  // tier swaps at each line, counts fixed
  for (let i = 0; i < TIER_ORDER.length - 1; i++) {
    const hi = TIER_ORDER[i], lo = TIER_ORDER[i + 1];
    const down = rows.filter((x) => x.nextTier === hi && x.delta < 0).sort((a, b) => a.next - b.next);
    const up = rows.filter((x) => x.nextTier === lo && x.delta > 0).sort((a, b) => b.next - a.next);
    for (let k = 0; k < (hi === 'BB' ? 1 : 2) && k < down.length && k < up.length; k++) {
      if (up[k].next <= down[k].next) break;
      up[k].nextTier = hi; down[k].nextTier = lo;
    }
  }
  const rankBy = (key) => { const o = rows.slice().sort((a, b) => b[key] - a[key] || a.name.localeCompare(b.name)); const m = {}; o.forEach((x, i) => { m[x.sid] = i + 1; }); return m; };
  const r0 = rankBy('p'), r1 = rankBy('next');
  for (const x of rows) { x.rank = r0[x.sid]; x.nextRank = r1[x.sid]; }
  const report = { rows, mine: rows.find((x) => x.sid === st.schoolId) };
  ctx._prestige = { year: st.year, n: Object.keys(st.commits).length + (st.nba?.length || 0) + (st.mm?.champ ? 1 : 0), r: report };
  return report;
}
// Integer prestige changes that sum to exactly `target` (0 = league total never changes). Each change is centered on
// the league mean, x0.7. The on-court part (raw minus `pull`, the history pull) is softened near the ends (gains fade
// from 79 up to nothing at 99, losses fade below 21); the history pull is not, so a program can't camp at 99. Limited to +-6 and to 1..99. Whatever those limits cut is handed to the teams with room left, in proportion to that
// room, and rounding hands out the last whole points by largest remainder.
export function zeroSumDeltas(items, target = 0) {
  const n = items.length;
  if (!n) return [];
  const perf = items.map((x) => x.raw - (x.pull || 0));
  const mPerf = perf.reduce((a, b) => a + b, 0) / n, mPull = items.reduce((a, x) => a + (x.pull || 0), 0) / n;
  const lo = items.map((x) => Math.max(-6, 1 - x.p)), hi = items.map((x) => Math.min(6, 99 - x.p));
  target = clamp(Math.round(target), lo.reduce((a, b) => a + b, 0), hi.reduce((a, b) => a + b, 0));
  const d = items.map((x, i) => {
    let t = (perf[i] - mPerf) * 0.7;
    t *= t > 0 ? clamp((99 - x.p) / 20, 0, 1) : clamp((x.p - 1) / 20, 0, 1);
    return clamp(t + ((x.pull || 0) - mPull) * 0.7, lo[i], hi[i]);
  });
  const resid = target - d.reduce((a, b) => a + b, 0);
  const room = d.map((v, i) => (resid > 0 ? hi[i] - v : v - lo[i]));
  const roomSum = room.reduce((a, b) => a + b, 0);
  if (roomSum > 0) for (let i = 0; i < n; i++) d[i] = clamp(d[i] + resid * room[i] / roomSum, lo[i], hi[i]);
  const out = d.map(Math.floor);
  let left = target - out.reduce((a, b) => a + b, 0); // 0..n whole points still to hand out
  const order = d.map((v, i) => i).sort((a, b) => (d[b] - out[b]) - (d[a] - out[a]) || a - b);
  for (const i of order) { if (left <= 0) break; if (out[i] < hi[i]) { out[i]++; left--; } }
  return out;
}
function applyPrestige(ctx) {
  const st = ctx.state;
  const h = st.history.at(-1);
  if (h && h.year === st.year && h.prestige) return; // already applied this offseason
  const { rows, mine } = prestigeReport(ctx);
  st.prestige ||= {}; st.tiers ||= {};
  for (const x of rows) {
    const s = ctx.world.teams[x.sid].school, base = baseSchool(x.sid);
    s.prestige = x.next; s.tier = x.nextTier;
    if (base && x.next !== base.prestige) st.prestige[x.sid] = x.next; else delete st.prestige[x.sid];
    if (base && x.nextTier !== base.tier) st.tiers[x.sid] = x.nextTier; else delete st.tiers[x.sid];
  }
  if (h && h.year === st.year && mine) {
    h.prestige = [mine.p, mine.next, mine.rank, mine.nextRank, mine.tier, mine.nextTier];
    h.tierMoves = rows.filter((x) => x.nextTier !== x.tier).map((x) => [x.name, x.tier, x.nextTier]);
  }
  if (mine) log(ctx, `Prestige: ${ctx.school.name} ${mine.delta >= 0 ? 'up' : 'down'} ${Math.abs(mine.delta)} to ${mine.next} (#${mine.nextRank} nationally)${mine.nextTier !== mine.tier ? `. New tier: ${TIER_NAMES[mine.nextTier]}!` : ''}.`, 'event');
  ctx._prestige = null;
}
export const TIER_NAMES = { BB: 'Blue blood', HM: 'High major', MM: 'Mid major', LM: 'Low major' };

// ---------- program records (History) ----------
// Everything a player did in your uniform: seasons from state.careers (rows marked mine) plus the season in progress,
// and the awards your players won. Legacy = career production / 12 + award points.
const LEGACY_AWARDS = [
  [(a) => a.award === 'National Player of the Year' && a.place === 1, 40],
  [(a) => a.award === 'National Player of the Year', 12],
  [(a) => (a.award === 'Defensive Player of the Year' || a.award === 'Freshman of the Year') && a.place === 1, 15],
  [(a) => a.award.startsWith('All-America First'), 25],
  [(a) => a.award.startsWith('All-America Second'), 18],
  [(a) => a.award.startsWith('All-America Third'), 12],
  [(a) => a.group === 'position', 10],
  [(a) => a.group === 'conf', 8],
  [(a) => a.award === 'Most Outstanding Player', 15],
  [(a) => a.award === 'All-Tournament Team', 6],
  [(a) => a.award === 'Tournament scoring leader', 4],
];
export function programRecords(ctx) {
  const st = ctx.state, me = st.schoolId;
  noteAlumni(ctx);
  const names = {};
  for (const [pid, v] of Object.entries(st.alumni || {})) { const [n, pos] = v.split('|'); names[pid] = { name: n, pos }; }
  const players = {};
  const get = (pid) => (players[pid] ||= { pid, name: names[pid]?.name || 'Former player', pos: names[pid]?.pos || '', seasons: [], awards: [], tot: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  const ids = new Set([...Object.keys(st.careers || {}), ...ctx.world.teams[me].roster.map((p) => p.id)]);
  for (const pid of ids) for (const r of careerFor(ctx, pid)) {
    if (r[0] === CAREER_HS || r[14] !== 1) continue;
    const pl = get(pid);
    pl.seasons.push(r);
    for (let i = 1; i <= 13; i++) pl.tot[i] += r[i];
  }
  for (const h of st.history || []) for (const a of [...(h.awards || []), ...(h.mmAw || [])]) {
    if (a.sid !== me || !a.pid) continue;
    const m = LEGACY_AWARDS.find(([hit]) => hit(a));
    if (!m) continue;
    const pl = get(a.pid);
    if (pl.name === 'Former player') pl.name = a.name;
    if (!pl.pos) pl.pos = a.pos;
    pl.awards.push({ year: h.year, award: a.place > 1 ? `${a.award} (${a.place === 2 ? '2nd' : '3rd'})` : a.award, pts: m[1] });
  }
  const list = Object.values(players);
  for (const pl of list) {
    const t = pl.tot;
    pl.GP = t[1];
    pl.prod = (t[3] + 1.2 * t[4] + 1.5 * t[5] + 2 * t[6] + 2 * t[7]) / 12;
    pl.awardPts = pl.awards.reduce((a, x) => a + x.pts, 0);
    pl.legacy = Math.round(pl.prod + pl.awardPts);
    const ys = pl.seasons.map((r) => r[0]);
    pl.years = ys.length ? [Math.min(...ys), Math.max(...ys)] : null;
  }
  const leaders = (i, n = 3) => list.filter((p) => p.tot[i] > 0).sort((a, b) => b.tot[i] - a.tot[i]).slice(0, n).map((p) => ({ pid: p.pid, name: p.name, pos: p.pos, v: p.tot[i] }));
  const seasons = list.flatMap((p) => p.seasons.map((r) => ({ pid: p.pid, name: p.name, pos: p.pos, r })));
  const best = (f, minGP = 10) => seasons.filter((x) => x.r[1] >= minGP).map((x) => ({ ...x, v: f(x.r) })).sort((a, b) => b.v - a.v)[0] || null;
  return {
    greats: list.filter((p) => p.GP || p.awards.length).sort((a, b) => b.legacy - a.legacy).slice(0, 10),
    career: { PTS: leaders(3), REB: leaders(4), AST: leaders(5), STL: leaders(6), BLK: leaders(7), '3PM': leaders(10) },
    single: {
      PPG: best((r) => r[3] / r[1]), RPG: best((r) => r[4] / r[1]), APG: best((r) => r[5] / r[1]), SPG: best((r) => r[6] / r[1]), BPG: best((r) => r[7] / r[1]),
      'Points in a season': best((r) => r[3], 1), '3PM in a season': best((r) => r[10], 1),
    },
  };
}

// ---------- Hall of Fame: every program's best players ever, its draft picks, and a legends game ----------
// Each program keeps its top HOF_KEEP departed players with a ratings snapshot from his last season, so the legends
// can play again. Players who left before this existed have stats and awards only (no ratings to play with).
const HOF_KEEP = 15, HOF_KEEP_MINE = 40; // your own program keeps a deeper Hall (Preston, 2026-11-30)
const hofKeep = (ctx, sid) => (sid === ctx.state.schoolId ? HOF_KEEP_MINE : HOF_KEEP);
const HOF_SK = ['LAY', 'DNK', 'INS', 'MID', 'TPT', 'FTS', 'DRB', 'PAS', 'ORE', 'DRE', 'STL', 'BLK'], HOF_PH = ['STR', 'SPD', 'STM'];
const packRatings = (p) => [...HOF_SK.map((k) => p.skills[k].cur), ...HOF_PH.map((k) => p.phys[k].cur)].map((v) => Math.max(0, Math.round(v)).toString(36).padStart(2, '0')).join('');
const unpackRatings = (str) => { const v = str.match(/../g).map((x) => parseInt(x, 36)); return { skills: Object.fromEntries(HOF_SK.map((k, i) => [k, { cur: v[i], cap: v[i] }])), phys: Object.fromEntries(HOF_PH.map((k, i) => [k, { cur: v[12 + i], cap: v[12 + i] }])) }; };
function awardIndex(ctx) {
  const H = ctx.state.history || [], last = H.at(-1), key = `${H.length}:${last?.awards?.length}:${last?.mmAw?.length}`;
  if (ctx._awIdx?.key === key) return ctx._awIdx.idx;
  const idx = {};
  ctx._awIdx = { key, idx };
  for (const h of ctx.state.history || []) for (const a of [...(h.awards || []), ...(h.mmAw || [])]) {
    if (!a.pid || !a.sid) continue;
    const m = LEGACY_AWARDS.find(([hit]) => hit(a));
    if (!m) continue;
    ((idx[a.sid] ||= {})[a.pid] ||= []).push({ year: h.year, award: a.place > 1 ? `${a.award} (${a.place === 2 ? '2nd' : '3rd'})` : a.award, pts: m[1], name: a.name, pos: a.pos });
  }
  return idx;
}
// Legacy for one player at one school: career production there plus award points (same formula as programRecords).
function legacyAt(ctx, pid, sid, aw) {
  const mine = sid === ctx.state.schoolId;
  const rows = careerFor(ctx, pid).filter((r) => r[0] !== CAREER_HS && (mine ? r[14] === 1 : r[14] !== 1));
  const t = [0, 0, 0, 0, 0, 0, 0, 0];
  for (const r of rows) for (let i = 1; i <= 7; i++) t[i] += r[i];
  const awards = aw[sid]?.[pid] || [];
  const prod = (t[3] + 1.2 * t[4] + 1.5 * t[5] + 2 * t[6] + 2 * t[7]) / 12;
  const ys = rows.map((r) => r[0]);
  return { legacy: Math.round(prod + awards.reduce((a, x) => a + x.pts, 0)), y1: ys.length ? Math.min(...ys) : null, y2: ys.length ? Math.max(...ys) : null, GP: t[1], PTS: t[3], REB: t[4], AST: t[5], awards };
}
// Hall of Fame legacy (Preston, v1.24): awards and draft spot first, raw stats a distant third. Drafted players only.
const draftBonus = (pick) => (!pick ? 0 : pick === 1 ? 150 : pick <= 14 ? 100 : pick <= 30 ? 60 : 30);
const awardPtsOf = (aw, sid, pid) => (aw[sid]?.[pid] || []).reduce((a, x) => a + x.pts, 0);
const hofScore = (PTS, REB, AST, awardPts, pick) => Math.round((PTS + 1.2 * REB + 1.5 * AST) / 48 + 3 * awardPts + draftBonus(pick));
// Every recorded NBA pick by program and name: { sid: { name: [pick, draftYear, nbaTeam] } }, plus which seasons have
// full draft records (others' picks are only known from v1.09 on; yours go back further).
function draftIndex(ctx) {
  const st = ctx.state, key = `${st.history?.length}:${st.nba?.length || 0}:${st.year}`;
  if (ctx._draftIdx?.key === key) return ctx._draftIdx;
  const by = {}, known = new Set(), mineKnown = new Set();
  const add = (sid, name, pick, y, team) => { const m = (by[sid] ||= {}); if (!m[name] || pick < m[name][0]) m[name] = [pick, y, team]; };
  for (const h of st.history || []) {
    if (h.picks) { known.add(h.year); for (const [pick, name, , s, team] of h.picks) add(s, name, pick, h.year + 1, team); }
    else if (h.year === st.year && st.nba) { known.add(h.year); for (const x of st.nba) add(x.sid, x.name, x.pick, h.year + 1, x.team); }
    if (h.nba) { mineKnown.add(h.year); for (const v of h.nba) { const m = v.match(/^#(\d+) (.+) \((.+)\)$/); if (m) add(st.schoolId, m[2], Number(m[1]), h.year + 1, m[3]); } }
  }
  return (ctx._draftIdx = { key, by, known, mineKnown });
}
const draftOf = (ctx, sid, name) => draftIndex(ctx).by[sid]?.[name] || null;
// Known undrafted: his last season has draft records for this program (so not being in them means he went undrafted).
function knownUndrafted(ctx, sid, e) {
  if (draftOf(ctx, sid, e[1])) return false;
  const D = draftIndex(ctx), y = e[7];
  return y != null && (D.known.has(y) || (sid === ctx.state.schoolId && (D.mineKnown.has(y) || (ctx.state.history || []).some((h) => h.year === y))));
}
const HOF_STAR = 93;
const hofOvr = (e) => { if (!e[12]) return 0; const r = unpackRatings(e[12]); return ovr({ pos: e[2], ...r }); };
function hofAdd(ctx, sid, e) {
  const st = ctx.state;
  if (knownUndrafted(ctx, sid, e)) return;
  e[5] = hofScore(e[9] || 0, e[10] || 0, e[11] || 0, awardPtsOf(awardIndex(ctx), sid, e[0]), draftOf(ctx, sid, e[1])?.[0]);
  const list = ((st.hof ||= {})[sid] ||= []).filter((x) => x[0] !== e[0]);
  list.push(e);
  list.sort((a, b) => b[5] - a[5]);
  // v1.42: a school's Hall keeps its top legacies plus every 93+ OVR player, so the All-Time list never loses a star
  // (older versions kept 8 by stats + awards and silently dropped one-and-done top picks with their ratings)
  const keep = hofKeep(ctx, sid);
  st.hof[sid] = list.filter((x, i) => i < keep || hofOvr(x) >= HOF_STAR);
}
function induct(ctx, sid, p, aw) {
  const L = legacyAt(ctx, p.id, sid, aw);
  if (!L.GP && !L.awards.length) return;
  hofAdd(ctx, sid, [p.id, fullName(p), p.pos, p.ht, p.appearance?.seed ?? 0, L.legacy, L.y1, L.y2, L.GP, L.PTS, L.REB, L.AST, packRatings(p)]);
}
// Once per save: seed the Hall from what survives of the past (award winners everywhere, your own alumni's careers).
function hofBackfill(ctx) {
  const st = ctx.state;
  if (st.hof) return;
  st.hof = {};
  const aw = awardIndex(ctx);
  const live = new Set(); for (const t of Object.values(ctx.world.teams)) for (const p of t.roster) live.add(p.id);
  for (const [sid, ps] of Object.entries(aw)) for (const [pid, list] of Object.entries(ps)) {
    if (live.has(pid)) continue;
    const L = legacyAt(ctx, pid, sid, aw);
    hofAdd(ctx, sid, [pid, list[0].name, list[0].pos, 0, 0, L.legacy, L.y1 ?? list[0].year, L.y2 ?? list.at(-1).year, L.GP, L.PTS, L.REB, L.AST, '']);
  }
  hofAlumni(ctx, aw, live);
  st.hofV = 2;
}
// Your alumni who aren't in your Hall yet (stats and awards only). Also runs once on older saves so the deeper
// Hall fills back in with players the 8-man list had dropped.
function hofAlumni(ctx, aw, live) {
  const st = ctx.state, me = st.schoolId, have = new Set((st.hof[me] || []).map((x) => x[0]));
  for (const [pid, v] of Object.entries(st.alumni || {})) {
    if (live.has(pid) || have.has(pid)) continue;
    const L = legacyAt(ctx, pid, me, aw);
    if (!L.GP) continue;
    const [name, pos] = v.split('|');
    hofAdd(ctx, me, [pid, name, pos, 0, 0, L.legacy, L.y1, L.y2, L.GP, L.PTS, L.REB, L.AST, '']);
  }
}
// A program's Hall of Fame: departed legends plus anyone on the current roster who already ranks. Full list; the UI shows 10 until you tap Show all.
export function hallOfFame(ctx, sid) {
  hofBackfill(ctx);
  const aw = awardIndex(ctx);
  if (ctx.state.hofV !== 2 && ctx.state.hofV !== 3) {
    const live = new Set(); for (const t of Object.values(ctx.world.teams)) for (const p of t.roster) live.add(p.id);
    hofAlumni(ctx, aw, live); ctx.state.hofV = 2;
  }
  hofMigrate3(ctx);
  return (ctx.state.hof[sid] || []).map((e) => hofEntry(ctx, sid, e, aw)).sort((a, b) => b.legacy - a.legacy);
}
function hofEntry(ctx, sid, e, aw) {
  const [pid, name, pos, ht, face, legacy, y1, y2, GP, PTS, REB, AST, rt] = e;
  const d = draftOf(ctx, sid, name);
  const r = rt ? unpackRatings(rt) : null;
  return { pid, name, pos, ht, face, legacy, y1, y2, GP, PTS, REB, AST, playable: !!rt, active: false, awards: aw[sid]?.[pid] || [], pick: d?.[0] || null, draftYear: d?.[1] || null, nbaTeam: d?.[2] || '', ovr: r ? ovr({ pos, ...r }) : null, ratings: r };
}
// v1.24, once per save: rescore every Hall with the new formula and delete players known to have gone undrafted.
function hofMigrate3(ctx) {
  const st = ctx.state;
  if (st.hofV === 3 || !st.hof) return;
  for (const [sid, list] of Object.entries(st.hof)) { st.hof[sid] = []; for (const e of list) hofAdd(ctx, sid, e); if (!st.hof[sid].length) delete st.hof[sid]; }
  st.hofV = 3;
}
// ---------- All-time Hall of Fame across every school (v1.39, Preston) ----------
// Score = HOF legacy (draft bonus + 3 x award points + a little production) + tournament points for every season he
// played there. A title must beat a pile of deep runs: natty + three Elite 8s (116) > four Final Fours (72).
const ATH_MM_PTS = { 7: 30, 6: 12, 5: 8, 4: 5, 3: 2, 2: 1, 1: 0, 0: 0 };
// v1.41 (Preston: "weight overall the HIGHEST, next is draft pick, awards much smaller"): one OVR point (100) is
// worth more than the best draft spot (90), which beats any normal award or tournament haul.
const ATH_DRAFT = (pick) => (!pick ? 0 : pick === 1 ? 90 : pick <= 5 ? 75 : pick <= 14 ? 60 : pick <= 30 ? 35 : 15);
const ATH_MM_TAG = { 7: '🏆', 6: 'Final', 5: 'FF', 4: 'E8', 3: 'S16' };
// how far each team in the field got: 7 champion, 6 lost the final, 5 Final Four ... 1 Round of 64, 0 First Four
function mmRounds(mm) {
  const out = {};
  for (const f of mm.field) out[f.sid] = 0;
  for (const g of mm.games) for (const sid of [g.a, g.b]) if (sid in out) out[sid] = Math.max(out[sid], g.r);
  if (mm.champ) out[mm.champ] = 7;
  return out;
}
// round reached by a school in a past season; seasons before v1.39 only kept the champion, finalist and Final Four
function mmReached(ctx, h, sid) {
  if (h.mmR) return h.mmR[sid] ?? null;
  if (h.champSid === sid) return 7;
  if (h.final && ctx.schools[sid]?.name === h.final.l) return 6;
  if ((h.ff || []).some((x) => x.sid === sid)) return 5;
  return null;
}
export function allTimeHof(ctx, n = 100, onlySid = null) {
  const st = ctx.state, me = st.schoolId;
  hallOfFame(ctx, me); // runs the one-time backfill/migrations
  const aw = awardIndex(ctx), H = st.history || [], out = [];
  for (const [sid, list] of Object.entries(st.hof || {})) {
    if (onlySid && sid !== onlySid) continue;
    for (const e of list) {
      const y1 = e[6], y2 = e[7];
      let mmPts = 0; const runs = [];
      for (const h of H) {
        if (y1 == null || h.year < y1 || h.year > y2) continue;
        const r = mmReached(ctx, h, sid);
        if (r == null) continue;
        mmPts += ATH_MM_PTS[r] || 0;
        if (ATH_MM_TAG[r]) runs.push(`${ATH_MM_TAG[r]} ${h.year + 1}`);
      }
      const x = hofEntry(ctx, sid, e, aw);
      const ovrPts = x.ovr ? 100 * Math.max(0, x.ovr - 70) : 0, draftPts = ATH_DRAFT(x.pick);
      const awardPts = Math.round(0.5 * x.awards.reduce((a, w) => a + w.pts, 0));
      out.push({ ...x, sid, school: ctx.schools[sid]?.name || sid, abbr: ctx.schools[sid]?.abbr || sid, mmPts, ovrPts, draftPts, awardPts, runs, score: ovrPts + draftPts + awardPts + mmPts });
    }
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, n).map((x, i) => ({ ...x, rank: i + 1 }));
}

// One legend as a player object (face, ratings) for his card and for legends games.
export function hofPlayer(ctx, sid, pid) {
  const e = (ctx.state.hof?.[sid] || []).find((x) => x[0] === pid);
  if (!e) return null;
  const sp = e[1].indexOf(' ');
  const r = e[12] ? unpackRatings(e[12]) : { skills: {}, phys: {} };
  return { id: `hof-${pid}`, fn: e[1].slice(0, sp), ln: e[1].slice(sp + 1), pos: e[2], ht: e[3] || 78, wt: 210, cls: 'SR', num: 0, traits: {}, appearance: { seed: e[4], v: 0 }, ...r };
}
// Every NBA pick a program produced, newest first: [draftYear, pick, name, pos, nbaTeam].
export function teamDraftPicks(ctx, sid) {
  const st = ctx.state, me = st.schoolId, out = [];
  for (const h of st.history || []) {
    if (h.picks) { for (const [pick, name, pos, s, team] of h.picks) if (s === sid) out.push([h.year + 1, pick, name, pos, team]); }
    else if (h.year === st.year && st.nba) { for (const x of st.nba) if (x.sid === sid) out.push([h.year + 1, x.pick, x.name, x.pos, x.team]); }
    else if (sid === me && h.nba) for (const s of h.nba) { const m = s.match(/^#(\d+) (.+) \((.+)\)$/); if (m) out.push([h.year + 1, Number(m[1]), m[2], '', m[3]]); }
  }
  return out.sort((a, b) => b[0] - a[0] || a[1] - b[1]);
}
// Legends game: your current team, or one program's legends, against 5-10 legends you picked. Counts for nothing.
function legendsSide(ctx, sid, pids) {
  const hof = hallOfFame(ctx, sid);
  const roster = pids.filter((id) => hof.some((x) => x.pid === id && x.playable)).map((id) => hofPlayer(ctx, sid, id));
  if (roster.length < 5) return null;
  const s = ctx.world.teams[sid]?.school || ctx.schools[sid];
  return { school: { id: `hof-${sid}`, name: `${s.name} Legends`, abbr: `${s.abbr}*`, color: s.color || '#7a5c00' }, roster, tactics: { depth: Math.min(8, Math.max(7, roster.length)) } };
}
export function legendsGame(ctx, sid, pids, opp = null) {
  // legends vs legends: you coach the program you're browsing (home); otherwise you coach your current team
  const picked = legendsSide(ctx, sid, pids);
  if (!picked) return null;
  let home, away;
  if (opp) { home = picked; away = legendsSide(ctx, opp.sid, opp.pids); if (!away) return null; if (opp.sid === sid) away.school = { ...away.school, id: `hof2-${sid}`, name: `${away.school.name} II` }; }
  else { home = { ...ctx.world.teams[ctx.state.schoolId], tactics: { ...ctx.state.tactics } }; away = picked; }
  const gm = new Game(home, away, { seed: `${ctx.state.seed}:legends:${Date.now()}`, neutral: true });
  gm.userSide = 'home';
  gm.exhibition = true;
  gm.coachable = true; // full coaching and late-game calls, unlike the McDonald's game
  return gm;
}

// Mock draft (Preston, v1.27): just for fun, not how draft day works. Ceiling as usual, this season's form x3,
// last season a little (more of it before 8 games), and a big heat bonus for monster games in the last 3.
export function mockDraft(ctx, n = 60) {
  const st = ctx.state, ps = ctx.season.playerStats || {};
  const perf = T.draftPerf(ctx);
  const prodOf = (PTS, REB, AST, STL, BLK) => PTS + 0.9 * REB + 1.2 * AST + 1.5 * STL + 1.5 * BLK;
  const out = [];
  for (const [sid, t] of Object.entries(ctx.world.teams)) for (const p of t.roster) {
    if (p.walkOn) continue;
    const s = ps[p.id], GP = s?.GP || 0;
    const prev = (st.careers?.[p.id] || []).find((r) => r[0] === st.year - 1);
    const prevForm = prev && prev[1] ? Math.max(-1.5, Math.min(4, (prodOf(prev[3], prev[4], prev[5], prev[6], prev[7]) / prev[1] - 14) / 4)) : 0;
    const wPrev = GP >= 8 ? 0.2 : 0.2 + 0.6 * (1 - GP / 8);
    const form = (1 - wPrev) * (perf[p.id] || 0) + wPrev * prevForm;
    // heat: any huge game in his last 3, the most recent counts most (40 points is worth about +26: even a mid-major 71 jumps into the first round)
    let heat = 0, hotGame = null;
    (s?.last3 || []).forEach(([PTS, REB, AST, STL, BLK], i, arr) => {
      const g = Math.max(0, PTS - 28) * 2.2 + Math.max(0, REB - 13) * 1 + Math.max(0, AST - 10) * 1.2 + Math.max(0, STL + BLK - 6) * 1;
      const h = g * (i === arr.length - 1 ? 1 : 0.4);
      if (h > heat) { heat = h; hotGame = [PTS, REB, AST, STL, BLK]; }
    });
    const now = ovr(p), cap = ovr(p, 'cap');
    const v = cap + (({ FR: 2.5, SO: 1.7, JR: 0.8, SR: 0 })[p.cls] || 0) + 0.25 * (now - cap) + 3 * form + heat;
    out.push({ pid: p.id, p, sid, v, heat: Math.round(heat * 10) / 10, GP, ppg: GP ? s.PTS / GP : 0, rpg: GP ? (s.ORB + s.DRB) / GP : 0, apg: GP ? s.AST / GP : 0, hotGame });
  }
  out.sort((a, b) => b.v - a.v);
  return out.slice(0, n).map((x, i) => ({ ...x, pick: i + 1 }));
}

// ---------- Best players (v1.37, Preston: "based off of ranking AND ovr") ----------
// Every D1 player gets an OVR rank and a performance rank (production per game this season: PTS + 0.9 REB + 1.2 AST
// + 1.5 STL + 1.5 BLK, 3+ games). The list sorts on the average of the two ranks, so it takes both to be #1.
// Before anyone has 3 games, performance rank = OVR rank.
export function bestPlayers(ctx, n = 100) {
  const ps = ctx.season.playerStats || {}, all = [];
  for (const [sid, t] of Object.entries(ctx.world.teams)) {
    if (t.school.nonD1) continue;
    for (const p of t.roster) {
      const s = ps[p.id], GP = s?.GP || 0;
      const prod = GP >= 3 ? (s.PTS + 0.9 * (s.ORB + s.DRB) + 1.2 * s.AST + 1.5 * s.STL + 1.5 * s.BLK) / GP : null;
      all.push({ pid: p.id, p, sid, o: ovr(p), GP, prod, ppg: GP ? s.PTS / GP : 0, rpg: GP ? (s.ORB + s.DRB) / GP : 0, apg: GP ? s.AST / GP : 0 });
    }
  }
  all.sort((a, b) => b.o - a.o || (b.prod ?? -1) - (a.prod ?? -1)).forEach((x, i) => { x.oRank = i + 1; });
  const withGames = all.filter((x) => x.prod != null).sort((a, b) => b.prod - a.prod);
  withGames.forEach((x, i) => { x.pRank = i + 1; });
  for (const x of all) if (x.pRank == null) x.pRank = withGames.length ? withGames.length + x.oRank : x.oRank;
  all.forEach((x) => { x.v = (x.oRank + x.pRank) / 2; });
  all.sort((a, b) => a.v - b.v || a.oRank - b.oRank);
  return all.slice(0, n).map((x, i) => ({ ...x, rank: i + 1, perfOn: withGames.length > 0 }));
}

// ---------- My Legends Team (v1.29): 5-12 of your own Hall of Famers with their own coaching ----------
// Stored as state.legTeam = { pids: [hof pid, ...] (starters first), tactics: {...keyed by 'hof-<pid>'} }.
export function myLegendsTeam(ctx) {
  const st = ctx.state, me = st.schoolId, lt = st.legTeam;
  if (!lt?.pids?.length) return null;
  const hof = hallOfFame(ctx, me);
  const pids = lt.pids.filter((id) => hof.some((x) => x.pid === id && x.playable));
  if (pids.length < 5) return null;
  const roster = pids.map((id) => hofPlayer(ctx, me, id));
  const s = ctx.school;
  const tac = { tempo: 'normal', defense: 'man', focus: 'balanced', ...(lt.tactics || {}) };
  tac.rotation = roster.map((p) => p.id);
  tac.depth = tac.depth || Math.min(8, Math.max(7, roster.length)); // an 8-man rotation like a real team (v1.31: the whole roster used to split minutes)
  return { school: { id: `hofteam-${me}`, name: `${s.name} All-Time`, abbr: `${s.abbr}★`, color: s.color || '#7a5c00' }, roster, tactics: tac };
}
// Your Legends Team (you coach it) vs your current team or vs another program's legends.
export function myLegendsGame(ctx, opp = null) {
  const home = myLegendsTeam(ctx);
  if (!home) return null;
  let away;
  if (opp) { away = legendsSide(ctx, opp.sid, opp.pids); if (!away) return null; }
  else away = { ...ctx.world.teams[ctx.state.schoolId], tactics: { ...ctx.state.tactics } };
  const gm = new Game(home, away, { seed: `${ctx.state.seed}:mylegends:${Date.now()}`, neutral: true });
  gm.userSide = 'home'; gm.exhibition = true; gm.coachable = true;
  return gm;
}

// ---------- online friend games (v1.28) ----------
// Snapshot of your team for posting: school, packed roster (ratings + faces) and your exact coaching settings.
export function onlineSnapshot(ctx, { legends = false } = {}) {
  const st = ctx.state, t = ctx.world.teams[st.schoolId], s = t.school;
  if (legends) {
    const L = myLegendsTeam(ctx);
    if (!L) return null;
    const top = L.roster.map((p) => ovr(p)).sort((a, b) => b - a).slice(0, 8);
    return { school: L.school.name, abbr: L.school.abbr, year: st.year, record: 'All-time', ovr: Math.round(top.reduce((a, b) => a + b, 0) / top.length),
      payload: { v: 1, sid: L.school.id, name: L.school.name, abbr: L.school.abbr, color: L.school.color, roster: L.roster.map(packPlayer), tactics: JSON.parse(JSON.stringify(L.tactics)) } };
  }
  const rec = standings(ctx.world, ctx.season)[st.schoolId] || { W: 0, L: 0 };
  const roster = t.roster.filter((p) => !p.walkOn || t.roster.length <= 12).slice(0, 15);
  const top = roster.map((p) => ovr(p)).sort((a, b) => b - a).slice(0, 8);
  return {
    school: s.name, abbr: s.abbr, year: st.year, record: `${rec.W}-${rec.L}`, ovr: Math.round(top.reduce((a, b) => a + b, 0) / Math.max(1, top.length)),
    payload: { v: 1, sid: s.id, name: s.name, abbr: s.abbr, color: s.color || '#555', roster: roster.map(packPlayer), tactics: JSON.parse(JSON.stringify(st.tactics || {})) },
  };
}
// Your team (you coach) against a posted team, which plays with its owner's saved settings. Exhibition: nothing recorded.
export function onlineGame(ctx, row) {
  const pl = row.payload;
  const roster = pl.roster.map(unpackPlayer);
  const tac = { ...pl.tactics };
  if (tac.rotation) tac.rotation = tac.rotation.filter((id) => roster.some((p) => p.id === id));
  const away = { school: { id: `online-${row.code}`, name: pl.name, abbr: pl.abbr, color: pl.color }, roster, tactics: tac };
  const home = { ...ctx.world.teams[ctx.state.schoolId], tactics: { ...ctx.state.tactics } };
  if (away.school.id === home.school.id) away.school.abbr += '*';
  const gm = new Game(home, away, { seed: `${ctx.state.seed}:online:${row.code}:${Date.now()}`, neutral: true });
  gm.userSide = 'home';
  gm.exhibition = true;
  gm.coachable = true;
  gm.onlineCode = row.code;
  return gm;
}

// His rows plus the season in progress, for the player card.
export function careerFor(ctx, pid) {
  const rows = (ctx.state.careers?.[pid] || []).slice();
  const s = (ctx.season.playerStats || {})[pid];
  if (s && s.GP && !rows.some((r) => r[0] === ctx.state.year)) {
    const sid = Object.keys(ctx.world.teams).find((k) => ctx.world.teams[k].roster.some((p) => p.id === pid));
    rows.push([ctx.state.year, s.GP, Math.round(s.MIN), s.PTS, s.ORB + s.DRB, s.AST, s.STL, s.BLK, s.FGM, s.FGA, s.TPM, s.TPA, s.FTM, s.FTA, sid === ctx.state.schoolId ? 1 : 0, 'live']);
  }
  return rows;
}

export function advanceSeason(ctx, { cuts = [] } = {}) {
  const st = ctx.state;
  if (!st.over) return { ok: false, msg: 'Finish the season first.' };
  draftFor(ctx);
  if (st.mm && !st.mm.champ) simMMAll(ctx);
  if (st.mm && !st.nba) { for (const d of Object.values(st.draft || {})) if (d.status === 'declared') d.status = 'gone'; startDraft(ctx); }
  recordCareers(ctx);
  applyPrestige(ctx);
  const rng = makeRng(`${st.seed}:offseason:${st.year}`);
  let userLog = null;
  const LEAVES = new Set(['gone', 'drafted', 'declared']);
  const leaving = new Set(Object.entries(st.draft || {}).filter(([, d]) => LEAVES.has(d.status)).map(([pid]) => pid));
  const userTeam = ctx.world.teams[st.schoolId];
  const cutIds = new Set(cuts.filter((id) => userTeam.roster.find((p) => p.id === id)?.walkOn));
  const draftedUser = userTeam.roster.filter((p) => leaving.has(p.id));
  const cutUser = userTeam.roster.filter((p) => cutIds.has(p.id));
  hofBackfill(ctx);
  const before = Object.fromEntries(Object.entries(ctx.world.teams).map(([sid, t]) => [sid, t.roster.slice()]));
  for (const [sid, t] of Object.entries(ctx.world.teams)) {
    t.roster = t.roster.filter((p) => !leaving.has(p.id) && !cutIds.has(p.id));
    const incoming = commitsFor(ctx, sid).map((rid) => {
      const r = ctx.byId[rid];
      const p = { ...r, cls: 'FR', age: 18, walkOn: false };
      p.mcd = r.rank <= 20; // McDonald's All American, carried into college
      for (const k of ['state', 'hsTeam', 'stars', 'rank', 'score']) delete p[k];
      return p;
    });
    const log_ = advanceRoster(t, rng, incoming);
    if (sid === st.schoolId) userLog = { ...log_, drafted: draftedUser, cutByYou: cutUser };
  }
  const aw = awardIndex(ctx);
  for (const [sid, t] of Object.entries(ctx.world.teams)) { const stay = new Set(t.roster.map((p) => p.id)); for (const p of before[sid]) if (!stay.has(p.id)) induct(ctx, sid, p, aw); }
  pruneCareers(ctx);
  const rosters = Object.fromEntries(Object.entries(ctx.world.teams).map(([id, t]) => [id, t.roster.map(packPlayer)]));
  const ids = new Set(ctx.world.teams[st.schoolId].roster.map((p) => p.id));
  const rotation = (st.tactics.rotation || []).filter((id) => ids.has(id));
  const scouted = { ...(st.scouted || {}) };
  for (const [rid, k] of Object.entries(st.knowledge || {})) if (k.pot) scouted[rid] ||= 1;
  const next = freshSeasonState({ ...st, scouted, year: st.year + 1, rosters, tactics: { ...st.tactics, rotation: rotation.length ? rotation : null, minutes: null } });
  const nctx = hydrate(next);
  next.scoutAt = nctx.school.state;
  setupAI(nctx);
  log(nctx, `Season ${next.year}-${String(next.year + 1).slice(2)} begins. ${userLog.graduated.length} seniors graduated, ${userLog.drafted.length} left for the draft, ${userLog.signed.length} freshmen joined, ${userLog.walkOns.length} walk-on(s) added. You have ${nctx.slots} open scholarships for next year.`, 'event');
  return { ok: true, ctx: nctx, summary: userLog };
}

// ---------- view helpers for the UI ----------
export function recruitView(ctx, rid) {
  const r = ctx.byId[rid];
  const k = knowledgeOf(ctx, rid);
  const m = ctx.state.interest[rid] || {};
  const offers = ctx.state.offers[rid] || [];
  const schools = offers.map((sid) => ({ sid, name: ctx.schools[sid].name, v: m[sid] || 0, mine: sid === ctx.state.schoolId }))
    .sort((a, b) => b.v - a.v);
  return {
    r, k, offers, schools,
    myInterest: Math.round(m[ctx.state.schoolId] || 0),
    committed: ctx.state.commits[rid] ? ctx.schools[ctx.state.commits[rid]].name : null,
    committedMine: ctx.state.commits[rid] === ctx.state.schoolId,
    traits: k.traits.map((t) => ({ key: t, label: TRAIT_LABELS[t], value: describeTrait(t, r.traits[t]) })),
  };
}

export { ovr };
