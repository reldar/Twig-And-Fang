import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { isSundaySafariDayKey, parkNumberFromDayKey, weekdayFromDayKey } from '../../shared/daily';
import { fingerprintLevel } from '../../shared/generator/fingerprint';
import { LEVELS as TUTORIAL_PARKS } from '../../shared/levels';
import { calculateEscapePoints } from '../../shared/scoring';
import { simulateRun } from '../../shared/sim';
import { solveLevel, validateLevelSchema } from '../../shared/solver';
import {
  monthlyLbKey,
  pointsKey,
  type ArchiveParkSummary,
  type DailyStateResponse,
  type MonthlyLeaderboardResponse,
  type SubmitRunResponse,
} from '../../shared/types';
import { createApp } from '../app';
import { BANK_DAY_KEYS, DAILY_BANK } from '../bank';
import { buildDailyPostTitle, DAILY_POST_HOOKS, pickDailyPostHook } from '../postTitle';
import type { RedditLike, RedisLike, RedisTxLike, ZMemberEntry, ZRangeByOptions } from '../storage';

class MiniRedis implements RedisLike {
  readonly strings = new Map<string, string>();
  readonly hashes = new Map<string, Map<string, string>>();
  readonly zsets = new Map<string, Map<string, number>>();

  async get(k: string) { return this.strings.get(k); }
  async set(k: string, v: string) { this.strings.set(k, v); return 'OK'; }
  async incrBy(k: string, v: number) {
    const next = (Number(this.strings.get(k) ?? '0') || 0) + v;
    this.strings.set(k, String(next));
    return next;
  }
  async expire() {}
  async zAdd(k: string, ...members: ZMemberEntry[]) {
    const z = this.zsets.get(k) ?? new Map<string, number>();
    this.zsets.set(k, z);
    for (const m of members) z.set(m.member, m.score);
    return members.length;
  }
  async zIncrBy(k: string, member: string, value: number) {
    const z = this.zsets.get(k) ?? new Map<string, number>();
    this.zsets.set(k, z);
    const next = (z.get(member) ?? 0) + value;
    z.set(member, next);
    return next;
  }
  async zRange(k: string, start: number | string = 0, stop: number | string = -1, options?: ZRangeByOptions) {
    const z = this.zsets.get(k);
    if (!z) return [];
    const asc = [...z.entries()].map(([member, score]) => ({ member, score })).sort((a, b) => a.score - b.score);
    const ordered = options?.reverse ? [...asc].reverse() : asc;
    if (options?.by === 'score') {
      const min = start === '-inf' ? -Infinity : Number(start);
      const max = stop === '+inf' ? Infinity : Number(stop);
      let out = ordered.filter((e) => e.score >= min && e.score <= max);
      if (options.limit) out = out.slice(options.limit.offset, options.limit.offset + options.limit.count);
      return out;
    }
    const s = Number(start);
    const e = Number(stop) < 0 ? ordered.length - 1 : Number(stop);
    return ordered.slice(s, e + 1);
  }
  async zScore(k: string, member: string) { return this.zsets.get(k)?.get(member); }
  async zRank(k: string, member: string) {
    const list = await this.zRange(k);
    const idx = list.findIndex((e) => e.member === member);
    return idx >= 0 ? idx : undefined;
  }
  async zCard(k: string) { return this.zsets.get(k)?.size ?? 0; }
  async hIncrBy(k: string, f: string, v: number) {
    const h = this.hashes.get(k) ?? new Map<string, string>();
    this.hashes.set(k, h);
    const next = (Number(h.get(f) ?? '0') || 0) + v;
    h.set(f, String(next));
    return next;
  }
  async hGetAll(k: string) { return Object.fromEntries(this.hashes.get(k)?.entries() ?? []); }
  async hSet(k: string, fv: Record<string, string>) {
    const h = this.hashes.get(k) ?? new Map<string, string>();
    this.hashes.set(k, h);
    for (const [f, v] of Object.entries(fv)) h.set(f, v);
    return Object.keys(fv).length;
  }
  async watch(): Promise<RedisTxLike> {
    const ops: Array<() => Promise<void>> = [];
    return {
      multi: async () => {},
      set: async (k, v) => { ops.push(async () => { await this.set(k, v); }); },
      zAdd: async (k, ...m) => { ops.push(async () => { await this.zAdd(k, ...m); }); },
      zIncrBy: async (k, m, v) => { ops.push(async () => { await this.zIncrBy(k, m, v); }); },
      hIncrBy: async (k, f, v) => { ops.push(async () => { await this.hIncrBy(k, f, v); }); },
      expire: async () => {},
      exec: async () => { for (const op of ops) await op(); return ops.map(() => 'OK'); },
      unwatch: async () => {},
    };
  }
}

function makeHarness(isoDate: string) {
  let now = new Date(isoDate);
  const redis = new MiniRedis();
  const flairs: string[] = [];
  const customPosts: Array<{ subredditName?: string; title: string }> = [];
  const reddit: RedditLike = {
    getCurrentUsername: async () => 'ranger_sam',
    getSnoovatarUrl: async () => undefined,
    setUserFlair: async ({ text }) => { if (text) flairs.push(text); },
    submitComment: async () => ({ id: 't1_abc' }),
    submitCustomPost: async (opts) => {
      customPosts.push(opts);
      return { id: `t3_xyz_${customPosts.length}` };
    },
    submitPost: async (opts) => {
      customPosts.push(opts);
      return { id: `t3_txt_${customPosts.length}` };
    },
  };
  const app = createApp({
    redis,
    reddit,
    context: { postId: 't3_post', subredditName: 'twig_and_fang_dev' },
    now: () => now,
    levels: TUTORIAL_PARKS,
    dailyBank: DAILY_BANK,
  });
  return { app, redis, flairs, customPosts, setNow: (d: string) => { now = new Date(d); } };
}

describe('server daily bank, anti-spoiler guards & Sunday Safari 2x points', () => {
  it('serves only today from the bank, hides past and future daily parks, and returns empty archiveParks', async () => {
    const { app } = makeHarness('2026-12-05T12:00:00Z'); // Saturday Park #006

    const dailyRes = await app.request('/api/daily');
    expect(dailyRes.status).toBe(200);
    const daily = (await dailyRes.json()) as DailyStateResponse;
    expect(daily.level.parkNumber).toBe(6);
    expect(daily.level.specialEvent).toBeUndefined();
    expect(daily.archiveParks).toEqual([]);

    // Strictly block both future parks (#007, #021) AND previous daily parks (#003, #005)
    expect((await app.request('/api/daily?park=7')).status).toBe(404);
    expect((await app.request('/api/daily?park=21')).status).toBe(404);
    expect((await app.request('/api/daily?park=3')).status).toBe(404);
    expect((await app.request('/api/daily?park=5')).status).toBe(404);

    // Today's park (#006) is open
    const todayExplicit = await app.request('/api/daily?park=6');
    expect(todayExplicit.status).toBe(200);
    const todayBody = (await todayExplicit.json()) as DailyStateResponse;
    expect(todayBody.level.parkNumber).toBe(6);

    // /api/archive stays empty in daily-bank mode (players use the 7 offline tutorial parks)
    const archRes = await app.request('/api/archive');
    expect(archRes.status).toBe(200);
    const arch = (await archRes.json()) as { todayParkNumber: number; parks: ArchiveParkSummary[] };
    expect(arch.todayParkNumber).toBe(6);
    expect(arch.parks).toEqual([]);
  });

  it('awards exact 2x Ranger Points on Sunday Safari without double-counting replays and rejects tampered points', async () => {
    const { app, redis, flairs } = makeHarness('2026-12-06T12:00:00Z'); // Sunday Safari Park #007

    const daily = (await (await app.request('/api/daily')).json()) as DailyStateResponse;
    expect(daily.level.parkNumber).toBe(7);
    expect(daily.level.specialEvent).toBe('sunday_safari');
    expect(daily.level.pointsMultiplier).toBe(2);

    const solved = solveLevel(daily.level);
    expect(solved.solvable).toBe(true);

    // Tampered points payload must be rejected
    const tamper = await app.request('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moves: solved.solution, points: 99999 }),
    });
    expect(tamper.status).toBe(400);

    // Legitimate escape on Sunday Safari earns exact 2x points
    const runRes = await app.request('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moves: solved.solution, parkNumber: 7, isPractice: false }),
    });
    expect(runRes.status).toBe(200);
    const run = (await runRes.json()) as SubmitRunResponse;
    const expectedPoints = calculateEscapePoints({
      escaped: true,
      stepsUsed: daily.level.par,
      par: daily.level.par,
      catchesCount: 0,
      pointsMultiplier: 2,
    });
    expect(run.result.escaped).toBe(true);
    expect(run.userProgress.pointsEarned).toBe(expectedPoints);
    expect(run.userProgress.totalPoints).toBe(expectedPoints);
    expect(await redis.get(pointsKey('ranger_sam'))).toBe(String(expectedPoints));
    expect(await redis.zScore(monthlyLbKey('2026-12'), 'ranger_sam')).toBe(expectedPoints);
    expect(flairs).toContain('Escaped Sunday Safari #007');

    // Replaying the exact same winning plan does not farm extra lifetime or monthly points
    const replayRes = await app.request('/api/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moves: solved.solution, parkNumber: 7, isPractice: false }),
    });
    const replay = (await replayRes.json()) as SubmitRunResponse;
    expect(replay.userProgress.pointsEarned).toBe(expectedPoints);
    expect(replay.userProgress.totalPoints).toBe(expectedPoints);
    expect(await redis.zScore(monthlyLbKey('2026-12'), 'ranger_sam')).toBe(expectedPoints);

    const monthlyRes = await app.request('/api/leaderboard/monthly');
    expect(monthlyRes.status).toBe(200);
    const monthly = (await monthlyRes.json()) as MonthlyLeaderboardResponse;
    expect(monthly.entries[0]).toMatchObject({ rank: 1, username: 'ranger_sam', points: expectedPoints });
  });

  it('never imports server daily bank or generator modules from src/client', () => {
    const clientRoot = path.resolve(__dirname, '../../client');
    const stack = [clientRoot];
    const violations: string[] = [];

    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== '__tests__') stack.push(full);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          const content = fs.readFileSync(full, 'utf8');
          if (/server\/bank|bank-v1|shared\/generator/.test(content)) {
            violations.push(path.relative(clientRoot, full));
          }
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it('validates all 90 bundled bank parks: exact par, unique 8-symmetry layouts, and bi-weekly Sunday Safaris', () => {
    expect(BANK_DAY_KEYS.length).toBeGreaterThanOrEqual(90);

    const seenFingerprints = new Set<string>(TUTORIAL_PARKS.map((l) => fingerprintLevel(l)));
    let safariCount = 0;

    for (const dayKey of BANK_DAY_KEYS) {
      const level = DAILY_BANK[dayKey]!;
      const schema = validateLevelSchema(level);
      expect(schema.valid, `Schema errors for ${dayKey}: ${schema.errors.join('; ')}`).toBe(true);
      expect(level.parkNumber).toBe(parkNumberFromDayKey(dayKey));
      expect(level.weekday).toBe(weekdayFromDayKey(dayKey));

      const solved = solveLevel(level);
      expect(solved.solvable, `Unsolvable bank park ${dayKey}`).toBe(true);
      expect(solved.par, `Par mismatch for ${dayKey}`).toBe(level.par);
      const sim = simulateRun(level, solved.solution!);
      expect(sim.escaped).toBe(true);
      expect(sim.stepsUsed).toBe(level.par);

      const fp = fingerprintLevel(level);
      expect(seenFingerprints.has(fp), `Duplicate canonical park layout on ${dayKey}`).toBe(false);
      seenFingerprints.add(fp);

      if (isSundaySafariDayKey(dayKey)) {
        safariCount += 1;
        expect(level.specialEvent).toBe('sunday_safari');
        expect(level.pointsMultiplier).toBe(2);
        expect(level.dinos.length).toBe(3);
        expect(level.par).toBeGreaterThanOrEqual(13);
      } else {
        expect(level.specialEvent).toBeUndefined();
      }
    }

    expect(safariCount).toBeGreaterThanOrEqual(6);
  }, 20_000);

  it('auto-generates unique, guardrail-clean daily post titles across all 90 bank days including Sunday Safari', async () => {
    const seenTitles = new Set<string>();
    let prevHook = '';

    const bannedPatterns = [
      /\p{Extended_Pictographic}/u,
      /\bjurassic\b|\bisla\s+nublar\b|\bingen\b|\bhammond\b|\bblue\b|\bclever\s+girl\b|\blife\s+finds\b/i,
      /\bdelve\b|\bleverage\b|\bseamless\b|\bultimate\b|\belevate\b|\bunleash\b|\u2014/i,
      /\bnot\s+[^,.!?]+,\s+(?:just|but)\s+/i,
      /\bBig Rex\b|\bDot\b/,
    ];

    for (const allHooks of Object.values(DAILY_POST_HOOKS)) {
      for (const hook of allHooks) {
        for (const pat of bannedPatterns) {
          expect(hook, `Hook failed guardrail ${pat}: "${hook}"`).not.toMatch(pat);
        }
      }
    }

    for (const dayKey of BANK_DAY_KEYS) {
      const level = DAILY_BANK[dayKey]!;
      const title = buildDailyPostTitle(level);
      const { tier, hook } = pickDailyPostHook(level);

      expect(seenTitles.has(title), `Duplicate title on ${dayKey}: "${title}"`).toBe(false);
      seenTitles.add(title);
      expect(title.length).toBeLessThanOrEqual(140);
      expect(hook).not.toBe(prevHook);
      prevHook = hook;

      if (isSundaySafariDayKey(dayKey)) {
        expect(tier).toBe('sundaySafari');
        expect(title).toContain('(Sunday Safari · 2x pts): ');
      } else {
        expect(tier).not.toBe('sundaySafari');
        expect(title).not.toContain('Sunday Safari');
      }
    }

    // Verify live scheduler endpoint posts the right unique titles on Sunday Safari & Monday
    const { app, customPosts, setNow } = makeHarness('2026-12-06T00:00:05Z');
    expect((await app.request('/internal/scheduler/daily-post', { method: 'POST' })).status).toBe(200);
    expect(customPosts[0]?.title).toBe(buildDailyPostTitle(DAILY_BANK['2026-12-06']!));
    expect(customPosts[0]?.title).toMatch(/^Twig & Fang · Park #007 \(Sunday Safari · 2x pts\): /);

    setNow('2026-12-07T00:00:05Z');
    expect((await app.request('/internal/scheduler/daily-post', { method: 'POST' })).status).toBe(200);
    expect(customPosts[1]?.title).toBe(buildDailyPostTitle(DAILY_BANK['2026-12-07']!));
    expect(customPosts[1]?.title).toMatch(/^Twig & Fang · Park #008: /);
  });
});
