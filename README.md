# Pump.fun 6H Paper Sprint bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Buruhcrypto777/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/rank.svg)](https://make.fun/bounties/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Buruhcrypto777/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It trades no real funds; the
harness replays bonding-curve events and fills orders two slots after each
decision.

## Strategy in my own words

Most bonding-curve coins bleed value after their first burst, and in my
dev-window backtests the obvious entries — buying every early coin, buying
pullbacks, buying late breakouts, buying slow grinds — all lost money after
the roughly 1.25%-per-side curve fees. The one pocket that held up was the
extreme-velocity burst: a coin that has already multiplied about 3x from
its first trade within roughly 60 slots of launch, with at least six
distinct buyers and almost no sell volume yet. Those sometimes keep running
for a short burst before distribution starts.

So the bot has two tiers:

- **Strong tier.** Age at most 60 slots, real reserve 5–55 SOL, price at
  least 3x the first-trade price, at least 6 distinct buyers, sell share of
  volume at most 2%, and price within 15% of its peak. Stake is the smaller
  of the harness order cap (1% of real reserve) and 0.45 SOL, with a tight
  4% buy-slippage limit so a burst that ran away during the two-slot
  latency is not chased.
- **Breadth tier.** The guardrail needs round trips of at least 0.01 SOL on
  at least 20 coins. Strong bursts alone are too rare in six hours, so when
  the counted-coin pace falls behind a target (up to 24), the bot takes
  cheap 0.03 SOL clips of weaker momentum (at least 1.4x, reserve at least
  8 SOL, at least 4 buyers, sell share at most 25%). These are expected to
  cost a little; the clip size keeps that cost small.

Exits are deliberately quick, because the edge (when it exists) is a burst,
not a trend: stop at -4%, take profit at +20%, a trailing stop that arms at
+8% and trails 5% below the peak, a 200-slot time stop when the gain is
under 10%, and a flow exit when recent sells overwhelm buys while the price
slips from its peak (absorption failure). A position that is +20% up may be
pyramided in further clips, at most four adds and 1.2 SOL total cost per
coin. If account equity falls below 92% (then 85%) of starting capital,
strong stakes are halved (then quartered) — a guardrail that bites long
before the 50% maximum-drawdown limit.

The bot is fully deterministic: no randomness, no wall clock, candidate
ties broken by mint address, and stale mint tracking is pruned with a
tombstone set so an old coin can never look newly launched again.

## Honest backtest notes

An approximate local simulator (curve-math fills at decision+2 slots, 1.25%
curve fee per side, transaction fees, 2% failed transactions) put the dev
window at about +0.69 SOL with about 1% maximum drawdown and 41 counted
coins. The kit's own `grade-local` (process driver) reported +0.730 SOL
net PnL on the dev window, 0.94% maximum drawdown, 41 counted coins /
42 round trips (guardrails compliant), +0.548 SOL at double fees, and a
90% bootstrap interval of roughly +0.29 to +1.20 SOL; without its three
best coins the dev result was still about +0.39 SOL. Four consecutive
six-hour slices of the dev window in the simulator were all slightly
positive, but the first slice was essentially flat (+0.003 SOL) and the
result leans on a handful of burst coins. The kit's rebuilt-copy stress
test is the sobering part: over 20 rebuilt copies the median was
-0.041 SOL (10th percentile -0.253, 90th +0.286), half the copies lost
money, and the dev score sat above every copy — so the dev number clearly
leans on its particular coins. This is a small-sample,
high-variance strategy: a six-hour final window with no qualifying burst
would likely finish near zero or slightly negative after breadth clips.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's TypeScript SDK shim, vendored as the
  template requires.
- `.makefun/owner.json` — wallet claim file.
- `LICENSE` — MIT.
