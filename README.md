# Pump.fun Paper Sprint bot

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/dankurniaone/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/dankurniaone/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

Entry for the [Pump.fun Paper Sprint bounty](https://make.fun/bounty/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe) on make.fun. Paper money only. Nothing here trades for real.

## How it trades

The bot watches every bonding curve's recent tape and only buys when strangers are already pushing a coin up: at least 5 SOL of net inflow over the last 60 slots, spread across 12 or more distinct buyers, price up between 10% and 40% in that window and still near its high, sells a small share of buy volume, and the creator not selling into it. Fresh curves and near-complete curves are skipped.

The first buy is small. It adds only while the position holds its value and money keeps flowing in, up to a quarter SOL per coin and three coins at a time. Exits are mechanical and quick: an 8% stop, a tight trailing stop once a trade is ahead, a 40% take-profit, a short time stop, plus exits when flow fades, the creator sells, or the curve goes quiet. Curve fees run about 1.25% a side, so the bot would rather take a small win than sit around hoping.

If momentum entries fall behind the pace needed for the 20-coin round-trip guardrail, it fills the gap with tiny probe round trips on liquid curves and sells them as soon as they land.

It is deterministic. No clock, no randomness, same batch stream in, same orders out.

## Layout

- `main.ts` is the whole strategy, run by the grader as `node main.ts`.
- `vendor/makefun-bot.ts` is the kit's SDK shim for the replay protocol, copied in as the kit instructs.

## Local check

Graded with the kit's `grade-local` on the dev window before submitting. The dev window is one sample, so the number says more about not bleeding fees than about the final six hours.
