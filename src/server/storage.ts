/**
 * Dino Dash — Injectable Server Storage, Leaderboard Ranking & Streak Persistence
 * (PRD R20–R24, N3, N6, BRANDGUIDELINE §16.1–16.2)
 */

import {
  bestKey,
  coordsEqual,
  formatParkNumber,
  heatKey,
  isInBounds,
  lbKey,
  monthlyLbKey,
  pointsKey,
  streakKey,
  toCoordKey,
  type AttemptHistoryEntry,
  type Coord,
  type LevelDefinition,
  type MonthlyLeaderboardEntry,
  type MonthlyLeaderboardResponse,
  type SimulationResult,
  type UserDailyProgress,
} from '../shared/types';
import { formatMonthLabel, monthKeyFromDayKey } from '../shared/daily';
import { calculateEscapePoints, getLevelPointsMultiplier } from '../shared/scoring';
import { isSafePartialRun } from '../shared/sim';

// ---------------------------------------------------------------------------
// Injectable Runtime Ports (Compatible with `@devvit/web/server` & Vitest Mocks)
// ---------------------------------------------------------------------------

export interface ZRangeByOptions {
  readonly reverse?: boolean;
  readonly by: 'score' | 'lex' | 'rank';
  readonly limit?: {
    readonly offset: number;
    readonly count: number;
  };
}

export interface ZMemberEntry {
  readonly member: string;
  readonly score: number;
}

export interface RedisLike {
  get(key: string): Promise<string | undefined>;
  set(key: string, value: string): Promise<unknown>;
  incrBy(key: string, value: number): Promise<number>;
  expire(key: string, seconds: number): Promise<void>;
  zAdd(key: string, ...members: ZMemberEntry[]): Promise<number>;
  zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: ZRangeByOptions,
  ): Promise<ZMemberEntry[]>;
  zScore(key: string, member: string): Promise<number | undefined>;
  zRank(key: string, member: string): Promise<number | undefined>;
  zCard(key: string): Promise<number>;
  hIncrBy(key: string, field: string, value: number): Promise<number>;
  hGetAll(key: string): Promise<Record<string, string>>;
  hSet(key: string, fieldValues: { [field: string]: string }): Promise<number>;
  watch(...keys: string[]): Promise<RedisTxLike>;
}

/** The subset of Devvit's `TxClientLike` used for optimistic (WATCH/MULTI/EXEC) transactions. */
export interface RedisTxLike {
  multi(): Promise<void>;
  set(key: string, value: string): Promise<unknown>;
  zAdd(key: string, ...members: ZMemberEntry[]): Promise<unknown>;
  zIncrBy(key: string, member: string, value: number): Promise<unknown>;
  hIncrBy(key: string, field: string, value: number): Promise<unknown>;
  expire(key: string, seconds: number): Promise<unknown>;
  /** Null or empty when a watched key changed and the transaction was aborted. */
  exec(): Promise<unknown[] | null>;
  unwatch(): Promise<unknown>;
}

/** `avatars:{day}` hash of username → snoovatar URL ('' = none), filled on escape for the leaderboard. */
export function avatarsKey(dayKey: string): string {
  return `avatars:${dayKey}`;
}

/** `mavatars:{YYYY-MM}` hash of username → snoovatar URL for monthly standings. */
export function monthlyAvatarsKey(monthKey: string): string {
  return `mavatars:${monthKey}`;
}

/** `monthly_posted:{YYYY-MM}` idempotency marker so the 1st-of-month recap posts at most once. */
export function monthlyPostedKey(monthKey: string): string {
  return `monthly_posted:${monthKey}`;
}

export interface RedditLike {
  getCurrentUsername(): Promise<string | undefined>;
  getSnoovatarUrl(username: string): Promise<string | undefined>;
  setUserFlair(options: {
    subredditName: string;
    username: string;
    text?: string;
  }): Promise<void>;
  submitComment(options: {
    id: `t3_${string}`;
    text: string;
    runAs?: 'USER' | 'APP';
  }): Promise<{ readonly id: string }>;
  submitCustomPost(options: {
    subredditName?: string;
    title: string;
  }): Promise<{ readonly id: string }>;
  submitPost(options: {
    subredditName: string;
    title: string;
    text: string;
  }): Promise<{ readonly id: string }>;
}

export interface ServerContextLike {
  readonly postId?: string;
  readonly subredditName?: string;
}

export interface StreakRecord {
  readonly count: number;
  readonly lastDayKey: string;
}

export const SCORE_TIMESTAMP_DIVISOR = 1e15 as const;

/** Bounded per-user daily attempt history stored in Redis (`best:{day}:{user}`). */
export const MAX_ATTEMPT_HISTORY = 50 as const;
export const RECORD_RUN_MAX_TX_ATTEMPTS = 5;
/** Per-day keys outlive their UTC day, then clean themselves up. */
export const DAILY_KEY_TTL_SECONDS = 8 * 86_400;
/** Per-month keys live ~65 days so the previous month stays available on the 1st and beyond. */
export const MONTHLY_KEY_TTL_SECONDS = 65 * 86_400;

/** Per-user `POST /api/run` rate-limit ceiling and window (fail-open on Redis error). */
export const RUN_RATE_LIMIT_MAX_PER_MINUTE = 30 as const;
export const RUN_RATE_LIMIT_WINDOW_SECONDS = 60 as const;

export const EMPTY_PROGRESS: UserDailyProgress = {
  hasPlayedToday: false,
  attemptsCount: 0,
  catchesCount: 0,
  escaped: false,
  bestSteps: null,
  rank: null,
  streak: 0,
  attemptHistory: [],
  catchTiles: [],
};

// ---------------------------------------------------------------------------
// Composite Score & Competition Ranking Helpers (BG §16.2)
// ---------------------------------------------------------------------------

/**
 * Encodes `steps` and `completedAtMs` into a single sorted-set score:
 * `steps + completedAtMs / 1e15` so fewer steps win and ties sort by earliest finish.
 */
export function encodeLeaderboardScore(
  steps: number,
  completedAtMs: number,
): number {
  const cleanSteps = Math.max(1, Math.trunc(steps));
  const cleanTime = Math.max(0, Math.trunc(completedAtMs));
  return cleanSteps + cleanTime / SCORE_TIMESTAMP_DIVISOR;
}

/**
 * Decodes integer `steps` and optional `completedAtMs` from a composite sorted-set score.
 */
export function decodeLeaderboardScore(score: number): {
  readonly steps: number;
  readonly completedAtMs?: number;
} {
  const steps = Math.max(1, Math.floor(score));
  const fractional = score - steps;
  if (fractional > 0) {
    const completedAtMs = Math.round(fractional * SCORE_TIMESTAMP_DIVISOR);
    if (Number.isFinite(completedAtMs) && completedAtMs > 0) {
      return { steps, completedAtMs };
    }
  }
  return { steps };
}

export interface RankedRawEntry {
  readonly member: string;
  readonly steps: number;
  readonly completedAtMs?: number;
  readonly rank: number;
}

/**
 * Applies standard competition ranking (`1, 2, 2, 4`) to sorted leaderboard items (BG §16.2):
 * players with identical step counts share the same rank number, ordered by who finished first.
 */
export function assignCompetitionRanks(
  rawEntries: readonly ZMemberEntry[],
): RankedRawEntry[] {
  let prevSteps: number | null = null;
  let prevRank = 1;

  return rawEntries.map((item, idx) => {
    const { steps, completedAtMs } = decodeLeaderboardScore(item.score);
    const rank =
      prevSteps !== null && steps === prevSteps ? prevRank : idx + 1;
    prevSteps = steps;
    prevRank = rank;

    return {
      member: item.member,
      steps,
      ...(completedAtMs !== undefined ? { completedAtMs } : {}),
      rank,
    };
  });
}

/**
 * Computes standard competition rank for `steps` in `lb:{day}`: 1 + number of players with fewer steps.
 * Scores are `steps + time/1e15`, so the first member scoring in [steps, steps + 0.5] is the earliest
 * player tied on `steps`, and its 0-based zRank is exactly the count of strictly better players.
 * Two small calls regardless of leaderboard size.
 */
export async function computeCompetitionRank(
  redis: RedisLike,
  dayKey: string,
  steps: number,
  zRankFallback?: number,
): Promise<number> {
  const cleanSteps = Math.max(1, Math.trunc(steps));
  const fallback = zRankFallback !== undefined ? zRankFallback + 1 : 1;

  try {
    const [firstTied] = await redis.zRange(lbKey(dayKey), cleanSteps, cleanSteps + 0.5, {
      by: 'score',
      limit: { offset: 0, count: 1 },
    });
    if (!firstTied) return fallback;
    const strictlyBetter = await redis.zRank(lbKey(dayKey), firstTied.member);
    return strictlyBetter !== undefined ? strictlyBetter + 1 : fallback;
  } catch {
    return fallback;
  }
}

export interface RankedMonthlyRawEntry {
  readonly member: string;
  readonly points: number;
  readonly rank: number;
}

/**
 * Applies standard competition ranking (`1, 1, 3`) to descending monthly points entries.
 */
export function assignMonthlyCompetitionRanks(
  rawEntries: readonly ZMemberEntry[],
): RankedMonthlyRawEntry[] {
  let prevPoints: number | null = null;
  let prevRank = 1;

  return rawEntries.map((item, idx) => {
    const points = Math.max(0, Math.round(item.score));
    const rank =
      prevPoints !== null && points === prevPoints ? prevRank : idx + 1;
    prevPoints = points;
    prevRank = rank;
    return { member: item.member, points, rank };
  });
}

/**
 * Computes standard competition rank for `points` in `mlb:{month}` (highest points = #1):
 * `1 + count(members with score > points)`. Uses an ascending score range `[points + 0.5, +inf]`
 * so it needs only 2 O(log N) calls without relying on `ZREVRANGEBYSCORE`.
 */
export async function computeMonthlyCompetitionRank(
  redis: RedisLike,
  monthKey: string,
  points: number,
  totalRangers: number,
  ascZRankFallback?: number,
): Promise<number> {
  const cleanPoints = Math.max(0, Math.round(points));
  const fallback =
    ascZRankFallback !== undefined
      ? Math.max(1, totalRangers - ascZRankFallback)
      : 1;

  try {
    const [firstHigher] = await redis.zRange(
      monthlyLbKey(monthKey),
      cleanPoints + 0.5,
      '+inf',
      {
        by: 'score',
        limit: { offset: 0, count: 1 },
      },
    );
    if (!firstHigher) return 1;
    const firstHigherAscRank = await redis.zRank(
      monthlyLbKey(monthKey),
      firstHigher.member,
    );
    if (firstHigherAscRank === undefined) return fallback;
    return Math.max(1, totalRangers - firstHigherAscRank + 1);
  } catch {
    return fallback;
  }
}

/**
 * Reads Top 10 monthly Ranger Points standings + optional pinned current user row for `monthKey`.
 */
export async function readMonthlyLeaderboard(params: {
  readonly redis: RedisLike;
  readonly reddit: RedditLike;
  readonly monthKey: string;
  readonly currentUsername: string | null;
  readonly includeAvatars?: boolean;
}): Promise<MonthlyLeaderboardResponse> {
  const { redis, reddit, monthKey, currentUsername, includeAvatars = true } = params;
  const key = monthlyLbKey(monthKey);

  const [rawTop, totalRangers, storedAvatars] = await Promise.all([
    redis.zRange(key, 0, 9, { by: 'rank', reverse: true }),
    redis.zCard(key),
    includeAvatars
      ? redis.hGetAll(monthlyAvatarsKey(monthKey)).catch((): Record<string, string> => ({}))
      : Promise.resolve({} as Record<string, string>),
  ]);

  const avatarFor = async (member: string): Promise<string | undefined> => {
    if (!includeAvatars) return undefined;
    return member in storedAvatars
      ? storedAvatars[member] || undefined
      : safeGetSnoovatar(reddit, member);
  };

  const rankedTop = assignMonthlyCompetitionRanks(rawTop);

  const entries: MonthlyLeaderboardEntry[] = await Promise.all(
    rankedTop.map(async (item) => {
      const snoovatarUrl = await avatarFor(item.member);
      return {
        rank: item.rank,
        username: item.member,
        points: item.points,
        ...(snoovatarUrl ? { snoovatarUrl } : {}),
        ...(currentUsername === item.member ? { isCurrentUser: true } : {}),
      };
    }),
  );

  let userEntry: MonthlyLeaderboardEntry | null =
    entries.find((entry) => entry.isCurrentUser) ?? null;

  if (!userEntry && currentUsername) {
    const [userScore, userAscRank] = await Promise.all([
      redis.zScore(key, currentUsername),
      redis.zRank(key, currentUsername),
    ]);

    if (userScore !== undefined) {
      const points = Math.max(0, Math.round(userScore));
      const lastTop = rankedTop[rankedTop.length - 1];
      const rank =
        lastTop && lastTop.points === points
          ? lastTop.rank
          : await computeMonthlyCompetitionRank(
              redis,
              monthKey,
              points,
              totalRangers,
              userAscRank,
            );
      const snoovatarUrl = await avatarFor(currentUsername);
      userEntry = {
        rank,
        username: currentUsername,
        points,
        ...(snoovatarUrl ? { snoovatarUrl } : {}),
        isCurrentUser: true,
      };
    }
  }

  return {
    monthKey,
    monthLabel: formatMonthLabel(monthKey),
    entries,
    userEntry,
    totalRangers,
  };
}

// ---------------------------------------------------------------------------
// Streak Calculation Helpers (PRD R23)
// ---------------------------------------------------------------------------

export function parseStreakRecord(
  raw: string | undefined,
): StreakRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StreakRecord>;
    if (
      typeof parsed.count === 'number' &&
      Number.isFinite(parsed.count) &&
      parsed.count > 0 &&
      typeof parsed.lastDayKey === 'string' &&
      parsed.lastDayKey.length > 0
    ) {
      return {
        count: Math.trunc(parsed.count),
        lastDayKey: parsed.lastDayKey,
      };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Returns the user's active streak count on `dayKey`:
 * preserved if their last escape was today (`dayKey`) or yesterday (`yesterdayKey`), else `0`.
 */
export function computeActiveStreak(
  stored: StreakRecord | null,
  dayKey: string,
  yesterdayKey: string,
): number {
  if (!stored || stored.count <= 0) {
    return 0;
  }
  if (stored.lastDayKey === dayKey || stored.lastDayKey === yesterdayKey) {
    return stored.count;
  }
  return 0;
}

/**
 * Computes updated `StreakRecord` upon a verified daily escape:
 * - `lastDayKey === dayKey` -> keep `count` (same-day replay)
 * - `lastDayKey === yesterdayKey` -> `count + 1` (consecutive UTC day)
 * - otherwise -> `1` (first escape or reset after skipped day)
 */
export function computeNextEscapeStreak(
  stored: StreakRecord | null,
  dayKey: string,
  yesterdayKey: string,
): StreakRecord {
  if (stored && stored.count > 0) {
    if (stored.lastDayKey === dayKey) {
      return { count: stored.count, lastDayKey: dayKey };
    }
    if (stored.lastDayKey === yesterdayKey) {
      return { count: stored.count + 1, lastDayKey: dayKey };
    }
  }
  return { count: 1, lastDayKey: dayKey };
}

// ---------------------------------------------------------------------------
// Safe Reddit & Redis Readers
// ---------------------------------------------------------------------------

export async function safeGetUsername(
  reddit: RedditLike,
): Promise<string | null> {
  try {
    const username = await reddit.getCurrentUsername();
    return username && username.trim().length > 0 ? username : null;
  } catch {
    return null;
  }
}

export async function safeGetSnoovatar(
  reddit: RedditLike,
  username: string | null,
): Promise<string | undefined> {
  if (!username) return undefined;
  try {
    const url = await reddit.getSnoovatarUrl(username);
    return url && url.trim().length > 0 ? url : undefined;
  } catch {
    return undefined;
  }
}

function sanitizeAttemptHistory(raw: unknown): AttemptHistoryEntry[] {
  if (!Array.isArray(raw)) return [];
  const valid = raw.filter(
    (item): item is AttemptHistoryEntry =>
      item === 'caught' || item === 'escaped',
  );
  return valid.length > MAX_ATTEMPT_HISTORY
    ? valid.slice(-MAX_ATTEMPT_HISTORY)
    : valid;
}

export interface RunRateLimitResult {
  readonly allowed: boolean;
  readonly count: number;
  readonly limit: number;
  readonly retryAfterSeconds: number;
}

/**
 * Lightweight per-user per-minute rate limit for `POST /api/run`.
 * Uses Devvit Redis `incrBy` + `expire` and fails OPEN if Redis errors so outages never block gameplay (N6).
 */
export async function checkRunRateLimit(
  redis: RedisLike,
  username: string | null,
  nowMs: number,
): Promise<RunRateLimitResult> {
  const windowMs = RUN_RATE_LIMIT_WINDOW_SECONDS * 1000;
  const cleanNow = Math.max(0, Math.trunc(nowMs));
  const bucket = Math.floor(cleanNow / windowMs);
  const userScope = username && username.trim().length > 0 ? username : 'anon';
  const key = `ratelimit:run:${userScope}:${bucket}`;
  const retryAfterSeconds = Math.max(
    1,
    Math.ceil(((bucket + 1) * windowMs - cleanNow) / 1000),
  );

  try {
    const count = await redis.incrBy(key, 1);
    if (count === 1) {
      await redis.expire(key, RUN_RATE_LIMIT_WINDOW_SECONDS * 2);
    }

    if (count > RUN_RATE_LIMIT_MAX_PER_MINUTE) {
      return {
        allowed: false,
        count,
        limit: RUN_RATE_LIMIT_MAX_PER_MINUTE,
        retryAfterSeconds,
      };
    }

    return {
      allowed: true,
      count,
      limit: RUN_RATE_LIMIT_MAX_PER_MINUTE,
      retryAfterSeconds: 0,
    };
  } catch {
    return {
      allowed: true,
      count: 0,
      limit: RUN_RATE_LIMIT_MAX_PER_MINUTE,
      retryAfterSeconds: 0,
    };
  }
}

function sanitizeCatchTiles(raw: unknown): Coord[] {
  if (!Array.isArray(raw)) return [];
  const unique: Coord[] = [];
  for (const item of raw) {
    if (
      item &&
      typeof item === 'object' &&
      typeof (item as Coord).x === 'number' &&
      typeof (item as Coord).y === 'number'
    ) {
      const coord: Coord = {
        x: Math.trunc((item as Coord).x),
        y: Math.trunc((item as Coord).y),
      };
      if (isInBounds(coord) && !unique.some((existing) => coordsEqual(existing, coord))) {
        unique.push(coord);
      }
    }
  }
  return unique;
}

function parseNonNegativeInt(raw: string | undefined): number {
  if (!raw) return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export async function safeReadUserProgress(
  redis: RedisLike,
  dayKey: string,
  yesterdayKey: string,
  username: string | null,
  options: { readonly withRank?: boolean } = {},
): Promise<UserDailyProgress> {
  if (!username) return EMPTY_PROGRESS;

  try {
    const [rawBest, rawStreak, rawPoints] = await Promise.all([
      redis.get(bestKey(dayKey, username)),
      redis.get(streakKey(username)),
      redis.get(pointsKey(username)),
    ]);

    const activeStreak = computeActiveStreak(
      parseStreakRecord(rawStreak),
      dayKey,
      yesterdayKey,
    );
    const totalPoints = parseNonNegativeInt(rawPoints);

    if (!rawBest) {
      return {
        ...EMPTY_PROGRESS,
        streak: activeStreak,
        ...(totalPoints > 0 ? { totalPoints } : {}),
      };
    }

    const parsed = JSON.parse(rawBest) as Partial<UserDailyProgress>;
    const escaped = Boolean(parsed.escaped);
    const bestSteps =
      typeof parsed.bestSteps === 'number' && Number.isFinite(parsed.bestSteps)
        ? Math.trunc(parsed.bestSteps)
        : null;
    const pointsEarned =
      typeof parsed.pointsEarned === 'number' &&
      Number.isFinite(parsed.pointsEarned) &&
      parsed.pointsEarned > 0
        ? Math.trunc(parsed.pointsEarned)
        : 0;

    let rank =
      typeof parsed.rank === 'number' && Number.isFinite(parsed.rank)
        ? Math.trunc(parsed.rank)
        : null;

    if (escaped && bestSteps !== null && options.withRank !== false) {
      rank = await computeCompetitionRank(
        redis,
        dayKey,
        bestSteps,
        rank !== null ? rank - 1 : undefined,
      );
    }

    return {
      hasPlayedToday: Boolean(parsed.hasPlayedToday),
      attemptsCount:
        typeof parsed.attemptsCount === 'number' &&
        Number.isFinite(parsed.attemptsCount)
          ? Math.max(0, Math.trunc(parsed.attemptsCount))
          : 0,
      catchesCount:
        typeof parsed.catchesCount === 'number' &&
        Number.isFinite(parsed.catchesCount)
          ? Math.max(0, Math.trunc(parsed.catchesCount))
          : 0,
      escaped,
      bestSteps,
      rank,
      streak: activeStreak,
      attemptHistory: sanitizeAttemptHistory(parsed.attemptHistory),
      catchTiles: sanitizeCatchTiles(parsed.catchTiles),
      ...(pointsEarned > 0 ? { pointsEarned } : {}),
      ...(totalPoints > 0 ? { totalPoints } : {}),
    };
  } catch {
    return EMPTY_PROGRESS;
  }
}

// ---------------------------------------------------------------------------
// Daily Run Persistence & Non-Fatal Flair Update (PRD R20–R23, N6)
// ---------------------------------------------------------------------------

export function synthesizeEphemeralProgress(
  result: SimulationResult,
): UserDailyProgress {
  const safe = isSafePartialRun(result);
  const dinoCatchTile =
    result.caught && result.caught.reason !== 'out_of_steps'
      ? [result.caught.tile]
      : [];

  return {
    hasPlayedToday: true,
    attemptsCount: 1,
    catchesCount: result.escaped || safe ? 0 : 1,
    escaped: result.escaped,
    bestSteps: result.escaped ? result.stepsUsed : null,
    rank: null,
    streak: 0,
    attemptHistory: safe ? [] : [result.escaped ? 'escaped' : 'caught'],
    catchTiles: dinoCatchTile,
  };
}

export interface RecordDailyRunParams {
  readonly redis: RedisLike;
  readonly reddit: RedditLike;
  readonly subredditName?: string;
  readonly dayKey: string;
  readonly yesterdayKey: string;
  readonly nowMs: number;
  readonly username: string | null;
  readonly todayLevel: LevelDefinition;
  readonly result: SimulationResult;
}

export interface RecordDailyRunResult {
  readonly userProgress: UserDailyProgress;
  readonly flairUpdated?: boolean;
}

export async function recordDailyRunInRedis(
  params: RecordDailyRunParams,
): Promise<RecordDailyRunResult> {
  const {
    redis,
    reddit,
    subredditName,
    dayKey,
    yesterdayKey,
    nowMs,
    username,
    todayLevel,
    result,
  } = params;

  if (!username) {
    return {
      userProgress: synthesizeEphemeralProgress(result),
    };
  }

  try {
    const best = bestKey(dayKey, username);
    // Optimistic transaction: concurrent runs (two tabs, rewind + re-run) retry instead of
    // clobbering each other's attempts, best steps or leaderboard score.
    for (let attempt = 0; attempt < RECORD_RUN_MAX_TX_ATTEMPTS; attempt += 1) {
      const tx = await redis.watch(best);
      let rawStreak: string | undefined;
      let rawPoints: string | undefined;
      let prevParsed: Partial<UserDailyProgress> | null;
      try {
        let rawBest: string | undefined;
        [rawBest, rawStreak, rawPoints] = await Promise.all([
          redis.get(best),
          redis.get(streakKey(username)),
          redis.get(pointsKey(username)),
        ]);
        prevParsed = rawBest ? (JSON.parse(rawBest) as Partial<UserDailyProgress>) : null;
      } catch (error) {
        // Close the WATCH now instead of leaving it open until Devvit times it out.
        await tx.unwatch().catch(() => undefined);
        throw error;
      }

      const storedStreak = parseStreakRecord(rawStreak);
      const prevTotalPoints = parseNonNegativeInt(rawPoints);
      const prevPointsEarned =
        prevParsed &&
        typeof prevParsed.pointsEarned === 'number' &&
        Number.isFinite(prevParsed.pointsEarned) &&
        prevParsed.pointsEarned > 0
          ? Math.trunc(prevParsed.pointsEarned)
          : 0;

      const prevAttempts =
        prevParsed &&
        typeof prevParsed.attemptsCount === 'number' &&
        Number.isFinite(prevParsed.attemptsCount)
          ? Math.max(0, Math.trunc(prevParsed.attemptsCount))
          : 0;
      const prevCatches =
        prevParsed &&
        typeof prevParsed.catchesCount === 'number' &&
        Number.isFinite(prevParsed.catchesCount)
          ? Math.max(0, Math.trunc(prevParsed.catchesCount))
          : 0;
      const prevEscaped = Boolean(prevParsed?.escaped);
      const prevBestSteps =
        prevParsed &&
        typeof prevParsed.bestSteps === 'number' &&
        Number.isFinite(prevParsed.bestSteps)
          ? Math.trunc(prevParsed.bestSteps)
          : null;
      const prevRank =
        prevParsed &&
        typeof prevParsed.rank === 'number' &&
        Number.isFinite(prevParsed.rank)
          ? Math.trunc(prevParsed.rank)
          : null;
      const attemptHistory = sanitizeAttemptHistory(prevParsed?.attemptHistory);
      const catchTiles = sanitizeCatchTiles(prevParsed?.catchTiles);

      const attemptsCount = prevAttempts + 1;
      let catchesCount = prevCatches;
      let escaped = prevEscaped;
      let bestSteps = prevBestSteps;
      let streak = computeActiveStreak(storedStreak, dayKey, yesterdayKey);
      let newLeaderboardScore: number | null = null;
      let nextStreakRecord: StreakRecord | null = null;
      let newHeatTile: string | null = null;
      let pointsEarned = prevPointsEarned;
      let nextTotalPoints = prevTotalPoints;
      let pointsDelta = 0;

      if (result.escaped) {
        escaped = true;
        attemptHistory.push('escaped');
        if (bestSteps === null || result.stepsUsed < bestSteps) {
          bestSteps = result.stepsUsed;
          newLeaderboardScore = encodeLeaderboardScore(result.stepsUsed, nowMs);
        }
        nextStreakRecord = computeNextEscapeStreak(storedStreak, dayKey, yesterdayKey);
        streak = nextStreakRecord.count;

        const candidatePoints = calculateEscapePoints({
          escaped: true,
          stepsUsed: result.stepsUsed,
          par: todayLevel.par,
          catchesCount,
          pointsMultiplier: getLevelPointsMultiplier(todayLevel),
        });
        if (candidatePoints > pointsEarned) {
          pointsDelta = candidatePoints - pointsEarned;
          pointsEarned = candidatePoints;
          nextTotalPoints = prevTotalPoints + pointsDelta;
        }
      } else if (isSafePartialRun(result)) {
        // "Safe so far" (plan ran out early, no catch): an attempt, but not eaten and no share square.
      } else {
        catchesCount += 1;
        attemptHistory.push('caught');
        if (result.caught && result.caught.reason !== 'out_of_steps') {
          const caughtCoord = result.caught.tile;
          // One count per ranger per tile per day: repeat runs can't flood the community heatmap.
          if (!catchTiles.some((existing) => coordsEqual(existing, caughtCoord))) {
            newHeatTile = toCoordKey(caughtCoord);
            catchTiles.push(caughtCoord);
          }
        }
      }

      const cappedAttemptHistory =
        attemptHistory.length > MAX_ATTEMPT_HISTORY
          ? attemptHistory.slice(-MAX_ATTEMPT_HISTORY)
          : attemptHistory;

      const storedProgress: UserDailyProgress = {
        hasPlayedToday: true,
        attemptsCount,
        catchesCount,
        escaped,
        bestSteps,
        // Rank is recomputed on every read; the stored value is only a fallback.
        rank: prevRank,
        streak,
        attemptHistory: cappedAttemptHistory,
        catchTiles,
        ...(pointsEarned > 0 ? { pointsEarned } : {}),
        ...(nextTotalPoints > 0 ? { totalPoints: nextTotalPoints } : {}),
      };

      // Per-day keys expire after DAILY_KEY_TTL_SECONDS; per-month keys after 65 days;
      // cross-day streak & lifetime points keys are kept.
      const monthKey = monthKeyFromDayKey(dayKey);
      await tx.multi();
      await tx.set(best, JSON.stringify(storedProgress));
      await tx.expire(best, DAILY_KEY_TTL_SECONDS);
      if (newLeaderboardScore !== null) {
        await tx.zAdd(lbKey(dayKey), { member: username, score: newLeaderboardScore });
        await tx.expire(lbKey(dayKey), DAILY_KEY_TTL_SECONDS);
      }
      if (nextStreakRecord) {
        await tx.set(streakKey(username), JSON.stringify(nextStreakRecord));
      }
      if (pointsDelta > 0) {
        await tx.set(pointsKey(username), String(nextTotalPoints));
        await tx.zIncrBy(monthlyLbKey(monthKey), username, pointsDelta);
        await tx.expire(monthlyLbKey(monthKey), MONTHLY_KEY_TTL_SECONDS);
      }
      if (newHeatTile) {
        await tx.hIncrBy(heatKey(dayKey), newHeatTile, 1);
        await tx.expire(heatKey(dayKey), DAILY_KEY_TTL_SECONDS);
      }
      // An aborted EXEC (watched key changed) may come back null/[] or throw: both mean retry.
      const committed = await tx.exec().catch(() => null);
      if (!committed || committed.length === 0) continue;

      let rank = prevRank;
      if (escaped && bestSteps !== null) {
        const zRank = await redis.zRank(lbKey(dayKey), username);
        rank = await computeCompetitionRank(redis, dayKey, bestSteps, zRank);
      }

      if (newLeaderboardScore !== null || pointsDelta > 0) {
        // One Reddit call per leaderboard entry/improvement, so opening daily or monthly standings needs none.
        try {
          const url = (await reddit.getSnoovatarUrl(username)) ?? '';
          if (newLeaderboardScore !== null) {
            await redis.hSet(avatarsKey(dayKey), { [username]: url });
            await redis.expire(avatarsKey(dayKey), DAILY_KEY_TTL_SECONDS);
          }
          if (pointsDelta > 0) {
            await redis.hSet(monthlyAvatarsKey(monthKey), { [username]: url });
            await redis.expire(monthlyAvatarsKey(monthKey), MONTHLY_KEY_TTL_SECONDS);
          }
        } catch {
          // Leaderboard falls back to a live lookup for players missing from the hash.
        }
      }

      let flairUpdated: boolean | undefined;
      // Flair once per day so repeat escapes don't keep replacing the user's flair. The marker is
      // written only after Reddit accepts, so a failed attempt is retried on the next escape.
      // If the marker can't be read, skip: never risk re-flairing.
      const flairKey = `flair:${dayKey}:${username}`;
      if (result.escaped && !(await redis.get(flairKey).catch(() => 'unknown'))) {
        flairUpdated = false;
        if (subredditName && subredditName.trim().length > 0) {
          try {
            await reddit.setUserFlair({
              subredditName,
              username,
              text:
                todayLevel.specialEvent === 'sunday_safari'
                  ? `Escaped Sunday Safari #${formatParkNumber(todayLevel.parkNumber)}`
                  : `Escaped Park #${formatParkNumber(todayLevel.parkNumber)}`,
            });
            flairUpdated = true;
          } catch {
            flairUpdated = false;
          }
        }
        if (flairUpdated) {
          try {
            await redis.set(flairKey, '1');
            await redis.expire(flairKey, DAILY_KEY_TTL_SECONDS);
          } catch {
            // Marker lost: a later escape re-sends the same flair text, which is harmless.
          }
        }
      }

      return {
        userProgress: { ...storedProgress, rank },
        ...(flairUpdated !== undefined ? { flairUpdated } : {}),
      };
    }
    throw new Error('Run could not be recorded: too many concurrent updates');
  } catch {
    return {
      userProgress: synthesizeEphemeralProgress(result),
      ...(result.escaped ? { flairUpdated: false } : {}),
    };
  }
}
