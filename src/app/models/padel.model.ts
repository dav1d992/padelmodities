/** A registered padel player. */
export type SkillName =
  | "power"
  | "agility"
  | "stamina"
  | "control"
  | "strategy";

export interface Skillset {
  power: number;
  agility: number;
  stamina: number;
  control: number;
  strategy: number;
}

export const SKILL_LABELS: Record<SkillName, string> = {
  power: "Power",
  agility: "Agility",
  stamina: "Stamina",
  control: "Control",
  strategy: "Strategy",
};

export const SKILL_NAMES: ReadonlyArray<SkillName> = [
  "power",
  "agility",
  "stamina",
  "control",
  "strategy",
];

export const DEFAULT_SKILLSET: Skillset = {
  power: 5,
  agility: 5,
  stamina: 5,
  control: 5,
  strategy: 5,
};

export interface Player {
  id: string;
  name: string;
  /**
   * Short identifier used to locate the player's portrait asset.
   * Image must live at src/app/assets/{shortname}-padel.png and is served
   * at runtime as assets/{shortname}-padel.png.
   */
  shortname?: string;
  /** ELO-style rating, default 1000. */
  rating: number;
  skillset: Skillset;
  matchesPlayed: number;
  wins: number;
  losses: number;
  pointsFor: number;
  pointsAgainst: number;
  /** Per-entry record of rating values, keyed by timestamp (ms). */
  ratingHistory?: Record<string, number>;
  createdAt: number;
}

export type TournamentFormat =
  | "americano"
  | "team-americano"
  | "mexicano"
  | "team-mexicano"
  | "super-mexicano"
  | "mexericano"
  | "king-of-the-hill"
  | "beat-the-box";

export function tournamentPlayerName(player: Pick<Player, "name" | "shortname">): string {
  const first = player.name.trim().split(/\s+/)[0];
  return player.shortname ? `${first} (${player.shortname})` : player.name;
}

export type TournamentStatus = "draft" | "active" | "finished";

/** Formats where participants are fixed teams of two rather than individuals. */
export const TEAM_FORMATS: ReadonlyArray<TournamentFormat> = [
  "team-americano",
  "team-mexicano",
];

/** Formats whose rounds are generated from live standings (regeneration allowed). */
export const DYNAMIC_FORMATS: ReadonlyArray<TournamentFormat> = [
  "mexicano",
  "team-mexicano",
  "super-mexicano",
  "mexericano",
  "king-of-the-hill",
  "beat-the-box",
];

/** Human-readable labels for each format. */
export const FORMAT_LABELS: Record<TournamentFormat, string> = {
  americano: "Americano",
  "team-americano": "Team Americano",
  mexicano: "Mexicano",
  "team-mexicano": "Team Mexicano",
  "super-mexicano": "Super Mexicano",
  mexericano: "Mexericano",
  "king-of-the-hill": "King of the Hill",
  "beat-the-box": "Beat the Box",
};

export function isTeamFormat(format: TournamentFormat): boolean {
  return TEAM_FORMATS.includes(format);
}

export function isDynamicFormat(format: TournamentFormat): boolean {
  return DYNAMIC_FORMATS.includes(format);
}

/** True when the tournament has a distinct seating phase before the final phase. */
export function isTwoPhase(t: {
  seatingFormat?: TournamentFormat;
  seatingRounds?: number;
}): boolean {
  return t.seatingFormat != null && (t.seatingRounds ?? 0) >= 1;
}

/** True when the given round index falls inside the seating phase. */
export function isSeatingRound(
  t: { seatingFormat?: TournamentFormat; seatingRounds?: number },
  roundIndex: number,
): boolean {
  return isTwoPhase(t) && roundIndex < (t.seatingRounds ?? 0);
}

/** The effective format for a given round index (seating vs final phase). */
export function phaseFormatFor(
  t: {
    format: TournamentFormat;
    seatingFormat?: TournamentFormat;
    seatingRounds?: number;
  },
  roundIndex: number,
): TournamentFormat {
  return isSeatingRound(t, roundIndex) ? (t.seatingFormat ?? t.format) : t.format;
}

/** The first round index of the phase that `roundIndex` belongs to. */
export function phaseStartIndex(
  t: { seatingFormat?: TournamentFormat; seatingRounds?: number },
  roundIndex: number,
): number {
  if (!isTwoPhase(t)) return 0;
  return roundIndex < (t.seatingRounds ?? 0) ? 0 : (t.seatingRounds ?? 0);
}

// ── Scoring ────────────────────────────────────────────────────────────────

export type ScoringMethod =
  | "fixed-points" // race to a fixed total (e.g. 16/24/32); sides split the total
  | "first-to" // first side to reach the target wins
  | "games-sets" // games and sets
  | "timed"; // timed round, leader wins

export const SCORING_LABELS: Record<ScoringMethod, string> = {
  "fixed-points": "Faste point",
  "first-to": "Først til",
  "games-sets": "Games & sæt",
  timed: "Tid",
};

export interface ScoringConfig {
  method: ScoringMethod;
  /** Point target for fixed-points / first-to. */
  pointTarget: number;
  /** Require a two-point margin to win. */
  winByTwo: boolean;
  /** Sudden-death golden point (overrides win-by-two once reached). */
  goldenPoint: boolean;
  /** Games required to win a set (games-sets). */
  gamesPerSet: number;
  /** Sets required to win a match (games-sets). */
  setsToWin: number;
  /** Minutes per round (timed). */
  minutesPerRound: number;
}

export const DEFAULT_SCORING: ScoringConfig = {
  method: "fixed-points",
  pointTarget: 24,
  winByTwo: false,
  goldenPoint: false,
  gamesPerSet: 6,
  setsToWin: 1,
  minutesPerRound: 15,
};

/** Court-bonus configuration used by the Super Mexicano format. */
export interface CourtBonusConfig {
  enabled: boolean;
  /** 1-based round from which bonuses start applying. */
  startRound: number;
  /** Award bonus only to the winning side (else everyone on the court). */
  winnersOnly: boolean;
  /** Bonus points keyed by 0-based court index (as string, RTDB-safe). */
  points: Record<string, number>;
}

export const DEFAULT_BONUS: CourtBonusConfig = {
  enabled: true,
  startRound: 1,
  winnersOnly: true,
  points: { "0": 5, "1": 4, "2": 3, "3": 2 },
};

/** A fixed team of two players (team formats). */
export interface TournamentTeam {
  id: string;
  name: string;
  p1: string;
  p2: string;
}

/** A single set result within a games-sets match. */
export interface SetScore {
  a: number;
  b: number;
}

/**
 * A single padel doubles match within a tournament round.
 * Player/team members are stored as flat fields because Firebase RTDB
 * serialises JS arrays as objects with numeric keys.
 */
export interface TournamentMatch {
  id: string;
  /** 0-based court index within the round. */
  courtIndex: number;
  a1: string;
  a2: string;
  b1: string;
  b2: string;
  /** Team ids for team formats (side A / side B). */
  teamAId?: string;
  teamBId?: string;
  /** Primary points for side A / side B. */
  score1?: number;
  score2?: number;
  /** Per-set detail for the games-sets method, keyed by set index. */
  setScores?: Record<string, SetScore>;
}

export interface TournamentRound {
  index: number;
  completed: boolean;
  matches?: Record<string, TournamentMatch>;
  /** Participant ids (players or teams) sitting out this round. */
  sitOutIds?: Record<string, string>;
  /** Mexericano: marks the decisive final round (generated on demand). */
  isFinal?: boolean;
}

/** Per-player King of the Hill statistics (recomputed from rounds). */
export interface KothStats {
  currentCourt: number;
  lastMovement: "up" | "down" | "stay-top" | "stay-bottom" | "none";
  /** Best (lowest) court index reached. 0 = King Court. */
  highestCourt: number;
  wins: number;
  losses: number;
  kingAppearances: number;
  kingWins: number;
  pointsFor: number;
  pointsAgainst: number;
}

export interface Tournament {
  id: string;
  name: string;
  /** Free-text notes shown read-only to everyone; admin-editable while drafting. */
  description?: string;
  format: TournamentFormat;
  /**
   * Optional seating-phase format. When set (together with {@link seatingRounds}),
   * the first `seatingRounds` rounds use this format and the remaining rounds use
   * {@link format} (the final phase). Points from both phases accumulate together.
   */
  seatingFormat?: TournamentFormat;
  /** Number of rounds played in the seating phase (>=1 when {@link seatingFormat} is set). */
  seatingRounds?: number;
  status: TournamentStatus;
  /** Player IDs keyed by insertion index (RTDB-safe) — individual formats. */
  playerIds?: Record<string, string>;
  /** Display names retained for tournament history after profile deletion. */
  archivedPlayerNames?: Record<string, string>;
  /** Fixed teams keyed by insertion index — team formats. */
  teams?: Record<string, TournamentTeam>;
  /** Court display names keyed by 0-based index. */
  courtNames?: Record<string, string>;
  courtCount: number;
  /** Planned number of rounds (advisory for round-robin formats). */
  totalRounds: number;
  currentRound: number;
  scoring: ScoringConfig;
  /** Court-bonus config (Super Mexicano only). */
  bonus?: CourtBonusConfig;
  /** Seeded starting order instead of random. */
  seeded: boolean;
  /** Convenience cache of participant → match points (recomputed on write). */
  pointsTable?: Record<string, number>;
  /** True once final-placement rating changes have been applied (prevents double-award). */
  ratingsAwarded?: boolean;
  /** Participant → Elo change applied at finish (teams map to each player's delta). */
  ratingDeltas?: Record<string, number>;
  /** Participant → rating going into the award (team = players' average). */
  ratingsBefore?: Record<string, number>;
  rounds?: Record<string, TournamentRound>;
  createdAt: number;
  updatedAt?: number;
}

/**
 * A lightweight participant inside a "free mode" tournament. Not a global
 * {@link Player}: it is just a name that lives inside a single free tournament
 * and never affects ratings, stats or the leaderboard.
 */
export interface FreeParticipant {
  id: string;
  name: string;
}

/**
 * A standalone tournament hosted via /free. Structurally a {@link Tournament}
 * (so the whole tournament engine works unchanged) plus a 4-digit unlock
 * `code` and an embedded `participants` map. Free tournaments live under the
 * separate `freeTournaments` path and never touch players/ratings/stats.
 */
export interface FreeTournament extends Tournament {
  /** 4-digit code required to unlock editing of this tournament. */
  code: string;
  /** Embedded participants (id → {id,name}), keyed by insertion index. */
  participants?: Record<string, FreeParticipant>;
}

/** A computed standings row (players or teams). */
export interface StandingRow {
  participantId: string;
  name: string;
  played: number;
  wins: number;
  losses: number;
  draws: number;
  pointsFor: number;
  pointsAgainst: number;
  diff: number;
  bonus: number;
  matchPoints: number;
  total: number;
  sitOuts: number;
}

/** Elo K-factor for the pairwise final-placement rating update. */
export const ELO_K = 64;

/**
 * Legacy linear placement step, only used to display the deltas of tournaments
 * awarded before pairwise Elo (those have no stored `ratingDeltas`).
 */
export const PLACEMENT_RATING_PER_PLAYER = 3;
