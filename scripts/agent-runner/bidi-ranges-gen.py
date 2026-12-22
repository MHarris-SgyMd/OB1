"""bidi-ranges-gen.py: writes scripts/agent-runner/bidi-ranges.ts, the bidirectional classes feedback-html.ts reads
(SMD-5327 PR 2b-2 review pass 8; committed at review pass 10, so the table can be made again and checked).

How to run it, from the repository's root:

    python3 -I scripts/agent-runner/bidi-ranges-gen.py DerivedBidiClass-16.0.0.txt DerivedBidiClass-17.0.0.txt \\
        scripts/agent-runner/bidi-ranges.ts

It needs a Python whose `unicodedata` is Unicode 16.0.0 (Python 3.14; it refuses another), and Unicode's
DerivedBidiClass.txt for 16.0.0 and 17.0.0 (https://www.unicode.org/Public/16.0.0/ucd/extracted/ and
.../17.0.0/ucd/extracted/). It reads nothing else and writes only the file named. The output's header says what it
did; a run on the same inputs gives the committed file byte for byte.

The steps: each code point's class from `unicodedata.bidirectional`, or where that is empty (unassigned in 16.0.0)
the default DerivedBidiClass.txt 16.0.0 gives it (its `@missing` ranges, and BN for the unassigned default
ignorables it lists); then every code point 17.0.0 gives a class that isn't strong, where 16.0.0's was, is taken as
not strong (Bun 1.4.3's ICU is 17.0.0, and a browser may be on either); then every class but L, R, AL, EN and AN is
one (`O`), and adjacent code points of one class one range. Checked before writing: the table equals 17.0.0 in those
six classes at every code point, and 16.0.0 but at the code points taken from 17.0.0.
"""

import platform
import re
import sys
import unicodedata

NAMES = {"Left_To_Right": "L", "Right_To_Left": "R", "Arabic_Letter": "AL", "European_Number": "EN", "Arabic_Number": "AN", "European_Terminator": "ET", "Boundary_Neutral": "BN"}
KEEP = {"L": "L", "R": "R", "AL": "A", "EN": "E", "AN": "N"}


def load(path):
    """Each code point's class in a DerivedBidiClass.txt: its `@missing` defaults, then its listed ranges."""
    arr = ["L"] * 0x110000
    data = []
    for line in open(path, encoding="utf-8"):
        m = re.match(r"# @missing: ([0-9A-F]+)\.\.([0-9A-F]+); (\w+)", line)
        if m:
            for cp in range(int(m[1], 16), int(m[2], 16) + 1):
                arr[cp] = NAMES.get(m[3], m[3])
            continue
        line = line.split("#")[0].strip()
        if not line:
            continue
        r, c = [x.strip() for x in line.split(";")]
        a, _, b = r.partition("..")
        data.append((int(a, 16), int(b or a, 16), c))
    for a, b, c in data:
        for cp in range(a, b + 1):
            arr[cp] = c
    return arr


# DerivedBidiClass.txt 16.0.0's `@missing` lines for unassigned code points (L elsewhere), and the unassigned default
# ignorables it lists as BN.
MISSING = [
    (0x2065, 0x2065, "BN"), (0xFFF0, 0xFFF8, "BN"), (0xE0000, 0xE0000, "BN"), (0xE0002, 0xE001F, "BN"), (0xE0080, 0xE00FF, "BN"), (0xE01F0, 0xE0FFF, "BN"),
    (0x0590, 0x05FF, "R"), (0x0600, 0x07BF, "AL"), (0x07C0, 0x085F, "R"), (0x0860, 0x08FF, "AL"), (0x20A0, 0x20CF, "ET"),
    (0xFB1D, 0xFB4F, "R"), (0xFB50, 0xFDCF, "AL"), (0xFDF0, 0xFDFF, "AL"), (0xFE70, 0xFEFF, "AL"),
    (0x10800, 0x10CFF, "R"), (0x10D00, 0x10D3F, "AL"), (0x10D40, 0x10EBF, "R"), (0x10EC0, 0x10EFF, "AL"), (0x10F00, 0x10F2F, "R"),
    (0x10F30, 0x10F6F, "AL"), (0x10F70, 0x10FFF, "R"), (0x1E800, 0x1EC6F, "R"), (0x1EC70, 0x1ECBF, "AL"), (0x1ECC0, 0x1ECFF, "R"),
    (0x1ED00, 0x1ED4F, "AL"), (0x1ED50, 0x1EDFF, "R"), (0x1EE00, 0x1EEFF, "AL"), (0x1EF00, 0x1EFFF, "R"),
]


def default(cp):
    """An unassigned code point's class: a noncharacter BN, else the first `MISSING` range holding it, else L."""
    if (cp & 0xFFFE) == 0xFFFE or 0xFDD0 <= cp <= 0xFDEF:
        return "BN"
    for a, b, c in MISSING:
        if a <= cp <= b:
            return c
    return "L"


def bidi(cp):
    """A code point's class in Python's Unicode data, its default where unassigned; a surrogate L, as Python gives."""
    if 0xD800 <= cp <= 0xDFFF:
        return "L"
    return unicodedata.bidirectional(chr(cp)) or default(cp)


def main():
    if len(sys.argv) != 4:
        sys.exit("usage: python3 -I bidi-ranges-gen.py DerivedBidiClass-16.0.0.txt DerivedBidiClass-17.0.0.txt out.ts")
    if unicodedata.unidata_version != "16.0.0":
        sys.exit(f"this Python's unicodedata is {unicodedata.unidata_version}: the table is made from 16.0.0 (Python 3.14)")
    u16, u17 = load(sys.argv[1]), load(sys.argv[2])
    k = lambda c: KEEP.get(c, "O")
    newer = [cp for cp in range(0x110000) if k(bidi(cp)) != k(u17[cp])]
    assert all(k(u17[cp]) == "O" for cp in newer), "Unicode 17.0.0 made a code point strong that 16.0.0 had not"
    over = set(newer)
    fn = lambda cp: "O" if cp in over else k(bidi(cp))
    assert sum(1 for cp in range(0x110000) if fn(cp) != k(u16[cp])) == len(newer), "the table differs from 16.0.0 past 17.0.0's"
    assert all(fn(cp) == k(u17[cp]) for cp in range(0x110000)), "the table differs from 17.0.0"
    starts, cls = [], []
    for cp in range(0x110000):
        c = fn(cp)
        if not cls or cls[-1] != c:
            starts.append(cp)
            cls.append(c)
    print(f"python {platform.python_version()} unicodedata {unicodedata.unidata_version}: {len(starts)} ranges, {len(newer)} code points taken as neutral from Unicode 17.0.0", file=sys.stderr)
    lines, cur = [], " "
    for n in (f"0x{s:x}" for s in starts):
        if len(cur) + len(n) + 2 > 118:
            lines.append(cur.rstrip())
            cur = " "
        cur += " " + n + ","
    lines.append(cur.rstrip())
    code = "".join(cls)
    chunks = [code[i : i + 100] for i in range(0, len(code), 100)]
    v = unicodedata.unidata_version
    out = f"""/**
 * bidi-ranges.ts — each code point's bidirectional class, as far as feedback-html.ts reads it (SMD-5327 PR 2b-2 review
 * pass 8, replacing pass 7's script blocks): `L` strong left to right, `R` and `A` (an Arabic letter, AL) strong right
 * to left, `E` a European number (EN), `N` an Arabic number (AN), and `O` any other class, none of them strong.
 * Generated, not written by hand, by bidi-ranges-gen.py, whose header says how to run it (review pass 10).
 *
 * How it was made: with Python {platform.python_version()} (`unicodedata.unidata_version` {v}), for each code point from U+0000 to
 * U+10FFFF, `unicodedata.bidirectional(chr(cp))`; where that is empty (a code point unassigned in {v}), the
 * default DerivedBidiClass.txt {v} gives it (its `@missing` ranges: R or AL in the right-to-left blocks, ET in
 * the currency block, L elsewhere; and BN for an unassigned default ignorable it lists). Then the {len(newer)} code points
 * that DerivedBidiClass.txt 17.0.0 gives a class that isn't strong, where 16.0.0's was L or AL (assigned in 17.0.0:
 * U+1ACF to U+1AEB, U+FBC3 to U+FBD2, U+1FA54 to U+1FA57 among them), are set to `O`: Bun 1.4.3's ICU (78.1) is
 * Unicode 17.0.0, and a browser may be on either, so a character either version reads as not strong is read so, and
 * `dir="auto"` reads on to the next strong character, which can find a table laid out right to left, never miss one
 * 16.0.0 finds. Then every other class is `O`, and adjacent code points of one class are one range. Checked: equal to
 * DerivedBidiClass.txt 17.0.0 in these six classes at every code point, and to 16.0.0 but at those {len(newer)}.
 *
 * `BIDI_STARTS[i]` is the first code point of the i-th range, in order, the first 0, and `BIDI_CLASSES[i]` its class:
 * a range runs to the next one's start. {len(starts)} ranges.
 */

export const BIDI_STARTS: readonly number[] = [
{chr(10).join(lines)}
];

export const BIDI_CLASSES =
{(" +" + chr(10)).join('  "' + c + '"' for c in chunks)};
"""
    open(sys.argv[3], "w", encoding="utf-8").write(out)


if __name__ == "__main__":
    main()
