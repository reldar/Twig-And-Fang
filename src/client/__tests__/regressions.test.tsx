// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MICROCOPY } from '../../brand/copy';
import { LEVELS } from '../../shared/levels';
import { createInitialState, simulateRun } from '../../shared/sim';
import type { Action, DailyStateResponse, HeatmapResponse, UserDailyProgress } from '../../shared/types';
import { App } from '../App';
import { LeaderboardSheet } from '../components/LeaderboardSheet';
import { ShareButton } from '../components/ShareButton';
import { renderBoard } from '../renderer/boardRenderer';
import { PlayScreen } from '../screens/PlayScreen';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeDaily(overrides?: Partial<DailyStateResponse>, progressOverrides?: Partial<UserDailyProgress>): DailyStateResponse {
  return {
    dayKey: '2026-12-01',
    level: LEVELS[0]!,
    isPractice: false,
    username: 'ranger_test',
    canPostComment: true,
    dailyPlayerCount: 12,
    userProgress: {
      hasPlayedToday: false,
      attemptsCount: 0,
      catchesCount: 0,
      escaped: false,
      bestSteps: null,
      rank: null,
      streak: 0,
      attemptHistory: [],
      catchTiles: [],
      ...progressOverrides,
    },
    ...overrides,
  };
}

let container: HTMLDivElement;
let root: Root;

const findButton = (label: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll('button')].find(
    (b) => b.getAttribute('aria-label') === label || b.textContent?.trim() === label,
  );
  if (!found) throw new Error(`button not found: ${label}`);
  return found;
};

const clickBtn = (label: string) => act(() => { findButton(label).click(); });

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Regression suite for diagnosed runtime & UI bugs', () => {
  it('Bug A: rewinding while /api/run is still pending after playback ends must not soft-lock the UI', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const runResp = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
    vi.stubGlobal('fetch', vi.fn(() => runResp.promise));

    const daily = makeDaily();
    act(() => { root.render(<PlayScreen daily={daily} onToast={() => {}} />); });

    clickBtn('Plan hide/wait');
    clickBtn('Run');

    // Finish playback so onDone runs and awaits /api/run while phase is still 'run'
    act(() => {
      rafQueue.splice(0).forEach((cb) => cb(0));
      rafQueue.splice(0).forEach((cb) => cb(60_000));
    });

    // User rewinds via R before /api/run resolves
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(findButton('Run').disabled).toBe(false);

    // Now the stale /api/run resolves
    const sim = simulateRun(daily.level, ['HIDE']);
    await act(async () => {
      runResp.resolve({
        ok: true,
        json: async () => ({
          dayKey: daily.dayKey,
          parkNumber: daily.level.parkNumber,
          isPractice: false,
          result: sim,
          userProgress: { ...daily.userProgress, hasPlayedToday: true, attemptsCount: 1 },
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    // Must remain in planning with controls enabled, never soft-locked in phase='result' with result=null
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    expect(findButton('Run').disabled).toBe(false);
    expect(findButton('Plan hide/wait').disabled).toBe(false);
  });

  it('Bug B: slow /api/heatmap response resolving after Run must not leak heatmap ON after Rewind', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const daily = makeDaily({}, { hasPlayedToday: true, attemptsCount: 1 });
    const heatResp = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) => {
        if (url === '/api/heatmap') return heatResp.promise;
        return Promise.resolve({
          ok: true,
          json: async () => ({
            dayKey: daily.dayKey,
            parkNumber: daily.level.parkNumber,
            isPractice: false,
            result: simulateRun(daily.level, ['D']),
            userProgress: { ...daily.userProgress, hasPlayedToday: true, attemptsCount: 2 },
          }),
        });
      }),
    );

    act(() => { root.render(<PlayScreen daily={daily} onToast={() => {}} />); });
    clickBtn('Plan step down');
    clickBtn('Eaten here map');
    clickBtn('Run');

    // Finish run to ResultSheet
    await act(async () => {
      rafQueue.splice(0).forEach((cb) => cb(0));
      rafQueue.splice(0).forEach((cb) => cb(60_000));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Delayed /api/heatmap resolves after Run was already started
    await act(async () => {
      heatResp.resolve({
        ok: true,
        json: async () => ({
          dayKey: daily.dayKey,
          parkNumber: daily.level.parkNumber,
          tileCounts: { '3,3': 10 },
          totalCatches: 10,
          userCatchTiles: [],
        }),
      });
      await Promise.resolve();
      await Promise.resolve();
    });

    clickBtn('Rewind');
    const heatToggle = container.querySelector('.dd-heat-toggle');
    expect(heatToggle?.getAttribute('aria-pressed')).toBe('false');
  });

  it('Bug C: App syncs updated daily progress after a daily run so Back preserves streak and heatmap unlock', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const initialDaily = makeDaily();
    const escapedMoves: Action[] = ['D', 'U', 'L', 'L', 'L', 'U', 'U', 'R', 'R', 'R', 'R', 'R'];
    // Verify we can simulate with whatever simple plan; mock server returns escaped + streak 1
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/daily') {
          return { ok: true, json: async () => initialDaily };
        }
        return {
          ok: true,
          json: async () => ({
            dayKey: initialDaily.dayKey,
            parkNumber: initialDaily.level.parkNumber,
            isPractice: false,
            result: { ...simulateRun(initialDaily.level, ['D']), escaped: true, outcome: 'escaped', caught: null, stepsUsed: 6 },
            userProgress: {
              ...initialDaily.userProgress,
              hasPlayedToday: true,
              attemptsCount: 1,
              escaped: true,
              bestSteps: 6,
              rank: 1,
              streak: 1,
              attemptHistory: ['escaped'],
            },
          }),
        };
      }),
    );

    await act(async () => {
      root.render(<App />);
      await Promise.resolve();
      await Promise.resolve();
    });

    await act(async () => {
      findButton('Start').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    // Wait for lazy PlayScreen import
    for (let i = 0; i < 6 && !container.querySelector('.dd-run'); i += 1) {
      await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    }
    expect(escapedMoves.length).toBeGreaterThan(0);

    clickBtn('Plan step down');
    clickBtn('Run');
    await act(async () => {
      rafQueue.splice(0).forEach((cb) => cb(0));
      rafQueue.splice(0).forEach((cb) => cb(60_000));
      await Promise.resolve();
      await Promise.resolve();
    });

    // Navigate back to StartScreen: streak pill should now be visible
    clickBtn('Back');
    expect(container.querySelector('.dd-streak')?.textContent).toContain('1');

    // Re-enter PlayScreen: heatmap toggle must stay unlocked
    await act(async () => {
      findButton('Start').click();
      await Promise.resolve();
    });
    expect(container.querySelector('.dd-heat-toggle')).not.toBeNull();
  });

  it('Bug D: Select-to-delete mode hides heatmap toggle so mobile 375x667 play-line never wraps and clips Run', () => {
    const daily = makeDaily({}, { hasPlayedToday: true, attemptsCount: 1 });
    act(() => { root.render(<PlayScreen daily={daily} onToast={() => {}} />); });

    clickBtn('Plan step down');
    expect(container.querySelector('.dd-heat-toggle')).not.toBeNull();

    clickBtn('Select');
    expect(container.querySelector('.dd-heat-toggle')).toBeNull();
  });

  it('Bug E: malformed /api/heatmap, malformed /api/leaderboard, and malformed renderer heatmap do not crash', async () => {
    const toasts: string[] = [];
    const daily = makeDaily({}, { hasPlayedToday: true, attemptsCount: 1 });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ dayKey: daily.dayKey, parkNumber: daily.level.parkNumber }),
      })),
    );

    act(() => { root.render(<PlayScreen daily={daily} onToast={(m) => toasts.push(m)} />); });
    await act(async () => {
      findButton('Eaten here map').click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(toasts).toContain(MICROCOPY.genericError);
    expect(container.querySelector('.dd-heat-toggle')?.getAttribute('aria-pressed')).toBe('false');

    // Direct boardRenderer defense-in-depth with malformed HeatmapResponse
    const fakeCtx = new Proxy(
      {
        measureText: vi.fn(() => ({ width: 12 })),
        createLinearGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
        createRadialGradient: vi.fn(() => ({ addColorStop: vi.fn() })),
        createPattern: vi.fn(() => null),
      },
      {
        get(target, prop) {
          if (prop in target) return target[prop as keyof typeof target];
          return vi.fn();
        },
      },
    ) as unknown as CanvasRenderingContext2D;
    expect(() =>
      renderBoard(fakeCtx, {
        level: daily.level,
        state: createInitialState(daily.level),
        tilePx: 40,
        showHeatmap: true,
        heatmap: { dayKey: '2026-12-01', parkNumber: 1 } as unknown as HeatmapResponse,
      }),
    ).not.toThrow();

    // Malformed /api/leaderboard must toast and close gracefully instead of crashing render
    const lbToasts: string[] = [];
    const onClose = vi.fn();
    await act(async () => {
      root.render(
        <LeaderboardSheet parkNumber={1} onClose={onClose} onToast={(m) => lbToasts.push(m)} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(lbToasts).toContain(MICROCOPY.leaderboardOfflineToast);
  });

  it('Bug F: Backspace removes the last step even while previewing an earlier step', () => {
    const daily = makeDaily();
    act(() => { root.render(<PlayScreen daily={daily} onToast={() => {}} />); });

    clickBtn('Plan step down');
    clickBtn('Plan step up');
    clickBtn('Plan step left');
    clickBtn('Step 1: down'); // preview step 1
    act(() => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Backspace' })); });

    // Step 3 (left) must be removed; Step 1 (down) and Step 2 (up) stay intact
    expect(findButton('Step 1: down, previewing')).toBeTruthy();
    expect(findButton('Step 2: up')).toBeTruthy();
    expect(findButton('Step 3: empty')).toBeTruthy();
  });

  it('Bug G: pressing R while another modal sits over ResultSheet must not rewind behind it', async () => {
    const rafQueue: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => rafQueue.push(cb));
    vi.stubGlobal('cancelAnimationFrame', () => {});

    const daily = makeDaily();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          dayKey: daily.dayKey,
          parkNumber: daily.level.parkNumber,
          isPractice: false,
          result: simulateRun(daily.level, ['HIDE']),
          userProgress: { ...daily.userProgress, hasPlayedToday: true, attemptsCount: 1 },
        }),
      })),
    );

    act(() => { root.render(<PlayScreen daily={daily} onToast={() => {}} />); });
    clickBtn('Plan hide/wait');
    clickBtn('Run');
    await act(async () => {
      rafQueue.splice(0).forEach((cb) => cb(0));
      rafQueue.splice(0).forEach((cb) => cb(60_000));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(container.querySelector('#dd-result-banner')).not.toBeNull();

    // Simulate ParkGuideModal / HowToPlayModal open on top of ResultSheet
    const overlay = document.createElement('div');
    overlay.setAttribute('role', 'dialog');
    overlay.setAttribute('aria-modal', 'true');
    document.body.appendChild(overlay);
    try {
      act(() => {
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
      });
      expect(container.querySelector('#dd-result-banner')).not.toBeNull();
    } finally {
      overlay.remove();
    }

    // Once the overlay modal closes, R rewinds ResultSheet normally
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', bubbles: true }));
    });
    expect(container.querySelector('#dd-result-banner')).toBeNull();
  });

  it('Bug H: clicking Start before slow /api/daily resolves waits cleanly instead of flashing Practice & wiping plan', async () => {
    const dailyResp = deferred<{ ok: boolean; json: () => Promise<unknown> }>();
    vi.stubGlobal('fetch', vi.fn(() => dailyResp.promise));

    act(() => { root.render(<App />); });
    clickBtn('Start');

    // Should NOT render Practice PlayScreen while daily park is still loading
    expect(container.querySelector('.dd-run')).toBeNull();
    expect(container.textContent).not.toContain(MICROCOPY.practiceBanner);

    // Resolve /api/daily -> PlayScreen opens directly on today's daily park
    const serverDaily = makeDaily({ level: LEVELS[1]! });
    await act(async () => {
      dailyResp.resolve({ ok: true, json: async () => serverDaily });
      await Promise.resolve();
      await Promise.resolve();
    });
    for (let i = 0; i < 6 && !container.querySelector('.dd-run'); i += 1) {
      await act(async () => { await new Promise((r) => setTimeout(r, 15)); });
    }
    expect(container.querySelector('.dd-run')).not.toBeNull();
    expect(container.textContent).not.toContain(MICROCOPY.practiceBanner);
    expect(container.querySelector('.dd-park-number')?.textContent).toContain('#002');
  });

  it('Bonus I: ShareButton falls back to execCommand copy when navigator.clipboard is blocked in iframe', async () => {
    const toasts: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({
          posted: false,
          canPostComment: false,
          useClipboardFallback: true,
          shareText: '🦖 Twig & Fang #001 · 6 steps · eaten 0× 😎\n🟩 · par 6',
        }),
      })),
    );
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('Permissions-Policy blocked')) },
    });
    const execSpy = vi.fn(() => true);
    document.execCommand = execSpy;

    act(() => {
      root.render(<ShareButton parkNumber={1} canPostComment={false} onToast={(m) => toasts.push(m)} />);
    });
    await act(async () => {
      findButton(MICROCOPY.shareFallbackButton).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(execSpy).toHaveBeenCalledWith('copy');
    expect(toasts).toContain(MICROCOPY.shareFallbackSuccess);
  });

  it('Bug J: PlayScreen blocks keyboard planning immediately when modalOpen is true (even before lazy modal mounts)', () => {
    const daily = makeDaily();
    act(() => { root.render(<PlayScreen daily={daily} onToast={() => {}} modalOpen />); });

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(container.querySelector('.dd-counter')?.textContent).toBe('0/14');
  });

  it('LeaderboardSheet switches cleanly between Today (steps) and This month (points) tabs', async () => {
    const fetchMock = vi.fn(async (url: string) => {
      if (url === '/api/leaderboard/monthly') {
        return {
          ok: true,
          json: async () => ({
            monthKey: '2026-12',
            monthLabel: 'December 2026',
            totalRangers: 12,
            entries: [
              { rank: 1, username: 'safari_pro', points: 1480 },
              { rank: 2, username: 'twig_dodger', points: 920 },
            ],
            userEntry: { rank: 12, username: 'ranger_you', points: 370, isCurrentUser: true },
          }),
        };
      }
      return {
        ok: true,
        json: async () => ({
          dayKey: '2026-12-06',
          parkNumber: 7,
          par: 13,
          totalEscapes: 1,
          entries: [{ rank: 1, username: 'ranger_you', steps: 13, par: 13, isCurrentUser: true }],
          userEntry: { rank: 1, username: 'ranger_you', steps: 13, par: 13, isCurrentUser: true },
        }),
      };
    });
    vi.stubGlobal('fetch', fetchMock);

    const toasts: string[] = [];
    await act(async () => {
      root.render(
        <LeaderboardSheet parkNumber={7} onClose={() => {}} onToast={(m) => toasts.push(m)} />,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('#dd-lb-title')?.textContent).toBe(MICROCOPY.leaderboardTitle);
    expect(container.textContent).toContain('u/ranger_you');

    // Switch to "This month" tab -> lazy-loads /api/leaderboard/monthly and shows points + pinned row
    const monthTab = Array.from(container.querySelectorAll<HTMLButtonElement>('[role="tab"]')).find(
      (btn) => btn.textContent?.trim() === MICROCOPY.leaderboardTabMonth,
    );
    expect(monthTab).toBeTruthy();
    await act(async () => {
      monthTab!.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(fetchMock).toHaveBeenCalledWith('/api/leaderboard/monthly');
    expect(container.querySelector('#dd-lb-title')?.textContent).toBe('December 2026 standings');
    expect(container.textContent).toContain('u/safari_pro');
    expect(container.textContent).toContain('1,480 pts');
    expect(container.textContent).toContain('370 pts');
    expect(container.querySelector('.dd-lb-pinned')?.textContent).toContain('#12');
    expect(toasts).toEqual([]);
  });
});
