import { describe, expect, it, vi } from 'vitest';
import { simulateRun } from '../../shared/sim';
import { LEVELS } from '../../shared/levels';
import { hasShareSpoilers } from '../../shared/shareFormat';
import {
  bestKey,
  heatKey,
  lbKey,
  monthlyLbKey,
  streakKey,
  type Action,
  type ApiErrorResponse,
  type DailyStateResponse,
  type HeatmapResponse,
  type LeaderboardResponse,
  type LevelDefinition,
  type MonthlyLeaderboardResponse,
  type ShareCommentResponse,
  type SubmitRunResponse,
} from '../../shared/types';
import {
  API_BODY_LIMIT_BYTES,
  FORBIDDEN_RUN_KEYS,
  MAX_ATTEMPT_HISTORY,
  RUN_RATE_LIMIT_MAX_PER_MINUTE,
  buildDailyPostTitle,
  createApp,
} from '../app';
import {
  getArchiveParks,
  selectDailyLevel,
} from '../levels';
import type {
  RedditLike,
  RedisLike,
  RedisTxLike,
  ServerContextLike,
  ZMemberEntry,
  ZRangeByOptions,
} from '../storage';

// ---------------------------------------------------------------------------
// Realistic In-Memory Devvit Redis + Multi-Account Reddit Test Harness
// ---------------------------------------------------------------------------

class InMemoryRedis implements RedisLike {
  public readonly strings = new Map<string, string>();
  public readonly hashes = new Map<string, Map<string, string>>();
  /** Last TTL (seconds) set per key via expire(). */
  public readonly expirations = new Map<string, number>();
  public unwatchCount = 0;
  public readonly zsets = new Map<string, Map<string, number>>();
  public shouldFail = false;
  public writeOpsCount = 0;
  /** Random 0–3 ms delay on reads so concurrent requests genuinely interleave. */
  public jitter = false;
  /** Make an aborted exec() throw instead of returning null (both are possible Devvit behaviours). */
  public throwOnConflict = false;
  private readonly versions = new Map<string, number>();

  private bump(key: string): void {
    this.versions.set(key, (this.versions.get(key) ?? 0) + 1);
  }

  private guard(): void {
    if (this.shouldFail) {
      throw new Error('Simulated Redis outage');
    }
  }

  private getSortedEntries(key: string): ZMemberEntry[] {
    const zset = this.zsets.get(key);
    if (!zset) return [];
    return [...zset.entries()]
      .map(([member, score]) => ({ member, score }))
      .sort((a, b) =>
        a.score !== b.score
          ? a.score - b.score
          : a.member.localeCompare(b.member),
      );
  }

  async get(key: string): Promise<string | undefined> {
    this.guard();
    if (this.jitter) await new Promise((r) => setTimeout(r, Math.random() * 3));
    return this.strings.get(key);
  }

  async set(key: string, value: string): Promise<string> {
    this.guard();
    this.writeOpsCount += 1;
    this.bump(key);
    this.strings.set(key, value);
    return 'OK';
  }

  async incrBy(key: string, value: number): Promise<number> {
    this.guard();
    this.writeOpsCount += 1;
    this.bump(key);
    const prev = Number(this.strings.get(key) ?? '0');
    const next = (Number.isFinite(prev) ? Math.trunc(prev) : 0) + value;
    this.strings.set(key, String(next));
    return next;
  }

  async expire(key: string, seconds: number): Promise<void> {
    this.guard();
    this.expirations.set(key, seconds);
  }

  async zAdd(key: string, ...members: ZMemberEntry[]): Promise<number> {
    this.guard();
    this.writeOpsCount += 1;
    this.bump(key);
    let zset = this.zsets.get(key);
    if (!zset) {
      zset = new Map<string, number>();
      this.zsets.set(key, zset);
    }
    let added = 0;
    for (const { member, score } of members) {
      if (!zset.has(member)) {
        added += 1;
      }
      zset.set(member, score);
    }
    return added;
  }

  async zRange(
    key: string,
    start: number | string,
    stop: number | string,
    options?: ZRangeByOptions,
  ): Promise<ZMemberEntry[]> {
    this.guard();
    const sorted = this.getSortedEntries(key);
    const ordered = options?.reverse ? [...sorted].reverse() : sorted;
    const mode = options?.by ?? 'rank';

    let sliced: ZMemberEntry[];
    if (mode === 'score') {
      const min =
        start === '-inf' ? Number.NEGATIVE_INFINITY : Number(start);
      const max =
        stop === '+inf' ? Number.POSITIVE_INFINITY : Number(stop);
      sliced = ordered.filter(
        (entry) => entry.score >= min && entry.score <= max,
      );
      if (options?.limit) {
        sliced = sliced.slice(
          options.limit.offset,
          options.limit.offset + options.limit.count,
        );
      }
    } else if (mode === 'lex') {
      sliced = ordered;
      if (options?.limit) {
        sliced = sliced.slice(
          options.limit.offset,
          options.limit.offset + options.limit.count,
        );
      }
    } else {
      const len = ordered.length;
      if (len === 0) return [];
      const rawStart = Number(start);
      const rawStop = Number(stop);
      const normStart = rawStart < 0 ? Math.max(0, len + rawStart) : rawStart;
      const normStop =
        rawStop < 0 ? len + rawStop : Math.min(len - 1, rawStop);
      if (normStart > normStop || normStart >= len) return [];
      sliced = ordered.slice(normStart, normStop + 1);
    }

    return sliced;
  }

  async zIncrBy(key: string, member: string, value: number): Promise<number> {
    this.guard();
    this.writeOpsCount += 1;
    this.bump(key);
    let zset = this.zsets.get(key);
    if (!zset) {
      zset = new Map<string, number>();
      this.zsets.set(key, zset);
    }
    const next = (zset.get(member) ?? 0) + value;
    zset.set(member, next);
    return next;
  }

  async zScore(key: string, member: string): Promise<number | undefined> {
    this.guard();
    return this.zsets.get(key)?.get(member);
  }

  async zRank(key: string, member: string): Promise<number | undefined> {
    this.guard();
    const sorted = this.getSortedEntries(key);
    const idx = sorted.findIndex((item) => item.member === member);
    return idx >= 0 ? idx : undefined;
  }

  async zCard(key: string): Promise<number> {
    this.guard();
    return this.zsets.get(key)?.size ?? 0;
  }

  async hIncrBy(key: string, field: string, value: number): Promise<number> {
    this.guard();
    this.writeOpsCount += 1;
    this.bump(key);
    const hash = this.hashFor(key);
    const next = Number(hash.get(field) ?? '0') + value;
    hash.set(field, String(next));
    return next;
  }

  async hSet(key: string, fieldValues: { [field: string]: string }): Promise<number> {
    this.guard();
    this.writeOpsCount += 1;
    this.bump(key);
    const hash = this.hashFor(key);
    let added = 0;
    for (const [field, value] of Object.entries(fieldValues)) {
      if (!hash.has(field)) added += 1;
      hash.set(field, value);
    }
    return added;
  }

  private hashFor(key: string): Map<string, string> {
    let hash = this.hashes.get(key);
    if (!hash) {
      hash = new Map<string, string>();
      this.hashes.set(key, hash);
    }
    return hash;
  }

  async hGetAll(key: string): Promise<Record<string, string>> {
    this.guard();
    return Object.fromEntries(this.hashes.get(key) ?? []);
  }

  /** WATCH/MULTI/EXEC: exec aborts with null if any watched key was written since watch(). */
  async watch(...keys: string[]): Promise<RedisTxLike> {
    this.guard();
    const snapshot = keys.map((k) => [k, this.versions.get(k) ?? 0] as const);
    const queue: Array<() => Promise<unknown>> = [];
    return {
      multi: async () => {},
      set: async (k, v) => { queue.push(() => this.set(k, v)); },
      zAdd: async (k, ...m) => { queue.push(() => this.zAdd(k, ...m)); },
      zIncrBy: async (k, m, v) => { queue.push(() => this.zIncrBy(k, m, v)); },
      hIncrBy: async (k, f, v) => { queue.push(() => this.hIncrBy(k, f, v)); },
      expire: async (k, sec) => { queue.push(() => this.expire(k, sec)); },
      unwatch: async () => { this.unwatchCount += 1; },
      exec: async () => {
        this.guard();
        if (snapshot.some(([k, v]) => (this.versions.get(k) ?? 0) !== v)) {
          if (this.throwOnConflict) throw new Error('EXECABORT: watched key changed');
          return null;
        }
        // The queued ops have no internal awaits, so Promise.all applies them atomically.
        return Promise.all(queue.map((op) => op()));
      },
    };
  }
}

class MockReddit implements RedditLike {
  public currentUsername: string | undefined = 'ranger_alice';
  public readonly snoovatars = new Map<string, string>();
  public readonly flairs: Array<{
    subredditName: string;
    username: string;
    text?: string;
  }> = [];
  public readonly comments: Array<{
    id: string;
    commentId: string;
    text: string;
    runAs?: 'USER' | 'APP';
  }> = [];
  public readonly customPosts: Array<{
    id: string;
    subredditName?: string;
    title: string;
  }> = [];
  public readonly textPosts: Array<{
    id: string;
    subredditName: string;
    title: string;
    text: string;
  }> = [];

  public failSnoovatarUsers = new Set<string>();
  public failFlair = false;
  public failSubmitComment = false;
  public failSubmitPost = false;

  async getCurrentUsername(): Promise<string | undefined> {
    return this.currentUsername;
  }

  async getSnoovatarUrl(username: string): Promise<string | undefined> {
    if (this.failSnoovatarUsers.has(username)) {
      throw new Error(`Snoovatar lookup failed for ${username}`);
    }
    return this.snoovatars.get(username);
  }

  async setUserFlair(options: {
    subredditName: string;
    username: string;
    text?: string;
  }): Promise<void> {
    if (this.failFlair) {
      throw new Error('Subreddit user flair is disabled');
    }
    this.flairs.push(options);
  }

  async submitComment(options: {
    id: `t3_${string}`;
    text: string;
    runAs?: 'USER' | 'APP';
  }): Promise<{ readonly id: string }> {
    if (this.failSubmitComment) {
      throw new Error('Commenting restricted in this subreddit');
    }
    const commentId = `t1_comment_${this.comments.length + 1}`;
    this.comments.push({
      id: options.id,
      commentId,
      text: options.text,
      runAs: options.runAs,
    });
    return { id: commentId };
  }

  async submitCustomPost(options: {
    subredditName?: string;
    title: string;
  }): Promise<{ readonly id: string }> {
    if (this.failSubmitPost) {
      throw new Error('Failed to create custom post');
    }
    const id = `t3_post_${this.customPosts.length + 1}`;
    this.customPosts.push({ id, ...options });
    return { id };
  }

  async submitPost(options: {
    subredditName: string;
    title: string;
    text: string;
  }): Promise<{ readonly id: string }> {
    if (this.failSubmitPost) {
      throw new Error('Failed to create text post');
    }
    const id = `t3_text_${this.textPosts.length + 1}`;
    this.textPosts.push({ id, ...options });
    return { id };
  }
}

interface TestHarness {
  readonly app: ReturnType<typeof createApp>;
  readonly redis: InMemoryRedis;
  readonly reddit: MockReddit;
  readonly context: { postId?: string; subredditName?: string };
  setNow(date: Date): void;
  advanceMs(ms: number): void;
}

function createHarness(
  initialUtcIso = '2026-11-30T12:00:00.000Z',
  levels: readonly LevelDefinition[] = LEVELS,
): TestHarness {
  const redis = new InMemoryRedis();
  const reddit = new MockReddit();
  const context: { postId?: string; subredditName?: string } = {
    postId: 't3_dinopost01',
    subredditName: 'dinodashtest',
  };
  let currentNow = new Date(initialUtcIso);

  const app = createApp({
    redis,
    reddit,
    context: context as ServerContextLike,
    now: () => currentNow,
    levels,
  });

  return {
    app,
    redis,
    reddit,
    context,
    setNow(date: Date) {
      currentNow = date;
    },
    advanceMs(ms: number) {
      currentNow = new Date(currentNow.getTime() + ms);
    },
  };
}

async function postJson(
  app: ReturnType<typeof createApp>,
  path: string,
  body: unknown,
): Promise<Response> {
  return app.request(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

// Action sequences for the shipped parks #001 (par 9) and #002 (par 10); par paths from
// `npm run validate-levels`. The first registry test proves each does what its name says.
const PARK_1_PAR_MOVES: readonly Action[] = ['D', 'U', 'L', 'L', 'D', 'D', 'D', 'D', 'R'];
const PARK_1_SLOWER_ESCAPE_MOVES: readonly Action[] = ['HIDE', 'HIDE', ...PARK_1_PAR_MOVES]; // 11 steps
const PARK_1_CAUGHT_MOVES: readonly Action[] = ['D', 'D']; // Big Rex's vision cone, (3,2), step 2
const PARK_1_CATCH_TILE = '3,2';
const PARK_2_PAR_MOVES: readonly Action[] = ['D', 'D', 'D', 'HIDE', 'D', 'D', 'U', 'U', 'U', 'L'];
const PARK_2_CAUGHT_MOVES: readonly Action[] = ['D', 'D', 'D', 'D']; // Big Rex, (1,6), step 4
const PARK_4_PAR_MOVES: readonly Action[] = ['R', 'U', 'R', 'U', 'L', 'U', 'L', 'HIDE', 'U', 'U', 'U'];
const [PARK_1, PARK_2, PARK_4] = [LEVELS[0]!, LEVELS[1]!, LEVELS[3]!];

// ---------------------------------------------------------------------------
// Test Suites
// ---------------------------------------------------------------------------

describe('Level registry & deterministic UTC daily selector (R17, R24)', () => {
  it('uses the shipped parks, and the test move sequences do what their names say', () => {
    expect(PARK_1.parkNumber).toBe(1);
    expect(PARK_2.parkNumber).toBe(2);
    expect(simulateRun(PARK_1, PARK_1_PAR_MOVES)).toMatchObject({ escaped: true, stepsUsed: PARK_1.par });
    expect(simulateRun(PARK_1, PARK_1_SLOWER_ESCAPE_MOVES)).toMatchObject({ escaped: true, stepsUsed: PARK_1.par + 2 });
    expect(simulateRun(PARK_1, PARK_1_CAUGHT_MOVES).caught).toMatchObject({ reason: 'cone', dinoName: 'Big Rex', tile: { x: 3, y: 2 }, step: 2 });
    expect(simulateRun(PARK_2, PARK_2_PAR_MOVES)).toMatchObject({ escaped: true, stepsUsed: PARK_2.par });
    expect(simulateRun(PARK_2, PARK_2_CAUGHT_MOVES).caught).toMatchObject({ dinoName: 'Big Rex', tile: { x: 1, y: 6 }, step: 4 });
    expect(simulateRun(PARK_4, PARK_4_PAR_MOVES)).toMatchObject({ escaped: true, stepsUsed: PARK_4.par });
  });

  it('selects identical park throughout a UTC day and rotates deterministically at UTC midnight', () => {
    const monMorning = new Date('2026-11-30T00:00:00.000Z');
    const monNight = new Date('2026-11-30T23:59:59.999Z');
    const tueMorning = new Date('2026-12-01T00:00:00.000Z');
    const preEpoch = new Date('2026-11-29T15:00:00.000Z');

    const m1 = selectDailyLevel(LEVELS, monMorning);
    const m2 = selectDailyLevel(LEVELS, monNight);
    const t1 = selectDailyLevel(LEVELS, tueMorning);
    const pre = selectDailyLevel(LEVELS, preEpoch);

    expect(m1.parkNumber).toBe(1);
    expect(m1.weekday).toBe(0);
    expect(m1.isPractice).toBe(false);
    expect(m2.parkNumber).toBe(m1.parkNumber);
    expect(t1.parkNumber).toBe(2);
    expect(t1.weekday).toBe(1);
    expect(pre.parkNumber).toBe(7); // the day before launch is the Sunday slot of the weekly cycle
    expect(pre.weekday).toBe(6);
  });

  it('builds non-today archive park summaries on every day including Monday', () => {
    const archiveOnMon = getArchiveParks(
      LEVELS,
      1,
      new Date('2026-12-07T08:00:00.000Z'),
    );
    // Every other shipped park, most recent first (all 7 stay playable for judges, PRD R24).
    expect(archiveOnMon.map((p) => p.parkNumber)).toEqual([7, 6, 5, 4, 3, 2]);
    expect(archiveOnMon[0]?.dayKey).toBe('2026-12-06');
  });
});

describe('POST /api/run — Anti-tamper & input validation gate (N3, N5, PRD §9)', () => {
  it('rejects tampered payloads containing client-claimed score or outcome fields with 400 TAMPERED_PAYLOAD', async () => {
    const { app, redis } = createHarness();

    const forged = await postJson(app, '/api/run', {
      moves: PARK_1_PAR_MOVES,
      score: 1,
      escaped: true,
    });

    expect(forged.status).toBe(400);
    const body = (await forged.json()) as ApiErrorResponse;
    expect(body.status).toBe('error');
    expect(body.code).toBe('TAMPERED_PAYLOAD');
    expect(redis.writeOpsCount).toBe(0);

    for (const forbiddenKey of FORBIDDEN_RUN_KEYS) {
      const res = await postJson(app, '/api/run', {
        moves: ['U'],
        [forbiddenKey]: 1,
      });
      expect(res.status).toBe(400);
      const err = (await res.json()) as ApiErrorResponse;
      expect(err.code).toBe('TAMPERED_PAYLOAD');
    }

    const unknownFieldRes = await postJson(app, '/api/run', {
      moves: ['U'],
      forgedAdminBypass: true,
    });
    expect(unknownFieldRes.status).toBe(400);
    expect(((await unknownFieldRes.json()) as ApiErrorResponse).code).toBe(
      'TAMPERED_PAYLOAD',
    );
    expect(redis.writeOpsCount).toBe(0);
  });

  it('rejects malformed JSON and non-object bodies with 400 INVALID_JSON', async () => {
    const { app } = createHarness();

    const malformed = await app.request('/api/run', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"moves": [',
    });
    expect(malformed.status).toBe(400);
    expect(((await malformed.json()) as ApiErrorResponse).code).toBe(
      'INVALID_JSON',
    );

    const arrayBody = await postJson(app, '/api/run', ['U', 'R']);
    expect(arrayBody.status).toBe(400);
    expect(((await arrayBody.json()) as ApiErrorResponse).code).toBe(
      'INVALID_JSON',
    );
  });

  it('rejects empty, >14 step, and unknown-action move lists with 400 INVALID_MOVES', async () => {
    const { app, redis } = createHarness();

    const emptyRes = await postJson(app, '/api/run', { moves: [] });
    expect(emptyRes.status).toBe(400);
    expect(((await emptyRes.json()) as ApiErrorResponse).code).toBe(
      'INVALID_MOVES',
    );

    const tooLongMoves = Array.from({ length: 15 }, () => 'U');
    const longRes = await postJson(app, '/api/run', { moves: tooLongMoves });
    expect(longRes.status).toBe(400);
    expect(((await longRes.json()) as ApiErrorResponse).code).toBe(
      'INVALID_MOVES',
    );

    const badActionRes = await postJson(app, '/api/run', {
      moves: ['U', 'JUMP'],
    });
    expect(badActionRes.status).toBe(400);
    expect(((await badActionRes.json()) as ApiErrorResponse).code).toBe(
      'INVALID_MOVES',
    );

    expect(redis.writeOpsCount).toBe(0);
  });
});

describe('Multi-account daily community loop: Heatmap, Leaderboard & Snoovatars (R20, R21)', () => {
  it('lets two Reddit accounts see each other across heatmap and leaderboard with Snoovatars', async () => {
    const { app, reddit } = createHarness('2026-11-30T14:00:00.000Z');
    reddit.snoovatars.set(
      'ranger_alice',
      'https://i.redd.it/snoovatar/alice.png',
    );
    reddit.snoovatars.set('ranger_bob', 'https://i.redd.it/snoovatar/bob.png');

    // Before anyone plays, dailyPlayerCount MUST be omitted (never 0)
    const initialDailyRes = await app.request('/api/daily');
    expect(initialDailyRes.status).toBe(200);
    const initialDaily = (await initialDailyRes.json()) as DailyStateResponse;
    expect('dailyPlayerCount' in initialDaily).toBe(false);
    expect(initialDaily.dailyPlayerCount).toBeUndefined();
    expect(initialDaily.archiveParks).toHaveLength(6);

    // Account A (ranger_alice) is seen by Big Rex at (3,2) on step 2
    reddit.currentUsername = 'ranger_alice';
    const aliceRunRes = await postJson(app, '/api/run', {
      moves: PARK_1_CAUGHT_MOVES,
    });
    expect(aliceRunRes.status).toBe(200);
    const aliceRun = (await aliceRunRes.json()) as SubmitRunResponse;
    expect(aliceRun.isPractice).toBe(false);
    expect(aliceRun.result.outcome).toBe('caught');
    expect(aliceRun.result.caught?.reason).toBe('cone');
    expect(aliceRun.result.caught?.dinoName).toBe('Big Rex');
    expect(aliceRun.result.caught?.tile).toEqual({ x: 3, y: 2 });
    expect(aliceRun.userProgress.hasPlayedToday).toBe(true);
    expect(aliceRun.userProgress.catchesCount).toBe(1);
    expect(aliceRun.userProgress.catchTiles).toEqual([{ x: 3, y: 2 }]);

    // Account B (ranger_bob) escapes in 9 steps (par)
    reddit.currentUsername = 'ranger_bob';
    const bobRunRes = await postJson(app, '/api/run', {
      moves: PARK_1_PAR_MOVES,
    });
    expect(bobRunRes.status).toBe(200);
    const bobRun = (await bobRunRes.json()) as SubmitRunResponse;
    expect(bobRun.result.outcome).toBe('escaped');
    expect(bobRun.result.escaped).toBe(true);
    expect(bobRun.result.stepsUsed).toBe(9);
    expect(bobRun.userProgress.bestSteps).toBe(9);
    expect(bobRun.userProgress.rank).toBe(1);
    expect(bobRun.userProgress.streak).toBe(1);
    expect(bobRun.flairUpdated).toBe(true);
    expect(reddit.flairs).toEqual([
      {
        subredditName: 'dinodashtest',
        username: 'ranger_bob',
        text: 'Escaped Park #001',
      },
    ]);

    // Account A views leaderboard & heatmap -> sees Bob on leaderboard and own "You" ring on heatmap
    reddit.currentUsername = 'ranger_alice';
    const aliceLbRes = await app.request('/api/leaderboard');
    expect(aliceLbRes.status).toBe(200);
    const aliceLb = (await aliceLbRes.json()) as LeaderboardResponse;
    expect(aliceLb.totalEscapes).toBe(1);
    expect(aliceLb.entries).toHaveLength(1);
    expect(aliceLb.entries[0]).toMatchObject({
      rank: 1,
      username: 'ranger_bob',
      steps: 9,
      par: 9,
      snoovatarUrl: 'https://i.redd.it/snoovatar/bob.png',
    });
    expect(aliceLb.entries[0]?.isCurrentUser).toBeUndefined();
    expect(aliceLb.userEntry).toBeNull();

    const aliceHeatRes = await app.request('/api/heatmap');
    expect(aliceHeatRes.status).toBe(200);
    const aliceHeat = (await aliceHeatRes.json()) as HeatmapResponse;
    expect(aliceHeat.totalCatches).toBe(1);
    expect(aliceHeat.tileCounts[PARK_1_CATCH_TILE]).toBe(1);
    expect(aliceHeat.userCatchTiles).toEqual([{ x: 3, y: 2 }]);

    // Account B views heatmap & leaderboard & daily -> sees Alice's catch on heatmap and own Snoovatar row
    reddit.currentUsername = 'ranger_bob';
    const bobHeatRes = await app.request('/api/heatmap');
    expect(bobHeatRes.status).toBe(200);
    const bobHeat = (await bobHeatRes.json()) as HeatmapResponse;
    expect(bobHeat.totalCatches).toBe(1);
    expect(bobHeat.tileCounts[PARK_1_CATCH_TILE]).toBe(1);
    expect(bobHeat.userCatchTiles).toEqual([]);

    const bobLbRes = await app.request('/api/leaderboard');
    const bobLb = (await bobLbRes.json()) as LeaderboardResponse;
    expect(bobLb.entries[0]?.isCurrentUser).toBe(true);
    expect(bobLb.userEntry?.username).toBe('ranger_bob');
    expect(bobLb.userEntry?.rank).toBe(1);

    const bobDailyRes = await app.request('/api/daily');
    const bobDaily = (await bobDailyRes.json()) as DailyStateResponse;
    expect(bobDaily.dailyPlayerCount).toBe(1);
    expect(bobDaily.snoovatarUrl).toBe('https://i.redd.it/snoovatar/bob.png');
  });

  it('orders equal-step ties by earliest finish with standard competition ranking (1, 1, 3) and pins outside-top-10 userEntry', async () => {
    const harness = createHarness('2026-11-30T09:00:00.000Z');
    const { app, reddit } = harness;

    // u_slower_early escapes in 11 steps at 09:00:00 (avatar is captured at escape time)
    reddit.currentUsername = 'u_slower_early';
    reddit.snoovatars.set(
      'u_slower_early',
      'https://i.redd.it/snoovatar/slower.png',
    );
    await postJson(app, '/api/run', { moves: PARK_1_SLOWER_ESCAPE_MOVES });

    // u_par_first escapes in 9 steps at 09:00:05
    harness.advanceMs(5_000);
    reddit.currentUsername = 'u_par_first';
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    // u_par_second escapes in 9 steps at 09:00:10
    harness.advanceMs(5_000);
    reddit.currentUsername = 'u_par_second';
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    // u_par_first replays with worse 11 steps -> must NOT regress bestSteps or earliest finish tie-break!
    harness.advanceMs(5_000);
    reddit.currentUsername = 'u_par_first';
    const replayWorseRes = await postJson(app, '/api/run', {
      moves: PARK_1_SLOWER_ESCAPE_MOVES,
    });
    const replayWorse = (await replayWorseRes.json()) as SubmitRunResponse;
    expect(replayWorse.userProgress.bestSteps).toBe(9);
    expect(replayWorse.userProgress.rank).toBe(1);

    const lbRes = await app.request('/api/leaderboard');
    const lb = (await lbRes.json()) as LeaderboardResponse;
    expect(
      lb.entries.map((e) => ({
        username: e.username,
        steps: e.steps,
        rank: e.rank,
      })),
    ).toEqual([
      { username: 'u_par_first', steps: 9, rank: 1 },
      { username: 'u_par_second', steps: 9, rank: 1 },
      { username: 'u_slower_early', steps: 11, rank: 3 },
    ]);

    // Add 9 more 9-step finishers so 11 players total have 9 steps (top 10 is full of 9-step players)
    for (let i = 1; i <= 9; i += 1) {
      harness.advanceMs(1_000);
      reddit.currentUsername = `u_extra_${i}`;
      await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    }

    // Check pinned userEntry for u_slower_early (outside top 10, 12th overall behind 11 10-step players -> rank 12)
    reddit.currentUsername = 'u_slower_early';
    const outsideLbRes = await app.request('/api/leaderboard');
    const outsideLb = (await outsideLbRes.json()) as LeaderboardResponse;
    expect(outsideLb.entries).toHaveLength(10);
    expect(outsideLb.totalEscapes).toBe(12);
    expect(outsideLb.userEntry).toMatchObject({
      rank: 12,
      username: 'u_slower_early',
      steps: 11,
      par: 9,
      snoovatarUrl: 'https://i.redd.it/snoovatar/slower.png',
      isCurrentUser: true,
    });
  });
});

describe('Practice isolation (R24)', () => {
  it('counts each ranger once per heatmap tile so one account cannot flood the map', async () => {
    const { app, reddit } = createHarness('2026-11-30T15:00:00.000Z');
    reddit.currentUsername = 'ranger_spam';
    for (let i = 0; i < 3; i += 1) {
      const res = await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
      expect(res.status).toBe(200);
    }
    const spamHeat = (await (await app.request('/api/heatmap')).json()) as HeatmapResponse;
    expect(spamHeat.tileCounts[PARK_1_CATCH_TILE]).toBe(1);
    expect(spamHeat.totalCatches).toBe(1);

    reddit.currentUsername = 'ranger_other';
    await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
    const heat = (await (await app.request('/api/heatmap')).json()) as HeatmapResponse;
    expect(heat.tileCounts[PARK_1_CATCH_TILE]).toBe(2);
    expect(heat.totalCatches).toBe(2);
  });

  it('never mutates daily leaderboard, heatmap, best, or streak during practice runs', async () => {
    const { app, redis, reddit } = createHarness('2026-11-30T12:00:00.000Z');
    reddit.currentUsername = 'ranger_practice';

    // Load archive park #2 via ?park=2
    const dailyPracticeRes = await app.request('/api/daily?park=2');
    expect(dailyPracticeRes.status).toBe(200);
    const dailyPractice = (await dailyPracticeRes.json()) as DailyStateResponse;
    expect(dailyPractice.isPractice).toBe(true);
    expect(dailyPractice.level.parkNumber).toBe(2);
    expect(dailyPractice.level.isPractice).toBe(true);

    // Practice caught run on park #2
    const caughtPracticeRes = await postJson(app, '/api/run', {
      moves: PARK_2_CAUGHT_MOVES,
      parkNumber: 2,
    });
    expect(caughtPracticeRes.status).toBe(200);
    const caughtPractice =
      (await caughtPracticeRes.json()) as SubmitRunResponse;
    expect(caughtPractice.isPractice).toBe(true);
    expect(caughtPractice.result.outcome).toBe('caught');

    // Practice escaped run on park #2
    const escapedPracticeRes = await postJson(app, '/api/run', {
      moves: PARK_2_PAR_MOVES,
      parkNumber: 2,
      isPractice: true,
    });
    expect(escapedPracticeRes.status).toBe(200);
    const escapedPractice =
      (await escapedPracticeRes.json()) as SubmitRunResponse;
    expect(escapedPractice.isPractice).toBe(true);
    expect(escapedPractice.result.escaped).toBe(true);
    expect(escapedPractice.result.stepsUsed).toBe(10);

    // Practice flag on today's park number also isolates from Redis writes
    const todayPracticeRes = await postJson(app, '/api/run', {
      moves: PARK_1_PAR_MOVES,
      parkNumber: 1,
      isPractice: true,
    });
    expect(todayPracticeRes.status).toBe(200);
    expect(((await todayPracticeRes.json()) as SubmitRunResponse).isPractice).toBe(
      true,
    );

    const dayKey = '2026-11-30';
    expect(redis.writeOpsCount).toBe(0);
    expect(await redis.zCard(lbKey(dayKey))).toBe(0);
    expect(await redis.hGetAll(heatKey(dayKey))).toEqual({});
    expect(await redis.get(bestKey(dayKey, 'ranger_practice'))).toBeUndefined();
    expect(await redis.get(streakKey('ranger_practice'))).toBeUndefined();
  });
});

describe('UTC daily streak progression (R23)', () => {
  it('increments on consecutive UTC days, keeps count on same-day replay, and resets to 1 after a skipped day', async () => {
    const harness = createHarness('2026-11-30T18:00:00.000Z');
    const { app, reddit } = harness;
    reddit.currentUsername = 'ranger_streak';

    // Day 1 (2026-11-30, Park #1): first escape -> streak 1
    const day1First = (await (
      await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })
    ).json()) as SubmitRunResponse;
    expect(day1First.userProgress.streak).toBe(1);

    // Day 1 replay escape -> keeps streak 1
    harness.advanceMs(10_000);
    const day1Replay = (await (
      await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })
    ).json()) as SubmitRunResponse;
    expect(day1Replay.userProgress.streak).toBe(1);

    // Day 2 (2026-12-01, Park #2): caught first -> preserves active streak 1, then escape -> increments to 2!
    harness.setNow(new Date('2026-12-01T08:00:00.000Z'));
    const day2Caught = (await (
      await postJson(app, '/api/run', { moves: PARK_2_CAUGHT_MOVES })
    ).json()) as SubmitRunResponse;
    expect(day2Caught.userProgress.streak).toBe(1);

    harness.advanceMs(5_000);
    const day2Escape = (await (
      await postJson(app, '/api/run', { moves: PARK_2_PAR_MOVES })
    ).json()) as SubmitRunResponse;
    expect(day2Escape.result.escaped).toBe(true);
    expect(day2Escape.userProgress.streak).toBe(2);

    // Same-day replay on Day 2 -> keeps streak 2
    harness.advanceMs(5_000);
    const day2Replay = (await (
      await postJson(app, '/api/run', { moves: PARK_2_PAR_MOVES })
    ).json()) as SubmitRunResponse;
    expect(day2Replay.userProgress.streak).toBe(2);

    // Skip Day 3 (2026-12-02) -> arrive on Day 4 (2026-12-03, Park #4)
    harness.setNow(new Date('2026-12-03T10:00:00.000Z'));
    const day4DailyBefore = (await (
      await app.request('/api/daily')
    ).json()) as DailyStateResponse;
    expect(day4DailyBefore.userProgress.streak).toBe(0);

    const day4Escape = (await (
      await postJson(app, '/api/run', { moves: PARK_4_PAR_MOVES })
    ).json()) as SubmitRunResponse;
    expect(day4Escape.userProgress.streak).toBe(1);
  });
});

describe('POST /api/share-comment — Verified spoiler-free card & clipboard fallback (R22, BG §15.2)', () => {
  it('posts exact two-line spoiler-free card from verified progress and falls back cleanly when comment API fails', async () => {
    const { app, reddit, context } = createHarness('2026-11-30T15:00:00.000Z');
    reddit.currentUsername = 'ranger_sharer';

    // Rejects sharing before playing today
    const beforePlayRes = await postJson(app, '/api/share-comment', {});
    expect(beforePlayRes.status).toBe(400);
    expect(((await beforePlayRes.json()) as ApiErrorResponse).code).toBe(
      'NO_VERIFIED_RUN',
    );

    // Rejects client-forged shareText
    const forgedShareRes = await postJson(app, '/api/share-comment', {
      shareText: '🦖 Twig & Fang #001 · 1 step · eaten 0× 😎',
    });
    expect(forgedShareRes.status).toBe(400);
    expect(((await forgedShareRes.json()) as ApiErrorResponse).code).toBe(
      'TAMPERED_PAYLOAD',
    );

    // Play 2 caught runs + 1 par escape (9 steps)
    await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
    await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    const expectedCard =
      '🦖 Twig & Fang #001 · 9 steps · eaten 2×\n🟥🟥🟩 · par 9 · 🦶 1';

    // 1. Permitted comment post succeeds
    const shareOkRes = await postJson(app, '/api/share-comment', {});
    expect(shareOkRes.status).toBe(200);
    const shareOk = (await shareOkRes.json()) as ShareCommentResponse;
    expect(shareOk).toEqual({
      posted: true,
      canPostComment: true,
      useClipboardFallback: false,
      shareText: expectedCard,
      commentId: 't1_comment_1',
      message: 'Posted! Go see who beat you.',
    });
    expect(hasShareSpoilers(shareOk.shareText)).toBe(false);
    expect(reddit.comments[0]).toEqual({
      id: 't3_dinopost01',
      commentId: 't1_comment_1',
      text: expectedCard,
      runAs: 'USER',
    });

    // 2. Comment API failure -> 200 clipboard fallback
    reddit.failSubmitComment = true;
    const shareApiFailRes = await postJson(app, '/api/share-comment', {});
    expect(shareApiFailRes.status).toBe(200);
    const shareApiFail = (await shareApiFailRes.json()) as ShareCommentResponse;
    expect(shareApiFail).toEqual({
      posted: false,
      canPostComment: false,
      useClipboardFallback: true,
      shareText: expectedCard,
      message: 'Copied. Paste it in the comments.',
    });

    // 3. Missing t3_ postId -> 200 clipboard fallback
    reddit.failSubmitComment = false;
    context.postId = undefined;
    const shareNoPostRes = await postJson(app, '/api/share-comment', {});
    expect(shareNoPostRes.status).toBe(200);
    const shareNoPost = (await shareNoPostRes.json()) as ShareCommentResponse;
    expect(shareNoPost.posted).toBe(false);
    expect(shareNoPost.useClipboardFallback).toBe(true);
    expect(shareNoPost.shareText).toBe(expectedCard);
  });
});

describe('Graceful Redis & Reddit error handling + internal Devvit endpoints (N6, BG §14.6)', () => {
  it('degrades calmly across /api/leaderboard, /api/heatmap, /api/daily, and /api/run when Redis fails', async () => {
    const { app, redis, reddit } = createHarness('2026-11-30T16:00:00.000Z');
    redis.shouldFail = true;
    reddit.failFlair = true;

    const lbRes = await app.request('/api/leaderboard');
    expect(lbRes.status).toBe(503);
    const lbErr = (await lbRes.json()) as ApiErrorResponse;
    expect(lbErr).toEqual({
      status: 'error',
      code: 'LEADERBOARD_UNAVAILABLE',
      message: 'The leaderboard is napping. Your run still counts.',
    });

    const heatRes = await app.request('/api/heatmap');
    expect(heatRes.status).toBe(200);
    const heat = (await heatRes.json()) as HeatmapResponse;
    expect(heat).toEqual({
      dayKey: '2026-11-30',
      parkNumber: 1,
      tileCounts: {},
      totalCatches: 0,
      userCatchTiles: [],
    });

    const dailyRes = await app.request('/api/daily');
    expect(dailyRes.status).toBe(200);
    const daily = (await dailyRes.json()) as DailyStateResponse;
    expect('dailyPlayerCount' in daily).toBe(false);
    expect(daily.userProgress.hasPlayedToday).toBe(false);

    const runRes = await postJson(app, '/api/run', {
      moves: PARK_1_PAR_MOVES,
    });
    expect(runRes.status).toBe(200);
    const run = (await runRes.json()) as SubmitRunResponse;
    expect(run.result.escaped).toBe(true);
    expect(run.result.stepsUsed).toBe(9);
    expect(run.userProgress.hasPlayedToday).toBe(true);
    expect(run.flairUpdated).toBe(false);
  });

  it('keeps /internal/menu/post-create and /internal/triggers/on-app-install working cleanly', async () => {
    const { app, reddit } = createHarness('2026-11-30T12:00:00.000Z');

    const menuRes = await app.request('/internal/menu/post-create', {
      method: 'POST',
    });
    expect(menuRes.status).toBe(200);
    expect(await menuRes.json()).toEqual({
      navigateTo: 'https://reddit.com/r/dinodashtest/comments/t3_post_1',
    });
    expect(reddit.customPosts[0]?.title).toBe(buildDailyPostTitle(PARK_1));

    const installRes = await postJson(app, '/internal/triggers/on-app-install', {
      type: 'OnAppInstall',
    });
    expect(installRes.status).toBe(200);
    const installJson = (await installRes.json()) as { status: string };
    expect(installJson.status).toBe('success');

    reddit.failSubmitPost = true;
    const menuFailRes = await app.request('/internal/menu/post-create', {
      method: 'POST',
    });
    expect(menuFailRes.status).toBe(400);
  });
});

describe('Server security hardening: attemptHistory cap & /api/run rate limiting (H7, N5, N6)', () => {
  it('caps stored attemptHistory at MAX_ATTEMPT_HISTORY (50) while keeping exact attemptsCount and catchesCount', async () => {
    const harness = createHarness('2026-11-30T10:00:00.000Z');
    const { app, redis, reddit } = harness;
    reddit.currentUsername = 'ranger_grinder';

    // Submit 55 caught runs spaced 3 s apart (well below the 30/min rate limit)
    for (let i = 0; i < 55; i += 1) {
      harness.advanceMs(3_000);
      const res = await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
      expect(res.status).toBe(200);
    }

    // Escape on attempt 56
    harness.advanceMs(3_000);
    const escapeRes = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    expect(escapeRes.status).toBe(200);
    const escapeJson = (await escapeRes.json()) as SubmitRunResponse;

    expect(escapeJson.userProgress.attemptsCount).toBe(56);
    expect(escapeJson.userProgress.catchesCount).toBe(55);
    expect(escapeJson.userProgress.escaped).toBe(true);
    expect(escapeJson.userProgress.attemptHistory).toHaveLength(MAX_ATTEMPT_HISTORY);
    expect(escapeJson.userProgress.attemptHistory[MAX_ATTEMPT_HISTORY - 1]).toBe('escaped');

    const storedRaw = await redis.get(bestKey('2026-11-30', 'ranger_grinder'));
    expect(storedRaw).toBeDefined();
    const storedParsed = JSON.parse(storedRaw!) as SubmitRunResponse['userProgress'];
    expect(storedParsed.attemptHistory).toHaveLength(MAX_ATTEMPT_HISTORY);
  });

  it('enforces 30 runs/min per-user rate limit with 429 RATE_LIMITED, isolates users, resets next minute, and fails open on Redis error', async () => {
    const harness = createHarness('2026-11-30T11:00:10.000Z');
    const { app, redis, reddit } = harness;
    reddit.currentUsername = 'ranger_rapid';

    for (let i = 0; i < RUN_RATE_LIMIT_MAX_PER_MINUTE; i += 1) {
      const okRes = await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
      expect(okRes.status).toBe(200);
    }

    // 31st run in the same UTC minute -> 429 RATE_LIMITED with Retry-After and calm ranger copy
    const limitedRes = await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
    expect(limitedRes.status).toBe(429);
    expect(Number(limitedRes.headers.get('retry-after'))).toBeGreaterThanOrEqual(1);
    const limitedBody = (await limitedRes.json()) as ApiErrorResponse;
    expect(limitedBody.status).toBe('error');
    expect(limitedBody.code).toBe('RATE_LIMITED');
    expect(limitedBody.message).toContain('ranger');

    // Another user in the same minute is NOT blocked
    reddit.currentUsername = 'ranger_calm';
    const otherUserRes = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    expect(otherUserRes.status).toBe(200);

    // If Redis fails while rate-limited user retries, fail-open allows gameplay to continue (200)
    reddit.currentUsername = 'ranger_rapid';
    redis.shouldFail = true;
    const failOpenRes = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    expect(failOpenRes.status).toBe(200);
    redis.shouldFail = false;

    // Advancing into the next minute window resets the user's quota cleanly
    harness.advanceMs(60_000);
    const nextWindowRes = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    expect(nextWindowRes.status).toBe(200);
  });
});

describe('Step 1 data-loss fixes: midnight rollover, concurrent runs, anonymous rate limit', () => {
  it('rejects a daily run loaded before UTC midnight and submitted after it with 409 DAY_CHANGED', async () => {
    const harness = createHarness('2026-11-30T23:59:30.000Z');
    const { app, redis } = harness;
    const daily = (await (await app.request('/api/daily')).json()) as DailyStateResponse;

    harness.advanceMs(50_000); // 00:00:20 next UTC day
    const res = await postJson(app, '/api/run', {
      moves: PARK_1_PAR_MOVES,
      parkNumber: daily.level.parkNumber,
      isPractice: false,
    });

    expect(res.status).toBe(409);
    expect(((await res.json()) as ApiErrorResponse).code).toBe('DAY_CHANGED');
    expect(redis.zsets.size).toBe(0);
    expect(redis.strings.get(bestKey('2026-12-01', 'ranger_alice'))).toBeUndefined();
  });

  it.each([
    ['returns null', false],
    ['throws', true],
  ])('keeps attemptsCount and leaderboard score consistent when 3 runs land concurrently (aborted exec %s)', async (_label, throwOnConflict) => {
    for (let trial = 0; trial < 10; trial += 1) {
      const { app, redis } = createHarness('2026-11-30T12:00:00.000Z');
      redis.jitter = true;
      redis.throwOnConflict = throwOnConflict;

      const responses = await Promise.all([
        postJson(app, '/api/run', { moves: PARK_1_SLOWER_ESCAPE_MOVES }),
        postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES }),
        postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES }),
      ]);
      expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);

      const stored = JSON.parse(
        redis.strings.get(bestKey('2026-11-30', 'ranger_alice'))!,
      ) as SubmitRunResponse['userProgress'];
      const lbScore = await redis.zScore(lbKey('2026-11-30'), 'ranger_alice');

      expect(stored.attemptsCount).toBe(3);
      expect(stored.catchesCount).toBe(1);
      expect(stored.bestSteps).toBe(PARK_1_PAR_MOVES.length);
      expect(Math.floor(lbScore!)).toBe(stored.bestSteps);
    }
  });

  it('answers DAY_CHANGED before looking the park up, so a daily run for an unservable park is not a 404', async () => {
    const { app, redis } = createHarness('2026-11-30T12:00:00.000Z');
    const res = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES, parkNumber: 99, isPractice: false });

    expect(res.status).toBe(409);
    expect(((await res.json()) as ApiErrorResponse).code).toBe('DAY_CHANGED');
    expect(redis.writeOpsCount).toBe(0);
    // Practice runs for unknown parks are still rejected as not found.
    expect((await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES, parkNumber: 99, isPractice: true })).status).toBe(404);
  });

  it('does not rate-limit logged-out players through a shared anonymous bucket', async () => {
    const { app, reddit } = createHarness('2026-11-30T11:00:10.000Z');
    reddit.currentUsername = undefined;

    for (let i = 0; i < RUN_RATE_LIMIT_MAX_PER_MINUTE + 5; i += 1) {
      const res = await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
      expect(res.status).toBe(200);
    }
  });
});

describe('Step 2 player-facing fixes: one share comment and one flair per day', () => {
  it('posts the share comment once per day; repeat taps get the clipboard fallback', async () => {
    const { app, reddit } = createHarness('2026-11-30T12:00:00.000Z');
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    const first = (await (await postJson(app, '/api/share-comment', {})).json()) as ShareCommentResponse;
    const second = (await (await postJson(app, '/api/share-comment', {})).json()) as ShareCommentResponse;
    const third = (await (await postJson(app, '/api/share-comment', {})).json()) as ShareCommentResponse;

    expect(first.posted).toBe(true);
    expect(second).toMatchObject({ posted: false, useClipboardFallback: true });
    expect(third).toMatchObject({ posted: false, useClipboardFallback: true });
    expect(second.shareText).toBe(first.shareText);
    expect(reddit.comments).toHaveLength(1);
  });

  it('frees the day\'s share when Reddit rejects the comment, so a retry can still post', async () => {
    const { app, reddit } = createHarness('2026-11-30T12:00:00.000Z');
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    reddit.failSubmitComment = true;
    const failed = (await (await postJson(app, '/api/share-comment', {})).json()) as ShareCommentResponse;
    reddit.failSubmitComment = false;
    const retry = (await (await postJson(app, '/api/share-comment', {})).json()) as ShareCommentResponse;

    expect(failed.posted).toBe(false);
    expect(retry.posted).toBe(true);
    expect(reddit.comments).toHaveLength(1);
  });

  it('sets flair only on the first escape of the day', async () => {
    const harness = createHarness('2026-11-30T12:00:00.000Z');
    const { app, reddit } = harness;

    const first = (await (await postJson(app, '/api/run', { moves: PARK_1_SLOWER_ESCAPE_MOVES })).json()) as SubmitRunResponse;
    harness.advanceMs(3_000);
    const second = (await (await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })).json()) as SubmitRunResponse;
    harness.advanceMs(3_000);
    const third = (await (await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })).json()) as SubmitRunResponse;

    expect(first.flairUpdated).toBe(true);
    expect(second.flairUpdated).toBeUndefined();
    expect(third.flairUpdated).toBeUndefined();
    expect(reddit.flairs).toHaveLength(1);
  });
});

describe('Step 2 follow-ups: share counter, flair retry, Redis-down share', () => {
  it('(e) a rejected first share does not lock out retries when a second tap overlaps it', async () => {
    const { app, reddit, redis } = createHarness('2026-11-30T12:00:00.000Z');
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    // Tap 1's comment is rejected slowly; tap 2 (another tab) arrives while it is in flight.
    vi.spyOn(reddit, 'submitComment').mockImplementationOnce(
      () => new Promise((_, reject) => setTimeout(() => reject(new Error('Reddit hiccup')), 20)),
    );
    const [tap1, tap2] = await Promise.all([
      postJson(app, '/api/share-comment', {}),
      postJson(app, '/api/share-comment', {}),
    ]);
    expect(((await tap1.json()) as ShareCommentResponse).posted).toBe(false);
    expect(((await tap2.json()) as ShareCommentResponse).posted).toBe(false);
    expect(redis.strings.get('shared:2026-11-30:ranger_alice')).toBe('0');

    const retry = (await (await postJson(app, '/api/share-comment', {})).json()) as ShareCommentResponse;
    expect(retry.posted).toBe(true);
    expect(reddit.comments).toHaveLength(1);
  });

  it('(g) retries flair on the next escape when Reddit rejected it, then stops once it sticks', async () => {
    const harness = createHarness('2026-11-30T12:00:00.000Z');
    const { app, reddit } = harness;

    reddit.failFlair = true;
    const first = (await (await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })).json()) as SubmitRunResponse;
    reddit.failFlair = false;
    harness.advanceMs(3_000);
    const second = (await (await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })).json()) as SubmitRunResponse;
    harness.advanceMs(3_000);
    const third = (await (await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })).json()) as SubmitRunResponse;

    expect(first.flairUpdated).toBe(false);
    expect(second.flairUpdated).toBe(true);
    expect(third.flairUpdated).toBeUndefined();
    expect(reddit.flairs).toHaveLength(1);
  });

  it('(h) falls back to the clipboard and posts nothing when Redis fails during share', async () => {
    const { app, reddit, redis } = createHarness('2026-11-30T12:00:00.000Z');
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    vi.spyOn(redis, 'incrBy').mockRejectedValue(new Error('Simulated Redis outage'));
    const res = await postJson(app, '/api/share-comment', {});

    expect(res.status).toBe(200);
    expect((await res.json()) as ShareCommentResponse).toMatchObject({ posted: false, useClipboardFallback: true });
    expect(reddit.comments).toHaveLength(0);
  });
});

describe('Step 4 scale & reliability', () => {
  it('(8) ranks with tiny Redis reads however many players are faster, and /api/heatmap skips rank', async () => {
    const { app, redis, reddit } = createHarness('2026-11-30T12:00:00.000Z');
    for (let i = 0; i < 50; i += 1) {
      reddit.currentUsername = `par_${i}`;
      await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    }
    reddit.currentUsername = 'slow_ranger';
    const zRangeSpy = vi.spyOn(redis, 'zRange');

    const run = (await (await postJson(app, '/api/run', { moves: PARK_1_SLOWER_ESCAPE_MOVES })).json()) as SubmitRunResponse;
    const daily = (await (await app.request('/api/daily')).json()) as DailyStateResponse;
    expect(run.userProgress.rank).toBe(51);
    expect(daily.userProgress.rank).toBe(51);
    for (const call of zRangeSpy.mock.results) {
      expect(((await call.value) as ZMemberEntry[]).length).toBeLessThanOrEqual(1);
    }

    zRangeSpy.mockClear();
    await app.request('/api/heatmap');
    expect(zRangeSpy).not.toHaveBeenCalled();
  });

  it('(9) expires per-day keys after 8 days but keeps the streak', async () => {
    const harness = createHarness('2026-11-30T12:00:00.000Z');
    const { app, redis } = harness;
    await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
    harness.advanceMs(3_000);
    await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });

    const ttl = 8 * 86_400;
    expect(redis.expirations.get(bestKey('2026-11-30', 'ranger_alice'))).toBe(ttl);
    expect(redis.expirations.get(lbKey('2026-11-30'))).toBe(ttl);
    expect(redis.expirations.get(heatKey('2026-11-30'))).toBe(ttl);
    expect(redis.expirations.get('avatars:2026-11-30')).toBe(ttl);
    expect(redis.expirations.has(streakKey('ranger_alice'))).toBe(false);
  });

  it('(10) the daily scheduler task creates a unique title for each UTC day', async () => {
    const harness = createHarness('2026-11-30T00:00:05.000Z');
    const { app, reddit } = harness;
    const res = await postJson(app, '/internal/scheduler/daily-post', {});
    expect(res.status).toBe(200);
    expect(reddit.customPosts).toHaveLength(1);
    expect(reddit.customPosts[0]?.title).toBe(buildDailyPostTitle(PARK_1));

    // Next UTC day gets a distinct park title
    harness.setNow(new Date('2026-12-01T00:00:05.000Z'));
    const res2 = await postJson(app, '/internal/scheduler/daily-post', {});
    expect(res2.status).toBe(200);
    expect(reddit.customPosts[1]?.title).toBe(buildDailyPostTitle(PARK_2));
    expect(reddit.customPosts[1]?.title).not.toBe(reddit.customPosts[0]?.title);

    reddit.failSubmitPost = true;
    expect((await postJson(app, '/internal/scheduler/daily-post', {})).status).toBe(500);
  });

  it('(11) opening the leaderboard makes no Reddit avatar calls for players stored on escape', async () => {
    const { app, reddit } = createHarness('2026-11-30T12:00:00.000Z');
    for (const name of ['rex_fan', 'raptor_dodger', 'no_avatar']) {
      reddit.currentUsername = name;
      if (name !== 'no_avatar') reddit.snoovatars.set(name, `https://i.redd.it/snoovatar/${name}.png`);
      await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    }
    const avatarSpy = vi.spyOn(reddit, 'getSnoovatarUrl');

    const lb = (await (await app.request('/api/leaderboard')).json()) as LeaderboardResponse;
    expect(avatarSpy).not.toHaveBeenCalled();
    expect(lb.entries.find((e) => e.username === 'rex_fan')?.snoovatarUrl).toBe('https://i.redd.it/snoovatar/rex_fan.png');
    expect(lb.entries.find((e) => e.username === 'no_avatar')?.snoovatarUrl).toBeUndefined();
  });

  it('(follow-up a) closes the WATCH when stored progress is corrupt', async () => {
    const { app, redis } = createHarness('2026-11-30T12:00:00.000Z');
    await redis.set(bestKey('2026-11-30', 'ranger_alice'), '{not json');
    const res = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES });
    expect(res.status).toBe(200);
    expect(redis.unwatchCount).toBe(1);
  });
});

describe('Step 5 hardening', () => {
  it('(15) rejects oversized /api bodies with 413 before parsing, and still accepts normal runs', async () => {
    const { app, redis } = createHarness('2026-11-30T12:00:00.000Z');
    const huge = { moves: PARK_1_PAR_MOVES, padding: 'x'.repeat(API_BODY_LIMIT_BYTES) };

    for (const path of ['/api/run', '/api/share-comment']) {
      const res = await postJson(app, path, huge);
      expect(res.status).toBe(413);
      expect(((await res.json()) as ApiErrorResponse).code).toBe('PAYLOAD_TOO_LARGE');
    }
    expect(redis.writeOpsCount).toBe(0);
    expect((await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES })).status).toBe(200);
  });
});

describe('Checkpoint (item 19): "safe so far" runs', () => {
  it('counts a safe partial run as an attempt, not as eaten, and keeps it off the share squares', async () => {
    const { app, redis } = createHarness('2026-11-30T12:00:00.000Z');
    const res = await postJson(app, '/api/run', { moves: PARK_1_PAR_MOVES.slice(0, 3) });
    const body = (await res.json()) as SubmitRunResponse;
    expect(body.result.caught?.reason).toBe('out_of_steps');
    expect(body.userProgress).toMatchObject({ hasPlayedToday: true, attemptsCount: 1, catchesCount: 0, attemptHistory: [] });

    await postJson(app, '/api/run', { moves: PARK_1_CAUGHT_MOVES });
    const stored = JSON.parse(redis.strings.get(bestKey('2026-11-30', 'ranger_alice'))!) as SubmitRunResponse['userProgress'];
    expect(stored).toMatchObject({ attemptsCount: 2, catchesCount: 1, attemptHistory: ['caught'] });
  });
});

describe('Monthly Ranger Points leaderboard & automated end-of-month standings post', () => {
  it('ranks monthly points descending with competition ties, pins outside-top-10 userEntry, and skips replay farming', async () => {
    const harness = createHarness('2026-12-01T10:00:00.000Z');
    const { app, reddit, redis } = harness;

    // 10 rangers escape cleanly on Day 1 (Park #2, Par 10 -> (100+40+50+25)=215 pts)
    for (let i = 1; i <= 10; i += 1) {
      reddit.currentUsername = `u_top_${i}`;
      reddit.snoovatars.set(`u_top_${i}`, `https://i.redd.it/snoovatar/top_${i}.png`);
      const res = await postJson(app, '/api/run', { moves: PARK_2_PAR_MOVES });
      expect(res.status).toBe(200);
    }

    // u_top_1 also escapes on Day 4 (Park #4, Par 11 -> +205 pts = 420 pts total) -> solo #1
    harness.setNow(new Date('2026-12-03T12:00:00.000Z'));
    reddit.currentUsername = 'u_top_1';
    await postJson(app, '/api/run', { moves: PARK_4_PAR_MOVES });

    // Replaying Day 4 must not farm extra monthly points
    await postJson(app, '/api/run', { moves: PARK_4_PAR_MOVES });
    expect(await redis.zScore(monthlyLbKey('2026-12'), 'u_top_1')).toBe(420);

    // u_late escapes Park #4 cleanly (Par 11 -> (100+30+50+25)=205 pts < 215 -> rank 11)
    reddit.currentUsername = 'u_late';
    reddit.snoovatars.set('u_late', 'https://i.redd.it/snoovatar/late.png');
    await postJson(app, '/api/run', { moves: PARK_4_PAR_MOVES });

    // Verify monthly leaderboard returns top 10 + pinned u_late at rank 11 with cached Snoovatars
    const avatarSpy = vi.spyOn(reddit, 'getSnoovatarUrl');
    const res = await app.request('/api/leaderboard/monthly');
    expect(res.status).toBe(200);
    const lb = (await res.json()) as MonthlyLeaderboardResponse;
    expect(avatarSpy).not.toHaveBeenCalled();
    expect(lb.monthKey).toBe('2026-12');
    expect(lb.monthLabel).toBe('December 2026');
    expect(lb.totalRangers).toBe(11);
    expect(lb.entries).toHaveLength(10);
    expect(lb.entries[0]).toMatchObject({ rank: 1, username: 'u_top_1', points: 420 });
    expect(lb.entries[1]?.rank).toBe(2);
    expect(lb.entries[2]?.rank).toBe(2); // 9-way tie for #2 at 215 pts
    expect(lb.userEntry).toMatchObject({
      rank: 11,
      username: 'u_late',
      points: 205,
      snoovatarUrl: 'https://i.redd.it/snoovatar/late.png',
      isCurrentUser: true,
    });
  });

  it('posts previous month standings on the 1st UTC, awards champion flair, prevents duplicate runs, and skips empty months', async () => {
    const harness = createHarness('2026-12-01T10:00:00.000Z');
    const { app, reddit } = harness;

    // Two players escape in December 2026
    reddit.currentUsername = 'ranger_champ';
    await postJson(app, '/api/run', { moves: PARK_2_PAR_MOVES }); // 215 pts
    harness.setNow(new Date('2026-12-03T10:00:00.000Z'));
    await postJson(app, '/api/run', { moves: PARK_4_PAR_MOVES }); // +205 -> 420 pts

    reddit.currentUsername = 'ranger_second';
    await postJson(app, '/api/run', { moves: PARK_4_PAR_MOVES }); // 205 pts

    // 1st of January 2027 at 00:05 UTC -> posts December 2026 standings!
    harness.setNow(new Date('2027-01-01T00:05:00.000Z'));

    // First simulate a transient Reddit failure -> lock must release so retry succeeds
    reddit.failSubmitPost = true;
    expect((await postJson(app, '/internal/scheduler/monthly-leaderboard', {})).status).toBe(500);
    expect(reddit.textPosts).toHaveLength(0);

    // Retry succeeds
    reddit.failSubmitPost = false;
    const okRes = await postJson(app, '/internal/scheduler/monthly-leaderboard', {});
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toMatchObject({
      status: 'success',
      monthKey: '2026-12',
      title: 'Twig & Fang · December 2026 standings: top rangers of the month',
    });
    expect(reddit.textPosts).toHaveLength(1);
    const post = reddit.textPosts[0]!;
    expect(post.text).toContain('| #1 | u/ranger_champ | 420 pts |');
    expect(post.text).toContain('| #2 | u/ranger_second | 205 pts |');
    expect(post.text).toContain('January 2027 starts fresh at 0 points.');
    expect(post.text).not.toMatch(/\p{Extended_Pictographic}|\u2014/u);
    expect(reddit.flairs.some((f) => f.username === 'ranger_champ' && f.text === 'December Top Ranger')).toBe(true);

    // Duplicate scheduler trigger on the same month is skipped cleanly
    const dupRes = await postJson(app, '/internal/scheduler/monthly-leaderboard', {});
    expect(dupRes.status).toBe(200);
    expect(await dupRes.json()).toEqual({
      status: 'skipped',
      reason: 'already_posted',
      monthKey: '2026-12',
    });
    expect(reddit.textPosts).toHaveLength(1);

    // February 1st with zero January escapes skips posting cleanly
    harness.setNow(new Date('2027-02-01T00:05:00.000Z'));
    const emptyRes = await postJson(app, '/internal/scheduler/monthly-leaderboard', {});
    expect(emptyRes.status).toBe(200);
    expect(await emptyRes.json()).toEqual({
      status: 'skipped',
      reason: 'no_entries',
      monthKey: '2027-01',
    });
    expect(reddit.textPosts).toHaveLength(1);
  });

  it('supports moderator menu on-demand monthly standings post and friendly empty toast', async () => {
    const harness = createHarness('2026-12-06T12:00:00.000Z');
    const { app, reddit } = harness;

    // Empty month -> calm toast, no post
    const emptyMenu = await postJson(app, '/internal/menu/monthly-leaderboard', {});
    expect(emptyMenu.status).toBe(200);
    expect(await emptyMenu.json()).toEqual({
      showToast: 'No monthly escapes recorded yet. Escape a daily park first.',
    });
    expect(reddit.textPosts).toHaveLength(0);

    // After an escape in Dec 2026 -> posts current month standings and navigates to it
    harness.setNow(new Date('2026-12-01T12:00:00.000Z'));
    reddit.currentUsername = 'ranger_mod_demo';
    await postJson(app, '/api/run', { moves: PARK_2_PAR_MOVES });

    const postedMenu = await postJson(app, '/internal/menu/monthly-leaderboard', {});
    expect(postedMenu.status).toBe(200);
    expect(await postedMenu.json()).toEqual({
      navigateTo: 'https://reddit.com/r/dinodashtest/comments/t3_text_1',
    });
    expect(reddit.textPosts[0]?.title).toBe(
      'Twig & Fang · December 2026 standings: top rangers of the month',
    );
  });
});
