import {
  Component,
  computed,
  DestroyRef,
  inject,
  OnInit,
  signal,
} from "@angular/core";
import { takeUntilDestroyed } from "@angular/core/rxjs-interop";
import { ActivatedRoute, Router, RouterLink } from "@angular/router";
import { FormsModule } from "@angular/forms";
import {
  PadelService,
  type CreateTournamentInput,
} from "../../services/padel.service";
import { AdminService } from "../../services/admin.service";
import { I18nService } from "../../services/i18n.service";
import { ThemeService } from "../../services/theme.service";
import {
  DEFAULT_BONUS,
  DEFAULT_SCORING,
  isDynamicFormat,
  isTeamFormat,
  type CourtBonusConfig,
  type Player,
  type ScoringConfig,
  type ScoringMethod,
  type Tournament,
  type TournamentFormat,
  type TournamentTeam,
} from "../../models/padel.model";
import { CommonModule } from "@angular/common";
import { ImgFallbackDirective } from "../../directives/img-fallback.directive";
import { injectMobileView } from "../../core/mobile-view";

interface FormatOption {
  value: TournamentFormat;
}

@Component({
  selector: "app-tournament-setup",
  imports: [CommonModule, FormsModule, RouterLink, ImgFallbackDirective],
  templateUrl: "./tournament-setup.component.html",
  styleUrl: "./tournament-setup.component.scss",
})
export class TournamentSetupComponent implements OnInit {
  readonly mobile = injectMobileView();
  readonly #service = inject(PadelService);
  readonly #admin = inject(AdminService);
  readonly theme = inject(ThemeService);
  readonly #router = inject(Router);
  readonly #route = inject(ActivatedRoute);
  readonly i18n = inject(I18nService);

  readonly formatOptions: Array<FormatOption> = [
    { value: "americano" },
    { value: "team-americano" },
    { value: "mexicano" },
    { value: "team-mexicano" },
    { value: "super-mexicano" },
    { value: "mexericano" },
    { value: "king-of-the-hill" },
    { value: "beat-the-box" },
  ];

  readonly scoringMethods: Array<ScoringMethod> = [
    "fixed-points",
    "first-to",
    "games-sets",
    "timed",
  ];

  readonly players = signal<Array<Player>>([]);

  // Core config
  readonly tournamentName = signal("");
  readonly description = signal("");
  readonly format = signal<TournamentFormat>("americano");
  readonly seeded = signal(false);

  // Two-phase (seating + final)
  readonly twoPhase = signal(false);
  readonly seatingFormat = signal<TournamentFormat>("beat-the-box");
  readonly seatingRounds = signal(3);
  readonly finalRounds = signal(4);
  readonly courtNames = signal<Array<string>>([
    this.i18n.t("court.default", { n: 1 }),
    this.i18n.t("court.default", { n: 2 }),
  ]);
  readonly totalRounds = signal(7);

  // Scoring
  readonly scoring = signal<ScoringConfig>({ ...DEFAULT_SCORING });

  // Court bonus (super mexicano)
  readonly bonus = signal<CourtBonusConfig>({
    ...DEFAULT_BONUS,
    points: { ...DEFAULT_BONUS.points },
  });

  // Individual selection
  readonly selectedIds = signal<Set<string>>(new Set());

  // Team building
  readonly teams = signal<Array<TournamentTeam>>([]);
  readonly teamPick = signal<Array<string>>([]);
  readonly teamName = signal("");

  readonly submitting = signal(false);
  readonly error = signal("");

  #draftId: string | null = null;
  #draftLoaded = false;
  readonly #destroyRef = inject(DestroyRef);

  ngOnInit(): void {
    if (!this.#admin.isAdmin()) {
      this.#router.navigate(["/"]);
      return;
    }
    this.#draftId = this.#route.snapshot.queryParamMap.get("draft");
    this.#service
      .watchPlayers()
      .pipe(takeUntilDestroyed(this.#destroyRef))
      .subscribe((list) => {
        this.players.set(list);
        this.maybeLoadDraft();
      });
  }

  private maybeLoadDraft(): void {
    if (!this.#draftId || this.#draftLoaded) return;
    this.#draftLoaded = true;
    this.#service
      .watchTournament(this.#draftId)
      .pipe(takeUntilDestroyed(this.#destroyRef))
      .subscribe((t) => {
        if (t) this.populateFromDraft(t);
      });
  }

  private populateFromDraft(t: Tournament): void {
    this.tournamentName.set(t.name);
    this.description.set(t.description ?? "");
    this.format.set(t.format);
    this.seeded.set(t.seeded);
    const courtNames = t.courtNames ?? {};
    this.courtNames.set(
      Object.keys(courtNames)
        .sort((a, b) => Number(a) - Number(b))
        .map((k) => courtNames[k]),
    );
    this.totalRounds.set(t.totalRounds || 7);
    this.scoring.set({ ...DEFAULT_SCORING, ...t.scoring });
    if (t.bonus) this.bonus.set({ ...t.bonus, points: { ...t.bonus.points } });
    if (t.seatingFormat && (t.seatingRounds ?? 0) >= 1) {
      this.twoPhase.set(true);
      this.seatingFormat.set(t.seatingFormat);
      const seatingRounds = t.seatingRounds ?? 0;
      this.seatingRounds.set(seatingRounds);
      this.finalRounds.set(Math.max(1, (t.totalRounds || 0) - seatingRounds));
    }
    if (isTeamFormat(t.format)) {
      this.teams.set(Object.values(t.teams ?? {}));
    } else {
      this.selectedIds.set(new Set(Object.values(t.playerIds ?? {})));
    }
  }

  // ── Derived ────────────────────────────────────────────────────────────

  readonly isTeam = computed(() => isTeamFormat(this.format()));
  readonly isDynamic = computed(() => isDynamicFormat(this.format()));
  readonly isKoth = computed(() => this.format() === "king-of-the-hill");
  readonly isBeatTheBox = computed(() => this.format() === "beat-the-box");
  readonly isSuperMex = computed(() => this.format() === "super-mexicano");
  readonly isMexericano = computed(() => this.format() === "mexericano");
  /** Formats that support the court-bonus config. */
  readonly showBonus = computed(() => this.isSuperMex() || this.isMexericano());
  readonly isRoundRobin = computed(() => this.format() === "team-americano");
  readonly courtCount = computed(() => this.courtNames().length);

  // Two-phase derived
  readonly seatingIsTeam = computed(() => isTeamFormat(this.seatingFormat()));
  readonly seatingIsBeatBox = computed(
    () => this.seatingFormat() === "beat-the-box",
  );
  readonly seatingIsKoth = computed(
    () => this.seatingFormat() === "king-of-the-hill",
  );
  /** All rounds across both phases (or single-phase count). */
  readonly effectiveTotalRounds = computed(() =>
    this.twoPhase()
      ? this.seatingRounds() + this.finalRounds()
      : this.totalRounds(),
  );

  readonly selectedCount = computed(() => this.selectedIds().size);
  readonly teamCount = computed(() => this.teams().length);

  readonly playerSearch = signal("");

  readonly filteredPlayers = computed<Array<Player>>(() => {
    const query = this.playerSearch().trim().toLocaleLowerCase();
    if (!query) return this.players();
    return this.players().filter(
      (p) =>
        p.name.toLocaleLowerCase().includes(query) ||
        (p.shortname?.toLocaleLowerCase().includes(query) ?? false),
    );
  });

  /** Players not already assigned to a team. */
  readonly availableForTeams = computed(() => {
    const used = new Set(this.teams().flatMap((t) => [t.p1, t.p2]));
    return this.players().filter((p) => !used.has(p.id));
  });

  /** Active participants that can be scheduled per round. */
  readonly perRoundInfo = computed(() => {
    const courts = this.courtCount();
    if (this.isTeam()) {
      const teams = this.teamCount();
      const matches = Math.min(courts, Math.floor(teams / 2));
      return { matches, active: matches * 2, sitOut: teams - matches * 2 };
    }
    const n = this.selectedCount();
    const matches = Math.min(courts, Math.floor(n / 4));
    return { matches, active: matches * 4, sitOut: n - matches * 4 };
  });

  readonly validation = computed<{ ok: boolean; messages: Array<string> }>(() => {
    const messages: Array<string> = [];
    if (this.tournamentName().trim().length === 0) {
      messages.push(this.i18n.t("val.name"));
    }
    if (this.courtCount() < 1) messages.push(this.i18n.t("val.court"));

    if (this.isTeam()) {
      if (this.teamCount() < 2) messages.push(this.i18n.t("val.teams"));
    } else if (this.isKoth()) {
      const needed = this.courtCount() * 4;
      if (this.courtCount() < 2) messages.push(this.i18n.t("val.kothCourts"));
      if (this.selectedCount() < needed)
        messages.push(this.i18n.t("val.kothPlayers", { n: needed }));
    } else {
      if (this.selectedCount() < 4) messages.push(this.i18n.t("val.min4"));
    }

    if (this.isBeatTheBox() && !this.twoPhase() && this.totalRounds() % 3 !== 0) {
      messages.push(this.i18n.t("val.beatBoxRounds"));
    }

    if (this.twoPhase()) {
      if (
        this.seatingFormat() === "team-americano" ||
        this.format() === "team-americano"
      ) {
        messages.push(this.i18n.t("val.twoPhaseNoRoundRobin"));
      } else if (this.seatingIsTeam() !== this.isTeam()) {
        messages.push(this.i18n.t("val.twoPhaseTeamMismatch"));
      }
      if (this.seatingRounds() < 1)
        messages.push(this.i18n.t("val.twoPhaseSeatingRounds"));
      if (this.finalRounds() < 1)
        messages.push(this.i18n.t("val.twoPhaseFinalRounds"));
      if (this.seatingIsBeatBox() && this.seatingRounds() % 3 !== 0)
        messages.push(this.i18n.t("val.beatBoxSeatingRounds"));
      if (this.isBeatTheBox() && this.finalRounds() % 3 !== 0)
        messages.push(this.i18n.t("val.beatBoxFinalRounds"));
      if (this.seatingIsKoth() && this.courtCount() < 2)
        messages.push(this.i18n.t("val.kothCourts"));
    }

    if (!this.isTeam() && this.perRoundInfo().matches < 1) {
      messages.push(this.i18n.t("val.fillCourt"));
    }
    if (!this.isRoundRobin() && this.totalRounds() < 1) {
      messages.push(this.i18n.t("val.minRound"));
    }
    return { ok: messages.length === 0, messages };
  });

  /** Soft warning when a perfectly fair schedule is impossible. */
  readonly fairnessWarning = computed(() => {
    const info = this.perRoundInfo();
    if (info.sitOut > 0 && !this.isKoth()) {
      const who = this.isTeam()
        ? this.i18n.t("who.teams")
        : this.i18n.t("who.players");
      return this.i18n.t("val.fairness", { n: info.sitOut, who });
    }
    return "";
  });

  readonly canSubmit = computed(() => this.validation().ok);

  // ── Format ──────────────────────────────────────────────────────────────

  selectFormat(f: TournamentFormat): void {
    this.format.set(f);
    if (f === "beat-the-box" && this.totalRounds() === 7) {
      this.totalRounds.set(6);
    }
    if (f === "beat-the-box" && this.twoPhase() && this.finalRounds() % 3 !== 0) {
      this.finalRounds.set(3);
    }
    if (f === "king-of-the-hill" && this.courtCount() < 2) {
      this.courtNames.set([
        this.i18n.t("court.king"),
        this.i18n.t("court.default", { n: 2 }),
      ]);
    }
  }

  selectSeatingFormat(f: TournamentFormat): void {
    this.seatingFormat.set(f);
    if (f === "beat-the-box" && this.seatingRounds() % 3 !== 0) {
      this.seatingRounds.set(3);
    }
    if (f === "king-of-the-hill" && this.courtCount() < 2) {
      this.courtNames.set([
        this.i18n.t("court.king"),
        this.i18n.t("court.default", { n: 2 }),
      ]);
    }
  }

  toggleTwoPhase(on: boolean): void {
    this.twoPhase.set(on);
  }

  // ── Scoring ─────────────────────────────────────────────────────────────

  setScoringMethod(m: ScoringMethod): void {
    this.scoring.set({ ...this.scoring(), method: m });
  }

  patchScoring<K extends keyof ScoringConfig>(
    key: K,
    value: ScoringConfig[K],
  ): void {
    this.scoring.set({ ...this.scoring(), [key]: value });
  }

  // ── Courts ──────────────────────────────────────────────────────────────

  addCourt(): void {
    const next = [...this.courtNames()];
    next.push(this.i18n.t("court.default", { n: next.length + 1 }));
    this.courtNames.set(next);
  }

  removeCourt(index: number): void {
    if (this.courtNames().length <= 1) return;
    this.courtNames.set(this.courtNames().filter((_, i) => i !== index));
  }

  setCourtName(index: number, name: string): void {
    const next = [...this.courtNames()];
    next[index] = name;
    this.courtNames.set(next);
  }

  // ── Bonus ───────────────────────────────────────────────────────────────

  bonusForCourt(index: number): number {
    return this.bonus().points[String(index)] ?? 0;
  }

  setBonusForCourt(index: number, value: number): void {
    const points = { ...this.bonus().points, [String(index)]: value };
    this.bonus.set({ ...this.bonus(), points });
  }

  patchBonus<K extends keyof CourtBonusConfig>(
    key: K,
    value: CourtBonusConfig[K],
  ): void {
    this.bonus.set({ ...this.bonus(), [key]: value });
  }

  // ── Individual selection ────────────────────────────────────────────────

  togglePlayer(id: string): void {
    const next = new Set(this.selectedIds());
    next.has(id) ? next.delete(id) : next.add(id);
    this.selectedIds.set(next);
  }

  isSelected(id: string): boolean {
    return this.selectedIds().has(id);
  }

  // ── Team building ───────────────────────────────────────────────────────

  toggleTeamPick(id: string): void {
    const current = this.teamPick();
    if (current.includes(id)) {
      this.teamPick.set(current.filter((x) => x !== id));
    } else if (current.length < 2) {
      this.teamPick.set([...current, id]);
    }
  }

  isPicked(id: string): boolean {
    return this.teamPick().includes(id);
  }

  playerName(id: string, compact = this.mobile()): string {
    const p = this.players().find((p) => p.id === id);
    return p ? (compact && p.shortname?.trim()) || p.name : id;
  }

  addTeam(): void {
    const pick = this.teamPick();
    if (pick.length !== 2) return;
    const name =
      this.teamName().trim() ||
      `${this.playerName(pick[0], false)} & ${this.playerName(pick[1], false)}`;
    const team: TournamentTeam = {
      id: crypto.randomUUID(),
      name,
      p1: pick[0],
      p2: pick[1],
    };
    this.teams.set([...this.teams(), team]);
    this.teamPick.set([]);
    this.teamName.set("");
  }

  removeTeam(id: string): void {
    this.teams.set(this.teams().filter((t) => t.id !== id));
  }

  // ── Submit ──────────────────────────────────────────────────────────────

  private buildInput(status: "draft" | "active"): CreateTournamentInput {
    const twoPhase = this.twoPhase();
    const playerIds = this.isTeam() ? [] : [...this.selectedIds()];
    // ELO balancing: snake-seed ELO-sorted players into boxes / seeded formats.
    const seatingBox = twoPhase && this.seatingFormat() === "beat-the-box";
    const seeded = this.seeded() || seatingBox;
    const needsEloSort =
      !this.isTeam() &&
      seeded &&
      (this.isBeatTheBox() || seatingBox);
    if (needsEloSort) {
      const ratings = new Map(
        this.players().map((player) => [player.id, player.rating]),
      );
      playerIds.sort((a, b) => (ratings.get(b) ?? 0) - (ratings.get(a) ?? 0));
    }
    return {
      name: this.tournamentName(),
      description: this.description(),
      format: this.format(),
      seatingFormat: twoPhase ? this.seatingFormat() : undefined,
      seatingRounds: twoPhase ? this.seatingRounds() : undefined,
      playerIds,
      teams: this.isTeam() ? this.teams() : undefined,
      courtNames: this.courtNames(),
      totalRounds: this.isRoundRobin()
        ? 0
        : twoPhase
          ? this.seatingRounds() + this.finalRounds()
          : this.totalRounds(),
      scoring: this.scoring(),
      bonus: this.showBonus() ? this.bonus() : undefined,
      seeded,
      status,
    };
  }

  async saveDraft(): Promise<void> {
    if (this.tournamentName().trim().length === 0) {
      this.error.set(this.i18n.t("err.draftName"));
      return;
    }
    this.submitting.set(true);
    this.error.set("");
    try {
      if (this.#draftId) {
        await this.#service.updateDraft(this.#draftId, this.buildInput("draft"));
      } else {
        await this.#service.createTournament(this.buildInput("draft"));
      }
      this.#router.navigate(["/"]);
    } catch (error) {
      this.error.set(
        error instanceof Error
          ? this.i18n.t(error.message)
          : this.i18n.t("common.error"),
      );
    } finally {
      this.submitting.set(false);
    }
  }

  async start(): Promise<void> {
    if (!this.canSubmit()) return;
    this.submitting.set(true);
    this.error.set("");
    try {
      let id: string;
      if (this.#draftId) {
        await this.#service.updateDraft(this.#draftId, this.buildInput("draft"));
        await this.#service.startTournament(this.#draftId);
        id = this.#draftId;
      } else {
        id = await this.#service.createTournament(this.buildInput("active"));
      }
      this.#router.navigate(["/tournament", id]);
    } catch (error) {
      this.error.set(
        error instanceof Error
          ? this.i18n.t(error.message)
          : this.i18n.t("common.error"),
      );
      this.submitting.set(false);
    }
  }
}
