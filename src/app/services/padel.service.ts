import { inject, Injectable } from "@angular/core";
import {
  ref,
  set,
  update,
  push,
  get,
  remove,
  onValue,
} from "firebase/database";
import { Observable, shareReplay } from "rxjs";
import { FIREBASE_DB } from "../core/firebase";
import {
  DEFAULT_SKILLSET,
  ELO_K,
  isDynamicFormat,
  isTeamFormat,
  phaseFormatFor,
  phaseStartIndex,
  tournamentPlayerName,
  type CourtBonusConfig,
  type Player,
  type ScoringConfig,
  type Skillset,
  type Tournament,
  type TournamentFormat,
  type TournamentMatch,
  type TournamentRound,
  type TournamentStatus,
  type TournamentTeam,
} from "../models/padel.model";
import {
  beatTheBoxSeatingBlock,
  buildDynamicRounds,
  computeStandings,
  generateBeatTheBoxInitialRound,
  generateBeatTheBoxNextRound,
  generateInitialRounds as engineGenerateInitialRounds,
  generateKothInitialRound,
  generateKothNextRound,
  generateMexericanoFinalRound,
  generateMexericanoRound,
  generateMexicanoRound,
  generateTeamMexicanoRound,
  mexericanoOptionsFor,
  placementEloDeltas,
  standingRatings,
  standingsOrder,
  validateScore,
} from "./tournament-engine";
import {
  computeAllBadges,
  type BadgeId,
  type StoredBadges,
} from "./badges";

/** One match result within a court save. */
export interface CourtScore {
  roundIndex: number;
  matchId: string;
  score1: number;
  score2: number;
}

/** Everything needed to create or update a tournament (draft or active). */
export interface CreateTournamentInput {
  name: string;
  description?: string;
  format: TournamentFormat;
  /** Optional seating-phase format (two-phase tournaments). */
  seatingFormat?: TournamentFormat;
  /** Number of rounds in the seating phase (when seatingFormat is set). */
  seatingRounds?: number;
  /** Individual formats. */
  playerIds: Array<string>;
  /** Team formats. */
  teams?: TournamentTeam[];
  courtNames: Array<string>;
  totalRounds: number;
  scoring: ScoringConfig;
  bonus?: CourtBonusConfig;
  seeded: boolean;
  status: "draft" | "active";
}

/** Reject if a Firebase call doesn't settle within the timeout. */
function withTimeout<T>(promise: Promise<T>, ms = 10_000): Promise<T> {
  const timeout = new Promise<T>((_, reject) => {
    setTimeout(
      () =>
        reject(
          new Error(
            "Couldn't reach the database. Check your connection or that the Realtime Database is active.",
          ),
        ),
      ms,
    );
  });
  return Promise.race([promise, timeout]);
}

function clampSkillValue(value: number): number {
  return Math.max(0, Math.min(10, Math.round(value)));
}

function normaliseSkillset(skillset?: Partial<Skillset>): Skillset {
  return {
    power: clampSkillValue(skillset?.power ?? DEFAULT_SKILLSET.power),
    agility: clampSkillValue(skillset?.agility ?? DEFAULT_SKILLSET.agility),
    stamina: clampSkillValue(skillset?.stamina ?? DEFAULT_SKILLSET.stamina),
    control: clampSkillValue(skillset?.control ?? DEFAULT_SKILLSET.control),
    strategy: clampSkillValue(skillset?.strategy ?? DEFAULT_SKILLSET.strategy),
  };
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

@Injectable({ providedIn: "root" })
export class PadelService {
  readonly #db = inject(FIREBASE_DB);

  // ── Players ──────────────────────────────────────────────────────────────

  #cachedPlayers: ReadonlyArray<Player> = [];

  // refCount false keeps the list alive across route changes, so returning to it is instant.
  readonly #players$ = new Observable<Player[]>((subscriber) => {
    const playersRef = ref(this.#db, "players");
    const unsubscribe = onValue(
      playersRef,
      (snapshot) => {
        const value = snapshot.val() as Record<string, Player> | null;
        const list = value ? Object.values(value) : [];
        list.sort((a, b) => b.rating - a.rating);
        this.#cachedPlayers = list;
        subscriber.next(list);
      },
      (error) => subscriber.error(error),
    );
    return () => unsubscribe();
  }).pipe(shareReplay({ bufferSize: 1, refCount: false }));

  watchPlayers(): Observable<Player[]> {
    return this.#players$;
  }

  /** A player from the already-downloaded list, without starting a download. */
  cachedPlayer(playerId: string): Player | null {
    return this.#cachedPlayers.find((p) => p.id === playerId) ?? null;
  }

  watchPlayer(playerId: string): Observable<Player | null> {
    return new Observable<Player | null>((subscriber) => {
      const playerRef = ref(this.#db, `players/${playerId}`);
      const unsubscribe = onValue(
        playerRef,
        (snapshot) => subscriber.next(snapshot.val() as Player | null),
        (error) => subscriber.error(error),
      );
      return () => unsubscribe();
    });
  }

  async createPlayer(
    name: string,
    shortname?: string,
    startingRating = 1000,
    skillset?: Partial<Skillset>,
  ): Promise<string> {
    const playerRef = push(ref(this.#db, "players"));
    const id = playerRef.key ?? "";
    const player: Player = {
      id,
      name: name.trim(),
      ...(shortname ? { shortname: shortname.trim().toLowerCase() } : {}),
      rating: startingRating,
      skillset: normaliseSkillset(skillset),
      matchesPlayed: 0,
      wins: 0,
      losses: 0,
      pointsFor: 0,
      pointsAgainst: 0,
      createdAt: Date.now(),
    };
    await withTimeout(set(playerRef, player));
    return id;
  }

  async updatePlayerImage(playerId: string, shortname: string): Promise<void> {
    await withTimeout(
      update(ref(this.#db, `players/${playerId}`), {
        shortname: shortname.trim().toLowerCase(),
      }),
    );
  }

  /** Update any editable fields of a player (admin edit). */
  async updatePlayer(
    playerId: string,
    changes: {
      name: string;
      shortname?: string;
      rating: number;
      skillset: Partial<Skillset>;
      matchesPlayed: number;
      wins: number;
      losses: number;
      pointsFor: number;
      pointsAgainst: number;
    },
  ): Promise<void> {
    const trimmedShort = changes.shortname?.trim().toLowerCase();
    const payload = {
      name: changes.name.trim(),
      shortname: trimmedShort ? trimmedShort : null,
      rating: Math.round(changes.rating),
      skillset: normaliseSkillset(changes.skillset),
      matchesPlayed: Math.max(0, Math.round(changes.matchesPlayed)),
      wins: Math.max(0, Math.round(changes.wins)),
      losses: Math.max(0, Math.round(changes.losses)),
      pointsFor: Math.max(0, Math.round(changes.pointsFor)),
      pointsAgainst: Math.max(0, Math.round(changes.pointsAgainst)),
    };
    await withTimeout(update(ref(this.#db, `players/${playerId}`), payload));
  }

  async deletePlayer(player: Player): Promise<void> {
    const snapshot = await withTimeout(get(ref(this.#db, "tournaments")));
    const tournaments = snapshot.val() as Record<string, Tournament> | null;
    const updates: Record<string, string | null> = { [`players/${player.id}`]: null };
    for (const [key, tournament] of Object.entries(tournaments ?? {})) {
      const listed = Object.values(tournament.playerIds ?? {}).includes(player.id) ||
        Object.values(tournament.teams ?? {}).some(team => team.p1 === player.id || team.p2 === player.id);
      if (!listed && !Object.values(tournament.rounds ?? {}).some(round =>
        Object.values(round.matches ?? {}).some(m => [m.a1, m.a2, m.b1, m.b2].includes(player.id)),
      )) continue;
      if (tournament.status !== "finished") throw new Error("err.playerInOpenTournament");
      updates[`tournaments/${key}/archivedPlayerNames/${player.id}`] = tournamentPlayerName(player);
    }
    await withTimeout(update(ref(this.#db), updates));
  }

  // ── Badges ───────────────────────────────────────────────────────────────

  watchPlayerBadges(): Observable<StoredBadges | null> {
    return new Observable<StoredBadges | null>((subscriber) => {
      const badgesRef = ref(this.#db, "playerBadges");
      const unsubscribe = onValue(
        badgesRef,
        (snapshot) => subscriber.next(snapshot.val() as StoredBadges | null),
        (error) => subscriber.error(error),
      );
      return () => unsubscribe();
    });
  }

  /** Recompute every player's tournament badges and store them under `playerBadges`. */
  async refreshBadges(): Promise<void> {
    try {
      const snap = await withTimeout(get(ref(this.#db, "tournaments")));
      const value = snap.val() as Record<string, Tournament> | null;
      const byPlayer: Record<string, Partial<Record<BadgeId, true>>> = {};
      computeAllBadges(value ? Object.values(value) : []).forEach(
        (ids, playerId) => {
          if (ids.size === 0) return;
          const flags: Partial<Record<BadgeId, true>> = {};
          ids.forEach((id) => (flags[id] = true));
          byPlayer[playerId] = flags;
        },
      );
      const stored: StoredBadges = { updatedAt: Date.now(), byPlayer };
      await withTimeout(set(ref(this.#db, "playerBadges"), stored));
    } catch {
      // Badges are derived data: never fail the save that triggered this; the next refresh repairs it.
    }
  }

  /** Score edits only affect badges once their round counts as completed. */
  private async refreshBadgesIfCompleted(
    tournamentId: string,
    roundIndexes: Iterable<number>,
  ): Promise<void> {
    for (const index of new Set(roundIndexes)) {
      const snap = await get(
        ref(this.#db, `tournaments/${tournamentId}/rounds/${index}/completed`),
      );
      if (snap.val() === true) {
        await this.refreshBadges();
        return;
      }
    }
  }

  // ── Tournaments ──────────────────────────────────────────────────────────

  // refCount false keeps the listener alive across route changes so pages share one download.
  readonly #tournaments$ = new Observable<Tournament[]>((subscriber) => {
    const tourRef = ref(this.#db, "tournaments");
    const unsubscribe = onValue(
      tourRef,
      (snapshot) => {
        const value = snapshot.val() as Record<string, Tournament> | null;
        const list = value ? Object.values(value) : [];
        list.sort((a, b) => b.createdAt - a.createdAt);
        subscriber.next(list);
      },
      (error) => subscriber.error(error),
    );
    return () => unsubscribe();
  }).pipe(shareReplay({ bufferSize: 1, refCount: false }));

  watchTournaments(): Observable<Tournament[]> {
    return this.#tournaments$;
  }

  watchTournament(tournamentId: string): Observable<Tournament | null> {
    return new Observable<Tournament | null>((subscriber) => {
      const tourRef = ref(this.#db, `tournaments/${tournamentId}`);
      const unsubscribe = onValue(
        tourRef,
        (snapshot) => subscriber.next(snapshot.val() as Tournament | null),
        (error) => subscriber.error(error),
      );
      return () => unsubscribe();
    });
  }

  /**
   * Create a tournament (draft or active). When `status` is 'active' the
   * initial round(s) are generated immediately.
   */
  async createTournament(input: CreateTournamentInput): Promise<string> {
    const tournament = this.buildTournamentRecord(input);
    const tourRef = push(ref(this.#db, "tournaments"));
    tournament.id = tourRef.key ?? "";
    await withTimeout(set(tourRef, tournament));
    if (input.status === "active") {
      await this.generateInitialRounds(tournament);
    }
    return tournament.id;
  }

  /** Update an existing draft in place (never touches an active tournament's rounds). */
  async updateDraft(
    tournamentId: string,
    input: CreateTournamentInput,
  ): Promise<void> {
    const record = this.buildTournamentRecord(input);
    record.id = tournamentId;
    await withTimeout(set(ref(this.#db, `tournaments/${tournamentId}`), record));
  }

  /** Promote a draft to active and generate its opening round(s). */
  async startTournament(tournamentId: string): Promise<void> {
    const tournament = await this.getTournament(tournamentId);
    if (tournament.status !== "draft") return;
    await withTimeout(
      update(ref(this.#db, `tournaments/${tournamentId}`), {
        status: "active" satisfies TournamentStatus,
        updatedAt: Date.now(),
      }),
    );
    await this.generateInitialRounds({ ...tournament, status: "active" });
  }

  private buildTournamentRecord(input: CreateTournamentInput): Tournament {
    const team = isTeamFormat(input.format);
    if (team) {
      if (!input.teams || input.teams.length < 2) {
        throw new Error("err.minTeams");
      }
    } else if (input.playerIds.length < 4) {
      throw new Error("err.min4");
    }

    const courtNames: Record<string, string> = {};
    input.courtNames.forEach((name, i) => {
      courtNames[String(i)] = name.trim() || `Bane ${i + 1}`;
    });

    const record: Tournament = {
      id: "",
      name: input.name.trim(),
      format: input.format,
      status: input.status,
      courtCount: input.courtNames.length,
      courtNames,
      totalRounds: input.totalRounds,
      currentRound: 0,
      scoring: input.scoring,
      seeded: input.seeded,
      pointsTable: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    // RTDB rejects undefined, so only attach the key when there is text.
    const description = input.description?.trim();
    if (description) {
      record.description = description;
    }

    if (team) {
      const teamsRecord: Record<string, TournamentTeam> = {};
      (input.teams ?? []).forEach((t, i) => (teamsRecord[String(i)] = t));
      record.teams = teamsRecord;
    } else {
      const playerIdsRecord: Record<string, string> = {};
      input.playerIds.forEach((pid, i) => (playerIdsRecord[String(i)] = pid));
      record.playerIds = playerIdsRecord;
    }

    if (
      (input.format === "super-mexicano" || input.format === "mexericano") &&
      input.bonus
    ) {
      record.bonus = input.bonus;
    }

    if (
      input.seatingFormat &&
      input.seatingRounds &&
      input.seatingRounds >= 1
    ) {
      record.seatingFormat = input.seatingFormat;
      record.seatingRounds = input.seatingRounds;
    }
    return record;
  }

  /** Generate and store the opening round(s) for a freshly-started tournament. */
  private async generateInitialRounds(tournament: Tournament): Promise<void> {
    const { rounds, totalRounds } = engineGenerateInitialRounds(tournament);
    if (totalRounds !== tournament.totalRounds) {
      await withTimeout(
        update(ref(this.#db, `tournaments/${tournament.id}`), { totalRounds }),
      );
    }
    await withTimeout(
      set(ref(this.#db, `tournaments/${tournament.id}/rounds`), rounds),
    );
  }

  private teamMap(tournament: Tournament): Record<string, TournamentTeam> {
    const map: Record<string, TournamentTeam> = {};
    Object.values(tournament.teams ?? {}).forEach((t) => (map[t.id] = t));
    return map;
  }

  /** Build a single dynamic (standings-based) round for a tournament. */
  private buildDynamicRound(
    tournament: Tournament,
    roundIndex: number,
    priorRounds: Array<TournamentRound>,
  ): TournamentRound {
    const order = standingsOrder(tournament, (id) =>
      this.participantName(tournament, id),
    );
    const fmt = phaseFormatFor(tournament, roundIndex);

    if (fmt === "beat-the-box") {
      const playerIds = Object.values(tournament.playerIds ?? {});
      const phaseStart = phaseStartIndex(tournament, roundIndex);
      const localIndex = roundIndex - phaseStart;
      if (localIndex === 0) {
        return {
          ...generateBeatTheBoxInitialRound(
            playerIds,
            tournament.courtCount,
            tournament.seeded,
          ),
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
          tournament.courtCount,
        ),
        index: roundIndex,
      };
    }

    if (fmt === "team-mexicano") {
      const teamIds = Object.values(tournament.teams ?? {}).map((t) => t.id);
      return generateTeamMexicanoRound(
        teamIds,
        this.teamMap(tournament),
        tournament.courtCount,
        roundIndex,
        priorRounds,
        order,
      );
    }
    // mexicano + super-mexicano
    const playerIds = Object.values(tournament.playerIds ?? {});
    if (fmt === "mexericano") {
      return generateMexericanoRound(
        playerIds,
        tournament.courtCount,
        roundIndex,
        priorRounds,
        order,
        mexericanoOptionsFor(tournament, roundIndex),
      );
    }
    return generateMexicanoRound(
      playerIds,
      tournament.courtCount,
      roundIndex,
      priorRounds,
      order,
    );
  }

  private participantName(tournament: Tournament, id: string): string {
    const team = Object.values(tournament.teams ?? {}).find((t) => t.id === id);
    return team?.name ?? id;
  }

  /** Persist a match score (works on any round; used for entry and editing). */
  async saveMatchScore(
    tournamentId: string,
    roundIndex: number,
    matchId: string,
    score1: number,
    score2: number,
  ): Promise<void> {
    await withTimeout(
      update(
        ref(
          this.#db,
          `tournaments/${tournamentId}/rounds/${roundIndex}/matches/${matchId}`,
        ),
        { score1, score2 },
      ),
    );
    await this.refreshPointsTable(tournamentId);
    await this.refreshBadgesIfCompleted(tournamentId, [roundIndex]);
  }

  /**
   * Save one court's results in a single write touching only those matches'
   * scores. Without `overwrite`, already-saved results are rejected.
   */
  async saveCourtScores(
    tournamentId: string,
    scores: ReadonlyArray<CourtScore>,
    overwrite: boolean,
  ): Promise<void> {
    const roundsPath = `tournaments/${tournamentId}/rounds`;
    const matchPath = (s: CourtScore): string =>
      `${s.roundIndex}/matches/${s.matchId}`;
    if (!overwrite) {
      const snaps = await withTimeout(
        Promise.all(
          scores.map((s) => get(ref(this.#db, `${roundsPath}/${matchPath(s)}`))),
        ),
      );
      const alreadySaved = snaps.some((snap) => {
        const match = snap.val() as TournamentMatch | null;
        return match?.score1 != null || match?.score2 != null;
      });
      if (alreadySaved) throw new Error("err.scoreAlreadySaved");
    }
    const updates: Record<string, number> = {};
    for (const s of scores) {
      updates[`${matchPath(s)}/score1`] = s.score1;
      updates[`${matchPath(s)}/score2`] = s.score2;
    }
    await withTimeout(update(ref(this.#db, roundsPath), updates));
    await this.refreshBadgesIfCompleted(
      tournamentId,
      scores.map((s) => s.roundIndex),
    );
  }

  /** Clear a match score. */
  async resetMatchScore(
    tournamentId: string,
    roundIndex: number,
    matchId: string,
  ): Promise<void> {
    await withTimeout(
      update(
        ref(
          this.#db,
          `tournaments/${tournamentId}/rounds/${roundIndex}/matches/${matchId}`,
        ),
        { score1: null, score2: null, setScores: null },
      ),
    );
    await this.refreshPointsTable(tournamentId);
    await this.refreshBadgesIfCompleted(tournamentId, [roundIndex]);
  }

  /** Regenerate the current round of a dynamic format (only if unscored). */
  async regenerateCurrentRound(tournamentId: string): Promise<void> {
    const tournament = await this.getTournament(tournamentId);
    const roundIndex = tournament.currentRound;
    const fmt = phaseFormatFor(tournament, roundIndex);
    if (!isDynamicFormat(fmt)) {
      throw new Error("err.dynamicOnly");
    }
    const round = tournament.rounds?.[roundIndex];
    if (round?.completed) throw new Error("err.roundDone");
    const block = beatTheBoxSeatingBlock(tournament, roundIndex);
    const isBlockStart = block[0] === roundIndex;
    const anyScore = (isBlockStart ? block : [roundIndex]).some((index) =>
      Object.values(tournament.rounds?.[index]?.matches ?? {}).some(
        (m) => m.score1 !== undefined || m.score2 !== undefined,
      ),
    );
    if (anyScore) {
      throw new Error("err.regenScores");
    }

    const prior = this.sortedRounds(tournament).filter(
      (r) => r.index < roundIndex,
    );

    if (isBlockStart) {
      await withTimeout(
        update(
          ref(this.#db, `tournaments/${tournamentId}/rounds`),
          buildDynamicRounds(tournament, roundIndex, prior),
        ),
      );
      return;
    }

    let newRound: TournamentRound;
    if (fmt === "king-of-the-hill") {
      const phaseStart = phaseStartIndex(tournament, roundIndex);
      if (roundIndex === phaseStart) {
        newRound = generateKothInitialRound(
          Object.values(tournament.playerIds ?? {}),
          tournament.courtCount,
          tournament.seeded,
        );
      } else {
        const priorInPhase = prior.filter((r) => r.index >= phaseStart);
        const prev = priorInPhase[priorInPhase.length - 1];
        newRound = generateKothNextRound(
          prev,
          priorInPhase.slice(0, -1),
          roundIndex,
          Object.values(tournament.playerIds ?? {}),
        );
      }
    } else if (fmt === "mexericano" && round?.isFinal) {
      const order = standingsOrder(tournament, (id) =>
        this.participantName(tournament, id),
      );
      newRound = generateMexericanoFinalRound(
        Object.values(tournament.playerIds ?? {}),
        tournament.courtCount,
        roundIndex,
        prior,
        order,
      );
    } else {
      newRound = this.buildDynamicRound(tournament, roundIndex, prior);
    }

    await withTimeout(
      set(
        ref(this.#db, `tournaments/${tournamentId}/rounds/${roundIndex}`),
        newRound,
      ),
    );
  }

  /**
   * Generate the decisive Mexericano final round in place of the current
   * (unscored) round. Idempotent: refuses to run twice or before at least one
   * completed round exists.
   */
  async runFinalRound(tournamentId: string): Promise<void> {
    const tournament = await this.getTournament(tournamentId);
    if (tournament.format !== "mexericano") {
      throw new Error("err.mexericanoOnly");
    }
    if (tournament.status !== "active") throw new Error("err.notActive");

    const rounds = this.sortedRounds(tournament);
    const completed = rounds.filter((r) => r.completed).length;
    if (completed < 1) throw new Error("err.finalNeedsRound");
    // Idempotency / concurrency guard: never create a second final round.
    if (rounds.some((r) => r.isFinal)) throw new Error("err.finalExists");

    const roundIndex = tournament.currentRound;
    const current = tournament.rounds?.[roundIndex];
    if (current?.completed) throw new Error("err.roundDone");

    const prior = rounds.filter((r) => r.index < roundIndex);
    const order = standingsOrder(tournament, (id) =>
      this.participantName(tournament, id),
    );
    const finalRound = generateMexericanoFinalRound(
      Object.values(tournament.playerIds ?? {}),
      tournament.courtCount,
      roundIndex,
      prior,
      order,
    );

    await withTimeout(
      set(
        ref(this.#db, `tournaments/${tournamentId}/rounds/${roundIndex}`),
        finalRound,
      ),
    );
  }

  /** Complete the current round: validate, advance or finish, generate next. */
  async completeRound(tournamentId: string): Promise<void> {
    const tournament = await this.getTournament(tournamentId);
    const roundIndex = tournament.currentRound;
    const round = tournament.rounds?.[roundIndex];
    if (!round) throw new Error("err.roundNotFound");

    const matches = round.matches ? Object.values(round.matches) : [];
    for (const m of matches) {
      if (m.score1 === undefined || m.score2 === undefined) {
        throw new Error("err.enterBeforeComplete");
      }
      const v = validateScore(
        m.score1,
        m.score2,
        tournament.scoring,
        phaseFormatFor(tournament, roundIndex),
      );
      if (!v.valid) throw new Error(v.reason ?? "err.invalidScore");
    }

    // Mark completed first so recomputed standings include this round.
    await withTimeout(
      update(ref(this.#db, `tournaments/${tournamentId}/rounds/${roundIndex}`), {
        completed: true,
      }),
    );
    const completedTournament: Tournament = {
      ...tournament,
      rounds: {
        ...(tournament.rounds ?? {}),
        [roundIndex]: { ...round, completed: true },
      },
    };

    const isFinalRound = !!round.isFinal;
    const nextRound = roundIndex + 1;
    const precomputedNext = tournament.rounds?.[nextRound];
    const nextFmt = phaseFormatFor(tournament, nextRound);
    const nextIsStatic =
      nextFmt === "americano" || nextFmt === "team-americano";
    const isLast =
      isFinalRound ||
      (nextIsStatic ? !precomputedNext : nextRound >= tournament.totalRounds);

    const updates: Record<string, unknown> = {
      [`tournaments/${tournamentId}/updatedAt`]: Date.now(),
    };
    if (isLast) {
      updates[`tournaments/${tournamentId}/status`] = "finished";
      updates[`tournaments/${tournamentId}/currentRound`] = roundIndex;
    } else {
      updates[`tournaments/${tournamentId}/currentRound`] = nextRound;
    }
    await withTimeout(update(ref(this.#db), updates));

    // Per-player match counters from the completed round (no rating change here).
    await this.applyMatchStats(matches);

    // Final-placement rating changes are applied once, when the tournament ends.
    if (isLast) {
      await this.applyPlacementRatings(completedTournament);
    }

    // Generate the next dynamic round if needed (a box block may already hold it).
    const nextPrebuilt =
      !!precomputedNext &&
      beatTheBoxSeatingBlock(tournament, roundIndex).includes(nextRound);
    if (!isLast && !nextIsStatic && !nextPrebuilt) {
      let newRounds: Record<string, TournamentRound>;
      if (nextFmt === "king-of-the-hill") {
        const phaseStart = phaseStartIndex(completedTournament, nextRound);
        const priorAll = this.sortedRounds(completedTournament);
        let newRound: TournamentRound;
        if (nextRound === phaseStart) {
          newRound = generateKothInitialRound(
            Object.values(tournament.playerIds ?? {}),
            tournament.courtCount,
            tournament.seeded,
          );
        } else {
          const priorInPhase = priorAll.filter(
            (r) => r.index >= phaseStart && r.index < nextRound,
          );
          const prev = priorInPhase[priorInPhase.length - 1];
          newRound = generateKothNextRound(
            prev,
            priorInPhase.slice(0, -1),
            nextRound,
            Object.values(tournament.playerIds ?? {}),
          );
        }
        newRounds = { [nextRound]: newRound };
      } else if (
        beatTheBoxSeatingBlock(completedTournament, nextRound)[0] === nextRound
      ) {
        newRounds = buildDynamicRounds(
          completedTournament,
          nextRound,
          this.sortedRounds(completedTournament),
        );
      } else {
        const prior = this.sortedRounds(completedTournament);
        newRounds = {
          [nextRound]: this.buildDynamicRound(
            completedTournament,
            nextRound,
            prior,
          ),
        };
      }
      await withTimeout(
        update(ref(this.#db, `tournaments/${tournamentId}/rounds`), newRounds),
      );
    }

    await this.refreshPointsTable(tournamentId);
    await this.refreshBadges();
  }

  private sortedRounds(t: Tournament): Array<TournamentRound> {
    return Object.values(t.rounds ?? {}).sort((a, b) => a.index - b.index);
  }

  private async getTournament(tournamentId: string): Promise<Tournament> {
    const snap = await withTimeout(
      get(ref(this.#db, `tournaments/${tournamentId}`)),
    );
    const tournament = snap.val() as Tournament | null;
    if (!tournament) throw new Error("err.tournamentNotFound");
    return tournament;
  }

  /** Recompute and cache the participant → total-points table. */
  private async refreshPointsTable(tournamentId: string): Promise<void> {
    const tournament = await this.getTournament(tournamentId);
    const standings = computeStandings(tournament, (id) =>
      this.participantName(tournament, id),
    );
    const pointsTable: Record<string, number> = {};
    standings.forEach((row) => (pointsTable[row.participantId] = row.total));
    await withTimeout(
      update(ref(this.#db, `tournaments/${tournamentId}`), { pointsTable }),
    );
  }

  /** Manually finish a tournament early. */
  async finishTournament(tournamentId: string): Promise<void> {
    const snap = await withTimeout(
      get(ref(this.#db, `tournaments/${tournamentId}`)),
    );
    const tournament = snap.val() as Tournament | null;
    if (!tournament) throw new Error("err.tournamentNotFound");

    await withTimeout(
      update(ref(this.#db, `tournaments/${tournamentId}`), {
        status: "finished",
      }),
    );
    await this.applyPlacementRatings({ ...tournament, status: "finished" });
    await this.refreshBadges();
  }

  async deleteTournament(tournamentId: string): Promise<void> {
    await withTimeout(remove(ref(this.#db, `tournaments/${tournamentId}`)));
    await this.refreshBadges();
  }

  // ── Private: ratings & stats ───────────────────────────────────────────────

  /**
   * Apply final-placement rating changes once, when a tournament finishes,
   * using pairwise Elo on the final standings (see `placementEloDeltas`).
   * Team formats rate a team as its players' average and give both players the
   * team's delta. Idempotent via `ratingsAwarded`.
   */
  private async applyPlacementRatings(tournament: Tournament): Promise<void> {
    if (tournament.ratingsAwarded) return;
    const base = `tournaments/${tournament.id}`;

    const standings = computeStandings(tournament, (id) =>
      this.participantName(tournament, id),
    );
    if (standings.length < 2) {
      await withTimeout(
        update(ref(this.#db), { [`${base}/ratingsAwarded`]: true }),
      );
      return;
    }

    const team = isTeamFormat(tournament.format);
    const playersByRow = standings.map((row) =>
      team
        ? this.teamPlayerIds(tournament, row.participantId)
        : [row.participantId],
    );
    const ratings: Record<string, number> = {};
    for (const id of playersByRow.flat()) {
      const snap = await get(ref(this.#db, `players/${id}/rating`));
      ratings[id] = (snap.val() as number | null) ?? 1000;
    }
    const entryRatings = standingRatings(
      tournament,
      standings,
      (id) => ratings[id] ?? 1000,
    );
    const deltas = placementEloDeltas(entryRatings, ELO_K);

    const updates: Record<string, unknown> = {
      [`${base}/ratingsAwarded`]: true,
    };
    const now = Date.now();
    standings.forEach((row, i) => {
      const delta = deltas[i] ?? 0;
      updates[`${base}/ratingDeltas/${row.participantId}`] = delta;
      updates[`${base}/ratingsBefore/${row.participantId}`] =
        entryRatings[i] ?? 1000;
      for (const id of playersByRow[i] ?? []) {
        const newRating = Math.max(0, (ratings[id] ?? 1000) + delta);
        updates[`players/${id}/rating`] = newRating;
        updates[`players/${id}/ratingHistory/${now}_${id}`] = newRating;
      }
    });
    await withTimeout(update(ref(this.#db), updates));
  }

  private teamPlayerIds(tournament: Tournament, teamId: string): Array<string> {
    const t = Object.values(tournament.teams ?? {}).find(
      (x) => x.id === teamId,
    );
    return t ? [t.p1, t.p2] : [];
  }

  /** Accumulate per-player match counters (wins/losses/points). No rating change. */
  private async applyMatchStats(matches: Array<TournamentMatch>): Promise<void> {
    const involved = new Set<string>();
    for (const m of matches) {
      [m.a1, m.a2, m.b1, m.b2].forEach((id) => involved.add(id));
    }

    const updates: Record<string, unknown> = {};
    for (const id of involved) {
      // Count from both sides: a player on side B wins when score2 > score1.
      const playerMatches = matches.filter(
        (m) => m.a1 === id || m.a2 === id || m.b1 === id || m.b2 === id,
      );
      let won = 0;
      let lost = 0;
      for (const m of playerMatches) {
        const onA = m.a1 === id || m.a2 === id;
        const myScore = onA ? (m.score1 ?? 0) : (m.score2 ?? 0);
        const oppScore = onA ? (m.score2 ?? 0) : (m.score1 ?? 0);
        if (myScore > oppScore) won++;
        else if (myScore < oppScore) lost++;
      }
      const played = playerMatches.length;
      const pf =
        matches
          .filter((m) => m.a1 === id || m.a2 === id)
          .reduce((s, m) => s + (m.score1 ?? 0), 0) +
        matches
          .filter((m) => m.b1 === id || m.b2 === id)
          .reduce((s, m) => s + (m.score2 ?? 0), 0);
      const pa =
        matches
          .filter((m) => m.a1 === id || m.a2 === id)
          .reduce((s, m) => s + (m.score2 ?? 0), 0) +
        matches
          .filter((m) => m.b1 === id || m.b2 === id)
          .reduce((s, m) => s + (m.score1 ?? 0), 0);

      const baseSnap = await get(ref(this.#db, `players/${id}`));
      const base = (baseSnap.val() as Player | null) ?? ({} as Player);
      updates[`players/${id}/matchesPlayed`] =
        (base.matchesPlayed ?? 0) + played;
      updates[`players/${id}/wins`] = (base.wins ?? 0) + won;
      updates[`players/${id}/losses`] = (base.losses ?? 0) + lost;
      updates[`players/${id}/pointsFor`] = (base.pointsFor ?? 0) + pf;
      updates[`players/${id}/pointsAgainst`] = (base.pointsAgainst ?? 0) + pa;
    }

    await withTimeout(update(ref(this.#db), updates));
  }
}
