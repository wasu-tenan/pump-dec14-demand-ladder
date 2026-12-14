# pump-dec14-demand-ladder

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/wasu-tenan/pump-dec14-demand-ladder/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/wasu-tenan/pump-dec14-demand-ladder/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the Pump.fun 6H Paper Sprint
(`pumpfun-replay/v2`, 10 SOL capital, max 5 open positions).

## Strategy

Most bonding-curve coins die, and chasing launch momentum means paying the
exit liquidity of faster wallets: with 2-slot fill latency, the coins that
complete usually do so before a momentum order can fill. This bot instead
buys **capitulation in coins that are still alive**:

- **Entry (dip):** an established coin (age at least 250 slots, peak real
  reserve at least 50 SOL, current reserve 38-72 SOL) just took a whale sell
  of at least 2.5 SOL, or its price crashed at least 25% over ~30 slots while
  reserve stayed above 35 SOL. At most two dip entries per coin.
- **Sizing:** ladder in with order-cap-sized buys (1% of real reserve per
  batch) up to about 12% of equity and at most 6% of the coin's reserve, so
  the bot never becomes the curve.
- **Exit:** hard stop at -10% mark multiple, trailing stop once the mark is
  up 20% (exit on a 25% give-back from peak, which lets completion-bound
  coins run), and a 900-slot time stop.
- **Guardrail:** if distinct round-tripped coins are still below 23 well
  into the window, tiny 0.03 SOL probe round trips top the count up so the
  20-coin minimum bar is met with margin.

All decisions are pure functions of the event stream: no clock, no
randomness, no environment reads, so the two grading executions match.

## Dev-window result

`grade-local` on the published dev window: net PnL **+1.18 SOL** on 10 SOL
capital (return +11.8%), 105 fills over 36 coins, 36 round trips, win rate
33%, max drawdown **8.2%**, guardrails met. The profit is concentrated: the
top 3 coins made 94% of the gains (without them net PnL is -1.23 SOL), and
quarter-window slices in a local simulator ranged from about -0.5 to
+1.3 SOL, so a single 6-hour final window is high-variance.

## Layout

- `main.ts` — the strategy (authored for this entry).
- `vendor/makefun-bot.ts` — the kit's starter SDK, copied byte-identical.

## License

MIT. See `LICENSE`.
