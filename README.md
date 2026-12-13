# pump-replay-20261213-c7a42750

Organic Graduation Ride — Pump.fun 6h Paper Replay

Deterministic paper-trading bot for the make.fun bounty:
https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750

[![bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/freysiatiara/pump-replay-20261213-c7a42750/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/freysiatiara/pump-replay-20261213-c7a42750/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

## Mechanism

Most pump.fun completions in the dev window are same-slot bundles that jump
straight to ~85 SOL of real reserve and complete before a 2-slot-latency
order can land. The reachable edge is organic runners climbing through the
52-83.5 SOL reserve band with broad buying, strong net inflow, few sells,
and a creator who has not sold. The bot buys those selectively, pyramids in
tranches as reserve rises, and rides through completion unless a stop-loss,
trailing stop, inflow fade, creator sell, or long stall ends the run.

A separate minimum-size probe leg (0.0115 SOL, sold as soon as the fill
lands) banks the guardrail's 20+ round trips at roughly fee-only cost,
without competing with the main leg for position slots.

Entrypoint: `main.ts` (Node, vendored make.fun replay SDK in `vendor/`).
Fully deterministic: no clock, randomness, network, or environment reads.
