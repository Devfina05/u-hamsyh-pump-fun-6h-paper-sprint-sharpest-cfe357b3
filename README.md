# Pump.fun 6h Paper Sprint Bot

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Devfina05/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/rank.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/Devfina05/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/reward.svg)](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Entry for the [Pump.fun 6h Paper Sprint on make.fun](https://make.fun/c/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3).
Paper trading only — no real funds are ever used.

## Strategy

Most fresh pump.fun coins die, and chasing a vertical candle after the
2-slot latency just pays the curve fee twice. This bot therefore only buys
coins that have already proved demand:

- several distinct buyers in the last ~2 minutes, with buy volume clearly
  dominating sell volume and real net SOL inflow;
- a real SOL reserve large enough that the 1%-of-reserve order cap still
  allows a meaningful ticket, but not so late that the curve is about to
  complete;
- price in an uptrend versus ~10 minutes ago, entered on a dip below the
  recent peak rather than at the high;
- no entry right after a large dump, and none once the creator is seen
  selling into buyers.

Positions are small (roughly 0.03–0.18 SOL, always inside the order cap),
at most five at once, with mechanical exits: stop-loss, take-profit,
trailing stop after a strong run, flow-fade exit when sellers take over,
creator-dump and reserve-drain exits, and a time stop. A working position
with live buyer flow may get up to two smaller tranche adds. Buy orders use
tight slippage tolerance (a rejected buy costs nothing, so there is no
reason to chase a spike); sells use wide tolerance so exits fill.

Early in the window the bot trades a little more freely so the
20-distinct-mint round-trip guardrail is banked well inside six hours; once
that is safely met it turns selective and only takes the strongest setups,
which keeps fee drag down. Fees, caps and the tx fee are read from the
hello message at runtime, not hard-coded. The bot is fully deterministic:
no clock, no environment, no randomness.

## Layout

- `main.ts` — the strategy (entrypoint, Node 22+).
- `vendor/makefun-bot.ts` — the kit's vendored `agent-fun/replay/v2` shim,
  byte-identical to the SDK copy in the competition kit.
- `LICENSE` — MIT.
