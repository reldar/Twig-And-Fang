/**
 * Dino Dash — Locked Copy Bank & Microcopy Module (BRANDGUIDELINE.md v1.1 §1.2, §3.2–3.3, §14, §16.2)
 *
 * Pure, zero-DOM module usable by client UI and server/tests.
 * Strict guardrails:
 * - Zero raw system emojis (emojis belong exclusively in src/shared/shareFormat.ts).
 * - Deadpan park ranger voice; glossary-compliant terms only.
 * - Zero Jurassic Park / film IP quotes or names; zero AI hype buzzwords.
 */

import {
  formatParkNumber,
  MAX_STEPS,
  type CaughtReason,
  type Coord,
  type DinoKind,
  type DinoName,
} from '../shared/types';

// ---------------------------------------------------------------------------
// Brand Name, Wordmark, Banners & Taglines (BG §1.2, §3.1, §11.5)
// ---------------------------------------------------------------------------

export const BRAND_NAME = 'Twig & Fang' as const;
export const WORDMARK = 'TWIG & FANG' as const;

export const TAGLINES = {
  primary: "Plan it. Run it. Don't get eaten.",
  short: '14 steps to freedom.',
  dailyHook: 'New park. Same dinosaurs. Can you get out?',
  communityHook: 'See where everyone else got eaten.',
} as const;

export const RESULT_BANNERS = {
  caught: 'CAUGHT!',
  escaped: 'ESCAPED!',
} as const;

// ---------------------------------------------------------------------------
// UI Microcopy Constants (BG §10.2, §11.3–11.5, §14.6, §16.1–16.2)
// ---------------------------------------------------------------------------

export const MICROCOPY = {
  // Primary & screen buttons
  startButton: 'Start',
  runButton: 'Run',
  rewindButton: 'Rewind',
  hideButton: 'Hide/Wait',
  undoButton: 'Undo',
  howToPlayButton: 'How to play',
  practiceOlderParks: 'Tutorial & practice',
  tryForFewerSteps: 'Try for fewer steps',

  // Planning & board hints/feedback
  inlineHint: 'Plan: backpack first, H last, in 14 steps or fewer.',
  planLabel: 'Plan',
  emptyPlan: 'Add a step first. Tap an arrow.',
  timelineFull: "That's 14. Tap a step to change it.",
  rockBlocked: "A rock's in the way.",
  fenceBlocked: "That's the fence. Stay in the park.",
  hideOffFernTooltip: 'Hide/Wait only hides you on a fern.',
  clearAllButton: 'Clear all',
  selectStepsButton: 'Select',
  cancelButton: 'Cancel',
  selectStepsHint: 'Tap the steps you want to delete.',
  planCleared: 'Plan cleared. Tap an arrow to start again.',
  confirmClearTitle: 'Are you sure?',
  confirmClearButton: 'Yes, clear',
  keepPlanButton: 'Keep',
  safeSoFarBanner: 'Safe so far!',
  keepGoingButton: 'Keep going',
  checkpointSaved: 'Checkpoint saved. Add steps, then press Run.',

  // Result stats & badges
  parBadge: 'Par!',
  statStepsLabel: 'STEPS',
  statParLabel: 'PAR',
  statRankLabel: 'RANK',
  youChip: 'You',

  // Heatmap (BG §14.6, §16.1)
  heatmapTitle: 'Eaten here today',
  heatmapEmpty: "Nobody's been eaten here yet. Be the first? (Please don't.)",
  heatmapLegendFewer: 'Fewer',
  heatmapLegendMore: 'More',
  heatmapLink: 'See where others got eaten',

  // Leaderboard (BG §14.6, §16.2)
  leaderboardTitle: "Today's best escapes",
  leaderboardMonthlyTitle: 'Monthly ranger standings',
  leaderboardTabToday: 'Today',
  leaderboardTabMonth: 'This month',
  leaderboardEmpty: 'No escapes yet today. The dinosaurs are undefeated. For now.',
  leaderboardMonthlyEmpty: 'No points on the board this month yet. Escape today to claim #1.',
  leaderboardOfflineToast: 'The leaderboard is napping. Your run still counts.',
  dayChangedToast: "A new park just opened. That run was for yesterday's.",
  dayChangedViewToast: 'A new park just opened. Loading it now.',
  dayChangedReloadToast: "A new park opened but didn't load. Reload to play it.",
  runMismatchToast: 'The park ranger saw that run differently. Showing the official result.',

  // Practice, tutorial, events & streaks (BG §14.6)
  practiceBanner: "Practice · doesn't count for today's leaderboard",
  tutorialPlayBanner: 'Tutorial practice · works offline',
  tutorialSectionTitle: 'Tutorial & practice',
  tutorialSectionHint: "7 hand-made parks from easy to hard. Works offline and doesn't count for today's leaderboard.",
  recentDailyParksTitle: 'Recent daily parks',
  sundaySafariBadge: 'Sunday Safari · 2x points',
  sundaySafariBanner: 'Sunday Safari · Extra hard · 2x points',
  loadingParkToast: 'Could not open that park. Try a tutorial park instead.',
  streakReset: "Streak reset. Today's a good day to start one.",

  // Share flow (BG §14.6)
  shareButton: 'Share result',
  shareSuccess: 'Posted! Go see who beat you.',
  shareFallbackButton: 'Copy result',
  shareFallbackSuccess: 'Copied. Paste it in the comments.',

  // Generic error (BG §14.6)
  genericError: 'Something tripped over a twig. Try again.',
} as const;

// ---------------------------------------------------------------------------
// Header & Label Formatters (BG §3.2, §9.5, §10.4–10.5, §11.3–11.4, §14.6, §16.1)
// ---------------------------------------------------------------------------

/** Formats a daily park label with 3-digit zero padding (`Park #014`, BG §3.2). */
export function formatParkLabel(parkNumber: number): string {
  return `Park #${formatParkNumber(parkNumber)}`;
}

/** Formats an archive/practice park label (`Park #003 · Practice`, BG §3.2). */
export function formatPracticeParkLabel(parkNumber: number): string {
  return `${formatParkLabel(parkNumber)} · Practice`;
}

/** Formats an offline tutorial sample park label (`Tutorial #001`). */
export function formatTutorialParkLabel(index: number): string {
  return `Tutorial #${formatParkNumber(index)}`;
}

/** Formats earned Ranger Points on an escaped run (`+260 pts`). */
export function formatPointsEarned(points: number): string {
  return `+${Math.max(0, Math.trunc(points)).toLocaleString('en-US')} pts`;
}

/** Formats cumulative Ranger Points (`1,240 pts`). */
export function formatTotalPointsLabel(points: number): string {
  return `${Math.max(0, Math.trunc(points)).toLocaleString('en-US')} pts`;
}

/** Formats a par badge or chip (`Par 11`). */
export function formatParLabel(par: number): string {
  return `Par ${Math.max(1, Math.trunc(par))}`;
}

/** Formats the combined Play screen header (`Park #014 · Par 11`, BG §11.4). */
export function formatParkParHeader(parkNumber: number, par: number): string {
  return `${formatParkLabel(parkNumber)} · ${formatParLabel(par)}`;
}

/** Formats the timeline counter (`9/14`, BG §10.4). */
export function formatStepCounter(used: number, max: number = MAX_STEPS): string {
  return `${Math.max(0, Math.trunc(used))}/${Math.max(1, Math.trunc(max))}`;
}

/** Formats the ghost preview chip (`Step 7 of 14`, BG §9.5). */
export function formatStepPreviewLabel(step: number, max: number = MAX_STEPS): string {
  return `Step ${Math.max(1, Math.trunc(step))} of ${Math.max(1, Math.trunc(max))}`;
}

/** Headline on the "Safe so far!" sheet after a short plan ends with no catch. */
export function formatSafeSoFarHeadline(steps: number): string {
  const n = Math.max(1, Math.trunc(steps));
  return `${n} ${n === 1 ? 'step' : 'steps'} in and nobody saw you.`;
}

/** Body of the "Are you sure?" pop-up before Clear all wipes the plan. */
export function formatClearConfirmMessage(count: number): string {
  const n = Math.max(0, Math.trunc(count));
  return `This deletes all ${n} ${n === 1 ? 'step' : 'steps'} in your plan.`;
}

/** Label for the select-mode delete button (`Delete 3 steps`). */
export function formatDeleteStepsLabel(count: number): string {
  const n = Math.max(0, Math.trunc(count));
  return `Delete ${n} ${n === 1 ? 'step' : 'steps'}`;
}

/** Formats a step count with singular/plural agreement (`11 steps`). */
export function formatStepsCount(steps: number): string {
  const n = Math.max(0, Math.trunc(steps));
  return `${n} ${n === 1 ? 'step' : 'steps'}`;
}

/** Formats a streak chip (`3-day streak`, BG §10.5, §14.6). */
export function formatStreakLabel(days: number): string {
  return `${Math.max(0, Math.trunc(days))}-day streak`;
}

/** Formats the first-screen social proof count (`1,204 rangers played today`, BG §11.3). */
export function formatDailyPlayersLabel(count: number): string {
  const n = Math.max(0, Math.trunc(count));
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'ranger' : 'rangers'} played today`;
}

/** Formats the heatmap footer total (`1,204 rangers eaten today`, BG §16.1). */
export function formatHeatmapTotalLabel(total: number): string {
  const n = Math.max(0, Math.trunc(total));
  return `${n.toLocaleString('en-US')} ${n === 1 ? 'ranger' : 'rangers'} eaten today`;
}

/** Formats the current user's leaderboard summary (`You · 11 steps · #42`, BG §14.6). */
export function formatLeaderboardYou(steps: number, rank: number): string {
  return `You · ${formatStepsCount(steps)} · #${Math.max(1, Math.trunc(rank))}`;
}

// ---------------------------------------------------------------------------
// Caught Message Library (BG §14.4 — every line <= 70 characters)
// ---------------------------------------------------------------------------

export const CAUGHT_MESSAGE_MAX_LENGTH = 70 as const;

export type CaughtMessageBranch =
  | 'trex_cone'
  | 'trex_collision'
  | 'raptor_cone'
  | 'raptor_collision'
  | 'twig'
  | 'out_of_steps'
  | 'near_miss';

export const CAUGHT_MESSAGES: Readonly<Record<CaughtMessageBranch, readonly string[]>> = {
  trex_cone: [
    'Big Rex saw you. Tiny arms, huge appetite.',
    'You were in his cone. He was in a snacking mood.',
    'Big Rex looked up from his nap at exactly the wrong time.',
    'Two tiles is a long way when you have tiny arms. Not for eyes, though.',
  ],
  trex_collision: [
    'You walked right into Big Rex. Bold strategy.',
    "You and Big Rex tried to share a tile. He doesn't share.",
    'Head-on with a T-Rex. Next time, let him pass.',
  ],
  raptor_cone: [
    'Dot sees in every direction. Every. Direction.',
    'Dot noticed you. Dot notices everything.',
    'Sneaking past a raptor? It saw you think about it.',
  ],
  raptor_collision: [
    'You bumped into Dot. Dot was delighted.',
    'You swapped places with a raptor. The raptor won.',
  ],
  twig: [
    'Snap! That twig told everyone where you were.',
    'Pro tip from the twig: twigs are loud.',
  ],
  out_of_steps: [
    'Out of steps. The helicopter left without you.',
    '14 steps and still in the park. The dinosaurs are getting ideas.',
  ],
  near_miss: [
    'So close. The helipad could see you too.',
    'One tile from freedom. One tile from lunch.',
  ],
} as const;

// ---------------------------------------------------------------------------
// Factual Caught Headline Builder (R13, BG §14.3 rule 3)
// ---------------------------------------------------------------------------

export interface CaughtHeadlineParams {
  readonly reason: CaughtReason;
  readonly step: number;
  readonly dinoKind?: DinoKind | null;
  readonly dinoName?: DinoName | null;
}

function resolveDinoName(
  dinoName?: DinoName | null,
  dinoKind?: DinoKind | null,
): DinoName {
  if (dinoName) return dinoName;
  return dinoKind === 'raptor' ? 'Dot' : 'Big Rex';
}

function resolveDinoKind(
  dinoKind?: DinoKind | null,
  dinoName?: DinoName | null,
): DinoKind {
  if (dinoKind) return dinoKind;
  return dinoName === 'Dot' ? 'raptor' : 'trex';
}

/**
 * Builds the factual R13 caught headline naming the exact dinosaur and step.
 * Examples:
 * - `Big Rex spotted you on step 7.`
 * - `You ran into Dot on step 5.`
 * - `Out of steps on step 14.`
 */
export function buildCaughtHeadline(params: CaughtHeadlineParams): string {
  const step = Math.max(1, Math.trunc(params.step));
  if (params.reason === 'out_of_steps') {
    return `Out of steps on step ${step}.`;
  }

  const dino = resolveDinoName(params.dinoName, params.dinoKind);

  switch (params.reason) {
    case 'cone':
      return `${dino} spotted you on step ${step}.`;
    case 'same_tile':
      return `You ran into ${dino} on step ${step}.`;
    case 'head_on_swap':
      return `You ran head-on into ${dino} on step ${step}.`;
  }
}

// ---------------------------------------------------------------------------
// Deterministic Seeded Caught Message Picker (BG §14.4)
// ---------------------------------------------------------------------------

export interface PickCaughtMessageParams extends CaughtHeadlineParams {
  readonly parkNumber: number;
  readonly attemptNumber: number;
  readonly triggeredTwig?: boolean;
  readonly hasBackpack?: boolean;
  readonly caughtTile?: Coord;
  readonly helipadTile?: Coord;
}

export interface CaughtCopyResult {
  readonly headline: string;
  readonly joke: string;
  readonly branch: CaughtMessageBranch;
}

function manhattanDistance(a: Coord, b: Coord): number {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function isNearMiss(params: PickCaughtMessageParams): boolean {
  if (params.reason === 'out_of_steps') return false;
  if (params.step >= 13) return true;
  if (
    params.hasBackpack === true &&
    params.caughtTile !== undefined &&
    params.helipadTile !== undefined &&
    manhattanDistance(params.caughtTile, params.helipadTile) <= 1
  ) {
    return true;
  }
  return false;
}

/**
 * Resolves which BG §14.4 caught message branch applies for a run outcome.
 * Precedence: out_of_steps -> near_miss -> twig -> dinosaur + reason.
 */
export function resolveCaughtBranch(
  params: PickCaughtMessageParams,
): CaughtMessageBranch {
  if (params.reason === 'out_of_steps') {
    return 'out_of_steps';
  }
  if (isNearMiss(params)) {
    return 'near_miss';
  }
  if (params.triggeredTwig === true) {
    return 'twig';
  }

  const kind = resolveDinoKind(params.dinoKind, params.dinoName);
  if (kind === 'raptor') {
    return params.reason === 'cone' ? 'raptor_cone' : 'raptor_collision';
  }
  return params.reason === 'cone' ? 'trex_cone' : 'trex_collision';
}

/**
 * Deterministic unsigned 32-bit hash for park-seeded selection.
 * Adding attemptNumber ensures stability on replay while cycling lines across attempts.
 */
function hashParkSeed(parkNumber: number): number {
  let x = (Math.trunc(parkNumber) ^ 0x9e3779b9) >>> 0;
  x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
  x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
  return (x ^ (x >>> 16)) >>> 0;
}

function pickSeededLine(
  lines: readonly string[],
  parkNumber: number,
  attemptNumber: number,
): string {
  const base = hashParkSeed(parkNumber);
  const attemptOffset = Math.max(0, Math.trunc(attemptNumber));
  const index = (base + attemptOffset) % lines.length;
  return lines[index] ?? lines[0]!;
}

/**
 * Deterministically picks the factual caught headline + cheeky joke line
 * seeded by `parkNumber` and `attemptNumber` so replays always show the same line.
 */
export function pickCaughtMessage(
  params: PickCaughtMessageParams,
): CaughtCopyResult {
  const branch = resolveCaughtBranch(params);
  const headline = buildCaughtHeadline(params);
  const joke = pickSeededLine(
    CAUGHT_MESSAGES[branch],
    params.parkNumber,
    params.attemptNumber,
  );
  return { headline, joke, branch };
}

// ---------------------------------------------------------------------------
// Escaped Message Library & Picker (BG §14.5)
// ---------------------------------------------------------------------------

export type EscapedMessageBranch =
  | 'first_try'
  | 'many_catches'
  | 'par'
  | 'near_par'
  | 'scenic';

export interface PickEscapedMessageParams {
  readonly steps: number;
  readonly par: number;
  readonly catchesToday?: number;
  readonly isFirstRunToday?: boolean;
}

export interface EscapedCopyResult {
  readonly message: string;
  readonly branch: EscapedMessageBranch;
}

export const ESCAPED_MESSAGES = {
  par: "Escaped at par. The dinosaurs didn't even look up.",
  nearPar: (steps: number, par: number): string =>
    `Out in ${Math.max(1, Math.trunc(steps))}. Par is ${Math.max(1, Math.trunc(par))}, think you can shave a step?`,
  scenic: 'You made it! The scenic route, but you made it.',
  firstTry: 'First try. The park staff are worried about you.',
  manyCatches: (catches: number): string =>
    `Escaped after ${Math.max(1, Math.trunc(catches))} snack breaks. Persistence wins.`,
} as const;

/**
 * Picks the locked BG §14.5 escaped message for the player's result.
 * Precedence:
 * 1. First run of the day (`isFirstRunToday === true`)
 * 2. 5+ catches today (`catchesToday >= 5`)
 * 3. Steps <= par
 * 4. Par + 1 to + 2
 * 5. Par + 3 or more
 */
export function pickEscapedMessage(
  params: PickEscapedMessageParams,
): EscapedCopyResult {
  if (params.isFirstRunToday === true) {
    return {
      branch: 'first_try',
      message: ESCAPED_MESSAGES.firstTry,
    };
  }

  if (params.catchesToday !== undefined && params.catchesToday >= 5) {
    return {
      branch: 'many_catches',
      message: ESCAPED_MESSAGES.manyCatches(params.catchesToday),
    };
  }

  const steps = Math.max(1, Math.trunc(params.steps));
  const par = Math.max(1, Math.trunc(params.par));
  const delta = steps - par;

  if (delta <= 0) {
    return {
      branch: 'par',
      message: ESCAPED_MESSAGES.par,
    };
  }

  if (delta <= 2) {
    return {
      branch: 'near_par',
      message: ESCAPED_MESSAGES.nearPar(steps, par),
    };
  }

  return {
    branch: 'scenic',
    message: ESCAPED_MESSAGES.scenic,
  };
}
