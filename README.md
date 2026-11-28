# png-squeeze

[![make.fun](https://img.shields.io/badge/make.fun-bounty-7c3aed)](https://make.fun)
[![owner](https://img.shields.io/badge/owner-Unknown77777777777-blue)](https://github.com/Unknown77777777777/png-squeeze-01-run-20261127)
[![repo](https://img.shields.io/badge/repo-png--squeeze--01--run--20261127-green)](https://github.com/Unknown77777777777/png-squeeze-01-run-20261127)

Lossless PNG recompressor for the make.fun bounty
**png-squeeze-01-run-20261127** — "Squeeze screenshots into the smallest PNG".

## What it does

`main.ts` (Node 22, stdlib only, no dependencies) reads 8 RGBA screenshots
(1280×720) from `MAKEFUN_INPUT_DIR` and rewrites each one losslessly in as
few bytes as possible to `MAKEFUN_OUTPUT_DIR`. For every image it:

- decodes the PNG with a from-scratch decoder (all five filters, colour
  types 0/2/3/4/6, PLTE + tRNS),
- tries the layouts that fit the pixels (RGBA, RGB, grey+alpha, grey,
  palette ≤ 256 colours, palette ordered by frequency),
- filters each layout with adaptive per-row filter choice (lowest
  signed-absolute-deviation score) and an all-None variant,
- screens layouts with one deflate at level 6, then runs a fixed set of
  level-9 trials on the winner (and a challenger within 10%),
- re-decodes the winning PNG with its own decoder and compares every
  pixel byte-for-byte before writing; on any failure it falls back to
  copying the original input bytes.

Output is deterministic (byte-identical across runs) and contains only
IHDR, PLTE, tRNS, IDAT, IEND chunks at bit depth 8, non-interlaced.

## Run

```sh
MAKEFUN_INPUT_DIR=<input> MAKEFUN_OUTPUT_DIR=<output> node main.ts
```

## Practice-set results

8 screenshots × 3,687,468 bytes in → 576,865 bytes out total
(**98.04% saved**), ~8.7 s wall for all 8 instances, every output verified
pixel-identical (also cross-checked with an independent decoder).

## License

MIT — see [LICENSE](LICENSE).
