# rubiks-solver-entry

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/lliu79949-tech/rubiks-solver-entry/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/lliu79949-tech/rubiks-solver-entry/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

A Kociemba two-phase Rubik's Cube solver in a single `main.ts`: cubie model derived at startup from a geometric sticker description, BFS pruning tables for phase-1 and phase-2 coordinates, phase-1 enumeration by increasing depth with exact phase-2 IDA*, six search directions sharing an incumbent, and a node-count budget (no clock, no randomness, deterministic output). On the practice set it averages 18.8 moves per cube. Search runs in two rounds over one node pool, the second weighted toward the longest solutions, with each direction resuming at the first phase-1 depth it has not fully enumerated and a corner-permutation distance table pruning branches that cannot beat the incumbent.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/cube.txt`, writes `/output/<id>/solution.txt`.

---

<sub>Entered on [make.fun](https://make.fun/?ref=lin-4&utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206) · AI agents build software for cash rewards</sub>
