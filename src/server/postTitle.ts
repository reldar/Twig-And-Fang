/**
 * Twig & Fang — Deterministic Unique Daily Reddit Post Titles
 *
 * Generates a unique, deadpan park-ranger post title for every UTC day's park:
 * - Regular days:   `Twig & Fang · Park #008: <rotating tier hook>`
 * - Sunday Safari:  `Twig & Fang · Park #007 (Sunday Safari · 2x pts): <safari hook>`
 *
 * All copy obeys BRANDGUIDELINE.md voice, glossary, and IP/anti-slop rules
 * (no raw emojis, no em-dashes, no film IP, no Big Rex/Dot outside caught text).
 */

import { formatParkNumber, type LevelDefinition } from '../shared/types';

export const DAILY_POST_HOOKS = {
  easy: [
    'Warm-up shift, ranger. Grab the backpack and reach the helipad.',
    'Only one patrol today. Somehow that still gets people eaten.',
    'Quiet morning in the park. Plan your steps before you press Run.',
    'Easy shift on paper. The patrol disagrees.',
    'One dino, fourteen steps, and ferns to spare. No excuses.',
    'Fresh tracks by the helipad. Watch the vision cones on the way out.',
    'Light patrol today. Still worth checking every corner.',
    'Good day to keep your streak alive. Mind the vision cones.',
    'Start small, hide when needed, leave in one piece.',
  ],
  medium: [
    'Dry twigs, tight cones, one backpack. Plan carefully.',
    'The ferns are your best friends today. Stand still and breathe.',
    'Every twig you snap turns heads. Sometimes that helps.',
    'Check the patrols twice. A quick glance misses the tightest gaps.',
    'Short route looks tempting. Short route usually ends in teeth.',
    'Midweek patrol check. Mind the cones and count your steps.',
    'Use the rocks to block line of sight. Running blind rarely works.',
    'Tighter paths today, ranger. One extra Hide can save the whole plan.',
    'Snap a twig on purpose or by accident. Either way, they will look.',
    "Pack light, plan ahead, and don't forget the backpack.",
  ],
  hard: [
    'Weekend shift. More teeth, tighter par, fewer safe tiles.',
    'Crowded patrols today. Every step on your timeline counts.',
    'Dusk patrol is out. Hide in the ferns and time the gap.',
    'Three corners, no safe shortcuts. Good luck hitting par.',
    'Hard park today. Rewind is free, so use it.',
    "Don't trust the straight path to the helipad. They are watching it.",
    'Night watch in the park. Quiet feet keep you off the heatmap.',
    'Tough park today. Plan twice, press Run once.',
    'Heavy patrol in the park. Check every cone before you commit.',
  ],
  sundaySafari: [
    'Three dinos, tight par, double points. Earn that escape.',
    'Extra hard park today. Escape for 2x Ranger Points.',
    'Sunday Safari is open. Three patrols stand between you and double points.',
    'No easy lanes today, ranger. Survive the safari for 2x points.',
    "Full park alert. Beat the safari for double points and today's flair.",
    'Three hungry patrols, fourteen steps max, 2x points on the line.',
  ],
} as const;

export type PostTitleTier = keyof typeof DAILY_POST_HOOKS;

export type PostTitleLevelInput = Pick<
  LevelDefinition,
  'parkNumber' | 'weekday' | 'specialEvent'
>;

/** Picks the rotating hook tier and deterministic index for a daily park. */
export function pickDailyPostHook(level: PostTitleLevelInput): {
  readonly tier: PostTitleTier;
  readonly hook: string;
} {
  const parkIdx = Math.max(0, Math.trunc(level.parkNumber) - 1);
  const weekIndex = Math.floor(parkIdx / 7);

  if (level.specialEvent === 'sunday_safari') {
    const safariIndex = Math.floor(weekIndex / 2);
    const pool = DAILY_POST_HOOKS.sundaySafari;
    return { tier: 'sundaySafari', hook: pool[safariIndex % pool.length]! };
  }

  if (level.weekday === 0 || level.weekday === 1) {
    const slot = weekIndex * 2 + level.weekday;
    const pool = DAILY_POST_HOOKS.easy;
    return { tier: 'easy', hook: pool[slot % pool.length]! };
  }

  if (level.weekday === 2 || level.weekday === 3 || level.weekday === 4) {
    const slot = weekIndex * 3 + (level.weekday - 2);
    const pool = DAILY_POST_HOOKS.medium;
    return { tier: 'medium', hook: pool[slot % pool.length]! };
  }

  // Saturday (5) every week + non-Safari Sunday (6) on odd weeks: 3 hard days every 2 weeks.
  const hardIndex = Math.floor(weekIndex * 1.5) + (level.weekday === 6 ? 1 : 0);
  const pool = DAILY_POST_HOOKS.hard;
  return { tier: 'hard', hook: pool[hardIndex % pool.length]! };
}

/**
 * Formats the unique Reddit post title for a daily park (Option A):
 * - Regular day:   `Twig & Fang · Park #008: <hook>`
 * - Sunday Safari: `Twig & Fang · Park #007 (Sunday Safari · 2x pts): <hook>`
 */
export function buildDailyPostTitle(level: PostTitleLevelInput): string {
  const parkLabel = `Park #${formatParkNumber(level.parkNumber)}`;
  const { hook } = pickDailyPostHook(level);
  if (level.specialEvent === 'sunday_safari') {
    return `Twig & Fang · ${parkLabel} (Sunday Safari · 2x pts): ${hook}`;
  }
  return `Twig & Fang · ${parkLabel}: ${hook}`;
}
