/**
 * Pure tournament logic: schedule generation, standings, scoring and King of
 * the Hill ladder mechanics. Everything here is deterministic-friendly and
 * side-effect free so it can be unit-tested and reused by the service and the
 * UI. Standings and KotH stats are always recomputed from the stored rounds,
 * which keeps score-editing correct without cascading state.
 */
import {
  DEFAULT_SKILLSET,
  SKILL_NAMES,
  isDynamicFormat,
  isTeamFormat,
  isSeatingRound,
  isTwoPhase,
  phaseFormatFor,
  phaseStartIndex,
  type CourtBonusConfig,
  type KothStats,
  type ScoringConfig,
  type Skillset,
  type StandingRow,
  type Tournament,
  type TournamentFormat,
  type TournamentMatch,
  type TournamentRound,
  type TournamentTeam,
} from "../models/padel.model";

// ── Small utilities ──────────────────────────────────────────────────────────

/** Fisher–Yates shuffle returning a new array. */
export function shuffle<T>(input: ReadonlyArray<T>): Array<T> {
  const shuffled = [...input];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  return shuffled;
}

function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

interface PairRecord {
  rounds: number;
  pairs: number;
}

export function sharedCourtRecord(rounds: ReadonlyArray<TournamentRound>): { court: PairRecord; partner: PairRecord } {
  const court = new Map<string, number>();
  const partner = new Map<string, number>();
  const count = (map: Map<string, number>, a: string, b: string): void => {
    const key = pairKey(a, b);
    map.set(key, (map.get(key) ?? 0) + 1);
  };
  for (const round of rounds) {
    for (const match of Object.values(round.matches ?? {})) {
      if (match.score1 == null || match.score2 == null) continue;
      count(partner, match.a1, match.a2);
      count(partner, match.b1, match.b2);
      const ids = [match.a1, match.a2, match.b1, match.b2];
      for (const [i, id] of ids.entries()) {
        for (const other of ids.slice(i + 1)) count(court, id, other);
      }
    }
  }
  const record = (map: Map<string, number>): PairRecord => {
    const counts = [...map.values()];
    const max = Math.max(0, ...counts);
    return { rounds: max, pairs: counts.filter(n => n === max).length };
  };
  return { court: record(court), partner: record(partner) };
}

const simulationWeights = { control: 0.8, power: 0.05, agility: 0.05, stamina: 0.05, strategy: 0.05 } satisfies Skillset;

/** Simulate points (games for a set) using both partners' weighted skills. */
export function simulateMatchScore(
  match: TournamentMatch,
  skills: ReadonlyMap<string, Skillset>,
  scoring: ScoringConfig,
  format: TournamentFormat,
  random: () => number = Math.random,
): { score1: number; score2: number } {
  const strength = (id: string): number => SKILL_NAMES.reduce(
    (sum, key) => sum + simulationWeights[key] * (skills.get(id)?.[key] ?? DEFAULT_SKILLSET[key]), 0,
  );
  const gap = (strength(match.a1) + strength(match.a2) - strength(match.b1) - strength(match.b2)) / 2;
  const chance = 0.5 + 0.03 * Math.max(-9, Math.min(9, gap));
  const aWins = (): boolean => random() < chance;
  let score1 = 0;
  let score2 = 0;
  switch (scoring.method) {
    case "games-sets": {
      do {
        let a = 0;
        let b = 0;
        do {
          if (aWins()) a++; else b++;
        } while (Math.max(a, b) < scoring.gamesPerSet ||
          (Math.abs(a - b) < 2 && Math.max(a, b) <= scoring.gamesPerSet));
        if (a > b) score1++; else score2++;
      } while (Math.max(score1, score2) < scoring.setsToWin);
      break;
    }
    case "first-to": {
      do {
        if (aWins()) score1++; else score2++;
      } while (Math.max(score1, score2) < scoring.pointTarget ||
        (scoring.winByTwo && !scoring.goldenPoint && Math.abs(score1 - score2) < 2));
      break;
    }
    default: {
      const total = scoring.method === "timed"
        ? Math.max(1, Math.round(scoring.minutesPerRound * (1 + random())))
        : scoring.pointTarget;
      for (let i = 0; i < total; i++) if (aWins()) score1++;
      score2 = total - score1;
      if (format === "king-of-the-hill" && score1 === score2 && total > 0) {
        score1 += aWins() ? 1 : -1;
        score2 = total - score1;
      }
    }
  }
  return { score1, score2 };
}

// ── History (partner / opponent / sit-out counts) ────────────────────────────

export interface ScheduleHistory {
  partner: Record<string, number>;
  opponent: Record<string, number>;
  sitOuts: Record<string, number>;
  /** Round index each participant last sat out (-1 if never). */
  lastSitOutRound: Record<string, number>;
}

/** Build partner/opponent/sit-out history from all rounds up to (not incl.) upTo. */
export function buildHistory(
  rounds: Array<TournamentRound>,
  participantIds: Array<string>,
  upTo = Number.MAX_SAFE_INTEGER,
): ScheduleHistory {
  const partner: Record<string, number> = {};
  const opponent: Record<string, number> = {};
  const sitOuts: Record<string, number> = {};
  const lastSitOutRound: Record<string, number> = {};
  participantIds.forEach((id) => {
    sitOuts[id] = 0;
    lastSitOutRound[id] = -1;
  });

  const bump = (map: Record<string, number>, a: string, b: string) => {
    const k = pairKey(a, b);
    map[k] = (map[k] ?? 0) + 1;
  };

  for (const round of rounds) {
    if (round.index >= upTo) continue;
    for (const m of Object.values(round.matches ?? {})) {
      // In team formats the "pair" is the team; partner variety is irrelevant,
      // but opponent tracking of the two team ids still helps.
      bump(partner, m.a1, m.a2);
      bump(partner, m.b1, m.b2);
      for (const x of [m.a1, m.a2]) {
        for (const y of [m.b1, m.b2]) bump(opponent, x, y);
      }
    }
    for (const id of Object.values(round.sitOutIds ?? {})) {
      sitOuts[id] = (sitOuts[id] ?? 0) + 1;
      lastSitOutRound[id] = round.index;
    }
  }
  return { partner, opponent, sitOuts, lastSitOutRound };
}

function partnerRepeat(h: ScheduleHistory, a: string, b: string): number {
  return h.partner[pairKey(a, b)] ?? 0;
}
function opponentRepeat(h: ScheduleHistory, a: string, b: string): number {
  return h.opponent[pairKey(a, b)] ?? 0;
}

// ── Sit-out selection ────────────────────────────────────────────────────────

/**
 * Pick `count` participants to sit out, favouring those who have sat out least
 * and avoiding back-to-back sit-outs where possible.
 */
function pickSitters(
  candidates: Array<string>,
  count: number,
  h: ScheduleHistory,
  roundIndex: number,
  standingsOrder?: Array<string>,
): Array<string> {
  if (count <= 0) return [];
  const rank = new Map<string, number>();
  standingsOrder?.forEach((id, i) => rank.set(id, i));

  const scored = candidates.map((id) => {
    const satLast = h.lastSitOutRound[id] === roundIndex - 1 ? 1 : 0;
    return {
      id,
      sits: h.sitOuts[id] ?? 0,
      satLast,
      // Lower-ranked participants sit first when standings provided.
      rank: rank.get(id) ?? 0,
      rnd: Math.random(),
    };
  });
  scored.sort(
    (a, b) =>
      a.satLast - b.satLast ||
      a.sits - b.sits ||
      b.rank - a.rank ||
      a.rnd - b.rnd,
  );
  return scored.slice(0, count).map((s) => s.id);
}

// ── Court/match building for four players ────────────────────────────────────

const PAIRINGS: Array<[[number, number], [number, number]]> = [
  [
    [0, 1],
    [2, 3],
  ],
  [
    [0, 2],
    [1, 3],
  ],
  [
    [0, 3],
    [1, 2],
  ],
];

/** Choose the split of four players that best avoids repeat partners/opponents. */
function bestFourSplit(
  four: Array<string>,
  h: ScheduleHistory,
  preferIndex = 2, // default Mexicano rule: 1&4 vs 2&3
): { a1: string; a2: string; b1: string; b2: string } {
  let best = PAIRINGS[preferIndex];
  let bestCost = Number.POSITIVE_INFINITY;
  PAIRINGS.forEach((pairing, index) => {
    const [[i, j], [k, l]] = pairing;
    const cost =
      partnerRepeat(h, four[i], four[j]) * 3 +
      partnerRepeat(h, four[k], four[l]) * 3 +
      opponentRepeat(h, four[i], four[k]) +
      opponentRepeat(h, four[i], four[l]) +
      opponentRepeat(h, four[j], four[k]) +
      opponentRepeat(h, four[j], four[l]) +
      (index === preferIndex ? -0.5 : 0); // slight tie-break toward preferred
    if (cost < bestCost) {
      bestCost = cost;
      best = pairing;
    }
  });
  const [[i, j], [k, l]] = best;
  return { a1: four[i], a2: four[j], b1: four[k], b2: four[l] };
}

// ── Individual Americano (static, precompute all rounds) ─────────────────────

/**
 * Generate all rounds for an individual Americano: rotate partners/opponents to
 * maximise variety, spread sit-outs fairly. Uses randomised best-of-K search.
 */
export function generateAmericanoRounds(
  playerIds: Array<string>,
  courtCount: number,
  totalRounds: number,
): Array<TournamentRound> {
  const n = playerIds.length;
  const perRound = 4 * Math.min(courtCount, Math.floor(n / 4));
  if (perRound < 4) throw new Error("err.americano4");
  const sitCount = n - perRound;

  const rounds: Array<TournamentRound> = [];
  const running: Array<TournamentRound> = [];

  for (let r = 0; r < totalRounds; r++) {
    const h = buildHistory(running, playerIds);
    const sitters = pickSitters(playerIds, sitCount, h, r);
    const active = playerIds.filter((id) => !sitters.includes(id));

    const matches = buildAmericanoRoundMatches(active, courtCount, h, r);
    const round: TournamentRound = {
      index: r,
      completed: false,
      matches: toMatchRecord(matches),
      sitOutIds: toIdRecord(sitters),
    };
    rounds.push(round);
    running.push(round);
  }
  return rounds;
}

/** Build one Americano round's matches from active players (best of K tries). */
function buildAmericanoRoundMatches(
  active: Array<string>,
  courtCount: number,
  h: ScheduleHistory,
  roundIndex: number,
): Array<TournamentMatch> {
  const courts = Math.min(courtCount, Math.floor(active.length / 4));
  let best: Array<TournamentMatch> = [];
  let bestCost = Number.POSITIVE_INFINITY;

  for (let attempt = 0; attempt < 40; attempt++) {
    const order = shuffle(active);
    const matches: Array<TournamentMatch> = [];
    let cost = 0;
    for (let c = 0; c < courts; c++) {
      const four = order.slice(c * 4, c * 4 + 4);
      const split = bestFourSplit(four, h, 0);
      cost +=
        partnerRepeat(h, split.a1, split.a2) * 3 +
        partnerRepeat(h, split.b1, split.b2) * 3 +
        opponentRepeat(h, split.a1, split.b1) +
        opponentRepeat(h, split.a1, split.b2) +
        opponentRepeat(h, split.a2, split.b1) +
        opponentRepeat(h, split.a2, split.b2);
      matches.push({
        id: `r${roundIndex}_c${c}`,
        courtIndex: c,
        ...split,
      });
    }
    if (cost < bestCost) {
      bestCost = cost;
      best = matches;
      if (cost === 0) break;
    }
  }
  return best;
}

// ── Individual Mexicano / Super Mexicano (dynamic, one round at a time) ───────

/**
 * Generate the next Mexicano round. Round 0 is random; later rounds group
 * players by current standings into courts (court 0 = top four) and pick the
 * split within each court that avoids repeat partners/opponents.
 */
export function generateMexicanoRound(
  playerIds: Array<string>,
  courtCount: number,
  roundIndex: number,
  priorRounds: Array<TournamentRound>,
  standingsOrder: Array<string>,
): TournamentRound {
  const n = playerIds.length;
  const perRound = 4 * Math.min(courtCount, Math.floor(n / 4));
  const sitCount = n - perRound;
  const h = buildHistory(priorRounds, playerIds);

  let ordered: Array<string>;
  if (roundIndex === 0) {
    ordered = shuffle(playerIds);
  } else {
    ordered = [...standingsOrder];
  }

  const sitters = pickSitters(
    ordered,
    sitCount,
    h,
    roundIndex,
    roundIndex === 0 ? undefined : standingsOrder,
  );
  const active = ordered.filter((id) => !sitters.includes(id));

  const courts = Math.min(courtCount, Math.floor(active.length / 4));
  const matches: Array<TournamentMatch> = [];
  for (let c = 0; c < courts; c++) {
    const four = active.slice(c * 4, c * 4 + 4);
    const split = bestFourSplit(four, h, 2);
    matches.push({ id: `r${roundIndex}_c${c}`, courtIndex: c, ...split });
  }

  return {
    index: roundIndex,
    completed: false,
    matches: toMatchRecord(matches),
    sitOutIds: toIdRecord(sitters),
  };
}

// ── Mexericano (dynamic hybrid of Mexicano + Americano) ──────────────────────

/**
 * Tunable penalties/rewards for Mexericano matchmaking. Higher = stronger
 * avoidance. All are additive costs the search minimises; the best (lowest
 * cost) candidate round is kept.
 */
export interface MexericanoWeights {
  /** Repeating the immediately-previous round's partner (strong). */
  samePartnerLastRound: number;
  /** Repeating any earlier partner, scaled by how often (mild). */
  samePartnerRecent: number;
  /** Facing an opponent from the immediately-previous round again (strong). */
  sameOpponentLastRound: number;
  /** Reproducing an identical four-player matchup (very strong). */
  repeatedFoursome: number;
  /** Penalty per rank-position of spread within a court (keeps scores close). */
  scoreSpread: number;
  /** Penalty per rank-unit of imbalance between the two teams on a court. */
  teamImbalance: number;
  /** Penalty when partners are {@link MexericanoOptions.maxPartnerGap}+ rank spots apart (near-hard rule). */
  partnerRankGap: number;
  /** Magnitude of the random tie-breaker so equal states vary. */
  random: number;
}

export const DEFAULT_MEXERICANO_WEIGHTS: MexericanoWeights = {
  samePartnerLastRound: 500,
  samePartnerRecent: 20,
  sameOpponentLastRound: 60,
  repeatedFoursome: 800,
  scoreSpread: 2,
  teamImbalance: 1.5,
  partnerRankGap: 5000,
  random: 5,
};

/** Default ranking window: how far players may drift from their rank slot. */
export const DEFAULT_RANKING_WINDOW = 6;

/**
 * Default partner rank-gap threshold, scaled to the field size: a gap this big
 * or bigger is penalised. Yields ±4 allowed at 12 players and ±6 at 16 players.
 */
export function defaultMaxPartnerGap(playerCount: number): number {
  return Math.max(2, Math.floor(playerCount / 2) - 1);
}

export interface MexericanoOptions {
  weights?: Partial<MexericanoWeights>;
  /** How far (in rank positions) players may move when forming courts. */
  rankingWindow?: number;
  /** Largest rank gap allowed between partners; a gap >= this is penalised. */
  maxPartnerGap?: number;
  /** Optional real strength per player for team balance; falls back to rank. */
  ratingByPlayer?: Record<string, number>;
  /** Randomised search attempts per round. */
  attempts?: number;
}

/** Mexericano history: partner/opponent/sit-out plus last-round partner + foursomes. */
interface MexHistory extends ScheduleHistory {
  /** playerId → partner id in the most recent prior round (undefined if none). */
  lastPartner: Record<string, string>;
  /** playerId → opponent ids faced in the most recent prior round. */
  lastOpponents: Record<string, Set<string>>;
  /** Set of sorted four-player matchup keys already played. */
  foursomes: Set<string>;
}

function foursomeKey(ids: ReadonlyArray<string>): string {
  return [...ids].sort().join("|");
}

function buildMexHistory(
  rounds: Array<TournamentRound>,
  playerIds: Array<string>,
): MexHistory {
  const base = buildHistory(rounds, playerIds);
  const lastPartner: Record<string, string> = {};
  const lastOpponents: Record<string, Set<string>> = {};
  const foursomes = new Set<string>();

  const ordered = [...rounds].sort((a, b) => a.index - b.index);
  ordered.forEach((round) => {
    for (const m of Object.values(round.matches ?? {})) {
      foursomes.add(foursomeKey([m.a1, m.a2, m.b1, m.b2]));
      // Later rounds overwrite, leaving the most recent partner/opponents.
      lastPartner[m.a1] = m.a2;
      lastPartner[m.a2] = m.a1;
      lastPartner[m.b1] = m.b2;
      lastPartner[m.b2] = m.b1;
      lastOpponents[m.a1] = new Set([m.b1, m.b2]);
      lastOpponents[m.a2] = new Set([m.b1, m.b2]);
      lastOpponents[m.b1] = new Set([m.a1, m.a2]);
      lastOpponents[m.b2] = new Set([m.a1, m.a2]);
    }
  });

  return { ...base, lastPartner, lastOpponents, foursomes };
}

/** Permutation keeping every element within ~`window` positions of its rank. */
function windowedShuffle(order: ReadonlyArray<string>, window: number): Array<string> {
  if (window <= 0) return [...order];
  return order
    .map((id, i) => ({ id, k: i + (Math.random() - 0.5) * 2 * window }))
    .sort((a, b) => a.k - b.k)
    .map((x) => x.id);
}

function partnerPairCost(
  h: MexHistory,
  w: MexericanoWeights,
  x: string,
  y: string,
): number {
  let cost = w.samePartnerRecent * partnerRepeat(h, x, y);
  if (h.lastPartner[x] === y) cost += w.samePartnerLastRound;
  return cost;
}

/** Count how many of the four players face a last-round opponent in this split. */
function lastRoundOpponentRepeats(
  h: MexHistory,
  a1: string,
  a2: string,
  b1: string,
  b2: string,
): number {
  const faces = (x: string, y: string): number => (h.lastOpponents[x]?.has(y) ? 1 : 0);
  return (
    faces(a1, b1) + faces(a1, b2) + faces(a2, b1) + faces(a2, b2)
  );
}

/** Cost of one concrete split of four players into two teams. */
function splitCost(
  split: { a1: string; a2: string; b1: string; b2: string },
  h: MexHistory,
  w: MexericanoWeights,
  rankOf: (id: string) => number,
  ratingOf: (id: string) => number,
  maxPartnerGap: number,
): number {
  const { a1, a2, b1, b2 } = split;
  let cost =
    partnerPairCost(h, w, a1, a2) +
    partnerPairCost(h, w, b1, b2) +
    w.sameOpponentLastRound * lastRoundOpponentRepeats(h, a1, a2, b1, b2);

  if (h.foursomes.has(foursomeKey([a1, a2, b1, b2]))) {
    cost += w.repeatedFoursome;
  }

  const ranks = [rankOf(a1), rankOf(a2), rankOf(b1), rankOf(b2)];
  cost += w.scoreSpread * (Math.max(...ranks) - Math.min(...ranks));

  // Forbid partnering someone many rank spots below/above (near-hard rule).
  if (Math.abs(rankOf(a1) - rankOf(a2)) >= maxPartnerGap) cost += w.partnerRankGap;
  if (Math.abs(rankOf(b1) - rankOf(b2)) >= maxPartnerGap) cost += w.partnerRankGap;

  const teamA = ratingOf(a1) + ratingOf(a2);
  const teamB = ratingOf(b1) + ratingOf(b2);
  cost += w.teamImbalance * Math.abs(teamA - teamB);

  return cost;
}

/** Pick the lowest-cost split of four players into two teams. */
function bestMexSplit(
  four: Array<string>,
  h: MexHistory,
  w: MexericanoWeights,
  rankOf: (id: string) => number,
  ratingOf: (id: string) => number,
  maxPartnerGap: number,
): { a1: string; a2: string; b1: string; b2: string; cost: number } {
  let best = { a1: four[0], a2: four[1], b1: four[2], b2: four[3] };
  let bestCost = Number.POSITIVE_INFINITY;
  for (const [[i, j], [k, l]] of PAIRINGS) {
    const split = { a1: four[i], a2: four[j], b1: four[k], b2: four[l] };
    const cost = splitCost(split, h, w, rankOf, ratingOf, maxPartnerGap);
    if (cost < bestCost) {
      bestCost = cost;
      best = split;
    }
  }
  return { ...best, cost: bestCost };
}

function buildBestMexRound(
  active: Array<string>,
  courts: number,
  roundIndex: number,
  h: MexHistory,
  w: MexericanoWeights,
  window: number,
  rankOf: (id: string) => number,
  ratingOf: (id: string) => number,
  attempts: number,
  maxPartnerGap: number,
): Array<TournamentMatch> {
  let best: Array<TournamentMatch> = [];
  let bestCost = Number.POSITIVE_INFINITY;

  for (let attempt = 0; attempt < attempts; attempt++) {
    const order = windowedShuffle(active, window);
    const matches: Array<TournamentMatch> = [];
    let cost = 0;
    for (let c = 0; c < courts; c++) {
      const four = order.slice(c * 4, c * 4 + 4);
      const split = bestMexSplit(four, h, w, rankOf, ratingOf, maxPartnerGap);
      cost += split.cost + Math.random() * w.random;
      matches.push({
        id: `r${roundIndex}_c${c}`,
        courtIndex: c,
        a1: split.a1,
        a2: split.a2,
        b1: split.b1,
        b2: split.b2,
      });
    }
    if (cost < bestCost) {
      bestCost = cost;
      best = matches;
      if (bestCost === 0) break;
    }
  }
  return best;
}

function rankLookup(
  standingsOrder: Array<string>,
  playerIds: Array<string>,
): (id: string) => number {
  const rank = new Map<string, number>();
  standingsOrder.forEach((id, i) => rank.set(id, i));
  // Any player missing from standings sorts to the back.
  return (id: string) => rank.get(id) ?? playerIds.length;
}

/**
 * Generate one Mexericano round. Round 0 is random; later rounds group players
 * by standings within a ranking window, then choose team splits that avoid
 * repeated partners/opponents/foursomes while keeping courts competitive.
 * Always returns a valid round — anti-repeat rules are soft (lowest-cost wins),
 * so impossible-to-avoid repeats degrade gracefully instead of failing.
 */
export function generateMexericanoRound(
  playerIds: Array<string>,
  courtCount: number,
  roundIndex: number,
  priorRounds: Array<TournamentRound>,
  standingsOrder: Array<string>,
  options: MexericanoOptions = {},
): TournamentRound {
  const n = playerIds.length;
  const perRound = 4 * Math.min(courtCount, Math.floor(n / 4));
  if (perRound < 4) throw new Error("err.mexericano4");
  const sitCount = n - perRound;

  const h = buildMexHistory(priorRounds, playerIds);
  const w = { ...DEFAULT_MEXERICANO_WEIGHTS, ...(options.weights ?? {}) };
  const window = options.rankingWindow ?? DEFAULT_RANKING_WINDOW;
  const maxPartnerGap = options.maxPartnerGap ?? defaultMaxPartnerGap(n);
  const attempts = options.attempts ?? 60;

  const baseOrder = roundIndex === 0 ? shuffle(playerIds) : [...standingsOrder];
  const sitters = pickSitters(
    baseOrder,
    sitCount,
    h,
    roundIndex,
    roundIndex === 0 ? undefined : standingsOrder,
  );
  const active = baseOrder.filter((id) => !sitters.includes(id));

  const rankOf = rankLookup(standingsOrder, playerIds);
  const ratingOf = (id: string) => options.ratingByPlayer?.[id] ?? rankOf(id);

  const courts = Math.min(courtCount, Math.floor(active.length / 4));
  const matches = buildBestMexRound(
    active,
    courts,
    roundIndex,
    h,
    w,
    window,
    rankOf,
    ratingOf,
    attempts,
    maxPartnerGap,
  );

  return {
    index: roundIndex,
    completed: false,
    matches: toMatchRecord(matches),
    sitOutIds: toIdRecord(sitters),
  };
}

/**
 * Generate the decisive Mexericano final round. Uses a rigid ranking window
 * (top players grouped together) to determine the strongest player, while still
 * choosing the team split that best avoids repeated partners/opponents and
 * keeps teams balanced. The round is flagged {@link TournamentRound.isFinal}.
 */
export function generateMexericanoFinalRound(
  playerIds: Array<string>,
  courtCount: number,
  roundIndex: number,
  priorRounds: Array<TournamentRound>,
  standingsOrder: Array<string>,
  options: MexericanoOptions = {},
): TournamentRound {
  const round = generateMexericanoRound(
    playerIds,
    courtCount,
    roundIndex,
    priorRounds,
    standingsOrder,
    { ...options, rankingWindow: 0 },
  );
  round.isFinal = true;
  return round;
}

// ── Team Americano (static round-robin) ──────────────────────────────────────

/** Circle-method round-robin producing conflict-free logical rounds of pairs. */
function roundRobinPairs(teamIds: Array<string>): Array<Array<[string, string]>> {
  const ids = [...teamIds];
  if (ids.length % 2 !== 0) ids.push("__BYE__");
  const n = ids.length;
  const rounds: Array<Array<[string, string]>> = [];
  const arr = [...ids];
  for (let r = 0; r < n - 1; r++) {
    const pairs: Array<[string, string]> = [];
    for (let i = 0; i < n / 2; i++) {
      const a = arr[i];
      const b = arr[n - 1 - i];
      if (a !== "__BYE__" && b !== "__BYE__") pairs.push([a, b]);
    }
    rounds.push(pairs);
    // rotate keeping first fixed
    const last = arr.pop();
    if (last !== undefined) arr.splice(1, 0, last);
  }
  return rounds;
}

/**
 * Team Americano: every team plays every other once. Logical RR rounds are
 * split into actual rounds of at most `courtCount` matches (still conflict-free
 * because a logical round never repeats a team). Returns generated rounds.
 */
export function generateTeamAmericanoRounds(
  teamIds: Array<string>,
  teams: Record<string, TournamentTeam>,
  courtCount: number,
): Array<TournamentRound> {
  const logical = roundRobinPairs(shuffle(teamIds));
  const rounds: Array<TournamentRound> = [];
  let roundIndex = 0;

  for (const logicalRound of logical) {
    for (let start = 0; start < logicalRound.length; start += courtCount) {
      const chunk = logicalRound.slice(start, start + courtCount);
      const playing = new Set<string>();
      const matches: Array<TournamentMatch> = chunk.map(([tA, tB], c) => {
        playing.add(tA);
        playing.add(tB);
        const teamA = teams[tA];
        const teamB = teams[tB];
        return {
          id: `r${roundIndex}_c${c}`,
          courtIndex: c,
          teamAId: tA,
          teamBId: tB,
          a1: teamA.p1,
          a2: teamA.p2,
          b1: teamB.p1,
          b2: teamB.p2,
        };
      });
      const sitters = teamIds.filter((t) => !playing.has(t));
      rounds.push({
        index: roundIndex,
        completed: false,
        matches: toMatchRecord(matches),
        sitOutIds: toIdRecord(sitters),
      });
      roundIndex++;
    }
  }
  return rounds;
}

// ── Team Mexicano (dynamic) ──────────────────────────────────────────────────

/**
 * Team Mexicano round: round 0 random, later rounds pair teams by standings
 * (court 0 = top two) while avoiding repeat matchups where possible.
 */
export function generateTeamMexicanoRound(
  teamIds: Array<string>,
  teams: Record<string, TournamentTeam>,
  courtCount: number,
  roundIndex: number,
  priorRounds: Array<TournamentRound>,
  standingsOrder: Array<string>,
): TournamentRound {
  const order = roundIndex === 0 ? shuffle(teamIds) : [...standingsOrder];
  const h = buildHistory(priorRounds, teamIds);

  const maxMatches = Math.min(courtCount, Math.floor(teamIds.length / 2));
  const capacity = maxMatches * 2;
  const sitCount = teamIds.length - capacity;
  const sitters = pickSitters(
    order,
    sitCount,
    h,
    roundIndex,
    roundIndex === 0 ? undefined : standingsOrder,
  );
  const pool = order.filter((t) => !sitters.includes(t));

  // Greedy: take the top remaining team, pair with the best next opponent
  // (fewest prior meetings), preferring adjacency in the standings.
  const remaining = [...pool];
  const matches: Array<TournamentMatch> = [];
  let c = 0;
  while (remaining.length >= 2) {
    const tA = remaining.shift();
    if (tA === undefined) break;
    let bestIdx = 0;
    let bestCost = Number.POSITIVE_INFINITY;
    for (let i = 0; i < remaining.length; i++) {
      const cost = opponentRepeat(h, tA, remaining[i]) * 10 + i;
      if (cost < bestCost) {
        bestCost = cost;
        bestIdx = i;
      }
    }
    const tB = remaining.splice(bestIdx, 1)[0];
    const teamA = teams[tA];
    const teamB = teams[tB];
    matches.push({
      id: `r${roundIndex}_c${c}`,
      courtIndex: c,
      teamAId: tA,
      teamBId: tB,
      a1: teamA.p1,
      a2: teamA.p2,
      b1: teamB.p1,
      b2: teamB.p2,
    });
    c++;
  }

  return {
    index: roundIndex,
    completed: false,
    matches: toMatchRecord(matches),
    sitOutIds: toIdRecord(sitters),
  };
}

const BEAT_THE_BOX_PAIRINGS: Array<[number, number, number, number]> = [
  [0, 1, 2, 3],
  [0, 2, 1, 3],
  [0, 3, 1, 2],
];

function beatTheBoxBoxes(round: TournamentRound): Array<Array<string>> {
  return Object.values(round.matches ?? {})
    .sort((a, b) => a.courtIndex - b.courtIndex)
    .map((match) => [match.a1, match.a2, match.b1, match.b2]);
}

function buildBeatTheBoxRound(
  boxes: Array<Array<string>>,
  roundIndex: number,
  sitters: Array<string>,
): TournamentRound {
  const pairing = BEAT_THE_BOX_PAIRINGS[roundIndex % 3];
  const matches: Array<TournamentMatch> = boxes.map((players, courtIndex) => ({
    id: `r${roundIndex}_c${courtIndex}`,
    courtIndex,
    a1: players[pairing[0]],
    a2: players[pairing[1]],
    b1: players[pairing[2]],
    b2: players[pairing[3]],
  }));
  return {
    index: roundIndex,
    completed: false,
    matches: toMatchRecord(matches),
    sitOutIds: toIdRecord(sitters),
  };
}

/** Place individuals into four-player boxes, optionally preserving ELO order. */
export function generateBeatTheBoxInitialRound(
  playerIds: Array<string>,
  courtCount: number,
  seeded: boolean,
): TournamentRound {
  if (playerIds.length < 4) throw new Error("err.min4");
  const order = seeded ? [...playerIds] : shuffle(playerIds);
  const courtTotal = Math.min(courtCount, Math.floor(order.length / 4));
  const activePlayers = order.slice(0, courtTotal * 4);
  const boxes = Array.from({ length: courtTotal }, () => [] as Array<string>);
  if (seeded) {
    activePlayers.forEach((id, seedIndex) => {
      const wave = Math.floor(seedIndex / courtTotal);
      const offset = seedIndex % courtTotal;
      const courtIndex = wave % 2 === 0 ? offset : courtTotal - 1 - offset;
      boxes[courtIndex].push(id);
    });
  } else {
    activePlayers.forEach((id, index) => boxes[Math.floor(index / 4)].push(id));
  }
  return buildBeatTheBoxRound(boxes, 0, order.slice(courtTotal * 4));
}

/** Keep each box for three partner rotations, then move its top/bottom two. */
export function generateBeatTheBoxNextRound(
  completed: TournamentRound,
  priorRounds: Array<TournamentRound>,
  roundIndex: number,
  playerIds: Array<string>,
  courtCount: number,
): TournamentRound {
  const previousBoxes = beatTheBoxBoxes(completed);
  const maxCourts = Math.min(courtCount, Math.floor(playerIds.length / 4));
  const sitOutCount = playerIds.length - maxCourts * 4;
  let boxes = previousBoxes;
  let sitters = Object.values(completed.sitOutIds ?? {});

  if (roundIndex % 3 === 0) {
    const points = new Map<string, { total: number; diff: number }>();
    for (const id of playerIds) points.set(id, { total: 0, diff: 0 });
    for (const round of priorRounds.slice(-3)) {
      for (const match of Object.values(round.matches ?? {})) {
        if (match.score1 == null || match.score2 == null) continue;
        for (const id of [match.a1, match.a2]) {
          const score = points.get(id);
          if (score) {
            score.total += match.score1;
            score.diff += match.score1 - match.score2;
          }
        }
        for (const id of [match.b1, match.b2]) {
          const score = points.get(id);
          if (score) {
            score.total += match.score2;
            score.diff += match.score2 - match.score1;
          }
        }
      }
    }

    const rankedBoxes = previousBoxes.map((box) =>
      [...box].sort(
        (a, b) =>
          (points.get(b)?.total ?? 0) - (points.get(a)?.total ?? 0) ||
          (points.get(b)?.diff ?? 0) - (points.get(a)?.diff ?? 0) ||
          playerIds.indexOf(a) - playerIds.indexOf(b),
      ),
    );
    const movedBoxes = rankedBoxes.map((box, courtIndex) => {
      if (rankedBoxes.length === 1) return [...box];
      if (courtIndex === 0) {
        return [...box.slice(0, 2), ...rankedBoxes[1].slice(0, 2)];
      }
      if (courtIndex === rankedBoxes.length - 1) {
        return [...rankedBoxes[courtIndex - 1].slice(2), ...box.slice(2)];
      }
      return [
        ...rankedBoxes[courtIndex - 1].slice(2),
        ...rankedBoxes[courtIndex + 1].slice(0, 2),
      ];
    });

    const history = buildHistory(priorRounds, playerIds);
    sitters = pickSitters(playerIds, sitOutCount, history, roundIndex);
    const previousPlayers = new Set(previousBoxes.flat());
    const activePlayers = new Set(
      playerIds.filter((id) => !sitters.includes(id)),
    );
    const entrants = [...activePlayers].filter(
      (id) => !previousPlayers.has(id),
    );
    const exits = [...previousPlayers].filter((id) => !activePlayers.has(id));
    for (const exitingPlayer of exits) {
      let replaced = false;
      for (
        let courtIndex = movedBoxes.length - 1;
        courtIndex >= 0;
        courtIndex--
      ) {
        const playerIndex = movedBoxes[courtIndex].indexOf(exitingPlayer);
        if (playerIndex < 0) continue;
        const entrant = entrants.shift();
        if (!entrant) throw new Error("err.min4");
        movedBoxes[courtIndex][playerIndex] = entrant;
        replaced = true;
        break;
      }
      if (!replaced) throw new Error("err.min4");
    }
    boxes = movedBoxes;
  }

  return buildBeatTheBoxRound(boxes, roundIndex, sitters);
}

/**
 * Round indices sharing one set of boxes with `roundIndex` when it is a
 * beat-the-box seating round (the seating phase starts at 0); empty otherwise.
 */
export function beatTheBoxSeatingBlock(
  t: { seatingFormat?: TournamentFormat; seatingRounds?: number },
  roundIndex: number,
): Array<number> {
  if (t.seatingFormat !== "beat-the-box" || !isSeatingRound(t, roundIndex)) {
    return [];
  }
  const start = roundIndex - (roundIndex % 3);
  const end = Math.min(start + 3, t.seatingRounds ?? 0);
  return Array.from({ length: end - start }, (_, i) => start + i);
}

// ── King of the Hill ─────────────────────────────────────────────────────────

/** Court occupancy: two pairs per court. */
interface CourtState {
  a: [string, string];
  b: [string, string];
}

/** Read the court states of a completed KotH round (index by courtIndex). */
function readCourts(round: TournamentRound): Array<CourtState> {
  const matches = Object.values(round.matches ?? {}).sort(
    (m1, m2) => m1.courtIndex - m2.courtIndex,
  );
  return matches.map((m) => ({ a: [m.a1, m.a2], b: [m.b1, m.b2] }));
}

/** Winner side of a KotH match ('a' | 'b'); throws on tie. */
function kothWinnerSide(m: TournamentMatch): "a" | "b" {
  const s1 = m.score1 ?? 0;
  const s2 = m.score2 ?? 0;
  if (s1 === s2) throw new Error("err.kothWinner");
  return s1 > s2 ? "a" : "b";
}

/** Generate the initial KotH round: courtCount courts of 4, random or seeded. */
export function generateKothInitialRound(
  playerIds: Array<string>,
  courtCount: number,
  seeded: boolean,
): TournamentRound {
  const active = courtCount * 4;
  if (playerIds.length < active) {
    throw new Error("err.kothPlayersGeneric");
  }
  const order = seeded ? [...playerIds] : shuffle(playerIds);
  const sitters = order.slice(active);
  const matches: Array<TournamentMatch> = [];
  for (let c = 0; c < courtCount; c++) {
    const four = order.slice(c * 4, c * 4 + 4);
    matches.push({
      id: `r0_c${c}`,
      courtIndex: c,
      a1: four[0],
      a2: four[1],
      b1: four[2],
      b2: four[3],
    });
  }
  return {
    index: 0,
    completed: false,
    matches: toMatchRecord(matches),
    sitOutIds: toIdRecord(sitters),
  };
}

/**
 * Build the next KotH round from the just-completed one. Winners move up,
 * losers move down (top winners and bottom losers stay). Every pair splits and
 * plays against its previous partner; the cross-partner combination that best
 * avoids repeats is chosen.
 */
export function generateKothNextRound(
  completed: TournamentRound,
  priorRounds: Array<TournamentRound>,
  roundIndex: number,
  allPlayerIds: Array<string>,
): TournamentRound {
  const courts = readCourts(completed);
  const matches = Object.values(completed.matches ?? {}).sort(
    (m1, m2) => m1.courtIndex - m2.courtIndex,
  );
  const numCourts = matches.length;

  // Winner/loser pair per court.
  const winners: Array<[string, string]> = [];
  const losers: Array<[string, string]> = [];
  matches.forEach((m) => {
    const side = kothWinnerSide(m);
    winners.push(side === "a" ? [m.a1, m.a2] : [m.b1, m.b2]);
    losers.push(side === "a" ? [m.b1, m.b2] : [m.a1, m.a2]);
  });

  // Determine the two incoming pairs for each destination court.
  const incoming: Array<[[string, string], [string, string]]> = [];
  for (let c = 0; c < numCourts; c++) {
    let first: [string, string];
    let second: [string, string];
    if (c === 0) {
      first = winners[0]; // King court winners stay
      second = numCourts > 1 ? winners[1] : losers[0];
    } else if (c === numCourts - 1) {
      first = losers[c - 1]; // losers coming down
      second = losers[c]; // bottom losers stay
    } else {
      first = losers[c - 1];
      second = winners[c + 1];
    }
    incoming.push([first, second]);
  }

  const h = buildHistory([...priorRounds, completed], allPlayerIds);

  const newMatches: Array<TournamentMatch> = incoming.map(([pairX, pairY], c) => {
    // Both combinations make previous partners opponents; pick the better one.
    // Option 1: X0+Y0 vs X1+Y1 ; Option 2: X0+Y1 vs X1+Y0
    const cost1 =
      partnerRepeat(h, pairX[0], pairY[0]) +
      partnerRepeat(h, pairX[1], pairY[1]) +
      opponentRepeat(h, pairX[0], pairX[1]) * 0; // partners always meet
    const cost2 =
      partnerRepeat(h, pairX[0], pairY[1]) +
      partnerRepeat(h, pairX[1], pairY[0]);
    const useFirst = cost1 <= cost2;
    const a1 = pairX[0];
    const a2 = useFirst ? pairY[0] : pairY[1];
    const b1 = pairX[1];
    const b2 = useFirst ? pairY[1] : pairY[0];
    return { id: `r${roundIndex}_c${c}`, courtIndex: c, a1, a2, b1, b2 };
  });

  // Sitters carry over unchanged (KotH keeps the same active roster).
  const sitters = Object.values(completed.sitOutIds ?? {});
  return {
    index: roundIndex,
    completed: false,
    matches: toMatchRecord(newMatches),
    sitOutIds: toIdRecord(sitters),
  };
}

/** Compute per-player KotH stats from all rounds (completed ones counted). */
export function computeKothStats(
  tournament: Tournament,
): Record<string, KothStats> {
  const playerIds = Object.values(tournament.playerIds ?? {});
  const rounds = sortedRounds(tournament);
  const stats: Record<string, KothStats> = {};
  playerIds.forEach((id) => {
    stats[id] = {
      currentCourt: -1,
      lastMovement: "none",
      highestCourt: Number.MAX_SAFE_INTEGER,
      wins: 0,
      losses: 0,
      kingAppearances: 0,
      kingWins: 0,
      pointsFor: 0,
      pointsAgainst: 0,
    };
  });

  const previousCourt: Record<string, number> = {};
  for (const round of rounds) {
    const matches = Object.values(round.matches ?? {});
    for (const m of matches) {
      const court = m.courtIndex;
      const sideA = [m.a1, m.a2];
      const sideB = [m.b1, m.b2];
      const scored = m.score1 !== undefined && m.score2 !== undefined;
      const aWon = (m.score1 ?? 0) > (m.score2 ?? 0);

      for (const id of [...sideA, ...sideB]) {
        const st = stats[id];
        if (!st) continue;
        st.currentCourt = court;
        if (court < st.highestCourt) st.highestCourt = court;
        if (court === 0 && round.completed) st.kingAppearances++;
        // movement vs previous round
        const previous = previousCourt[id];
        if (previous === undefined) st.lastMovement = "none";
        else if (court < previous) st.lastMovement = "up";
        else if (court > previous) st.lastMovement = "down";
        else st.lastMovement = court === 0 ? "stay-top" : "stay-bottom";
      }

      if (scored && round.completed) {
        for (const id of sideA) {
          stats[id].pointsFor += m.score1 ?? 0;
          stats[id].pointsAgainst += m.score2 ?? 0;
        }
        for (const id of sideB) {
          stats[id].pointsFor += m.score2 ?? 0;
          stats[id].pointsAgainst += m.score1 ?? 0;
        }
        const winSide = aWon ? sideA : sideB;
        const loseSide = aWon ? sideB : sideA;
        for (const id of winSide) {
          stats[id].wins++;
          if (court === 0) stats[id].kingWins++;
        }
        for (const id of loseSide) stats[id].losses++;
      }

      for (const id of [...sideA, ...sideB]) previousCourt[id] = court;
    }
  }

  // Normalise "never reached" highestCourt.
  Object.values(stats).forEach((s) => {
    if (s.highestCourt === Number.MAX_SAFE_INTEGER) s.highestCourt = -1;
  });
  return stats;
}

// ── Scoring ──────────────────────────────────────────────────────────────────

export interface ScoreValidation {
  valid: boolean;
  /** i18n key describing why the score is invalid. */
  reason?: string;
  /** Interpolation params for the reason key. */
  reasonParams?: Record<string, string | number>;
}

/** Winner of a match: 'a' | 'b' | 'tie' based on primary scores. */
export function matchWinner(m: TournamentMatch): "a" | "b" | "tie" {
  const s1 = m.score1 ?? 0;
  const s2 = m.score2 ?? 0;
  if (s1 === s2) return "tie";
  return s1 > s2 ? "a" : "b";
}

/** Validate a completed score against the scoring config and format. */
export function validateScore(
  score1: number,
  score2: number,
  scoring: ScoringConfig,
  format: TournamentFormat,
): ScoreValidation {
  if (score1 < 0 || score2 < 0) {
    return { valid: false, reason: "err.negative" };
  }
  if (format === "king-of-the-hill" && score1 === score2) {
    return {
      valid: false,
      reason: "err.kothTie",
    };
  }

  switch (scoring.method) {
    case "fixed-points": {
      const total = score1 + score2;
      if (total !== scoring.pointTarget) {
        return {
          valid: false,
          reason: "err.sumTo",
          reasonParams: { target: scoring.pointTarget },
        };
      }
      return { valid: true };
    }
    case "first-to": {
      const hi = Math.max(score1, score2);
      const lo = Math.min(score1, score2);
      if (hi < scoring.pointTarget) {
        return {
          valid: false,
          reason: "err.winnerReach",
          reasonParams: { target: scoring.pointTarget },
        };
      }
      if (scoring.goldenPoint) return { valid: true };
      if (scoring.winByTwo && hi - lo < 2) {
        return { valid: false, reason: "err.diff2" };
      }
      return { valid: true };
    }
    case "games-sets":
    case "timed":
    default:
      // Free-form: only the tie rule (for KotH) applies.
      return { valid: true };
  }
}

// ── Standings ────────────────────────────────────────────────────────────────

function sortedRounds(t: Tournament): Array<TournamentRound> {
  return Object.values(t.rounds ?? {}).sort((a, b) => a.index - b.index);
}

/** Court bonus for a participant on a court, per the config and round. */
function courtBonus(
  bonus: CourtBonusConfig | undefined,
  courtIndex: number,
  roundIndex: number,
  isWinner: boolean,
  roundsWithoutBonus: number,
): number {
  if (!bonus?.enabled) return 0;
  // Skip early rounds while the field is still settling onto courts.
  if (roundIndex < roundsWithoutBonus) return 0;
  if (roundIndex + 1 < bonus.startRound) return 0;
  if (bonus.winnersOnly && !isWinner) return 0;
  return bonus.points[String(courtIndex)] ?? 0;
}

/**
 * Compute full standings for a tournament, recomputed from all completed
 * rounds. Works for both individual and team formats.
 */
export function computeStandings(
  tournament: Tournament,
  nameOf: (participantId: string) => string,
): Array<StandingRow> {
  const team = isTeamFormat(tournament.format);
  const participantIds = team
    ? Object.values(tournament.teams ?? {}).map((x) => x.id)
    : Object.values(tournament.playerIds ?? {});

  // First nCourts-1 rounds award no bonus (field still settling onto courts).
  const nCourts = Math.max(
    1,
    ...Object.values(tournament.rounds ?? {}).map(
      (r) => Object.keys(r.matches ?? {}).length,
    ),
  );
  const roundsWithoutBonus = nCourts - 1;

  const rows = new Map<string, StandingRow>();
  const ensure = (id: string): StandingRow => {
    let row = rows.get(id);
    if (!row) {
      row = {
        participantId: id,
        name: nameOf(id),
        played: 0,
        wins: 0,
        losses: 0,
        draws: 0,
        pointsFor: 0,
        pointsAgainst: 0,
        diff: 0,
        bonus: 0,
        matchPoints: 0,
        total: 0,
        sitOuts: 0,
      };
      rows.set(id, row);
    }
    return row;
  };
  participantIds.forEach(ensure);

  // Head-to-head accumulator for tie-breaks.
  const h2h: Record<string, number> = {};
  const addH2h = (winner: string, loser: string) => {
    h2h[`${winner}>${loser}`] = (h2h[`${winner}>${loser}`] ?? 0) + 1;
  };

  for (const round of sortedRounds(tournament)) {
    if (!round.completed) continue;
    for (const id of Object.values(round.sitOutIds ?? {})) ensure(id).sitOuts++;

    for (const m of Object.values(round.matches ?? {})) {
      const s1 = m.score1;
      const s2 = m.score2;
      if (s1 === undefined || s2 === undefined) continue;

      const idA = team ? (m.teamAId ?? null) : null;
      const idB = team ? (m.teamBId ?? null) : null;
      const sideA = team ? (idA ? [idA] : []) : [m.a1, m.a2];
      const sideB = team ? (idB ? [idB] : []) : [m.b1, m.b2];
      const winner = matchWinner(m);

      for (const id of sideA) {
        const r = ensure(id);
        r.played++;
        r.pointsFor += s1;
        r.pointsAgainst += s2;
        r.matchPoints += s1;
        r.bonus += courtBonus(
          tournament.bonus,
          m.courtIndex,
          round.index,
          winner === "a",
          roundsWithoutBonus,
        );
        if (winner === "a") r.wins++;
        else if (winner === "b") r.losses++;
        else r.draws++;
      }
      for (const id of sideB) {
        const r = ensure(id);
        r.played++;
        r.pointsFor += s2;
        r.pointsAgainst += s1;
        r.matchPoints += s2;
        r.bonus += courtBonus(
          tournament.bonus,
          m.courtIndex,
          round.index,
          winner === "b",
          roundsWithoutBonus,
        );
        if (winner === "b") r.wins++;
        else if (winner === "a") r.losses++;
        else r.draws++;
      }

      if (team) {
        if (idA && idB) {
          if (winner === "a") addH2h(idA, idB);
          else if (winner === "b") addH2h(idB, idA);
        }
      }
    }
  }

  const list = [...rows.values()];
  list.forEach((r) => {
    r.diff = r.pointsFor - r.pointsAgainst;
    r.total = r.matchPoints + r.bonus;
    r.name = nameOf(r.participantId);
  });

  list.sort((a, b) => {
    if (b.total !== a.total) return b.total - a.total;
    if (b.diff !== a.diff) return b.diff - a.diff;
    if (b.wins !== a.wins) return b.wins - a.wins;
    const ab = h2h[`${a.participantId}>${b.participantId}`] ?? 0;
    const ba = h2h[`${b.participantId}>${a.participantId}`] ?? 0;
    if (ab !== ba) return ba - ab;
    return a.name.localeCompare(b.name);
  });
  return list;
}

/** Standings order (participant ids, best first) for round generation. */
export function standingsOrder(
  tournament: Tournament,
  nameOf: (id: string) => string,
): Array<string> {
  return computeStandings(tournament, nameOf).map((r) => r.participantId);
}

// ── Final-placement Elo ─────────────────────────────────────────────────────────────

/** Rating per standings row; a team rates as the average of its two players. */
export function standingRatings(
  tournament: Tournament,
  standings: ReadonlyArray<StandingRow>,
  ratingOf: (playerId: string) => number,
): Array<number> {
  const teams = isTeamFormat(tournament.format) ? teamMapOf(tournament) : null;
  return standings.map(({ participantId }) => {
    const team = teams?.[participantId];
    return team
      ? (ratingOf(team.p1) + ratingOf(team.p2)) / 2
      : ratingOf(participantId);
  });
}

/** Elo win probability of a rating `ri` against `rj`. */
function eloExpected(ri: number, rj: number): number {
  return 1 / (1 + 10 ** ((rj - ri) / 400));
}

/**
 * Pairwise Elo on final standings: every participant counts as having beaten
 * everyone placed below them. `ratings` must be in final-place order (best
 * first). The K/(n−1) scaling caps one tournament at roughly ±K.
 */
export function placementEloDeltas(
  ratings: ReadonlyArray<number>,
  k: number,
): Array<number> {
  const n = ratings.length;
  if (n < 2) return ratings.map(() => 0);
  return ratings.map((ri, i) => {
    let surplus = 0;
    ratings.forEach((rj, j) => {
      if (i === j) return;
      surplus += (i < j ? 1 : 0) - eloExpected(ri, rj);
    });
    return Math.round((k / (n - 1)) * surplus);
  });
}

/** Expected place range by rating rank (1 = highest); tied ratings share one range. */
export function expectedPlacements(
  ratings: ReadonlyArray<number>,
): Array<{ from: number; to: number }> {
  return ratings.map((ri) => {
    const above = ratings.filter((rj) => rj > ri).length;
    const tied = ratings.filter((rj) => rj === ri).length;
    return { from: above + 1, to: above + tied };
  });
}

/** Worst final place (1 = best) that still avoids losing Elo under {@link placementEloDeltas}. */
export function breakEvenPlacements(ratings: ReadonlyArray<number>): Array<number> {
  const n = ratings.length;
  return ratings.map((ri, i) => {
    const expectedWins = ratings.reduce(
      (sum, rj, j) => (i === j ? sum : sum + eloExpected(ri, rj)),
      0,
    );
    // Epsilon guards float error when the break-even lands exactly on a place.
    return Math.max(1, Math.floor(n - expectedWins + 1e-9));
  });
}

// ── Pure state transitions (shared by service persistence + sandbox play) ─────

function teamMapOf(t: Tournament): Record<string, TournamentTeam> {
  const map: Record<string, TournamentTeam> = {};
  Object.values(t.teams ?? {}).forEach((team) => (map[team.id] = team));
  return map;
}

/** Team name for team participants, otherwise the raw participant id. */
export function participantNameOf(t: Tournament, id: string): string {
  const team = Object.values(t.teams ?? {}).find((x) => x.id === id);
  return team?.name ?? id;
}

function sortedRoundsOf(t: Tournament): Array<TournamentRound> {
  return Object.values(t.rounds ?? {}).sort((a, b) => a.index - b.index);
}

/**
 * Options for a Mexericano round in a tournament. The first round of a
 * Mexericano final phase is seated strictly by points from the seating phase,
 * ignoring partner/opponent/foursome history.
 */
export function mexericanoOptionsFor(
  t: Tournament,
  roundIndex: number,
): MexericanoOptions {
  const finalPhaseStart =
    isTwoPhase(t) && roundIndex > 0 && phaseStartIndex(t, roundIndex) === roundIndex;
  if (!finalPhaseStart) return {};
  return {
    rankingWindow: 0,
    weights: {
      samePartnerLastRound: 0,
      samePartnerRecent: 0,
      sameOpponentLastRound: 0,
      repeatedFoursome: 0,
    },
  };
}

/** Build one standings-based round (mexicano / super / team / mexericano). */
export function buildDynamicRound(
  t: Tournament,
  roundIndex: number,
  priorRounds: Array<TournamentRound>,
): TournamentRound {
  const order = standingsOrder(t, (id) => participantNameOf(t, id));
  const fmt = phaseFormatFor(t, roundIndex);
  if (fmt === "beat-the-box") {
    const playerIds = Object.values(t.playerIds ?? {});
    const phaseStart = phaseStartIndex(t, roundIndex);
    const localIndex = roundIndex - phaseStart;
    if (localIndex === 0) {
      return {
        ...generateBeatTheBoxInitialRound(playerIds, t.courtCount, t.seeded),
        index: roundIndex,
      };
    }
    const priorInPhase = priorRounds.filter((r) => r.index >= phaseStart);
    const previousRound = priorInPhase[priorInPhase.length - 1];
    if (!previousRound) throw new Error("err.roundNotFound");
    return {
      ...generateBeatTheBoxNextRound(
        previousRound,
        priorInPhase,
        localIndex,
        playerIds,
        t.courtCount,
      ),
      index: roundIndex,
    };
  }
  if (fmt === "team-mexicano") {
    const teamIds = Object.values(t.teams ?? {}).map((x) => x.id);
    return generateTeamMexicanoRound(
      teamIds,
      teamMapOf(t),
      t.courtCount,
      roundIndex,
      priorRounds,
      order,
    );
  }
  const playerIds = Object.values(t.playerIds ?? {});
  if (fmt === "mexericano") {
    return generateMexericanoRound(
      playerIds,
      t.courtCount,
      roundIndex,
      priorRounds,
      order,
      mexericanoOptionsFor(t, roundIndex),
    );
  }
  return generateMexicanoRound(
    playerIds,
    t.courtCount,
    roundIndex,
    priorRounds,
    order,
  );
}

/**
 * Build the dynamic round at `roundIndex`. At the start of a beat-the-box
 * seating block the rest of the block is built too, since its boxes are fixed.
 */
export function buildDynamicRounds(
  t: Tournament,
  roundIndex: number,
  priorRounds: Array<TournamentRound>,
): Record<string, TournamentRound> {
  const block = beatTheBoxSeatingBlock(t, roundIndex);
  const indices = block[0] === roundIndex ? block : [roundIndex];
  const prior = [...priorRounds];
  const rounds: Record<string, TournamentRound> = {};
  for (const index of indices) {
    const round = buildDynamicRound(t, index, prior);
    rounds[String(index)] = round;
    prior.push(round);
  }
  return rounds;
}

export interface InitialRoundsResult {
  rounds: Record<string, TournamentRound>;
  /** May differ from the input for round-robin team-americano schedules. */
  totalRounds: number;
}

/**
 * Generate the opening rounds for a single phase (starting at `startIndex`).
 * Static formats (americano/team-americano) emit their full — optionally capped
 * — schedule; dynamic formats emit only the first round (the rest are built on
 * completion). Returns the rounds (keyed by global index) and the phase length.
 */
function phaseOpeningRounds(
  t: Tournament,
  fmt: TournamentFormat,
  startIndex: number,
  phaseRounds: number,
): { rounds: Record<string, TournamentRound>; count: number } {
  const rounds: Record<string, TournamentRound> = {};
  const courtCount = t.courtCount;
  if (fmt === "americano") {
    const playerIds = Object.values(t.playerIds ?? {});
    const gen = generateAmericanoRounds(playerIds, courtCount, phaseRounds);
    gen.forEach((r, i) => {
      const idx = startIndex + i;
      rounds[String(idx)] = { ...r, index: idx };
    });
    return { rounds, count: gen.length };
  }
  if (fmt === "team-americano") {
    const teamIds = Object.values(t.teams ?? {}).map((x) => x.id);
    const gen = generateTeamAmericanoRounds(
      teamIds,
      teamMapOf(t),
      courtCount,
    ).slice(0, phaseRounds);
    gen.forEach((r, i) => {
      const idx = startIndex + i;
      rounds[String(idx)] = { ...r, index: idx };
    });
    return { rounds, count: gen.length };
  }
  if (fmt === "king-of-the-hill") {
    rounds[String(startIndex)] = {
      ...generateKothInitialRound(
        Object.values(t.playerIds ?? {}),
        courtCount,
        t.seeded,
      ),
      index: startIndex,
    };
    return { rounds, count: phaseRounds };
  }
  // beat-the-box + mexicano-family: only the first round (or box block) up front.
  Object.assign(rounds, buildDynamicRounds(t, startIndex, []));
  return { rounds, count: phaseRounds };
}

/** Opening rounds for a two-phase tournament (seating phase then final phase). */
function generateTwoPhaseInitialRounds(t: Tournament): InitialRoundsResult {
  const seatFmt = t.seatingFormat ?? t.format;
  const seatRounds = t.seatingRounds ?? 0;
  const finalFmt = t.format;
  const rounds: Record<string, TournamentRound> = {};

  const seat = phaseOpeningRounds(t, seatFmt, 0, seatRounds);
  Object.assign(rounds, seat.rounds);
  const actualSeat =
    seatFmt === "americano" || seatFmt === "team-americano"
      ? seat.count
      : seatRounds;

  const finalRounds = Math.max(1, t.totalRounds - seatRounds);
  const finalStatic =
    finalFmt === "americano" || finalFmt === "team-americano";
  let totalRounds: number;
  if (finalStatic) {
    const fin = phaseOpeningRounds(t, finalFmt, actualSeat, finalRounds);
    Object.assign(rounds, fin.rounds);
    totalRounds = actualSeat + fin.count;
  } else {
    totalRounds = actualSeat + finalRounds;
  }
  return { rounds, totalRounds };
}

/** Compute the opening round(s) for a tournament as if it were just started. */
export function generateInitialRounds(t: Tournament): InitialRoundsResult {
  if (isTwoPhase(t)) return generateTwoPhaseInitialRounds(t);
  const { format, courtCount } = t;
  const rounds: Record<string, TournamentRound> = {};
  let totalRounds = t.totalRounds;

  if (format === "americano") {
    const playerIds = Object.values(t.playerIds ?? {});
    generateAmericanoRounds(playerIds, courtCount, t.totalRounds).forEach(
      (r) => (rounds[String(r.index)] = r),
    );
  } else if (format === "team-americano") {
    const teamIds = Object.values(t.teams ?? {}).map((x) => x.id);
    const generated = generateTeamAmericanoRounds(
      teamIds,
      teamMapOf(t),
      courtCount,
    );
    generated.forEach((r) => (rounds[String(r.index)] = r));
    totalRounds = generated.length;
  } else if (format === "king-of-the-hill") {
    const playerIds = Object.values(t.playerIds ?? {});
    rounds["0"] = generateKothInitialRound(playerIds, courtCount, t.seeded);
  } else if (format === "beat-the-box") {
    rounds["0"] = generateBeatTheBoxInitialRound(
      Object.values(t.playerIds ?? {}),
      courtCount,
      t.seeded,
    );
  } else {
    rounds["0"] = buildDynamicRound(t, 0, []);
  }

  return { rounds, totalRounds };
}

/** Replace the current (unscored) round with a freshly generated one. */
export function regenerateCurrentRound(t: Tournament): Tournament {
  const roundIndex = t.currentRound;
  const fmt = phaseFormatFor(t, roundIndex);
  if (!isDynamicFormat(fmt)) throw new Error("err.dynamicOnly");
  const round = t.rounds?.[roundIndex];
  if (round?.completed) throw new Error("err.roundDone");
  const block = beatTheBoxSeatingBlock(t, roundIndex);
  const isBlockStart = block[0] === roundIndex;
  const anyScore = (isBlockStart ? block : [roundIndex]).some((index) =>
    Object.values(t.rounds?.[index]?.matches ?? {}).some(
      (m) => m.score1 !== undefined || m.score2 !== undefined,
    ),
  );
  if (anyScore) throw new Error("err.regenScores");

  const prior = sortedRoundsOf(t).filter((r) => r.index < roundIndex);
  if (isBlockStart) {
    return {
      ...t,
      rounds: {
        ...(t.rounds ?? {}),
        ...buildDynamicRounds(t, roundIndex, prior),
      },
    };
  }
  let newRound: TournamentRound;
  if (fmt === "king-of-the-hill") {
    const phaseStart = phaseStartIndex(t, roundIndex);
    if (roundIndex === phaseStart) {
      newRound = generateKothInitialRound(
        Object.values(t.playerIds ?? {}),
        t.courtCount,
        t.seeded,
      );
    } else {
      const priorInPhase = prior.filter((r) => r.index >= phaseStart);
      const prev = priorInPhase[priorInPhase.length - 1];
      newRound = generateKothNextRound(
        prev,
        priorInPhase.slice(0, -1),
        roundIndex,
        Object.values(t.playerIds ?? {}),
      );
    }
  } else if (fmt === "mexericano" && round?.isFinal) {
    const order = standingsOrder(t, (id) => participantNameOf(t, id));
    newRound = generateMexericanoFinalRound(
      Object.values(t.playerIds ?? {}),
      t.courtCount,
      roundIndex,
      prior,
      order,
    );
  } else {
    newRound = buildDynamicRound(t, roundIndex, prior);
  }
  return { ...t, rounds: { ...(t.rounds ?? {}), [roundIndex]: newRound } };
}

/** Replace the current (unscored) round with the decisive Mexericano final. */
export function runFinalRound(t: Tournament): Tournament {
  if (t.format !== "mexericano") throw new Error("err.mexericanoOnly");
  if (t.status !== "active") throw new Error("err.notActive");
  const rounds = sortedRoundsOf(t);
  if (rounds.filter((r) => r.completed).length < 1) {
    throw new Error("err.finalNeedsRound");
  }
  if (rounds.some((r) => r.isFinal)) throw new Error("err.finalExists");
  const roundIndex = t.currentRound;
  if (t.rounds?.[roundIndex]?.completed) throw new Error("err.roundDone");

  const prior = rounds.filter((r) => r.index < roundIndex);
  const order = standingsOrder(t, (id) => participantNameOf(t, id));
  const finalRound = generateMexericanoFinalRound(
    Object.values(t.playerIds ?? {}),
    t.courtCount,
    roundIndex,
    prior,
    order,
  );
  return { ...t, rounds: { ...(t.rounds ?? {}), [roundIndex]: finalRound } };
}

/**
 * Complete the current round and advance the tournament: validates scores,
 * marks the round done, finishes or moves to the next round, and generates the
 * next dynamic round when required. Pure — no persistence, no rating updates.
 */
export function completeCurrentRound(t: Tournament): Tournament {
  const roundIndex = t.currentRound;
  const round = t.rounds?.[roundIndex];
  if (!round) throw new Error("err.roundNotFound");

  const matches = round.matches ? Object.values(round.matches) : [];
  for (const m of matches) {
    if (
      m.score1 === undefined ||
      m.score2 === undefined ||
      m.score1 === null ||
      m.score2 === null
    ) {
      throw new Error("err.enterBeforeComplete");
    }
    const v = validateScore(
      m.score1,
      m.score2,
      t.scoring,
      phaseFormatFor(t, roundIndex),
    );
    if (!v.valid) throw new Error(v.reason ?? "err.invalidScore");
  }

  const completedRound: TournamentRound = { ...round, completed: true };
  let result: Tournament = {
    ...t,
    rounds: { ...(t.rounds ?? {}), [roundIndex]: completedRound },
    updatedAt: Date.now(),
  };

  const isFinalRound = !!round.isFinal;
  const nextRound = roundIndex + 1;
  const nextFmt = phaseFormatFor(t, nextRound);
  const nextIsStatic =
    nextFmt === "americano" || nextFmt === "team-americano";
  const precomputedNext = t.rounds?.[nextRound];
  const isLast =
    isFinalRound ||
    (nextIsStatic ? !precomputedNext : nextRound >= t.totalRounds);

  if (isLast) {
    result = { ...result, status: "finished", currentRound: roundIndex };
  } else {
    result = { ...result, currentRound: nextRound };
  }

  const nextPrebuilt =
    !!precomputedNext &&
    beatTheBoxSeatingBlock(t, roundIndex).includes(nextRound);
  if (!isLast && !nextIsStatic && !nextPrebuilt) {
    let newRounds: Record<string, TournamentRound>;
    if (nextFmt === "king-of-the-hill") {
      const phaseStart = phaseStartIndex(result, nextRound);
      let newRound: TournamentRound;
      if (nextRound === phaseStart) {
        newRound = generateKothInitialRound(
          Object.values(t.playerIds ?? {}),
          t.courtCount,
          t.seeded,
        );
      } else {
        const priorInPhase = sortedRoundsOf(result).filter(
          (r) => r.index >= phaseStart && r.index < nextRound,
        );
        const prev = priorInPhase[priorInPhase.length - 1];
        newRound = generateKothNextRound(
          prev,
          priorInPhase.slice(0, -1),
          nextRound,
          Object.values(t.playerIds ?? {}),
        );
      }
      newRounds = { [nextRound]: newRound };
    } else {
      const prior = sortedRoundsOf(result);
      newRounds = buildDynamicRounds(result, nextRound, prior);
    }
    result = {
      ...result,
      rounds: { ...result.rounds, ...newRounds },
    };
  }

  return result;
}

// ── Record helpers (RTDB-safe) ───────────────────────────────────────────────

export function toMatchRecord(
  matches: Array<TournamentMatch>,
): Record<string, TournamentMatch> {
  const rec: Record<string, TournamentMatch> = {};
  matches.forEach((m) => (rec[m.id] = stripUndefined(m)));
  return rec;
}

export function toIdRecord(ids: Array<string>): Record<string, string> {
  const rec: Record<string, string> = {};
  ids.forEach((id, i) => (rec[String(i)] = id));
  return rec;
}

/** Firebase rejects `undefined`; drop those keys before writing. */
function stripUndefined(match: TournamentMatch): TournamentMatch {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(match)) {
    if (v !== undefined) out[k] = v;
  }
  return out as unknown as TournamentMatch;
}
