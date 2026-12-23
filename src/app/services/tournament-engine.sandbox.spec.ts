import { DEFAULT_SCORING, type ScoringMethod, type TournamentMatch } from "../models/padel.model";
import { sharedCourtRecord, simulateMatchScore, validateScore } from "./tournament-engine";

const match: TournamentMatch = { id: "m", courtIndex: 0, a1: "a", a2: "b", b1: "c", b2: "d" };

describe("Sandbox results", () => {
  it("counts partners and opponents together and ignores unplayed matches", () => {
    const scored = { ...match, score1: 12, score2: 12 };
    expect(sharedCourtRecord([
      { index: 0, completed: true, matches: { m: scored } },
      { index: 1, completed: false, matches: { m: { ...scored, a2: "e", b1: "b", b2: "f" } } },
      { index: 2, completed: false, matches: { m: match } },
    ])).toEqual({ court: { rounds: 2, pairs: 1 }, partner: { rounds: 1, pairs: 4 } });
  });

  it("counts the same partnership even when the players switch sides and order", () => {
    const scored = { ...match, score1: 12, score2: 12 };
    expect(sharedCourtRecord([
      { index: 0, completed: true, matches: { m: scored } },
      { index: 1, completed: false, matches: { m: { ...scored, a1: "e", a2: "f", b1: "b", b2: "a" } } },
    ]).partner).toEqual({ rounds: 2, pairs: 1 });
  });

  it("favours the stronger side given the same point draws", () => {
    const strong = { power: 9, agility: 9, stamina: 9, control: 9, strategy: 9 };
    for (const [player, expected] of [["a", 24], ["d", 0]] as const) {
      const result = simulateMatchScore(match, new Map([[player, strong]]), DEFAULT_SCORING, "americano", () => 0.5);
      expect(result.score1).toBe(expected);
    }
  });

  it("favours two extra control points over four extra points in every other skill", () => {
    const skills = new Map([
      ["a", { control: 7, power: 5, agility: 5, stamina: 5, strategy: 5 }],
      ["c", { control: 5, power: 9, agility: 9, stamina: 9, strategy: 9 }],
    ]);
    const result = simulateMatchScore(match, skills, DEFAULT_SCORING, "americano", () => 0.5);
    expect(result.score1).toBeGreaterThan(result.score2);
  });

  it("generates legal KotH results for all scoring methods", () => {
    const methods: Array<ScoringMethod> = ["fixed-points", "first-to", "games-sets", "timed"];
    for (const method of methods) {
      const scoring = { ...DEFAULT_SCORING, method, winByTwo: true, setsToWin: 2 };
      let i = 0;
      const result = simulateMatchScore(match, new Map(), scoring, "king-of-the-hill", () => [0.2, 0.8, 0.3][i++ % 3]);
      expect(validateScore(result.score1, result.score2, scoring, "king-of-the-hill").valid).toBeTrue();
      if (method === "games-sets") expect(Math.max(result.score1, result.score2)).toBe(2);
    }
  });
});