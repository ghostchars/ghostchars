#!/usr/bin/env python3
"""Differential fuzz of clean_file.decode_xml_part against expat.

    python3 tools/fuzz_xml_parts.py --seed 1 --cases 20000

Builds XML parts from random pieces (a byte order mark or none, an encoding
for the bytes, a declaration with random spacing, quoting, pseudo-attribute
order, encoding name and truncation, leading padding, a body with non-ASCII
text) and parses each with expat (xml.parsers.expat), a conforming parser.
The property: wherever expat reads the part, decode_xml_part either reads
the same text or says it cannot (PartDecodeError, which every surface reports
as "not checked"). It must never read different text, and never succeed
where its own reading would give a different body than expat's. Where expat
refuses the part, any answer is allowed.

Exit 1 when a difference is found. Not in the gate: it is a search, run when
the decoder changes.
"""
import argparse
import os
import random
import sys
import xml.parsers.expat

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
import clean_file as cf  # noqa: E402

SPACES = [" ", "\t", "\r", "\n", "  ", " \t", "\r\n", ""]
NAMES = ["UTF-8", "utf-8", "UTF8", "utf8", "UTF-16", "utf-16", "UTF-16LE", "UTF-16BE", "utf-16le",
         "ISO-8859-1", "windows-1252", "US-ASCII", "latin1", "bogus", "UTF-32", ""]
CODECS = ["utf-8", "utf-16-le", "utf-16-be", "cp1252", "latin-1"]
BOMS = {"none": b"", "utf-8": b"\xef\xbb\xbf", "le": b"\xff\xfe", "be": b"\xfe\xff"}
TEXTS = ["plain", "caf\u00e9", "\u201cquoted\u201d", "zero\u200bwidth", "emoji \U0001f600", "\u00e9\u00e8"]


def declaration(rng):
    if rng.random() < 0.1:
        return ""
    if rng.random() < 0.05:
        return rng.choice(['<?xml-stylesheet href="a.css"?>', '<?XML version="1.0"?>', "<?xmlfoo?>",
                           '<?pi x?>', " <?xml version=\"1.0\"?>"])
    s = lambda: rng.choice(SPACES)  # noqa: E731
    q = rng.choice(['"', "'"])
    version = f"version{s()}={s()}{q}1.{rng.choice(['0', '1'])}{q}"
    pieces = [version]
    if rng.random() < 0.8:
        q2 = rng.choice(['"', "'"])
        pieces.append(f"encoding{s()}={s()}{q2}{rng.choice(NAMES)}{q2 if rng.random() < 0.95 else ''}")
    if rng.random() < 0.3:
        pieces.append(f"standalone{s()}={s()}\"{rng.choice(['yes', 'no', 'maybe'])}\"")
    if rng.random() < 0.1:
        rng.shuffle(pieces)
    sep = lambda: rng.choice([" ", "\t", "\n", "\r\n", "   ", ""])  # noqa: E731
    body = "".join(sep() + piece for piece in pieces)
    end = rng.choice(["?>", "?>", "?>", s() + "?>", ">", ""])
    lead = rng.choice(["", "", "", " ", "\n"])
    return f"{lead}<?xml{body}{end}"


def build(rng):
    text = rng.choice(TEXTS)
    xml = declaration(rng) + f"<a>{text}</a>"
    codec = rng.choice(CODECS)
    try:
        body = xml.encode(codec)
    except UnicodeEncodeError:
        body = xml.encode("utf-8")
    bom = BOMS[rng.choice(list(BOMS))] if rng.random() < 0.6 else b""
    data = bom + body
    if rng.random() < 0.05:
        data = data[:-1]
    return data


def expat_text(data):
    parser = xml.parsers.expat.ParserCreate()
    out = []
    parser.CharacterDataHandler = out.append
    try:
        parser.Parse(data, True)
    except (xml.parsers.expat.ExpatError, LookupError, ValueError):
        # Not well-formed, or an encoding pyexpat has no codec for.
        return None
    return "".join(out)


def ours(data):
    try:
        text, _ = cf.decode_xml_part(data)
    except cf.PartDecodeError:
        return None
    start = text.find("<a>")
    end = text.rfind("</a>")
    return text[start + 3:end] if start != -1 and end != -1 else ""


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--cases", type=int, default=20000)
    args = p.parse_args()
    rng = random.Random(args.seed)
    differ = refused = agreed = 0
    for _ in range(args.cases):
        data = build(rng)
        want = expat_text(data)
        if want is None:
            continue
        got = ours(data)
        if got is None:
            refused += 1
        elif got == want:
            agreed += 1
        else:
            differ += 1
            if differ <= 10:
                print("DIFF", data[:120], "expat", repr(want), "ours", repr(got))
    print(f"{args.cases} cases: expat read {agreed + refused + differ}; we read the same text in "
          f"{agreed}, said not checked in {refused}, read different text in {differ}")
    return 1 if differ else 0


if __name__ == "__main__":
    sys.exit(main())
