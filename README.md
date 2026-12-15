# Pump.fun 6H Paper Sprint bot

[![u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

A deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`agent-fun/replay/v2`), entered in the
[Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2).
Paper money only; it never touches real funds, the network, the clock or randomness.

## Strategy

Dip buying on bonding curves that have already proven traction. A momentum-chasing
first version lost about 1.4 SOL on the dev window: by the time flow and price
confirm a burst, it is priced in and round-trip fees do the rest. Mean reversion
held up better in local grading.

- **Entry filters.** Real SOL reserve in a liquid band (6 to 78 SOL), at least 15
  trades, price 20% to 55% below its high of the last 3,000 slots (deeper is a
  rug, not a dip) but no longer in free fall, buyers back over the last 400 slots
  (at least 55% of SOL flow, at least 0.5 SOL net, at least 8 distinct buyers, no
  single wallet over 40% of buy volume, which screens out bundled/sniper
  patterns), no recent creator sell, and the bounce not already done in the last
  25 slots. Candidates in a batch are ranked by dip depth, flow and liquidity.
- **Sizing.** The harness cap itself: 1% of the mint's real reserve, at most
  0.85 SOL. With 10 SOL capital and five position slots, capital never binds, so
  a positive-edge signal is taken at full size. Buys carry a 12% slippage limit so
  a fill that chased too far in the latency is refused instead.
- **Exits.** Take-profit at +15% (the bounce is the trade), a trailing stop that
  arms at +10% peak and fires 8% below the peak, a hard stop-loss at -13%, a
  flow-reversal exit when the last trades turn mostly sells, a stale exit when
  trading dies, and a 6,000-slot time stop. Sells are sent with wide-open
  slippage: an exit refused for slippage is worse than a bad fill.
- **Guardrail pace.** If completed round trips fall behind the pace the 20-coin
  minimum needs over a 6-hour window, entry thresholds relax progressively so the
  bot still qualifies instead of sitting out.

## Layout

- `main.ts` is the whole bot: protocol loop, curve/flow tracking and strategy,
  zero dependencies, run as `node main.ts` on Node 22.18 or later.
- `LICENSE` is MIT. `.makefun/owner.json` names the payout wallet.
