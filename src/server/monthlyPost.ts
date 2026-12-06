/**
 * Twig & Fang — Monthly Ranger Standings Community Recap Formatter
 *
 * Formats the automated end-of-month Reddit standings post (posted on the 1st of
 * each UTC month at 00:05 UTC for the month that just finished, or on demand via
 * the moderator menu). Strictly follows BRANDGUIDELINE.md voice & IP guardrails.
 */

import {
  firstSundaySafariInMonth,
  formatMonthLabel,
  formatMonthName,
  nextMonthKey,
} from '../shared/daily';
import type { MonthlyLeaderboardResponse } from '../shared/types';

export interface MonthlyStandingsPost {
  readonly title: string;
  readonly text: string;
}

/** Formats the non-fatal champion subreddit flair (`December Top Ranger`). */
export function buildMonthlyChampionFlair(monthKey: string): string {
  return `${formatMonthName(monthKey)} Top Ranger`;
}

/**
 * Formats the monthly Ranger Points standings post in deadpan park-ranger voice.
 * Uses plain Markdown (no raw emojis, no em-dashes, no banned AI copy).
 */
export function buildMonthlyStandingsPost(
  board: MonthlyLeaderboardResponse,
): MonthlyStandingsPost {
  const title = `Twig & Fang · ${board.monthLabel} standings: top rangers of the month`;

  const totalCount = Math.max(board.totalRangers, board.entries.length);
  const rangerWord = totalCount === 1 ? 'ranger' : 'rangers';

  const rows = board.entries.slice(0, 10).map((entry) => {
    const pts = `${entry.points.toLocaleString('en-US')} pts`;
    return `| #${entry.rank} | u/${entry.username} | ${pts} |`;
  });

  const champions = board.entries.filter((entry) => entry.rank === 1);
  let championLine = '';
  if (champions.length === 1) {
    const champ = champions[0]!;
    championLine = `Top ranger for ${board.monthLabel}: u/${champ.username} with ${champ.points.toLocaleString('en-US')} pts.`;
  } else if (champions.length > 1) {
    const names = champions.map((c) => `u/${c.username}`).join(', ');
    const pts = champions[0]!.points.toLocaleString('en-US');
    championLine = `Tied at #1 for ${board.monthLabel}: ${names} with ${pts} pts each.`;
  }

  const upcomingMonth = nextMonthKey(board.monthKey);
  const upcomingLabel = formatMonthLabel(upcomingMonth);
  const firstSafari = firstSundaySafariInMonth(upcomingMonth);
  const footerLine = firstSafari
    ? `${upcomingLabel} starts fresh at 0 points. First Sunday Safari (2x points): ${firstSafari}.`
    : `${upcomingLabel} starts fresh at 0 points. Plan carefully, ranger.`;

  const paragraphs = [
    `The ${board.monthLabel} ranger log is closed. ${totalCount.toLocaleString('en-US')} ${rangerWord} escaped the park this month.`,
    '',
    '| Rank | Ranger | Points |',
    '|---:|---|---:|',
    ...rows,
    ...(championLine ? ['', championLine] : []),
    '',
    footerLine,
  ];

  return {
    title,
    text: paragraphs.join('\n'),
  };
}
