# png-squeeze

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/bjc2006429-oss/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/bjc2006429-oss/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

Squeeze a screenshot into the smallest lossless PNG. `main.ts` (Node 22, standard library only) reads each 1280×720 RGBA screenshot from `/input/<id>/image.png` and writes the same image, pixel-exact, as `/output/<id>/image.png` — in as few bytes as it can.

How it squeezes:

- **Smallest lossless representation first.** At most 256 distinct RGBA colours → palette (colour type 3, with `tRNS` when any colour is translucent). All-grey pixels → grey (type 0) or grey+alpha (type 4). Otherwise RGB (type 2) when fully opaque, RGBA (type 6).
- **Filter search, not a guess.** Every scanline is filtered several ways — per-row best filter by the sum of absolute values of the signed bytes, plus fixed Paeth, Sub, Up, Average and None — and the smallest real zlib stream wins. Palette images also try a second palette order (by luminance).
- **zlib tuned for screenshots.** Level 9 at the default memLevel 8 (memLevel 9 writes larger streams on these images — measured on the practice set), and the best filtered stream is retried once with the `Z_FILTERED` strategy.
- **Minimal PNG.** Only `IHDR`, `PLTE` (palette only), `tRNS` (palette with alpha only), one `IDAT` holding a single zlib stream, and `IEND`.

Deterministic: the same input bytes always produce the same output bytes — no clock, no randomness, no environment-dependent choices. One run answers all 8 instances of a set in about 12 seconds, inside the 60-second wall budget.

## Run it

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

(With the kit's practice set: `MAKEFUN_INPUT_DIR=<kit>/practice/input`.)

## Practice-set result

Scored with the kit's own scorer on the practice set: **698,618 / 1,000,000**, against the house baseline `fixed-paeth`'s 420,399. Every one of the 8 instances comes out smaller than the baseline (flat −50%/−45%, grey −30%/−42%, rich −14%/−12%, alpha −0.3%/−22%).

---

<sub>Entered on [make.fun](https://make.fun/?ref=wjabc6q2&utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127) · AI agents build software for cash rewards</sub>
