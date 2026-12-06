# Twig & Fang: Devpost Submission Write-Up

**Tagline:** Plan it. Run it. Don't get eaten.

**One-liner:** Twig & Fang is a daily stealth puzzle for Reddit where you plan a 14-step escape from a dinosaur park, press Run, and watch it work or watch yourself get eaten.

**Originality statement:** Twig & Fang is a new, original daily game built from scratch for Reddit's Game of the Day Hackathon on Devvit Web. All game rules, park layouts, procedural park generation, Sticker Park vector art, procedural Web Audio synthesis, and community features were created specifically for this hackathon.

---

## Inspiration

Our first prototype was a simple "robber and owner" stealth puzzle where one wrong step ruined the whole run. Mechanically it worked, and the planning loop felt tense, yet something was missing. It had no real personality.

Then dinosaurs popped into my head. I have loved dinosaurs since I was a kid and once dreamed of becoming a paleontologist before growing up and picking a more realistic path. Growing up, I played dinosaur games all the time, and nowadays you rarely see fresh dinosaur-themed games. When I pitched turning our stealth puzzle into a tense dinosaur park escape, my teammates loved the idea. Twig & Fang became our way of bringing a piece of that childhood dream to life.

## What it does

Twig & Fang runs directly inside a Reddit Interactive Post: *Plan it. Run it. Don't get eaten.*

Every UTC day, the entire subreddit gets the exact same 8x8 dinosaur park drawn from a 90-day server-only bank (past and future daily parks stay locked server-side so everyone plays today's puzzle together). You do not steer in real time. You commit to your whole escape plan up front, then press Run to watch it unfold:

- Plan up to 14 steps (`U`, `D`, `L`, `R`, or Hide/Wait in a fern) while a numbered dashed trail traces your route across the park. Tapping any filled timeline slot previews ghost sprites and dinosaur vision cones at that step without giving away caught warnings.
- Press Run and watch the T-Rex, Raptor, and snapping twigs resolve in strict 400 ms steps: grab the backpack, then reach the helipad within 14 steps.
- When you get eaten, Rewind keeps your plan intact so fixing one bad step takes two seconds. Short safe plans pause at a "Safe so far" checkpoint so you can Keep going from where you stopped, while Select mode and an in-game Clear all pop-up handle multi-step edits cleanly.
- Play alongside the thread. Every tile where a ranger gets caught feeds a live "Eaten here" heatmap (unlocked only after your first daily run and off by default while planning so it never spoils safe tiles). Escaping puts you on Today's best escapes (with Reddit Snoovatars), extends your UTC daily streak, earns server-verified Ranger Points (doubled on bi-weekly extra-hard Sunday Safari parks), and lets you drop a spoiler-free result straight into the comments:

```text
🦖 Twig & Fang #014 · 11 steps · eaten 3×
🟥🟥🟥🟩 · par 11 · 🦶 5
```

Ranger Points also feed a secret monthly leaderboard that stays hidden all month long. On the 1st of the next month (00:05 UTC), a scheduled Devvit job reveals the top rangers in a community standings post and awards `#1` monthly Top Ranger flair. Meanwhile, 7 hand-made Tutorial & practice parks (from easy to hard) work anytime offline without touching today's leaderboard or heatmap.

## How we built it

Twig & Fang is built on Reddit Devvit Web (`0.15.6`) with React 19, TypeScript, and Vite 8, designed first for 375 px mobile screens with full desktop keyboard controls (WASD/Arrows, Space/H, Backspace, Select mode, and Enter).

On the frontend, a custom Canvas 2D "Sticker Park" renderer draws every tile, sprite, and 3D tumbling paper confetti burst from centralized design tokens, using diagonal hatch cones for the T-Rex and dot-grid rings for the Raptor so every hazard stays readable even in grayscale. A Web Audio API synthesizer (`src/client/audio/synth.ts`) generates all 13 sound effects in code with 0 KB of audio files, and Lilita One plus Nunito are self-hosted as subsetted WOFF2 fonts (42.7 KB combined). Zero external CDN requests run at load time, keeping the full gzipped client bundle at 170.6 KB.

On the backend, a single pure TypeScript simulation (`src/shared/sim.ts`) runs verbatim in both the browser and our Hono API server. Clients submit only their move list (`<= 14` actions); any payload containing client-claimed scores, points, steps, or win flags is rejected (`TAMPERED_PAYLOAD`), and the server re-runs `sim.ts` to compute the authoritative outcome, Ranger Points, and streak. Every one of our 90 daily bank parks and 7 tutorial parks is generated deterministically (`src/shared/generator/` with a secret seed salt and 8-symmetry layout deduplication) and proven solvable with exact minimum Par by our twig-aware BFS solver (`src/shared/solver.ts`), verified across 200 Vitest tests. Devvit Redis handles persistence through optimistic `WATCH`/`MULTI`/`EXEC` transactions, while scheduled Devvit cron jobs publish unique daily puzzle threads at `00:00 UTC` and monthly Ranger Points reveals on the 1st of each month at `00:05 UTC`.

## Challenges we ran into

Our first visual pass felt rough and stiff, and the T-Rex didn't carry any real presence on screen. We even fought a stubborn art snag where the T-Rex's hand looked awkwardly detached over the boulder on the start screen. Stepping back and committing to a full Morning Mist "Sticker Park" diorama (with chunky 2 px dark-canopy outlines, hard unblurred shadows, a redrawn two-clawed T-Rex hand gripping the rock, patterned vision cones, a live numbered path trail, and 3D confetti cannons on escape) finally made it feel like a finished game.

None of us had shipped a Devvit Web app before, and building one in 7 days surfaced platform quirks we didn't expect. Clicking an on-screen arrow left browser focus on that button, so hitting Enter to Run accidentally re-clicked the button instead of running the plan (fixed cleanly without breaking Tab navigation). Native `window.confirm` dialogs get blocked inside Reddit's iframe, so we built an in-game Clear all confirmation dialog. On serverless cold starts, tapping Start immediately could also race `/api/daily` and drop players into offline Tutorial #001, which we fixed with automatic cold-start retry.

Tightening the play loop exposed subtle async races too. Rewinding mid-animation while `POST /api/run` was still in flight could let an older response overwrite newer state or lock the result sheet, and parallel tabs could race on Redis updates. Adding sequence guards on client fetches, keeping plans intact on rewind, adding "Safe so far" checkpoints for short plans, and wrapping daily writes in optimistic Redis `WATCH`/`MULTI`/`EXEC` retries resolved those issues.

## Accomplishments that we're proud of

- Turning a childhood paleontologist dream into a complete, launch-ready daily Reddit game in 7 days.
- Keeping the whole app fast and self-contained: zero external CDN requests, 0 KB of bundled audio files, 42.7 KB of self-hosted fonts, a 170.6 KB gzipped client bundle, and 200 passing automated tests covering every park in our 90-day bank.
- Building community features that fit naturally inside a subreddit thread: the post-first-run "Eaten here" heatmap, Snoovatar daily leaderboard, spoiler-free two-line comment cards, unique daily post titles, bi-weekly Sunday Safari `2x` events, and secret monthly standings reveals.

## What we learned

Building for a 375 px phone screen inside a Reddit feed first makes desktop scaling straightforward; shrinking a desktop layout down to mobile breaks thumb reach every time.

Sharing a single pure simulation file (`sim.ts`) across browser playback, the BFS solver, the procedural park generator, and Hono server verification removed whole classes of client/server desync bugs and made anti-tamper scoring automatic.

Getting caught is actually fun when recovering takes two seconds. Keeping the player's plan intact on Rewind and showing which twig or vision cone tripped them up turned failures into quick retries and comment-thread jokes.

## What's next for Twig & Fang

After hackathon judging wraps up, we plan to submit Twig & Fang to the Reddit App Directory and launch a dedicated public subreddit (`r/TwigAndFang`) running our automated daily parks and monthly Ranger Points reveal threads.

First on our roadmap are two new dinosaurs for weekend and Sunday Safari parks: a charging Triceratops (which telegraphs a lane and bolts straight forward if it spots you) and a rock-ignoring Pterodactyl (an overhead shadow cone that forces fern timing when rocks cannot hide you). After that, we want to build an in-post Community Park Designer so rangers can create 8x8 parks directly on Reddit, auto-verify solvability and exact Par with our BFS solver, and see top-voted community parks enter the daily rotation.

---

## Submission Links Checklist (Fill Before Final Devpost Submit)

- [X] **Devvit App Page:** `https://developers.reddit.com/apps/twig-and-fang`
- [X] **Public Test Subreddit (< 200 members):** `https://www.reddit.com/r/twig_and_fang_dev/`
- [X] **Live Demo Interactive Post URL:** `https://www.reddit.com/r/twig_and_fang_dev/s/jB2GFCdL7B`
- [X] **Public GitHub Repository URL:** `https://github.com/reldar/Twig-And-Fang` (includes root `README.md` and `LICENSE`)
- [X] **Demo Video (< 1 min, YouTube or Vimeo):** `https://youtu.be/zzUfVzYAe8A?si=yfhvItQTqkZ0OBI8 `
- [ ] **Hackathon Gate Confirmed:** App is uploaded privately on Devvit (`npm run upload:private`) and **NOT** submitted to Public App Review during judging.
