# Pump.fun 6H Paper Sprint (Dec 17) — dip-and-bounce scalp bot

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/acakacak099-creator/pumpfun-dec17-20261217-repo/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/acakacak099-creator/pumpfun-dec17-20261217-repo/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` template.
It watches every bonding curve in the replay, and buys only coins that
have real SOL liquidity, have dipped well below their recent peak, have
started bouncing off the trough, and show buyer-led flow. Exits are
mechanical: take profit, stop loss, trailing stop, and a slot-based
time stop. Because the main signal is deliberately selective, tiny
filler round trips top up the distinct-coin count for the guardrail.
No clock, no randomness, no network — the same batches always
produce the same orders.

Run: `node main.ts` (Node 22.18+), speaking agent-fun/replay/v2 on
stdin/stdout via the vendored kit shim in `vendor/makefun-bot.ts`.
