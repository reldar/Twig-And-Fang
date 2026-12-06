import { useEffect, useRef, useState } from 'react';
import { formatTotalPointsLabel, MICROCOPY } from '../../brand/copy';
import type {
  LeaderboardEntry,
  LeaderboardResponse,
  MonthlyLeaderboardEntry,
  MonthlyLeaderboardResponse,
} from '../../shared/types';
import { X } from './Icons';

export interface LeaderboardSheetProps {
  readonly onClose: () => void;
  readonly onToast: (message: string) => void;
  /** Park on screen; a leaderboard for another park means UTC midnight passed. */
  readonly parkNumber: number;
  readonly onDayChanged?: () => void;
}

type LeaderboardTab = 'today' | 'month';

const LB_CSS = `
  .dd-lb-head { display: flex; align-items: center; justify-content: space-between; gap: var(--dd-space-2); }
  .dd-lb-title { margin: 0; font-family: var(--dd-font-display); font-weight: 400;
    font-size: var(--dd-text-display-m); line-height: var(--dd-lh-display-m); }
  .dd-lb-tabs { display: grid; grid-template-columns: 1fr 1fr; gap: var(--dd-space-2); }
  .dd-lb-tab { min-height: var(--dd-tap-min); padding: 0 var(--dd-space-3);
    border: var(--dd-stroke) solid var(--dd-outline); border-radius: var(--dd-radius-s);
    background-color: var(--dd-surface); color: var(--dd-text); box-shadow: var(--dd-shadow-key);
    font-family: var(--dd-font-ui); font-size: var(--dd-text-label); font-weight: 800; cursor: pointer;
    transition: transform var(--dd-dur-instant) var(--dd-ease-out), box-shadow var(--dd-dur-instant) var(--dd-ease-out); }
  .dd-lb-tab[aria-selected='true'] { background-color: var(--dd-fern-200); color: var(--dd-canopy-900);
    box-shadow: none; transform: translateY(2px); }
  .dd-lb-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; }
  .dd-lb-row { min-height: 48px; display: grid; grid-template-columns: 40px 24px 1fr auto; align-items: center;
    gap: var(--dd-space-2); padding: 0 var(--dd-space-2); border-bottom: 1px solid var(--dd-divider); }
  .dd-lb-you { background-color: var(--dd-fern-200); color: var(--dd-canopy-900); border-radius: var(--dd-radius-s); border-bottom: none; }
  /* Your row stays visible at the bottom of the scrolling sheet (BG §16.2 "pinned"). */
  .dd-lb-pinned { position: sticky; bottom: 0; border: var(--dd-stroke) solid var(--dd-outline); }
  .dd-lb-rank { font-family: var(--dd-font-display); font-size: var(--dd-text-title); font-variant-numeric: tabular-nums; }
  .dd-lb-medal { width: 28px; height: 28px; border-radius: 14px; display: inline-flex; align-items: center; justify-content: center;
    border: var(--dd-stroke) solid var(--dd-outline); color: var(--dd-canopy-900); font-family: var(--dd-font-display);
    font-size: var(--dd-text-label); }
  .dd-lb-medal-1 { background-color: var(--dd-amber-400); }
  .dd-lb-medal-2 { background-color: var(--dd-medal-silver); }
  .dd-lb-medal-3 { background-color: var(--dd-medal-bronze); }
  .dd-lb-avatar { width: 24px; height: 24px; border-radius: 12px; object-fit: cover; display: inline-flex;
    align-items: center; justify-content: center; background-color: var(--dd-ranger-500); color: var(--dd-white);
    font-size: var(--dd-text-caption); font-weight: 800; }
  .dd-lb-name { font-weight: 800; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .dd-lb-steps { font-family: var(--dd-font-display); font-size: var(--dd-text-title); font-variant-numeric: tabular-nums; white-space: nowrap; }
  .dd-lb-chip { margin-left: var(--dd-space-2); padding: 0 var(--dd-space-2); border-radius: 10px; font-size: var(--dd-text-caption);
    background-color: var(--dd-canopy-900); color: var(--dd-sand-50); }
  .dd-lb-gap { text-align: center; color: var(--dd-text-muted); margin: 0; line-height: 1; }
  .dd-lb-note { margin: 0; color: var(--dd-text-muted); }
  @media (prefers-reduced-motion: reduce) {
    .dd-lb-tab { transition: none; }
    .dd-lb-tab[aria-selected='true'] { transform: none; }
  }
`;

function Avatar({ username, snoovatarUrl }: { username: string; snoovatarUrl?: string }) {
  const [failed, setFailed] = useState(false);
  if (snoovatarUrl && !failed) {
    return <img className="dd-lb-avatar" src={snoovatarUrl} alt="" width={24} height={24} onError={() => setFailed(true)} />;
  }
  return <span className="dd-lb-avatar" aria-hidden="true">{username.charAt(0).toUpperCase()}</span>;
}

function DailyRow({ entry, pinned = false }: { entry: LeaderboardEntry; pinned?: boolean }) {
  return (
    <li className={`dd-lb-row${entry.isCurrentUser ? ' dd-lb-you' : ''}${pinned ? ' dd-lb-pinned' : ''}`}>
      {entry.rank <= 3 ? (
        <span className={`dd-lb-medal dd-lb-medal-${entry.rank}`} aria-label={`Rank ${entry.rank}`}>{entry.rank}</span>
      ) : (
        <span className="dd-lb-rank" aria-label={`Rank ${entry.rank}`}>#{entry.rank}</span>
      )}
      <Avatar username={entry.username} {...(entry.snoovatarUrl ? { snoovatarUrl: entry.snoovatarUrl } : {})} />
      <span className="dd-lb-name">
        u/{entry.username}
        {entry.isCurrentUser && <span className="dd-lb-chip">{MICROCOPY.youChip}</span>}
      </span>
      <span className="dd-lb-steps" aria-label={`${entry.steps} steps`}>{entry.steps}</span>
    </li>
  );
}

function MonthlyRow({ entry, pinned = false }: { entry: MonthlyLeaderboardEntry; pinned?: boolean }) {
  return (
    <li className={`dd-lb-row${entry.isCurrentUser ? ' dd-lb-you' : ''}${pinned ? ' dd-lb-pinned' : ''}`}>
      {entry.rank <= 3 ? (
        <span className={`dd-lb-medal dd-lb-medal-${entry.rank}`} aria-label={`Rank ${entry.rank}`}>{entry.rank}</span>
      ) : (
        <span className="dd-lb-rank" aria-label={`Rank ${entry.rank}`}>#{entry.rank}</span>
      )}
      <Avatar username={entry.username} {...(entry.snoovatarUrl ? { snoovatarUrl: entry.snoovatarUrl } : {})} />
      <span className="dd-lb-name">
        u/{entry.username}
        {entry.isCurrentUser && <span className="dd-lb-chip">{MICROCOPY.youChip}</span>}
      </span>
      <span className="dd-lb-steps" aria-label={`${entry.points} points`}>{formatTotalPointsLabel(entry.points)}</span>
    </li>
  );
}

function isValidLeaderboardResponse(data: unknown): data is LeaderboardResponse {
  if (typeof data !== 'object' || data === null) return false;
  const rec = data as Record<string, unknown>;
  return typeof rec.parkNumber === 'number' && Array.isArray(rec.entries);
}

function isValidMonthlyLeaderboardResponse(data: unknown): data is MonthlyLeaderboardResponse {
  if (typeof data !== 'object' || data === null) return false;
  const rec = data as Record<string, unknown>;
  return (
    typeof rec.monthKey === 'string' &&
    typeof rec.monthLabel === 'string' &&
    Array.isArray(rec.entries)
  );
}

/** Today's best escapes & monthly Ranger Points standings (M5 · R20, BG §16.2): top 10 + your pinned row. */
export function LeaderboardSheet({ onClose, onToast, parkNumber, onDayChanged }: LeaderboardSheetProps) {
  const [tab, setTab] = useState<LeaderboardTab>('today');
  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [monthly, setMonthly] = useState<MonthlyLeaderboardResponse | null>(null);
  const [monthlyLoading, setMonthlyLoading] = useState(false);
  const closeRef = useRef<HTMLButtonElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const dayChangedRef = useRef({ parkNumber, onDayChanged });
  dayChangedRef.current = { parkNumber, onDayChanged };

  useEffect(() => {
    closeRef.current?.focus();
    let active = true;
    fetch('/api/leaderboard')
      .then(async (r) => {
        if (!r.ok) throw new Error('leaderboard');
        const json: unknown = await r.json();
        if (!isValidLeaderboardResponse(json)) throw new Error('leaderboard');
        return json;
      })
      .then((json) => {
        if (!active) return;
        if (json.parkNumber !== dayChangedRef.current.parkNumber) {
          // Tab left open past UTC midnight: this is the new park's board, not the one on screen.
          onToastRef.current(MICROCOPY.dayChangedViewToast);
          onCloseRef.current();
          dayChangedRef.current.onDayChanged?.();
          return;
        }
        setData(json);
      })
      .catch(() => {
        if (!active) return;
        onToastRef.current(MICROCOPY.leaderboardOfflineToast);
        onCloseRef.current();
      });
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onCloseRef.current();
    window.addEventListener('keydown', onKey);
    return () => {
      active = false;
      window.removeEventListener('keydown', onKey);
    };
  }, []);

  useEffect(() => {
    if (tab !== 'month' || monthly !== null) return;
    let active = true;
    setMonthlyLoading(true);
    fetch('/api/leaderboard/monthly')
      .then(async (r) => {
        if (!r.ok) throw new Error('monthly');
        const json: unknown = await r.json();
        if (!isValidMonthlyLeaderboardResponse(json)) throw new Error('monthly');
        return json;
      })
      .then((json) => {
        if (!active) return;
        setMonthly(json);
      })
      .catch(() => {
        if (!active) return;
        onToastRef.current(MICROCOPY.leaderboardOfflineToast);
        setTab('today');
      })
      .finally(() => {
        if (active) setMonthlyLoading(false);
      });
    return () => {
      active = false;
    };
  }, [tab, monthly]);

  const pinnedDaily = data?.userEntry && !data.entries.some((e) => e.isCurrentUser) ? data.userEntry : null;
  const pinnedMonthly =
    monthly?.userEntry && !monthly.entries.some((e) => e.isCurrentUser) ? monthly.userEntry : null;

  const heading =
    tab === 'today'
      ? MICROCOPY.leaderboardTitle
      : monthly?.monthLabel
        ? `${monthly.monthLabel} standings`
        : MICROCOPY.leaderboardMonthlyTitle;

  return (
    <div className="dd-scrim" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <style>{LB_CSS}</style>
      <section className="dd-sheet" role="dialog" aria-modal="true" aria-labelledby="dd-lb-title">
        <div className="dd-lb-head">
          <h2 id="dd-lb-title" className="dd-lb-title">{heading}</h2>
          <button ref={closeRef} type="button" className="dd-icon-btn" aria-label="Close" onClick={onClose}>
            <X size={22} />
          </button>
        </div>
        <div className="dd-lb-tabs" role="tablist" aria-label="Leaderboard timeframe">
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'today'}
            className="dd-lb-tab"
            onClick={() => setTab('today')}
          >
            {MICROCOPY.leaderboardTabToday}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'month'}
            className="dd-lb-tab"
            onClick={() => setTab('month')}
          >
            {MICROCOPY.leaderboardTabMonth}
          </button>
        </div>
        {tab === 'today' ? (
          data === null ? (
            <p className="dd-lb-note" aria-live="polite">Checking the ranger log.</p>
          ) : data.entries.length === 0 ? (
            <p className="dd-lb-note">{MICROCOPY.leaderboardEmpty}</p>
          ) : (
            <ol className="dd-lb-list" role="tabpanel">
              {data.entries.slice(0, 10).map((entry) => <DailyRow key={entry.username} entry={entry} />)}
              {pinnedDaily && (
                <>
                  <li className="dd-lb-gap" aria-hidden="true">···</li>
                  <DailyRow entry={pinnedDaily} pinned />
                </>
              )}
            </ol>
          )
        ) : monthlyLoading || monthly === null ? (
          <p className="dd-lb-note" aria-live="polite">Checking the ranger log.</p>
        ) : monthly.entries.length === 0 ? (
          <p className="dd-lb-note">{MICROCOPY.leaderboardMonthlyEmpty}</p>
        ) : (
          <ol className="dd-lb-list" role="tabpanel">
            {monthly.entries.slice(0, 10).map((entry) => <MonthlyRow key={entry.username} entry={entry} />)}
            {pinnedMonthly && (
              <>
                <li className="dd-lb-gap" aria-hidden="true">···</li>
                <MonthlyRow entry={pinnedMonthly} pinned />
              </>
            )}
          </ol>
        )}
      </section>
    </div>
  );
}
