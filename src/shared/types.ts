/**
 * Dino Dash — Shared Immutable Contracts & Helpers (PRD R1–R25, N3–N5)
 *
 * Pure, zero-DOM TypeScript module shared by `src/client` and `src/server`.
 * Do NOT import browser (`window`, `document`) or server-only modules here.
 */

// ---------------------------------------------------------------------------
// Core Grid, Coordinates, Directions, Tiles & Actions (R1, R2, R5)
// ---------------------------------------------------------------------------

export const GRID_SIZE = 8 as const;
export const GRID_COLS = 8 as const;
export const GRID_ROWS = 8 as const;
export const MAX_STEPS = 14 as const;
export const TWIG_ALERT_RADIUS = 2 as const;

/**
 * Zero-based board coordinate on the 8x8 park grid.
 * `x` is column (`0..7`, left to right); `y` is row (`0..7`, top to bottom).
 */
export interface Coord {
  readonly x: number;
  readonly y: number;
}

/** Stringified coordinate key (`"x,y"`) used in Redis `heat:{day}` hashes and lookups. */
export type TileCoordKey = `${number},${number}`;

export const DIRECTIONS = ['U', 'D', 'L', 'R'] as const;
export type Direction = (typeof DIRECTIONS)[number];

export const TILE_TYPES = [
  'ground',
  'rock',
  'fern',
  'twig',
  'start',
  'backpack',
  'helipad',
] as const;
export type TileType = (typeof TILE_TYPES)[number];

/**
 * Immutable 8x8 park grid in row-major order: `grid[y][x]`.
 * Must contain exactly 8 rows of 8 `TileType` cells.
 */
export type Grid = readonly (readonly TileType[])[];

export const ACTIONS = ['U', 'D', 'L', 'R', 'HIDE'] as const;
export type Action = (typeof ACTIONS)[number];

// ---------------------------------------------------------------------------
// Dinosaurs (R6, R7, BG §8.2–8.3)
// ---------------------------------------------------------------------------

export const DINO_KINDS = ['trex', 'raptor'] as const;
export type DinoKind = (typeof DINO_KINDS)[number];

/** Locked character names used in caught copy (BG §8, D2). */
export type DinoName = 'Big Rex' | 'Dot';

export interface DinoDefinition {
  readonly id: string;
  readonly kind: DinoKind;
  readonly name: DinoName;
  readonly patrol: readonly Coord[];
  readonly initialFacing: Direction;
}

export interface DinoRuntimeState {
  readonly id: string;
  readonly kind: DinoKind;
  readonly name: DinoName;
  readonly pos: Coord;
  readonly facing: Direction;
  readonly alertedByTwig: boolean;
  readonly visionTiles: readonly Coord[];
  readonly patrolIndex?: number;
}

/** Alias matching CHECKLIST H1 terminology. */
export type DinoState = DinoRuntimeState;

// ---------------------------------------------------------------------------
// Daily & Practice Park Definitions (R17–R19, R24, BG §11.6)
// ---------------------------------------------------------------------------

/** Weekday index: `0` = Monday .. `6` = Sunday (matches `weekdayMoods` in `tokens.ts`). */
export type WeekdayIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/** Special scheduled park events (e.g. bi-weekly extra-hard Sunday Safari with 2x points). */
export type SpecialEventKind = 'sunday_safari';

export interface LevelDefinition {
  readonly parkNumber: number;
  readonly weekday: WeekdayIndex;
  readonly par: number;
  readonly grid: Grid;
  readonly start: Coord;
  readonly backpack: Coord;
  readonly helipad: Coord;
  readonly dinos: readonly DinoDefinition[];
  readonly isPractice?: boolean;
  /** Present on special event days such as bi-weekly Sunday Safari. */
  readonly specialEvent?: SpecialEventKind;
  /** Points multiplier awarded on escape (2 on Sunday Safari, 1 otherwise). */
  readonly pointsMultiplier?: 1 | 2;
}

/** Alias matching CHECKLIST H1 terminology. */
export type Level = LevelDefinition;

export interface ArchiveParkSummary {
  readonly parkNumber: number;
  readonly dayKey: string;
  readonly weekday: WeekdayIndex;
  readonly par: number;
  readonly bestSteps?: number | null;
  readonly specialEvent?: SpecialEventKind;
  readonly pointsMultiplier?: 1 | 2;
}

// ---------------------------------------------------------------------------
// Simulation Trace & Outcome Contracts (R3–R8, R13–R14, BG §12.2)
// ---------------------------------------------------------------------------

export const CAUGHT_REASONS = [
  'cone',
  'same_tile',
  'head_on_swap',
  'out_of_steps',
] as const;
export type CaughtReason = (typeof CAUGHT_REASONS)[number];

export type RunOutcome = 'escaped' | 'caught';

export interface CaughtDetails {
  readonly reason: CaughtReason;
  /** 1-based step number (`1..MAX_STEPS`) when the ranger was caught or ran out of steps. */
  readonly step: number;
  /** Board coordinate where the ranger was caught (or ended when out of steps). */
  readonly tile: Coord;
  /** Catching dinosaur ID, or `null` when `reason === 'out_of_steps'`. */
  readonly dinoId: string | null;
  readonly dinoKind: DinoKind | null;
  readonly dinoName: DinoName | null;
}

/**
 * Rich per-step trace emitted by `sim.ts` following exact R3 resolution order:
 * 1. Player action (`playerBefore` -> `playerAfter`, `isHidden`, `pickedUpBackpack`)
 * 2. Twig noise (`triggeredTwig`, `alertedDinoIds` within 2 tiles turn to face twig)
 * 3. Dinosaurs move (`dinosBefore` -> `dinosAfter`)
 * 4. Caught check (`caught`)
 * 5. Win check (`escaped`)
 */
export interface StepTrace {
  /** 1-based step number (`1..MAX_STEPS`). */
  readonly step: number;
  readonly action: Action;
  readonly playerBefore: Coord;
  readonly playerAfter: Coord;
  readonly playerFacing: Direction;
  readonly hasBackpack: boolean;
  readonly isHidden: boolean;
  readonly pickedUpBackpack: boolean;
  readonly triggeredTwig: boolean;
  readonly alertedDinoIds: readonly string[];
  readonly dinosBefore: readonly DinoRuntimeState[];
  readonly dinosAfter: readonly DinoRuntimeState[];
  readonly caught: CaughtDetails | null;
  readonly escaped: boolean;
}

/** Alias matching CHECKLIST H1 terminology. */
export type StepResult = StepTrace;

export interface SimulationResult {
  readonly outcome: RunOutcome;
  readonly escaped: boolean;
  readonly stepsUsed: number;
  readonly hasBackpack: boolean;
  readonly playerPos: Coord;
  readonly playerFacing: Direction;
  readonly dinos: readonly DinoRuntimeState[];
  readonly steps: readonly StepTrace[];
  readonly caught: CaughtDetails | null;
}

// ---------------------------------------------------------------------------
// Client <-> Server API DTOs (R20–R24, N3, N5, N6)
// ---------------------------------------------------------------------------

export type AttemptHistoryEntry = 'caught' | 'escaped';

export interface UserDailyProgress {
  /** True once the player has completed at least one run today (unlocks Heatmap per R21). */
  readonly hasPlayedToday: boolean;
  readonly attemptsCount: number;
  readonly catchesCount: number;
  readonly escaped: boolean;
  readonly bestSteps: number | null;
  readonly rank: number | null;
  readonly streak: number;
  /** Ordered outcomes of runs on this park (drives `🟥🟥🟥🟩` share line). */
  readonly attemptHistory: readonly AttemptHistoryEntry[];
  /** Tiles where this player got caught today (drives `pack-500` "You" ring on heatmap). */
  readonly catchTiles: readonly Coord[];
  /** Points earned on today's park (doubled on Sunday Safari). */
  readonly pointsEarned?: number;
  /** Cumulative Ranger Points across all daily parks. */
  readonly totalPoints?: number;
}

export interface DailyStateResponse {
  readonly dayKey: string;
  readonly level: LevelDefinition;
  readonly isPractice: boolean;
  readonly username: string | null;
  readonly snoovatarUrl?: string;
  /** Omit or ignore when 0/unavailable — UI must never render "0 rangers" (BG §11.3, N6). */
  readonly dailyPlayerCount?: number;
  readonly userProgress: UserDailyProgress;
  readonly canPostComment: boolean;
  readonly archiveParks?: readonly ArchiveParkSummary[];
}

/**
 * Anti-tamper run submission payload (N3, N5):
 * Sends ONLY the planned action sequence (`1..14` moves) and optional park target.
 * NEVER include or trust client-claimed step counts, win flags, or scores.
 */
export interface SubmitRunRequest {
  readonly moves: readonly Action[];
  readonly parkNumber?: number;
  readonly isPractice?: boolean;
}

export interface SubmitRunResponse {
  readonly dayKey: string;
  readonly parkNumber: number;
  readonly isPractice: boolean;
  readonly result: SimulationResult;
  readonly userProgress: UserDailyProgress;
  readonly flairUpdated?: boolean;
}

export interface LeaderboardEntry {
  readonly rank: number;
  readonly username: string;
  readonly steps: number;
  readonly par: number;
  readonly completedAtMs?: number;
  readonly snoovatarUrl?: string;
  readonly isCurrentUser?: boolean;
}

export interface LeaderboardResponse {
  readonly dayKey: string;
  readonly parkNumber: number;
  readonly par: number;
  readonly entries: readonly LeaderboardEntry[];
  readonly userEntry: LeaderboardEntry | null;
  readonly totalEscapes: number;
}

export interface MonthlyLeaderboardEntry {
  readonly rank: number;
  readonly username: string;
  readonly points: number;
  readonly snoovatarUrl?: string;
  readonly isCurrentUser?: boolean;
}

export interface MonthlyLeaderboardResponse {
  readonly monthKey: string;
  readonly monthLabel: string;
  readonly entries: readonly MonthlyLeaderboardEntry[];
  readonly userEntry: MonthlyLeaderboardEntry | null;
  readonly totalRangers: number;
}

export interface HeatmapResponse {
  readonly dayKey: string;
  readonly parkNumber: number;
  /** Map of `"x,y"` board coordinates to catch counts (`heat:{day}`). */
  readonly tileCounts: Readonly<Record<TileCoordKey, number>>;
  readonly totalCatches: number;
  readonly userCatchTiles: readonly Coord[];
}

export interface ShareCommentRequest {
  /** Optional park number; defaults to today's park. Server formats text from verified Redis stats. */
  readonly parkNumber?: number;
}

export interface ShareCommentResponse {
  readonly posted: boolean;
  readonly canPostComment: boolean;
  readonly useClipboardFallback: boolean;
  /** Spoiler-free two-line share card formatted from server-verified run stats (BG §15.2). */
  readonly shareText: string;
  readonly commentId?: string;
  readonly message?: string;
}

export interface ApiErrorResponse {
  readonly status: 'error';
  readonly code: string;
  readonly message: string;
}

export interface ApiContracts {
  readonly dailyState: DailyStateResponse;
  readonly submitRunRequest: SubmitRunRequest;
  readonly submitRunResponse: SubmitRunResponse;
  readonly leaderboard: LeaderboardResponse;
  readonly monthlyLeaderboard: MonthlyLeaderboardResponse;
  readonly heatmap: HeatmapResponse;
  readonly shareCommentRequest: ShareCommentRequest;
  readonly shareCommentResponse: ShareCommentResponse;
  readonly error: ApiErrorResponse;
}

// ---------------------------------------------------------------------------
// Redis Key Builders (`lb:{day}`, `mlb:{month}`, `heat:{day}`, `best:{day}:{user}`, `streak:{user}`, `pts:{user}`)
// ---------------------------------------------------------------------------

export type LeaderboardRedisKey = `lb:${string}`;
export type MonthlyLeaderboardRedisKey = `mlb:${string}`;
export type HeatmapRedisKey = `heat:${string}`;
export type UserBestRedisKey = `best:${string}:${string}`;
export type UserStreakRedisKey = `streak:${string}`;
export type UserPointsRedisKey = `pts:${string}`;

export const lbKey = (day: string): LeaderboardRedisKey => `lb:${day}`;
export const monthlyLbKey = (month: string): MonthlyLeaderboardRedisKey =>
  `mlb:${month}`;
export const heatKey = (day: string): HeatmapRedisKey => `heat:${day}`;
export const bestKey = (day: string, user: string): UserBestRedisKey =>
  `best:${day}:${user}`;
export const streakKey = (user: string): UserStreakRedisKey =>
  `streak:${user}`;
export const pointsKey = (user: string): UserPointsRedisKey =>
  `pts:${user}`;

export const redisKeys = {
  lb: lbKey,
  monthlyLb: monthlyLbKey,
  heat: heatKey,
  best: bestKey,
  streak: streakKey,
  points: pointsKey,
} as const;

// ---------------------------------------------------------------------------
// Pure Validation & Formatting Helpers (Client + Server)
// ---------------------------------------------------------------------------

export function isDirection(value: unknown): value is Direction {
  return (
    typeof value === 'string' &&
    (DIRECTIONS as readonly string[]).includes(value)
  );
}

export function isTileType(value: unknown): value is TileType {
  return (
    typeof value === 'string' &&
    (TILE_TYPES as readonly string[]).includes(value)
  );
}

export function isAction(value: unknown): value is Action {
  return (
    typeof value === 'string' && (ACTIONS as readonly string[]).includes(value)
  );
}

/**
 * Validates an untrusted move list payload (N5):
 * must be an array of `1..MAX_STEPS` valid `Action` items.
 */
export function isValidMoveList(moves: unknown): moves is readonly Action[] {
  return (
    Array.isArray(moves) &&
    moves.length >= 1 &&
    moves.length <= MAX_STEPS &&
    moves.every(isAction)
  );
}

export function isInBounds(coord: Coord): boolean {
  return (
    Number.isInteger(coord.x) &&
    Number.isInteger(coord.y) &&
    coord.x >= 0 &&
    coord.x < GRID_COLS &&
    coord.y >= 0 &&
    coord.y < GRID_ROWS
  );
}

export function coordsEqual(a: Coord, b: Coord): boolean {
  return a.x === b.x && a.y === b.y;
}

export function toCoordKey(coord: Coord): TileCoordKey {
  return `${coord.x},${coord.y}`;
}

export function parseCoordKey(key: string): Coord | null {
  const parts = key.split(',');
  if (parts.length !== 2) return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  const coord: Coord = { x, y };
  return isInBounds(coord) ? coord : null;
}

/** Formats a UTC `Date` into deterministic `YYYY-MM-DD` day key (R17, D9). */
export function formatUtcDayKey(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

/** Zero-pads a park number to 3 digits (`14` -> `"014"`, BG §3.2). */
export function formatParkNumber(parkNumber: number): string {
  return String(Math.max(0, Math.trunc(parkNumber))).padStart(3, '0');
}
