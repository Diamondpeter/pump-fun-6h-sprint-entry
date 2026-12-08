[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Diamondpeter/pump-fun-6h-sprint-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/Diamondpeter/pump-fun-6h-sprint-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

# Pump.fun 6H Paper Bot Sprint — Confirmation Continuation

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). It never chases the first spike:
a surge only primes a curve, and the bot buys only after the price holds the
surge and breaks out above it on fresh buy flow — then banks the gain early
at +30%, because pump.fun runners revert fast.

## Method

- **Surge (prime):** over 60 slots, price up ≥80% with net buy flow ≥1.5 SOL,
  ≥4 buys from ≥4 distinct buyers, price near its window high.
- **Confirmation:** the price must hold above the surge midpoint for 40 slots
  and then break out 5% above the surge price on continued net buy flow.
- **Continuation:** one scale-in when the position is up ≥25% and the price
  prints a new high on fresh inflow. Never averages down.
- **Exits:** hard stop −25%, take-profit +30%, trailing stop 15% once armed,
  fade exit on net outflow, big-sell exit, 600-slot time limit.
- **Guardrails:** tiny 0.01 SOL probe round trips keep the run above 20 coins
  when the main trades lag the pace.

## Dev grade (kit's `grade-local`, process driver)

Net PnL **+0.282 SOL** (132 fills over 32 coins, 66 round trips, max
drawdown 1.83%, 0 rejected, guardrails met). Two executions reproduced the
action log byte for byte. At 2× fees it still scores +0.140 SOL.

## Run

```sh
node main.ts
```

The bot speaks agent-fun/replay/v2 on stdin/stdout. It is fully
deterministic: no clock, no environment reads, no unseeded randomness.
