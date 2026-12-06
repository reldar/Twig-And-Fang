/**
 * Dino Dash — Verified Server Routes, Anti-Tamper Gate & Graceful Fallbacks
 * (PRD R17, R20–R24, N3, N5, N6, §9; BRANDGUIDELINE §14.6, §15.1–15.2, §16.1–16.2)
 */

import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type {
  OnAppInstallRequest,
  TriggerResponse,
  UiResponse,
} from '@devvit/web/shared';
import { LEVELS } from '../shared/levels';
import { monthKeyFromDate, previousMonthKey } from '../shared/daily';
import { simulateRun } from '../shared/sim';
import { formatShareFromProgress, hasShareSpoilers } from '../shared/shareFormat';
import {
  formatUtcDayKey,
  heatKey,
  isValidMoveList,
  lbKey,
  monthlyLbKey,
  parseCoordKey,
  toCoordKey,
  type ApiErrorResponse,
  type DailyStateResponse,
  type HeatmapResponse,
  type LeaderboardEntry,
  type LeaderboardResponse,
  type LevelDefinition,
  type MonthlyLeaderboardResponse,
  type ShareCommentRequest,
  type ShareCommentResponse,
  type SubmitRunResponse,
  type TileCoordKey,
} from '../shared/types';
import {
  findLevelByParkNumber,
  formatYesterdayUtcDayKey,
  getArchiveParks,
  selectDailyLevel,
} from './levels';
import type { DailyParkBank } from './bank';
import { buildMonthlyChampionFlair, buildMonthlyStandingsPost } from './monthlyPost';
import { buildDailyPostTitle } from './postTitle';
import {
  DAILY_KEY_TTL_SECONDS,
  MAX_ATTEMPT_HISTORY,
  MONTHLY_KEY_TTL_SECONDS,
  RUN_RATE_LIMIT_MAX_PER_MINUTE,
  RUN_RATE_LIMIT_WINDOW_SECONDS,
  assignCompetitionRanks,
  checkRunRateLimit,
  avatarsKey,
  computeCompetitionRank,
  decodeLeaderboardScore,
  monthlyPostedKey,
  readMonthlyLeaderboard,
  recordDailyRunInRedis,
  safeGetSnoovatar,
  safeGetUsername,
  safeReadUserProgress,
  type RedditLike,
  type RedisLike,
  type ServerContextLike,
} from './storage';

export {
  MAX_ATTEMPT_HISTORY,
  RUN_RATE_LIMIT_MAX_PER_MINUTE,
  RUN_RATE_LIMIT_WINDOW_SECONDS,
};
export { buildDailyPostTitle, DAILY_POST_HOOKS } from './postTitle';
export { buildMonthlyChampionFlair, buildMonthlyStandingsPost } from './monthlyPost';

export interface AppDependencies {
  readonly redis: RedisLike;
  readonly reddit: RedditLike;
  readonly context: ServerContextLike;
  readonly now?: () => Date;
  readonly levels?: readonly LevelDefinition[];
  /** Server-only validated daily park bank (`src/server/bank`). When set, serves unique daily parks per UTC day. */
  readonly dailyBank?: DailyParkBank;
}

/**
 * Explicit client-claimed outcome fields strictly rejected on `POST /api/run` (N3, N5, PRD §9).
 * In addition, any unknown property outside `ALLOWED_RUN_KEYS` is rejected as `TAMPERED_PAYLOAD`.
 */
export const FORBIDDEN_RUN_KEYS: ReadonlySet<string> = new Set([
  'score',
  'steps',
  'stepsUsed',
  'escaped',
  'win',
  'won',
  'rank',
  'caught',
  'outcome',
  'par',
  'streak',
  'hasBackpack',
  'result',
  'bestSteps',
  'catches',
  'catchesCount',
  'attemptsCount',
  'userProgress',
  'completedAtMs',
  'points',
  'pointsEarned',
  'totalPoints',
  'pointsMultiplier',
  'specialEvent',
]);

const ALLOWED_RUN_KEYS: ReadonlySet<string> = new Set([
  'moves',
  'parkNumber',
  'isPractice',
]);

const ALLOWED_SHARE_KEYS: ReadonlySet<string> = new Set(['parkNumber']);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasTamperedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_RUN_KEYS.has(key) || !allowedKeys.has(key)) {
      return true;
    }
  }
  return false;
}

export const API_BODY_LIMIT_BYTES = 4096;

export function createApp(deps: AppDependencies): Hono {
  const getNow = deps.now ?? (() => new Date());
  const getLevels = (): readonly LevelDefinition[] =>
    deps.levels && deps.levels.length > 0 ? deps.levels : LEVELS;
  const dailyBank = deps.dailyBank;

  async function createDailyInteractivePost(): Promise<{ readonly id: string }> {
    const todayLevel = selectDailyLevel(getLevels(), getNow(), dailyBank);
    const title = buildDailyPostTitle(todayLevel);
    const subredditName = deps.context.subredditName;

    return deps.reddit.submitCustomPost(
      subredditName ? { subredditName, title } : { title },
    );
  }

  async function publishMonthlyStandings(
    targetMonthKey: string,
    options: { readonly enforceOnce: boolean },
  ): Promise<
    | { readonly status: 'posted'; readonly postId: string; readonly monthKey: string; readonly title: string }
    | { readonly status: 'skipped'; readonly reason: 'already_posted' | 'no_entries'; readonly monthKey: string }
  > {
    const subredditName = deps.context.subredditName;
    if (!subredditName || subredditName.trim().length === 0) {
      throw new Error('Missing subredditName in server context');
    }

    const postedKey = monthlyPostedKey(targetMonthKey);
    let claimedLock = false;
    if (options.enforceOnce) {
      let alreadyPosted = true;
      try {
        alreadyPosted = (await deps.redis.incrBy(postedKey, 1)) > 1;
        if (alreadyPosted) {
          await deps.redis.incrBy(postedKey, -1).catch(() => undefined);
        } else {
          claimedLock = true;
        }
      } catch {
        // Fail safe on lock read error so retries never duplicate the monthly post.
      }
      if (alreadyPosted) {
        return { status: 'skipped', reason: 'already_posted', monthKey: targetMonthKey };
      }
    }

    const releaseLock = async (): Promise<void> => {
      if (!claimedLock) return;
      claimedLock = false;
      await deps.redis.incrBy(postedKey, -1).catch(() => undefined);
    };

    try {
      const board = await readMonthlyLeaderboard({
        redis: deps.redis,
        reddit: deps.reddit,
        monthKey: targetMonthKey,
        currentUsername: null,
        includeAvatars: false,
      });

      if (board.entries.length === 0) {
        await releaseLock();
        return { status: 'skipped', reason: 'no_entries', monthKey: targetMonthKey };
      }

      const { title, text } = buildMonthlyStandingsPost(board);
      const post = await deps.reddit.submitPost({ subredditName, title, text });

      if (claimedLock) {
        await deps.redis.expire(postedKey, MONTHLY_KEY_TTL_SECONDS).catch(() => undefined);
      }

      // Non-fatal champion flair for #1 (including ties, capped at 3 calls).
      const flairText = buildMonthlyChampionFlair(targetMonthKey);
      const champions = board.entries.filter((entry) => entry.rank === 1).slice(0, 3);
      for (const champ of champions) {
        await deps.reddit
          .setUserFlair({ subredditName, username: champ.username, text: flairText })
          .catch(() => undefined);
      }

      return { status: 'posted', postId: post.id, monthKey: targetMonthKey, title };
    } catch (error) {
      await releaseLock();
      throw error;
    }
  }

  const api = new Hono();
  const internal = new Hono();

  /** Largest legit body is a 14-move run (~150 bytes); reject anything big before parsing it (N5). */
  api.use(
    '*',
    bodyLimit({
      maxSize: API_BODY_LIMIT_BYTES,
      onError: (c) =>
        c.json<ApiErrorResponse>(
          { status: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Something tripped over a twig. Try again.' },
          413,
        ),
    }),
  );

  // -------------------------------------------------------------------------
  // GET /api/daily — Daily park or `?park=<n>` practice park state (R17, R24, N6)
  // -------------------------------------------------------------------------
  api.get('/daily', async (c) => {
    const currentDate = getNow();
    const dayKey = formatUtcDayKey(currentDate);
    const yesterdayKey = formatYesterdayUtcDayKey(currentDate);
    const levels = getLevels();
    const todayLevel = selectDailyLevel(levels, currentDate, dailyBank);

    const parkParam = c.req.query('park');
    const practiceParam = c.req.query('practice');

    let isPractice = practiceParam === 'true' || practiceParam === '1';
    let targetLevel: LevelDefinition = isPractice
      ? { ...todayLevel, isPractice: true }
      : todayLevel;

    if (parkParam !== undefined && parkParam.trim() !== '') {
      const requestedParkNumber = Number(parkParam);
      if (
        !Number.isInteger(requestedParkNumber) ||
        requestedParkNumber < 1
      ) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'INVALID_PARK',
            message: 'Choose a valid park number.',
          },
          400,
        );
      }

      const found = findLevelByParkNumber(
        levels,
        requestedParkNumber,
        dailyBank,
        dailyBank ? todayLevel.parkNumber : undefined,
      );
      if (!found) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'PARK_NOT_FOUND',
            message: 'That park is not open yet.',
          },
          404,
        );
      }

      isPractice =
        isPractice || requestedParkNumber !== todayLevel.parkNumber;
      targetLevel = isPractice
        ? { ...found, isPractice: true }
        : todayLevel;
    }

    const username = await safeGetUsername(deps.reddit);
    const [snoovatarUrl, userProgress] = await Promise.all([
      safeGetSnoovatar(deps.reddit, username),
      safeReadUserProgress(deps.redis, dayKey, yesterdayKey, username),
    ]);

    let dailyPlayerCount: number | undefined;
    try {
      const escapeCount = await deps.redis.zCard(lbKey(dayKey));
      if (
        typeof escapeCount === 'number' &&
        Number.isFinite(escapeCount) &&
        escapeCount > 0
      ) {
        dailyPlayerCount = Math.trunc(escapeCount);
      }
    } catch {
      dailyPlayerCount = undefined;
    }

    const postId = deps.context.postId;
    const canPostComment = Boolean(
      username && typeof postId === 'string' && postId.startsWith('t3_'),
    );
    const archiveParks = getArchiveParks(
      levels,
      todayLevel.parkNumber,
      currentDate,
      dailyBank,
    );

    const payload: DailyStateResponse = {
      dayKey,
      level: targetLevel,
      isPractice,
      username,
      ...(snoovatarUrl ? { snoovatarUrl } : {}),
      ...(dailyPlayerCount !== undefined ? { dailyPlayerCount } : {}),
      userProgress,
      canPostComment,
      archiveParks,
    };

    return c.json<DailyStateResponse>(payload, 200);
  });

  // -------------------------------------------------------------------------
  // GET /api/archive — Returns empty in daily-bank mode (only today's daily park is open)
  // -------------------------------------------------------------------------
  api.get('/archive', (c) => {
    const currentDate = getNow();
    const levels = getLevels();
    const todayLevel = selectDailyLevel(levels, currentDate, dailyBank);
    const parks = getArchiveParks(
      levels,
      todayLevel.parkNumber,
      currentDate,
      dailyBank,
    );

    return c.json(
      {
        todayParkNumber: todayLevel.parkNumber,
        parks,
      },
      200,
    );
  });

  // -------------------------------------------------------------------------
  // POST /api/run — Authoritative Sim, Anti-Tamper & Redis Persistence (N3, N5, R20–R24)
  // -------------------------------------------------------------------------
  api.post('/run', async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'INVALID_JSON',
          message: 'Something tripped over a twig. Try again.',
        },
        400,
      );
    }

    if (!isPlainRecord(rawBody)) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'INVALID_JSON',
          message: 'Something tripped over a twig. Try again.',
        },
        400,
      );
    }

    if (hasTamperedKeys(rawBody, ALLOWED_RUN_KEYS)) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'TAMPERED_PAYLOAD',
          message: 'Server computes run outcomes. Submit your plan steps only.',
        },
        400,
      );
    }

    if (
      rawBody.isPractice !== undefined &&
      typeof rawBody.isPractice !== 'boolean'
    ) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'TAMPERED_PAYLOAD',
          message: 'Practice flag must be a boolean.',
        },
        400,
      );
    }

    if (!isValidMoveList(rawBody.moves)) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'INVALID_MOVES',
          message: 'Plan must contain between 1 and 14 valid steps.',
        },
        400,
      );
    }

    const currentDate = getNow();
    const dayKey = formatUtcDayKey(currentDate);
    const yesterdayKey = formatYesterdayUtcDayKey(currentDate);
    const levels = getLevels();
    const todayLevel = selectDailyLevel(levels, currentDate, dailyBank);

    let targetLevel: LevelDefinition = todayLevel;
    if (rawBody.parkNumber !== undefined) {
      if (
        typeof rawBody.parkNumber !== 'number' ||
        !Number.isInteger(rawBody.parkNumber) ||
        rawBody.parkNumber < 1
      ) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'INVALID_PARK',
            message: 'Choose a valid park number.',
          },
          400,
        );
      }

      // A daily run loaded before UTC midnight but submitted after it: tell the client instead of
      // silently filing it as practice. Checked before the park lookup so it holds even for a park
      // the server won't serve (e.g. once the archive hides unreleased parks, IMPROVEMENTS.md item 7).
      if (
        rawBody.isPractice === false &&
        rawBody.parkNumber !== todayLevel.parkNumber
      ) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'DAY_CHANGED',
            message: 'A new park just opened. Loading it now.',
          },
          409,
        );
      }

      const found = findLevelByParkNumber(
        levels,
        rawBody.parkNumber,
        dailyBank,
        dailyBank ? todayLevel.parkNumber : undefined,
      );
      if (!found) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'PARK_NOT_FOUND',
            message: 'That park is not open yet.',
          },
          404,
        );
      }
      targetLevel = found;
    }

    const isPractice =
      rawBody.isPractice === true ||
      targetLevel.parkNumber !== todayLevel.parkNumber;

    const levelForSim: LevelDefinition = isPractice
      ? { ...targetLevel, isPractice: true }
      : todayLevel;

    const username = await safeGetUsername(deps.reddit);

    // Anonymous runs are never persisted, and a shared 'anon' bucket would throttle every logged-out player.
    if (!isPractice && username) {
      const rateLimit = await checkRunRateLimit(
        deps.redis,
        username,
        currentDate.getTime(),
      );
      if (!rateLimit.allowed) {
        c.header('Retry-After', String(rateLimit.retryAfterSeconds));
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'RATE_LIMITED',
            message: 'Easy there, ranger. Catch your breath and try again in a moment.',
          },
          429,
        );
      }
    }

    const result = simulateRun(levelForSim, rawBody.moves);

    // Practice isolation (R24): never mutate lb:{day}, heat:{day}, best:{day}:{user}, or streak:{user}.
    if (isPractice) {
      const userProgress = await safeReadUserProgress(
        deps.redis,
        dayKey,
        yesterdayKey,
        username,
      );

      return c.json<SubmitRunResponse>(
        {
          dayKey,
          parkNumber: levelForSim.parkNumber,
          isPractice: true,
          result,
          userProgress,
        },
        200,
      );
    }

    const { userProgress, flairUpdated } = await recordDailyRunInRedis({
      redis: deps.redis,
      reddit: deps.reddit,
      subredditName: deps.context.subredditName,
      dayKey,
      yesterdayKey,
      nowMs: currentDate.getTime(),
      username,
      todayLevel,
      result,
    });

    return c.json<SubmitRunResponse>(
      {
        dayKey,
        parkNumber: todayLevel.parkNumber,
        isPractice: false,
        result,
        userProgress,
        ...(flairUpdated !== undefined ? { flairUpdated } : {}),
      },
      200,
    );
  });

  // -------------------------------------------------------------------------
  // GET /api/leaderboard — Top 10 + Competition Ranks + Snoovatars + Pinned User (R20, N6)
  // -------------------------------------------------------------------------
  api.get('/leaderboard', async (c) => {
    const currentDate = getNow();
    const dayKey = formatUtcDayKey(currentDate);
    const todayLevel = selectDailyLevel(getLevels(), currentDate, dailyBank);
    const currentUsername = await safeGetUsername(deps.reddit);

    try {
      const [rawTop, totalEscapes, storedAvatars] = await Promise.all([
        deps.redis.zRange(lbKey(dayKey), 0, 9, { by: 'rank' }),
        deps.redis.zCard(lbKey(dayKey)),
        deps.redis.hGetAll(avatarsKey(dayKey)).catch((): Record<string, string> => ({})),
      ]);

      // Avatars are stored on escape; only players missing from the hash (e.g. escaped before it
      // existed) cost a live Reddit lookup. '' means "has no snoovatar".
      const avatarFor = async (member: string): Promise<string | undefined> =>
        member in storedAvatars
          ? storedAvatars[member] || undefined
          : safeGetSnoovatar(deps.reddit, member);

      const rankedTop = assignCompetitionRanks(rawTop);

      const entries: LeaderboardEntry[] = await Promise.all(
        rankedTop.map(async (item) => {
          const snoovatarUrl = await avatarFor(item.member);
          return {
            rank: item.rank,
            username: item.member,
            steps: item.steps,
            par: todayLevel.par,
            ...(item.completedAtMs !== undefined
              ? { completedAtMs: item.completedAtMs }
              : {}),
            ...(snoovatarUrl ? { snoovatarUrl } : {}),
            ...(currentUsername === item.member ? { isCurrentUser: true } : {}),
          };
        }),
      );

      let userEntry: LeaderboardEntry | null =
        entries.find((entry) => entry.isCurrentUser) ?? null;

      if (!userEntry && currentUsername) {
        const [userScore, userZRank] = await Promise.all([
          deps.redis.zScore(lbKey(dayKey), currentUsername),
          deps.redis.zRank(lbKey(dayKey), currentUsername),
        ]);

        if (userScore !== undefined) {
          const { steps, completedAtMs } = decodeLeaderboardScore(userScore);
          const lastTop = rankedTop[rankedTop.length - 1];
          const rank =
            lastTop && lastTop.steps === steps
              ? lastTop.rank
              : await computeCompetitionRank(
                  deps.redis,
                  dayKey,
                  steps,
                  userZRank,
                );
          const snoovatarUrl = await avatarFor(currentUsername);

          userEntry = {
            rank,
            username: currentUsername,
            steps,
            par: todayLevel.par,
            ...(completedAtMs !== undefined ? { completedAtMs } : {}),
            ...(snoovatarUrl ? { snoovatarUrl } : {}),
            isCurrentUser: true,
          };
        }
      }

      return c.json<LeaderboardResponse>(
        {
          dayKey,
          parkNumber: todayLevel.parkNumber,
          par: todayLevel.par,
          entries,
          userEntry,
          totalEscapes,
        },
        200,
      );
    } catch {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'LEADERBOARD_UNAVAILABLE',
          message: 'The leaderboard is napping. Your run still counts.',
        },
        503,
      );
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/leaderboard/monthly — Top 10 Monthly Ranger Points + Pinned User
  // -------------------------------------------------------------------------
  api.get('/leaderboard/monthly', async (c) => {
    const currentDate = getNow();
    const monthKey = monthKeyFromDate(currentDate);
    const currentUsername = await safeGetUsername(deps.reddit);

    try {
      const board = await readMonthlyLeaderboard({
        redis: deps.redis,
        reddit: deps.reddit,
        monthKey,
        currentUsername,
      });
      return c.json<MonthlyLeaderboardResponse>(board, 200);
    } catch {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'LEADERBOARD_UNAVAILABLE',
          message: 'The leaderboard is napping. Your run still counts.',
        },
        503,
      );
    }
  });

  // -------------------------------------------------------------------------
  // GET /api/heatmap — Validated "Eaten here" Tile Counts + User Ring (R21, N6)
  // -------------------------------------------------------------------------
  api.get('/heatmap', async (c) => {
    const currentDate = getNow();
    const dayKey = formatUtcDayKey(currentDate);
    const yesterdayKey = formatYesterdayUtcDayKey(currentDate);
    const todayLevel = selectDailyLevel(getLevels(), currentDate, dailyBank);
    const username = await safeGetUsername(deps.reddit);

    try {
      const [rawHeat, progress] = await Promise.all([
        deps.redis.hGetAll(heatKey(dayKey)),
        // Only catchTiles are needed here: skip the rank lookup.
        safeReadUserProgress(deps.redis, dayKey, yesterdayKey, username, { withRank: false }),
      ]);

      const tileCounts: Record<TileCoordKey, number> = {};
      let totalCatches = 0;

      for (const [key, rawCount] of Object.entries(rawHeat)) {
        const coord = parseCoordKey(key);
        const count = Number(rawCount);
        if (coord && Number.isFinite(count) && count > 0) {
          const cleanCount = Math.trunc(count);
          if (cleanCount > 0) {
            const normalizedKey = toCoordKey(coord);
            tileCounts[normalizedKey] =
              (tileCounts[normalizedKey] ?? 0) + cleanCount;
            totalCatches += cleanCount;
          }
        }
      }

      return c.json<HeatmapResponse>(
        {
          dayKey,
          parkNumber: todayLevel.parkNumber,
          tileCounts,
          totalCatches,
          userCatchTiles: progress.catchTiles,
        },
        200,
      );
    } catch {
      return c.json<HeatmapResponse>(
        {
          dayKey,
          parkNumber: todayLevel.parkNumber,
          tileCounts: {},
          totalCatches: 0,
          userCatchTiles: [],
        },
        200,
      );
    }
  });

  // -------------------------------------------------------------------------
  // POST /api/share-comment — Verified Spoiler-Free Share Card + Clipboard Fallback (R22, N6)
  // -------------------------------------------------------------------------
  api.post('/share-comment', async (c) => {
    let req: ShareCommentRequest = {};
    const rawText = await c.req.text();

    if (rawText.trim().length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'INVALID_JSON',
            message: 'Something tripped over a twig. Try again.',
          },
          400,
        );
      }

      if (!isPlainRecord(parsed)) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'INVALID_JSON',
            message: 'Something tripped over a twig. Try again.',
          },
          400,
        );
      }

      if (hasTamperedKeys(parsed, ALLOWED_SHARE_KEYS)) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'TAMPERED_PAYLOAD',
            message: 'Share text is generated strictly from verified server progress.',
          },
          400,
        );
      }

      if (
        parsed.parkNumber !== undefined &&
        (typeof parsed.parkNumber !== 'number' ||
          !Number.isInteger(parsed.parkNumber) ||
          parsed.parkNumber < 1)
      ) {
        return c.json<ApiErrorResponse>(
          {
            status: 'error',
            code: 'INVALID_PARK',
            message: 'Choose a valid park number.',
          },
          400,
        );
      }

      req = parsed as ShareCommentRequest;
    }

    const currentDate = getNow();
    const dayKey = formatUtcDayKey(currentDate);
    const yesterdayKey = formatYesterdayUtcDayKey(currentDate);
    const todayLevel = selectDailyLevel(getLevels(), currentDate, dailyBank);

    if (
      req.parkNumber !== undefined &&
      req.parkNumber !== todayLevel.parkNumber
    ) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'NO_VERIFIED_RUN',
          message: 'Finish a run first before sharing your result.',
        },
        400,
      );
    }

    const username = await safeGetUsername(deps.reddit);
    const progress = await safeReadUserProgress(
      deps.redis,
      dayKey,
      yesterdayKey,
      username,
    );

    if (!progress.hasPlayedToday) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'NO_VERIFIED_RUN',
          message: 'Finish a run first before sharing your result.',
        },
        400,
      );
    }

    const shareText = formatShareFromProgress(
      todayLevel.parkNumber,
      todayLevel.par,
      progress,
    );

    if (hasShareSpoilers(shareText)) {
      return c.json<ApiErrorResponse>(
        {
          status: 'error',
          code: 'SHARE_SPOILER_GUARD',
          message: 'Something tripped over a twig. Try again.',
        },
        500,
      );
    }

    const postId = deps.context.postId;
    if (!username || !postId || !postId.startsWith('t3_')) {
      return c.json<ShareCommentResponse>(
        {
          posted: false,
          canPostComment: false,
          useClipboardFallback: true,
          shareText,
          message: 'Copied. Paste it in the comments.',
        },
        200,
      );
    }

    // One Reddit comment per ranger per day: repeat taps get the clipboard fallback instead.
    // incrBy (not SET NX) because its return value says unambiguously whether we were first.
    // The counter holds only in-flight or successful posts: losers undo their +1, so a first post
    // that Reddit rejects can't lock out retries for the rest of the day.
    const sharedKey = `shared:${dayKey}:${username}`;
    let alreadyShared = true; // until incrBy proves we're first: never risk a duplicate comment
    try {
      alreadyShared = (await deps.redis.incrBy(sharedKey, 1)) > 1;
      if (alreadyShared) {
        await deps.redis.incrBy(sharedKey, -1);
      } else {
        await deps.redis.expire(sharedKey, DAILY_KEY_TTL_SECONDS);
      }
    } catch {
      // Keeps the last known answer: true unless the +1 already proved this is the first share.
    }
    if (alreadyShared) {
      return c.json<ShareCommentResponse>(
        {
          posted: false,
          canPostComment: false,
          useClipboardFallback: true,
          shareText,
          message: 'Copied. Paste it in the comments.',
        },
        200,
      );
    }

    try {
      const comment = await deps.reddit.submitComment({
        id: postId as `t3_${string}`,
        text: shareText,
        runAs: 'USER',
      });

      return c.json<ShareCommentResponse>(
        {
          posted: true,
          canPostComment: true,
          useClipboardFallback: false,
          shareText,
          commentId: comment.id,
          message: 'Posted! Go see who beat you.',
        },
        200,
      );
    } catch {
      // Nothing was posted, so free today's share for another try.
      try {
        await deps.redis.incrBy(sharedKey, -1);
      } catch {
        // Worst case the ranger copies instead of posting today.
      }
      return c.json<ShareCommentResponse>(
        {
          posted: false,
          canPostComment: false,
          useClipboardFallback: true,
          shareText,
          message: 'Copied. Paste it in the comments.',
        },
        200,
      );
    }
  });

  // -------------------------------------------------------------------------
  // Devvit Internal Menu & App-Install Triggers
  // -------------------------------------------------------------------------
  internal.post('/menu/post-create', async (c) => {
    try {
      const post = await createDailyInteractivePost();
      return c.json<UiResponse>(
        {
          navigateTo: `https://reddit.com/r/${deps.context.subredditName}/comments/${post.id}`,
        },
        200,
      );
    } catch {
      return c.json<UiResponse>(
        {
          showToast: 'Could not create Twig & Fang post. Try again.',
        },
        400,
      );
    }
  });

  // Scheduler task `daily-post` (devvit.json cron, 00:00 UTC): a fresh post and comment thread each day.
  internal.post('/scheduler/daily-post', async (c) => {
    try {
      const post = await createDailyInteractivePost();
      return c.json({ status: 'success', postId: post.id }, 200);
    } catch {
      return c.json({ status: 'error', message: 'Failed to create the daily Twig & Fang post.' }, 500);
    }
  });

  // Scheduler task `monthly-leaderboard` (devvit.json cron, 00:05 UTC on the 1st): posts previous month's top rangers.
  internal.post('/scheduler/monthly-leaderboard', async (c) => {
    try {
      const targetMonth = previousMonthKey(monthKeyFromDate(getNow()));
      const outcome = await publishMonthlyStandings(targetMonth, { enforceOnce: true });
      if (outcome.status === 'skipped') {
        return c.json({ status: 'skipped', reason: outcome.reason, monthKey: outcome.monthKey }, 200);
      }
      return c.json(
        { status: 'success', postId: outcome.postId, monthKey: outcome.monthKey, title: outcome.title },
        200,
      );
    } catch {
      return c.json(
        { status: 'error', message: 'Failed to post the monthly Twig & Fang standings.' },
        500,
      );
    }
  });

  // Mod menu trigger to post monthly standings on demand (uses current month if active, else previous month).
  internal.post('/menu/monthly-leaderboard', async (c) => {
    try {
      const currentMonth = monthKeyFromDate(getNow());
      const prevMonth = previousMonthKey(currentMonth);
      const currentCount = await deps.redis.zCard(monthlyLbKey(currentMonth)).catch(() => 0);
      const targetMonth = currentCount > 0 ? currentMonth : prevMonth;
      const outcome = await publishMonthlyStandings(targetMonth, { enforceOnce: false });
      if (outcome.status === 'skipped') {
        return c.json<UiResponse>(
          { showToast: 'No monthly escapes recorded yet. Escape a daily park first.' },
          200,
        );
      }
      return c.json<UiResponse>(
        {
          navigateTo: `https://reddit.com/r/${deps.context.subredditName}/comments/${outcome.postId}`,
        },
        200,
      );
    } catch {
      return c.json<UiResponse>(
        { showToast: 'Could not post monthly Twig & Fang standings. Try again.' },
        400,
      );
    }
  });

  internal.post('/triggers/on-app-install', async (c) => {
    try {
      const input = await c.req
        .json<OnAppInstallRequest>()
        .catch(() => null);
      const post = await createDailyInteractivePost();
      return c.json<TriggerResponse>(
        {
          status: 'success',
          message: `Created Twig & Fang post ${post.id} in r/${deps.context.subredditName} (${input?.type ?? 'install'})`,
        },
        200,
      );
    } catch {
      return c.json<TriggerResponse>(
        {
          status: 'error',
          message: 'Failed to create initial Twig & Fang post on install.',
        },
        400,
      );
    }
  });

  const app = new Hono();
  app.route('/api', api);
  app.route('/internal', internal);

  return app;
}
