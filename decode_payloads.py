#!/usr/bin/env python3
"""Decode what hidden characters carry.

strip_invisible.py finds and removes hidden characters; this module says what
they were carrying. decode(text) returns an ordered list of payload records,
one per carrier it recognises:

    {"scheme": "tag-ascii", "start": 10, "end": 12, "text": "hi",
     "hex": "6869", "bits": 16, "confidence": "decoded"}

  scheme      which carrier, one of SCHEMES (see below)
  start, end  0-based codepoint indices of the carrier, end exclusive: the same
              index convention the findings use. For a run scheme this is the
              run itself; for a scattered scheme it spans the first to the last
              carrier, and the visible text in between is not part of it.
  text        the decoded message, or None when nothing readable came out
  hex         the raw bytes, lowercase hex ("" when the carrier has no byte form)
  bits        how many bits the carrier holds
  confidence  "decoded" (text is set) or "fingerprint" (a pattern is present,
              no readable message)

Run schemes, hidden characters that sit next to each other:

  tag-ascii           Unicode tag characters U+E0000..U+E007F outside a
                      subdivision flag. Each one is an ASCII byte (ASCII
                      smuggling).
  variation-selector  two or more variation selectors in a row, VS1..VS16 and
                      VS17..VS256 read as bytes 0..255, decoded as UTF-8.
  zero-width-binary   a run of at least MIN_ZW_RUN zero-width characters (ZWSP,
                      ZWNJ, ZWJ, WORD JOINER, BOM, the invisible operators)
                      built from two symbols, read as bits. A symbol that only
                      occurs at the ends of the run is a delimiter and is
                      skipped. Three or more data symbols: fingerprint.
                      Also, once per text, the ZWNJ and ZWJ outside such runs
                      read in order as one train (ZWNJ = 0, ZWJ = 1), whatever
                      letters or marks stand between them: a message spelled
                      in joiners a letter apart. That record spans the first
                      to the last joiner, and only its joiners are carriers.
                      Emoji ZWJ and canary marks are not read. It is reported
                      only when it reads as text, never as a fingerprint:
                      ordinary Persian is ZWNJ alone, and ordinary Indic text
                      has a joiner too seldom to spell anything.

Scattered schemes, one carrier per position across the text:

  bidi-mark-binary      LRM = 0, RLM = 1, ignoring marks next to RTL letters
  trailing-whitespace   trailing spaces and tabs per line, space = 0, tab = 1
  space-nbsp-binary     U+0020 = 0, U+00A0 = 1
  double-space-binary   one space between words = 0, two spaces = 1
  apostrophe-binary     U+0027 = 0, U+2019 = 1
  normalization-binary  precomposed letter = 0, base plus combining mark that
                        NFC would compose = 1
  tab-space-binary      a single space (0) or a single tab (1) between two words
                        on one line
  homoglyph             look-alike letters inside mixed-script words; fingerprint
                        only, because which plain letters stand for 0 depends on
                        the encoder's alphabet
  kept-carriers         a fingerprint of what a clean keeps: at least
                        KEPT_CARRIERS_MIN load-bearing glue characters (joiners
                        between letters, selectors, fillers, Mongolian selectors,
                        tags in a flag) where interchangeable carriers show two
                        states, so the text could be choosing between them: ZWJ
                        and ZWNJ between letters, two different Mongolian
                        selectors, one emoji with and without its selector, a
                        Hangul filler present after some leading consonants and
                        not others. bits is an upper bound on what those choices
                        can carry. Never decoded: it says a pattern is there,
                        not what it spells. See kept_carriers().

A canary mark (canary.py) is a run scheme of its own:

  canary              a per-recipient mark, a run of ZWSP and ZWNJ that holds a
                      whole canary frame with a valid checksum. An unkeyed mark
                      is decoded to its id. A keyed mark is a fingerprint: its
                      id is only trustworthy once the key verifies it, and
                      decoding cannot do that. A canary run is not read again
                      as zero-width binary.

The visible-character channels (spaces, apostrophes, normalization) only ever
produce a decoded record: their carriers are ordinary typography, so a pattern
without a readable message says nothing. Bidi marks (at least
MIN_BIDI_FINGERPRINT of them, both kinds present) and look-alike letters (at
least MIN_HOMOGLYPHS) also produce a fingerprint. Every binary scheme needs
both bit values present before it reads anything.

PLAUSIBILITY. Bits become a message only when the result is plausible text,
because a wrong decode is worse than none. Bits are read 8 per byte, most
significant first. Both polarities are tried, the scheme's own mapping first
(for zero-width binary, the lower codepoint is 0). For one polarity the result
is accepted when:

  1. any bits after the last whole byte are 0, and trailing 0x00 bytes are
     padding and are dropped;
  2. the remaining bytes are strict UTF-8;
  3. the message has at least MIN_MESSAGE_CHARS codepoints (one for the
     variation-selector scheme, whose bytes are explicit);
  4. it holds no C0 or C1 control other than tab, LF and CR, and no character
     that strip_invisible.classify() flags as "default" or reports as
     invisible, bidi-override, format-control, private-use or control;
  5. it holds at least one ASCII letter or digit, or a codepoint from U+00C0 up.

Legitimate glue produces nothing: VS16 after an emoji, emoji ZWJ sequences,
subdivision flags, ZWNJ in Persian, a BOM at the start of a file, soft hyphens,
and LRM or RLM next to RTL letters.

Statistical watermarks (token-probability biasing such as SynthID Text) are not
made of characters, so this module cannot see them, and neither can any other
character decoder.
"""
import unicodedata

import canary
import strip_invisible as si

SCHEMES = (
    "tag-ascii",
    "variation-selector",
    "zero-width-binary",
    "canary",
    "bidi-mark-binary",
    "trailing-whitespace",
    "space-nbsp-binary",
    "double-space-binary",
    "tab-space-binary",
    "apostrophe-binary",
    "normalization-binary",
    "homoglyph",
    "kept-carriers",
)

MIN_ZW_RUN = 8          # shorter zero-width runs are left to the findings
MIN_MESSAGE_CHARS = 2   # a decoded message needs at least this many codepoints
MIN_BIDI_FINGERPRINT = 8
MIN_HOMOGLYPHS = 4
KEPT_CARRIERS_MIN = 16  # fewer kept load-bearing characters say nothing

TAG_LO, TAG_HI = 0xE0000, 0xE007F
ZW_CARRIERS = {0x200B, 0x200C, 0x200D, 0x2060, 0x2061, 0x2062, 0x2063, 0x2064, 0xFEFF}
EMOJI_PRESENTATION = {0xFE0E, 0xFE0F}
LRM, RLM = 0x200E, 0x200F
NBSP = 0x00A0
APOSTROPHE, RIGHT_SINGLE_QUOTE = 0x0027, 0x2019
REJECT_KINDS = {"invisible", "bidi-override", "format-control", "private-use", "control"}


# ------------------------------------------------------------- helpers ----

def is_tag(cp):
    return TAG_LO <= cp <= TAG_HI


def is_flag_spec(cp):
    """A tag digit or lowercase tag letter: what a subdivision code is made of."""
    return 0xE0030 <= cp <= 0xE0039 or 0xE0061 <= cp <= 0xE007A


def flag_tag_indices(cps):
    """Indices of tag characters that belong to a subdivision flag.

    A flag is U+1F3F4, three to seven tag digits or lowercase tag letters (a
    subdivision code such as "gbsct"), then CANCEL TAG. The same opening cut
    short (one to seven code characters, then no further tag character) is a
    truncated flag and is excused too. Anything longer, or with other tag
    characters, is a payload even when the cleaner keeps it as a flag.
    """
    excused = set()
    n = len(cps)
    i = 0
    while i < n:
        if cps[i] != si.BLACK_FLAG:
            i += 1
            continue
        j = i + 1
        while j < n and is_flag_spec(cps[j]):
            j += 1
        length = j - i - 1
        if 3 <= length <= 7 and j < n and cps[j] == si.TAG_END:
            excused.update(range(i + 1, j + 1))
            i = j + 1
        elif 1 <= length <= 7 and (j == n or not is_tag(cps[j])):
            excused.update(range(i + 1, j))
            i = j
        else:
            i += 1
    return excused


def is_vs(cp):
    return 0xFE00 <= cp <= 0xFE0F or 0xE0100 <= cp <= 0xE01EF


def vs_byte(cp):
    return cp - 0xFE00 if cp <= 0xFE0F else cp - 0xE0100 + 16


def scan(cps):
    """(index, cp, kind, flag) for every finding, as strip_invisible.find() walks."""
    return si.scan_hits("".join(map(chr, cps)))


def utf8(raw):
    """The strict UTF-8 decoding of raw, or None."""
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        return None


def plausible(message, min_chars):
    """Rules 3 to 5 of PLAUSIBILITY in the module docstring."""
    cps = [ord(c) for c in message]
    if len(cps) < min_chars:
        return False
    for cp in cps:
        if cp in (0x09, 0x0A, 0x0D):
            continue
        if cp < 0x20 or 0x7F <= cp <= 0x9F:
            return False
    if not any(si.is_ascii_alnum(cp) or cp >= 0xC0 for cp in cps):
        return False
    for _, _, kind, flag in scan(cps):
        if flag == "default" or kind in REJECT_KINDS:
            return False
    return True


def bits_to_bytes(bits):
    """Whole bytes of a bit string, or None when a partial tail byte is not all 0."""
    whole = len(bits) - len(bits) % 8
    if "1" in bits[whole:]:
        return None
    return bytes(int(bits[k:k + 8], 2) for k in range(0, whole, 8))


def read_message(bits):
    """Rules 1 to 5 of PLAUSIBILITY, both polarities: (text, raw bytes) or None."""
    flipped = bits.translate(str.maketrans("01", "10"))
    for candidate in (bits, flipped):
        raw = bits_to_bytes(candidate)
        if raw is None:
            continue
        raw = raw.rstrip(b"\x00")
        message = utf8(raw)
        if message is not None and plausible(message, MIN_MESSAGE_CHARS):
            return message, raw
    return None


def record(scheme, start, end, text, raw_hex, bits):
    return {"scheme": scheme, "start": start, "end": end, "text": text, "hex": raw_hex,
            "bits": bits, "confidence": "fingerprint" if text is None else "decoded"}


def runs(cps, member):
    """(start, end) of each maximal run of indices for which member(i) is true."""
    out = []
    i, n = 0, len(cps)
    while i < n:
        if not member(i):
            i += 1
            continue
        j = i
        while j < n and member(j):
            j += 1
        out.append((i, j))
        i = j
    return out


# ------------------------------------------------------------- run schemes ----

def decode_tags(cps):
    excused = flag_tag_indices(cps)
    out = []
    for start, end in runs(cps, lambda i: is_tag(cps[i]) and i not in excused):
        raw = bytes(cp - TAG_LO for cp in cps[start:end])
        text = "".join(chr(b) for b in raw if 0x20 <= b <= 0x7E or b in (0x09, 0x0A, 0x0D))
        readable = any(c not in " \t\n\r" for c in text)
        out.append(record("tag-ascii", start, end, text if readable else None, raw.hex(),
                          8 * len(raw)))
    return out


def decode_variation_selectors(cps):
    out = []
    for start, end in runs(cps, lambda i: is_vs(cps[i])):
        run = cps[start:end]
        if len(run) < 2 or all(cp in EMOJI_PRESENTATION for cp in run):
            continue
        raw = bytes(vs_byte(cp) for cp in run)
        message = utf8(raw)
        text = message if message is not None and plausible(message, 1) else None
        out.append(record("variation-selector", start, end, text, raw.hex(), 8 * len(raw)))
    return out


def decode_canary(cps):
    """canary.find_marks(): an unkeyed mark reads as its id, a keyed one as a fingerprint."""
    return [record("canary", m["start"], m["end"], None if m["keyed"] else m["id"],
                   m["raw"].hex(), 8 * len(m["raw"]))
            for m in canary.find_marks("".join(map(chr, cps)))]


def decode_zero_width(cps, marked):
    """marked: indices inside a canary mark, which this scheme leaves alone."""
    out = []
    for start, end in runs(cps, lambda i: cps[i] in ZW_CARRIERS and i not in marked):
        run = cps[start:end]
        if len(run) < MIN_ZW_RUN:
            continue
        lo, hi = 0, len(run)
        if len(set(run)) >= 3:
            for sym in sorted({run[0], run[-1]}):
                where = [k for k, cp in enumerate(run) if cp == sym]
                if all(k in (0, len(run) - 1) for k in where):
                    if 0 in where:
                        lo = 1
                    if len(run) - 1 in where:
                        hi = len(run) - 1
        data = run[lo:hi]
        symbols = sorted(set(data))
        if len(symbols) < 2:
            continue
        if len(symbols) > 2:
            per_symbol = (len(symbols) - 1).bit_length()
            out.append(record("zero-width-binary", start, end, None, "",
                              len(data) * per_symbol))
            continue
        bits = "".join("0" if cp == symbols[0] else "1" for cp in data)
        out.append(binary_record("zero-width-binary", start, end, bits, fingerprint=True))
    return out


def decode_joiner_train(cps, skipped):
    """The ZWNJ and ZWJ outside runs and canary marks, read in order as bits.

    skipped: indices already read as a zero-width run or a canary mark. A ZWJ
    between two emoji is part of an emoji sequence and is not a carrier.
    """
    n = len(cps)
    carriers = []
    for i, cp in enumerate(cps):
        if cp not in (si.ZWNJ, si.ZWJ) or i in skipped:
            continue
        if (cp == si.ZWJ and i > 0 and i + 1 < n
                and si.is_emoji_base(cps[i - 1]) and si.is_emoji_base(cps[i + 1])):
            continue
        carriers.append((i, "0" if cp == si.ZWNJ else "1"))
    bits = "".join(b for _, b in carriers)
    if "0" not in bits or "1" not in bits:
        return []
    # A train need not start on a byte: try every offset into the first byte,
    # so one pad joiner in front cannot hide the message from verify.
    start, end = carriers[0][0], carriers[-1][0] + 1
    for skip in range(8):
        rec = binary_record("zero-width-binary", start, end, bits[skip:], fingerprint=False)
        if rec is not None:
            return [rec]
    return []


def binary_record(scheme, start, end, bits, fingerprint):
    """A decoded record when the bits read as text, else a fingerprint or None."""
    found = read_message(bits)
    if found is not None:
        message, raw = found
        return record(scheme, start, end, message, raw.hex(), len(bits))
    if not fingerprint:
        return None
    raw = bytes(int(bits[k:k + 8], 2) for k in range(0, len(bits) - len(bits) % 8, 8))
    return record(scheme, start, end, None, raw.hex(), len(bits))


# ------------------------------------------------------- scattered schemes ----

def scattered(scheme, carriers, fingerprint=False):
    """carriers: (index, bit) pairs in text order. One record or none."""
    if not carriers:
        return []
    bits = "".join(b for _, b in carriers)
    if "0" not in bits or "1" not in bits:
        return []
    start, end = carriers[0][0], carriers[-1][0] + 1
    rec = binary_record(scheme, start, end, bits, fingerprint)
    return [rec] if rec is not None else []


def whitespace_runs(cps):
    return runs(cps, lambda i: cps[i] in (0x20, 0x09))


def decode_bidi_marks(hits):
    carriers = [(i, "0" if cp == LRM else "1") for i, cp, kind, flag in hits
                if kind == "bidi-mark" and flag == "default" and cp in (LRM, RLM)]
    return scattered("bidi-mark-binary", carriers,
                     fingerprint=len(carriers) >= MIN_BIDI_FINGERPRINT)


def decode_trailing_whitespace(cps):
    n = len(cps)
    carriers = []
    for start, end in whitespace_runs(cps):
        trailing = (end == n or cps[end] == 0x0A
                    or (cps[end] == 0x0D and end + 1 < n and cps[end + 1] == 0x0A))
        if trailing:
            carriers += [(i, "0" if cps[i] == 0x20 else "1") for i in range(start, end)]
    return scattered("trailing-whitespace", carriers)


def decode_double_spaces(cps):
    n = len(cps)
    carriers = []
    for start, end in whitespace_runs(cps):
        if start == 0 or end == n or end - start > 2:
            continue
        if cps[start - 1] in (0x0A, 0x0D) or cps[end] in (0x0A, 0x0D):
            continue
        if any(cps[i] != 0x20 for i in range(start, end)):
            continue
        carriers.append((start, "0" if end - start == 1 else "1"))
    return scattered("double-space-binary", carriers)


def decode_tab_spaces(cps):
    """One space (0) or one tab (1) between two words on one line."""
    n = len(cps)
    carriers = []
    for start, end in whitespace_runs(cps):
        if start == 0 or end == n or end - start != 1:
            continue
        if cps[start - 1] in (0x0A, 0x0D) or cps[end] in (0x0A, 0x0D):
            continue
        carriers.append((start, "1" if cps[start] == 0x09 else "0"))
    return scattered("tab-space-binary", carriers)


def kept_carriers(cps, hits):
    """The kept-carriers fingerprint, or nothing.

    Counts the load-bearing glue the default clean keeps (hits with kind glue
    and flag -a). With at least KEPT_CARRIERS_MIN of them, it looks for
    interchangeable carriers in two states, each adding an upper bound on the
    bits that choice can carry: ZWJ and ZWNJ both bound between letters (one
    bit per joiner); two or more different Mongolian selectors (two bits per
    selector); an emoji base written both with and without its selector (one
    bit per copy of it); a Hangul filler present in some of its slots and
    absent from others (one bit per slot: leading consonants for the
    jungseong filler, vowels for the choseong filler). Ordinary Persian writes
    ZWNJ alone, ordinary Indic text and emoji written consistently show one
    state, so none of them adds anything.
    """
    text = "".join(map(chr, cps))
    kept = [(i, cp) for i, cp, kind, flag in hits if kind == "glue" and flag == "-a"]
    if len(kept) < KEPT_CARRIERS_MIN:
        return []
    capacity = 0
    joiners = [cp for i, cp in kept if cp in (si.ZWJ, si.ZWNJ)
               and si.is_letter_glue(text, i, cp, "glue", "-a")]
    if si.ZWJ in joiners and si.ZWNJ in joiners:
        capacity += len(joiners)
    fvs = [cp for _, cp in kept if cp in si.MONGOLIAN_FVS]
    if len(set(fvs)) > 1:
        capacity += 2 * len(fvs)
    states = {}
    copies = {}
    for key, _, how in si.selector_occurrences(text):
        states.setdefault(key, set()).add(how)
        copies[key] = copies.get(key, 0) + 1
    capacity += sum(copies[key] for key, seen in states.items() if len(seen) > 1)
    for filler, slots in ((0x1160, si.HANGUL_LEADING), (0x115F, si.HANGUL_VOWELS)):
        present = sum(1 for _, cp in kept if cp == filler)
        places = sum(1 for cp in cps if any(lo <= cp <= hi for lo, hi in slots))
        if 0 < present < places:
            capacity += places
    if capacity == 0:
        return []
    return [record("kept-carriers", kept[0][0], kept[-1][0] + 1, None, "", capacity)]


def decode_two_symbol(cps, scheme, zero, one):
    carriers = [(i, "0" if cp == zero else "1") for i, cp in enumerate(cps) if cp in (zero, one)]
    return scattered(scheme, carriers)


def decode_normalization(cps):
    n = len(cps)
    carriers = []
    i = 0
    while i < n:
        ch = chr(cps[i])
        if unicodedata.normalize("NFD", ch) != ch:
            carriers.append((i, "0"))
        elif i + 1 < n and len(unicodedata.normalize("NFC", ch + chr(cps[i + 1]))) == 1:
            carriers.append((i, "1"))
            i += 1
        i += 1
    return scattered("normalization-binary", carriers)


def decode_homoglyphs(hits):
    where = [i for i, _, kind, _ in hits if kind == "confusable"]
    if len(where) < MIN_HOMOGLYPHS:
        return []
    return [record("homoglyph", where[0], where[-1] + 1, None, "", len(where))]


# ---------------------------------------------------------------- display ----

def escape_message(text):
    """A decoded message, safe to print on a terminal.

    A payload is written by whoever hid it, so it is shown with every character
    a terminal could act on, or a reader could miss, written as an escape:

      backslash         \\\\
      tab, LF, CR       \\t, \\n, \\r
      other controls    \\u{XXXX} (C0, DEL and C1)
      flagged chars     \\u{XXXX} (anything strip_invisible would report here)

    Everything else, printable ASCII and ordinary letters in any script, is
    printed as itself.
    """
    cps = [ord(c) for c in text]
    flagged = {i for i, _, _, _ in scan(cps)}
    out = []
    for i, cp in enumerate(cps):
        if cp == 0x5C:
            out.append("\\\\")
        elif cp == 0x09:
            out.append("\\t")
        elif cp == 0x0A:
            out.append("\\n")
        elif cp == 0x0D:
            out.append("\\r")
        elif cp < 0x20 or 0x7F <= cp <= 0x9F or i in flagged:
            out.append(f"\\u{{{cp:04X}}}")
        else:
            out.append(chr(cp))
    return "".join(out)


def positions(text, indices):
    """{index: (line, col)} for codepoint indices, 1-based, lines split on LF only."""
    wanted = set(indices)
    found = {}
    line, col = 1, 1
    for i, ch in enumerate(text):
        if i in wanted:
            found[i] = (line, col)
        if ch == "\n":
            line, col = line + 1, 1
        else:
            col += 1
    if len(text) in wanted:
        found[len(text)] = (line, col)
    return found


def payload_lines(text, payloads=None, indent="  "):
    """The "Hidden message found" block that --show prints after the findings.

    One line per payload naming the scheme, where it starts and ends (line:col
    of the first and last carrier) and its size in bits. A decoded payload is
    followed by its message, escaped by escape_message(); a fingerprint says
    that no readable message came out.
    """
    if payloads is None:
        payloads = decode(text)
    if not payloads:
        return []
    where = positions(text, [i for p in payloads for i in (p["start"], max(p["start"], p["end"] - 1))])
    lines = []
    for p in payloads:
        line, col = where[p["start"]]
        end_line, end_col = where[max(p["start"], p["end"] - 1)]
        span = f'{p["scheme"]} at {line}:{col} to {end_line}:{end_col}, {p["bits"]} bits'
        if p["text"] is None:
            lines.append(f"{indent}Hidden pattern: {span}, no readable message")
        else:
            lines.append(f"{indent}Hidden message found: {span}")
            lines.append(f"{indent}  {escape_message(p['text'])}")
    return lines


# ------------------------------------------------------------------ entry ----

def decode(text):
    """Every hidden payload in text, ordered by start, then end, then scheme."""
    cps = [ord(c) for c in text]
    hits = scan(cps)
    marks = decode_canary(cps)
    marked = {i for m in marks for i in range(m["start"], m["end"])}
    long_runs = {i for start, end in runs(cps, lambda i: cps[i] in ZW_CARRIERS)
                 if end - start >= MIN_ZW_RUN for i in range(start, end)}
    found = (decode_tags(cps)
             + decode_variation_selectors(cps)
             + decode_zero_width(cps, marked)
             + decode_joiner_train(cps, marked | long_runs)
             + marks
             + decode_bidi_marks(hits)
             + decode_trailing_whitespace(cps)
             + decode_two_symbol(cps, "space-nbsp-binary", 0x20, NBSP)
             + decode_double_spaces(cps)
             + decode_tab_spaces(cps)
             + decode_two_symbol(cps, "apostrophe-binary", APOSTROPHE, RIGHT_SINGLE_QUOTE)
             + decode_normalization(cps)
             + decode_homoglyphs(hits)
             + kept_carriers(cps, hits))
    return sorted(found, key=lambda r: (r["start"], r["end"], SCHEMES.index(r["scheme"])))


# ------------------------------------------------------ removal and verify ----
#
# decode() says what a text carries; the two functions below say what a clean
# leaves of it. Both decide by cleaning and decoding, never by a table alone.

# Why removal_plan() offers no options for a payload.
PLAN_REASONS = ("canary", "no-option")

# Schemes whose carriers sit next to each other: one record per run, and a
# record that survives a clean keeps its bytes.
RUN_SCHEMES = {"tag-ascii", "variation-selector", "zero-width-binary", "canary"}

# The options tried first for a scheme, gentlest first, one set at a time.
SCHEME_OPTIONS = {
    "tag-ascii": (("strict",), ("aggressive",)),
    "variation-selector": (("strict",), ("aggressive",)),
    "zero-width-binary": (("strict",), ("aggressive",)),
    "bidi-mark-binary": (("strict",), ("bidi",)),
    "trailing-whitespace": (("trailing",),),
    "space-nbsp-binary": (("spaces",), ("nfkc",)),
    "double-space-binary": (("collapse",),),
    "apostrophe-binary": (("punct",),),
    "normalization-binary": (("nfc",), ("nfkc",)),
    "homoglyph": (("confusables",),),
    "kept-carriers": (("strict",), ("aggressive",)),
}

# Every option from the gentlest to the most destructive. A plan built from the
# whole option space drops options in the reverse of this order, so what is
# left is the gentlest set that still removes the payload.
GENTLE_ORDER = ("strict", "trailing", "collapse", "spaces", "punct", "nfc", "confusables",
                "newlines", "controls", "gutters", "pua", "bidi", "nfkc", "aggressive")

# How many distinct option sets one plan may clean and decode the text under,
# the current one included. Each costs one clean and one decode of the whole
# text, so the cap is what keeps a plan linear in the length of the text.
MAX_PLAN_CLEANS = 32


def payload_identity(p):
    """What a payload is matched by after a clean.

    A run scheme by its bytes: a run a clean keeps keeps them. A scattered
    scheme holds at most one record per text and its bits are spread over
    ordinary typography, so any record of that scheme means the channel still
    carries something.
    """
    if p["scheme"] in RUN_SCHEMES:
        return (p["scheme"], p["text"], p["hex"], p["bits"])
    return (p["scheme"],)


def removal_plan(text, args=None):
    """For each payload that survives a clean under args, what removes it.

    args: the current options (a namespace like strip_invisible.clean() takes;
    None for the defaults). Returns one record per payload decode(text) finds
    that decode() still finds in the cleaned text, in decode() order:

        {"payload": <the decode() record, located in text>,
         "keys": ["collapse"],     # options to turn on, CLEAN_KEYS order, or None
         "reason": None,           # one of PLAN_REASONS when keys is None
         "created": False}         # True: made by the clean, see below

    A payload the clean removes is not listed. "Survives" means a record with
    the same payload_identity() is decoded from the cleaned text.

    CREATED BY THE CLEAN. A clean can also make a message that was not in the
    input: deleting a ZERO WIDTH SPACE between two spaces leaves a double
    space, and a pattern of those reads as text. Every record decoded from the
    cleaned text with a readable message and an identity no input payload
    has is listed after the input's own, with "created": True and its payload
    located in the CLEANED text; keys are found the same way. Every other
    record has "created": False.

    keys are found by trying them, never assumed: the scheme's own options
    from SCHEME_OPTIONS first, one set at a time, and failing those every
    option not already on, narrowed by dropping options in the reverse of
    GENTLE_ORDER while the payload stays gone. Every set returned was cleaned
    and decoded and the payload was gone. A set from the first stage is the
    gentlest single option that works; one from the second is irreducible (no
    option in it can go), not necessarily the smallest. When nothing in the
    option space removes it, keys is None and reason is "no-option". At most
    MAX_PLAN_CLEANS option sets are tried per call; a payload whose narrowing
    reaches the cap keeps the larger set it had, which still removes it.

    CANARY MARKS. A canary (canary.py) is a mark the text's owner put there to
    trace a leak, not a message aimed at the reader, so the plan never offers
    options to remove one: a canary that survived would be listed with keys
    None and reason "canary". In practice none survives, because its carriers
    are ZERO WIDTH SPACE and ZERO WIDTH NON-JOINER beside whitespace, which
    every clean removes, so a canary is simply absent from the plan.
    """
    on = si.options_on(args)
    cache = {}

    def left_after(extra):
        """payload_identity() of everything decoded after cleaning with extra on, or None past the cap."""
        if extra not in cache:
            if len(cache) >= MAX_PLAN_CLEANS:
                return None
            cleaned = si.clean(text, si.option_args(on | extra))
            cache[extra] = {payload_identity(q) for q in decode(cleaned)}
        return cache[extra]

    def removes(extra, identity):
        left = left_after(extra)
        return left is not None and identity not in left

    def search(p):
        identity = payload_identity(p)
        for keys in SCHEME_OPTIONS.get(p["scheme"], ()):
            extra = frozenset(keys) - on
            if extra and removes(extra, identity):
                return extra
        extra = frozenset(si.CLEAN_KEYS) - on
        if not extra or not removes(extra, identity):
            return None
        for key in reversed(GENTLE_ORDER):
            if key in extra and len(extra) > 1:
                trial = extra - {key}
                if removes(trial, identity):
                    extra = trial
        return extra

    cleaned = si.clean(text, si.option_args(on))
    left = decode(cleaned)
    cache[frozenset()] = {payload_identity(q) for q in left}

    def entry(p, created):
        if p["scheme"] == "canary":
            return {"payload": p, "keys": None, "reason": "canary", "created": created}
        extra = search(p)
        if extra is None:
            return {"payload": p, "keys": None, "reason": "no-option", "created": created}
        return {"payload": p, "keys": [k for k in si.CLEAN_KEYS if k in extra],
                "reason": None, "created": created}

    plan = []
    found = decode(text)
    for p in found:
        if payload_identity(p) in cache[frozenset()]:
            plan.append(entry(p, False))
    had = {payload_identity(p) for p in found}
    for q in left:
        if q["confidence"] == "decoded" and payload_identity(q) not in had:
            had.add(payload_identity(q))
            plan.append(entry(q, True))
    return plan


def verify_clean(text, args=None):
    """Clean text under args, then decode the result.

        {"text": <the cleaned text>,
         "remaining": <decode() of the cleaned text>,
         "nothing_readable": <no remaining record has a readable message>}

    remaining is located in the cleaned text. A fingerprint (a pattern with no
    readable message) is listed in remaining and does not make
    nothing_readable false; a decoded record does. Ordinary prose does not read
    as a message: the visible channels yield a record only when their bits pass
    the PLAUSIBILITY rules, so the double space after a sentence or a curly
    apostrophe here and there decodes to nothing.
    """
    cleaned = si.clean(text, si.option_args(si.options_on(args)))
    remaining = decode(cleaned)
    return {"text": cleaned, "remaining": remaining,
            "nothing_readable": all(p["confidence"] != "decoded" for p in remaining)}

