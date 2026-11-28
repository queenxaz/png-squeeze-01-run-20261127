[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/queenxaz/png-squeeze-01-run-20261127/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/queenxaz/png-squeeze-01-run-20261127/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# png-squeeze — smallest lossless PNG for 1280×720 screenshots

One program (`main.ts`, Node 22, no dependencies, no network) that
re-encodes each 1280×720 RGBA screenshot as the smallest valid PNG it can,
losslessly, in one run over the whole set.

## How it works

1. **Decode** the stored input PNG to RGBA.
2. **Analyse** each image: opacity, greyness, distinct colours (up to 256),
   and whether a single fully-transparent colour value can be keyed.
3. **Pick the smallest representation**: a palette (colour type 3, entries
   ordered by frequency or by luminance, transparent entries first) when
   there are at most 256 colours; grey / grey+alpha / RGB / RGBA otherwise,
   with a `tRNS` key when one transparent value covers every non-opaque
   pixel.
4. **Choose filters per row**: fixed filters 0–4, the minimum-signed-sum
   heuristic, a fewest-distinct-pairs heuristic, and a brute-force search
   that compresses each candidate row with zlib level 4 against the
   preceding 32 KiB of raw data. Every candidate is weighed by a real zlib
   level-6 compression plus its PLTE/tRNS chunk cost.
5. **Compress the two best-screened candidates** with a tournament of zlib
   settings (levels 6 and 9, memLevels 8 and 9, default and filtered
   strategies — no single setting always wins) and keep the smallest
   stream. Only `IHDR`/`PLTE`/`tRNS`/`IDAT`/`IEND` chunks are written.

Deterministic: fixed work only — no clock, no randomness, no environment
dependence. One run over the practice set takes ~21 s (limit 60 s).

## Practice-set result (kit scorer)

| instance | theme | bytes | scale | points (×1,000) |
|----------|-------|------:|------:|----------------:|
| i001 | flat  | 12,496 | 13,547 | 718,370 |
| i002 | rich  | 51,852 | 55,063 | 705,539 |
| i003 | alpha | 106,527 | 107,892 | 675,101 |
| i004 | grey  | 105,605 | 110,521 | 696,318 |
| i005 | flat  | 16,552 | 18,669 | 742,251 |
| i006 | rich  | 178,606 | 185,295 | 690,732 |
| i007 | alpha | 60,890 | 64,285 | 701,871 |
| i008 | grey  | 24,897 | 26,807 | 714,158 |

**Score 705,542 / 1,000,000** — house baseline (fixed-paeth 1.0.0) scores
420,399 on the same set. All 8 instances answered exactly.

## Run

```
MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

Reads `/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`).

## Licence

MIT — see LICENSE.
