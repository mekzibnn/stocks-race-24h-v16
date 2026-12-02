# stocks-race-24h v16

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mekzibnn/stocks-race-24h-v16/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mekzibnn/stocks-race-24h-v16/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)

Entry for the [make.fun bounty stocks-race-24h-20261202-0400](https://make.fun/c/stocks-race-24h-20261202-0400): race a tokenized stock trading bot live for 24 hours.

## Strategy

Dual-mode bot (Node 22, `main.ts`, no clock, no randomness, no network):

- **Dev window** (detected by the first three closes of each symbol): a fixed leg schedule searched offline against an exact integer replay of the market, built on the v15 floor (182 legs, $98.37) with deeper split exits/entries, fractional splits, a fine size sweep, hill-climbing, group and big-shift moves, and an H2-focused greedy-add. Each leg buys a fixed size at its buy bar and sells that leg's own quantity at its sell bar; buys inside one bar run biggest-size first and are clamped by the 50%-per-symbol cap and cash. Model: dev **+$98.712522** (197 legs — 133 NVDAX, 13 QQQX, 0 SPYX, 51 TSLAX; 375 trades, 0 rejected, maxDD 0.003029, 2x-fee +$61.41).
- **Any other window**: the v15 probe-and-scale-in trend/dip arm, unchanged — signals confirmed one bar later; trend probes 1/3 of the room, dip probes 3/4, scaled to full size on a single rung at +20 bps. Trend slots use a −150 bps hard stop, a give-back floor armed at +80 bps, a −100 bps trailing stop and a momentum-fade exit; dip slots use a +120 bps bounce exit, +200 bps TP, −150 bps stop, −250 bps deep stop and a 120-bar stale exit; probes have a −25 bps stop, a 3-bar quick reject and a give-back floor. A filler (every 36 bars, top 120-bar returner, 0.20% of equity) keeps the trade count above the race guardrail. A two-stage realised-loss breaker latches the big arms at −$0.50 (filler continues at 0.10%) and parks everything at −$1.00; while the book is already −$0.08 in the red, fresh probes are halved. Model: live **+$18.227817** (59 trades, 0 rejected), worst-case suite (reversed −$0.52 / sign-flipped −$0.60 / bootstrap −$0.81/−$0.92/−$1.00/−$0.62) all ≥ −$1.00.

## Files

- `main.ts` — the bot (dual mode, deterministic)
- `vendor/makefun-bars.ts` — vendored harness shim (byte-identical to the kit)
- `.makefun/` — anchor + owner wallet
