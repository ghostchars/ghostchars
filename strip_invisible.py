#!/usr/bin/env python3
"""Strip zero-width and other invisible characters from text.

Reads stdin or files. Writes to stdout, or edits in place with -i.
Use --show to inspect what is present without changing anything.

Default is context-aware: invisible glue that is load-bearing (ZWJ inside an
emoji sequence, ZWNJ inside Persian, VS16 after an emoji, tag chars inside a
subdivision flag, bidi marks next to RTL text) is kept; the same characters
free-floating in Latin prose are stripped. -a disables that judgement.
--strict narrows it instead: the same glue is kept only where it cannot carry
a message (see strict_drops).
"""
import argparse
import re
import sys
import unicodedata

# ---------------------------------------------------------------- tables ----

# Format controls that are contraband anywhere in prose.
ALWAYS_STRIP = {
    0x00AD,  # soft hyphen
    0x034F,  # combining grapheme joiner
    0x180E,  # mongolian vowel separator
    0x200B,  # zero width space
    0x2060,  # word joiner
    0x2061, 0x2062, 0x2063, 0x2064,  # invisible math operators
    0x2800,  # braille pattern blank
    0x3164, 0xFFA0,  # hangul filler / halfwidth hangul filler
    0xFEFF,  # zero width no-break space / BOM
    *range(0x206A, 0x2070),   # deprecated format controls
    *range(0xFFF9, 0xFFFC),   # interlinear annotation
    *range(0x1D173, 0x1D17B),  # musical symbol format controls
    # Noncharacters: permanently unassigned (Cn), so the Cf catch-all misses them.
    *range(0xFDD0, 0xFDF0),
    *(p * 0x10000 + o for p in range(0x11) for o in (0xFFFE, 0xFFFF)),
    # Reserved Default_Ignorable_Code_Points: unassigned (Cn) but renderers
    # already hide them, so they carry payload today. Same reason as above.
    0x2065,
    *range(0xFFF0, 0xFFF9),
    *range(0xE0080, 0xE0100),
    *range(0xE01F0, 0xE1000),
}

# Bidi controls. Overrides/embeddings can reorder unrelated text: always strip.
# Marks/isolates are legitimate next to RTL script: kept there unless --bidi.
BIDI_ALWAYS = {0x202A, 0x202B, 0x202C, 0x202D, 0x202E}
BIDI_MARKS = {0x061C, 0x200E, 0x200F, 0x2066, 0x2067, 0x2068, 0x2069}

# Glue: invisible but load-bearing when adjacent to the right base.
ZWNJ, ZWJ = 0x200C, 0x200D
VS_EMOJI = {0xFE0E, 0xFE0F}
VS_TEXT = set(range(0xFE00, 0xFE0E))
VS_SUPPLEMENT = set(range(0xE0100, 0xE01F0))
MONGOLIAN_FVS = {0x180B, 0x180C, 0x180D, 0x180F}
KHMER_VOWELS = {0x17B4, 0x17B5}
HANGUL_FILLERS = {0x115F, 0x1160}
# Script-specific format controls (Cf): quadrat layout in Egyptian hieroglyphs,
# affix/overlap controls in Duployan. Load-bearing after a letter of their own
# script, contraband anywhere else. Value: the block whose letters bind them.
SCRIPT_CF = {**{cp: (0x13000, 0x1342F) for cp in range(0x13430, 0x13440)},
             **{cp: (0x1BC00, 0x1BC9F) for cp in range(0x1BCA0, 0x1BCA4)}}
TAG_CHARS = set(range(0xE0000, 0xE0080))
TAG_END = 0xE007F
BLACK_FLAG = 0x1F3F4

# Format controls that are ordinary Arabic/Syriac/Kaithi orthography.
ORTHOGRAPHIC_CF = {0x0600, 0x0601, 0x0602, 0x0603, 0x0604, 0x0605,
                   0x06DD, 0x070F, 0x08E2, 0x110BD, 0x110CD}

# Visible-ish spaces: collapse to U+0020 rather than delete.
SPACES = {0x00A0, 0x1680, 0x202F, 0x205F, 0x3000, *range(0x2000, 0x200B)}

# C0/C1 controls, excluding tab and the line breaks handled below.
CONTROLS = ({*range(0x00, 0x09), 0x0B, 0x0C, *range(0x0E, 0x20), 0x7F}
            | (set(range(0x80, 0xA0)) - {0x85}))

# Line breaks folded to LF. CR/CRLF are handled by a pre-pass.
LINE_BREAKS = {0x0085, 0x2028, 0x2029}

# Typographic punctuation that reads as machine-generated. Human keyboards
# produce the ASCII forms. Dashes are handled by a spacing-aware pre-pass.
PUNCT = {
    0x2018: "'", 0x2019: "'", 0x201A: "'", 0x201B: "'",  # single quotes
    0x201C: '"', 0x201D: '"', 0x201E: '"', 0x201F: '"',  # double quotes
    0x02BC: "'", 0x2032: "'", 0x2033: '"',  # modifier apostrophe, primes
    0x2026: "...",  # ellipsis
    0x2010: "-", 0x2011: "-", 0x2012: "-", 0x2013: "-", 0x2014: "-",
    0x2015: "-", 0x2212: "-",  # hyphens, dashes, minus
    0x2044: "/",  # fraction slash (what NFKC turns ½ into)
}
DASH_RE = re.compile(r"(?<=\S)[ \t]*[–—―][ \t]*(?=\S)")
TRAILING_RE = re.compile(r"[ \t]+(?=\r?\n|\Z)")
COLLAPSE_RE = re.compile(r"(?<=\S)[ \t]{2,}(?=\S)")  # inside lines only; indentation kept

# Terminal quote bars (--gutters). A terminal draws a block quote with a bar in
# the left margin, and copying the quote copies the bar as text, so every line
# of the paste arrives as "\u258e Dear ...". The bar is one of GUTTERS; it is a
# gutter only when it opens its line (after spaces/tabs, which are kept) and the
# rest of that line holds no second copy of the SAME glyph. That clause is what
# leaves a box-drawn table row ("\u2502 a \u2502 b \u2502") alone. The bar goes with at
# most ONE following space. Lines are split on LF only; a CR stays with its line
# ending. One bar per line and no looping: a quote nested under a different bar
# keeps its inner one, and one nested under the same bar is left whole, because
# its second copy is exactly what a table rule looks like.
GUTTERS = {0x258C, 0x258D, 0x258E, 0x258F,  # left half, 3/8, 1/4, 1/8 blocks
           0x2502, 0x2503}  # box drawings light / heavy vertical
GUTTER_RE = re.compile(r"(?<![^\n])([ \t]*)([\u258c-\u258f\u2502\u2503]) ?(?![^\n]*\2)")

# Glyph-confusable lookalikes -> ASCII, generated from Unicode confusables.txt
# (see tools/gen_confusables.py). Applied only inside MIXED-SCRIPT words (see
# in_mixed_script_word), so pure Russian/Greek prose is never touched; still
# opt-in because it rewrites letters. Falls back to a small hand-picked map when
# the generated module is absent.
try:
    from confusables import CONFUSABLES
except ImportError:
    CONFUSABLES = {
        0x0410: "A", 0x0412: "B", 0x0415: "E", 0x041A: "K", 0x041C: "M",
        0x041D: "H", 0x041E: "O", 0x0420: "P", 0x0421: "C", 0x0422: "T",
        0x0425: "X", 0x0430: "a", 0x0435: "e", 0x043E: "o", 0x0440: "p",
        0x0441: "c", 0x0443: "y", 0x0445: "x", 0x0456: "i", 0x0455: "s",
        0x0458: "j", 0x04BB: "h", 0x0501: "d", 0x051B: "q", 0x051D: "w",
        0x0391: "A", 0x0392: "B", 0x0395: "E", 0x0396: "Z", 0x0397: "H",
        0x0399: "I", 0x039A: "K", 0x039C: "M", 0x039D: "N", 0x039F: "O",
        0x03A1: "P", 0x03A4: "T", 0x03A5: "Y", 0x03A7: "X", 0x03BF: "o",
    }

# --------------------------------------------------------- context tests ----

def is_emoji_base(cp):
    return (0x1F000 <= cp <= 0x1FAFF or 0x2190 <= cp <= 0x25FF
            or 0x2600 <= cp <= 0x27BF or 0x2B00 <= cp <= 0x2BFF
            or cp in (0x00A9, 0x00AE, 0x2122, 0x3030, 0x303D, 0x3297, 0x3299)
            or cp in (0x23, 0x2A) or 0x30 <= cp <= 0x39)


def is_cjk(cp):
    return (0x3400 <= cp <= 0x4DBF or 0x4E00 <= cp <= 0x9FFF
            or 0xF900 <= cp <= 0xFAFF or 0x20000 <= cp <= 0x323AF)


def joining_script(cp):
    """Broad script group where ZWJ/ZWNJ are orthographic, else None."""
    for lo, hi, name in ((0x0600, 0x08FF, "arabic"), (0xFB50, 0xFDFF, "arabic"),
                         (0xFE70, 0xFEFF, "arabic"), (0x0900, 0x0DFF, "indic"),
                         (0x0F00, 0x109F, "south-asian"), (0x1780, 0x17FF, "khmer"),
                         (0x1800, 0x18AF, "mongolian")):
        if lo <= cp <= hi and unicodedata.category(chr(cp))[0] in "LM":
            return name
    return None


def is_letter_in(cp, lo, hi):
    return lo <= cp <= hi and unicodedata.category(chr(cp))[0] == "L"


def is_hangul_jamo(cp):
    return 0x1100 <= cp <= 0x11FF or 0xA960 <= cp <= 0xA97C or 0xD7B0 <= cp <= 0xD7C6


def is_rtl(cp):
    return unicodedata.bidirectional(chr(cp)) in ("R", "AL", "AN")


def valid_flag_tag_indices(text):
    """Indices inside complete black-flag + tag + cancel-tag sequences."""
    valid = set()
    i = 0
    while i < len(text):
        if ord(text[i]) != BLACK_FLAG:
            i += 1
            continue
        j = i + 1
        while j < len(text) and 0xE0020 <= ord(text[j]) <= 0xE007E:
            j += 1
        if j > i + 1 and j < len(text) and ord(text[j]) == TAG_END:
            valid.update(range(i + 1, j + 1))
            i = j + 1
        else:
            i += 1
    return valid


# Word boundaries for the look-alike rule: whitespace, ASCII punctuation, and the
# common punctuation blocks. Deliberately NOT unicodedata categories, so the
# TypeScript port can carry the identical table without General_Category data.
# Invisible/format characters are neither boundary nor letter: the scan steps
# over them, so a ZWSP wedged into "аpple" cannot hide the look-alike.
WORD_BOUNDARY = ({0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0x85, 0xA0, 0x1680, 0x2028, 0x2029,
                  0x202F, 0x205F, 0x3000, 0xA1, 0xA7, 0xAB, 0xB6, 0xB7, 0xBB, 0xBF}
                 | set(range(0x2000, 0x200B))
                 | set(range(0x21, 0x30)) | set(range(0x3A, 0x41)) | set(range(0x5B, 0x61))
                 | set(range(0x7B, 0x7F))
                 | set(range(0x2010, 0x2028)) | set(range(0x2030, 0x205F))
                 | set(range(0x2E00, 0x2E80)) | set(range(0x3001, 0x3040))
                 | set(range(0xFF01, 0xFF10)) | set(range(0xFF1A, 0xFF21))
                 | set(range(0xFF3B, 0xFF41)) | set(range(0xFF5B, 0xFF66)))

GLUE = ({ZWNJ, ZWJ} | VS_EMOJI | VS_TEXT | VS_SUPPLEMENT | MONGOLIAN_FVS
        | KHMER_VOWELS | HANGUL_FILLERS | TAG_CHARS | set(SCRIPT_CF))

# ------------------------------------------------------------- classifier ----

def is_ascii_alnum(cp):
    return 0x30 <= cp <= 0x39 or 0x41 <= cp <= 0x5A or 0x61 <= cp <= 0x7A


def in_mixed_script_word(text, i):
    """True when the word around index i also contains an ASCII letter or digit.

    A Cyrillic а inside "аpple" or "Miсrosoft" is a look-alike; the same letter
    inside "Рецепт" is just Russian. Only the former is reported or replaced.
    """
    n = len(text)
    j = i - 1
    while j >= 0 and ord(text[j]) not in WORD_BOUNDARY:
        if is_ascii_alnum(ord(text[j])):
            return True
        j -= 1
    j = i + 1
    while j < n and ord(text[j]) not in WORD_BOUNDARY:
        if is_ascii_alnum(ord(text[j])):
            return True
        j += 1
    return False


def mixed_script_words(text):
    """in_mixed_script_word(text, i) for every index i, in linear time.

    Asking in_mixed_script_word of each confusable rescans its word every time,
    so a long word of look-alikes costs the square of its length. Two passes
    give every answer at once. right[k] says an ASCII letter or digit sits in
    text[k:] before the first word boundary; the forward pass carries the same
    fact about text[:i], read back from the nearest boundary. A boundary resets
    both, so index i sees exactly the run the per-index scan walks: left of i
    and right of i, each stopping at a boundary, never counting i itself.
    """
    n = len(text)
    right = [False] * (n + 1)
    for k in range(n - 1, -1, -1):
        cp = ord(text[k])
        right[k] = cp not in WORD_BOUNDARY and (right[k + 1] or is_ascii_alnum(cp))
    mixed = [False] * n
    left = False
    for k in range(n):
        mixed[k] = left or right[k + 1]
        cp = ord(text[k])
        left = cp not in WORD_BOUNDARY and (left or is_ascii_alnum(cp))
    return mixed


def is_gutter(text, i):
    """True when the bar at i is a quote gutter: see GUTTERS.

    The same test GUTTER_RE makes, asked of one index so find() can report the
    bar at its position in the caller's text.
    """
    j = i - 1
    while j >= 0 and text[j] in " \t":
        j -= 1
    if j >= 0 and text[j] != "\n":
        return False
    end = text.find("\n", i + 1)
    return text[i] not in text[i + 1:end if end != -1 else len(text)]


def classify(text, i, prev_kept, flag_tags, mixed=None):
    """Return (kind, flag, replacement) if the char at i is suspicious.

    kind: label for --show. flag: the option that must be on to act on it
    ("default" is always on). replacement: string to substitute, "" to delete.
    Returns None for ordinary characters. Load-bearing glue is returned with
    flag "-a" so it is reported but only stripped in aggressive mode.

    mixed: mixed_script_words(text), which a caller walking the whole text
    passes so a long word of look-alikes stays linear. Without it the one
    index is answered by in_mixed_script_word, with the same result.
    """
    cp = ord(text[i])
    prev = ord(text[i - 1]) if i > 0 else None
    nxt = ord(text[i + 1]) if i + 1 < len(text) else None
    pk = ord(prev_kept) if prev_kept else None

    if cp in ALWAYS_STRIP:
        return "invisible", "default", ""
    if cp in BIDI_ALWAYS:
        return "bidi-override", "default", ""
    if cp in BIDI_MARKS:
        near_rtl = (prev is not None and is_rtl(prev)) or (nxt is not None and is_rtl(nxt))
        return "bidi-mark", ("--bidi" if near_rtl else "default"), ""

    if cp in GLUE:
        bound = False
        if cp == ZWJ:
            bound = (pk is not None and nxt is not None
                     and is_emoji_base(pk) and is_emoji_base(nxt))
        if cp in (ZWJ, ZWNJ) and not bound:
            bound = (prev is not None and nxt is not None
                     and joining_script(prev) is not None
                     and joining_script(prev) == joining_script(nxt))
        elif cp in VS_EMOJI:
            bound = prev is not None and is_emoji_base(prev)
        elif cp in VS_TEXT or cp in VS_SUPPLEMENT:
            bound = prev is not None and is_cjk(prev)
        elif cp in MONGOLIAN_FVS:
            bound = pk is not None and is_letter_in(pk, 0x1800, 0x18AF)
        elif cp in KHMER_VOWELS:
            bound = pk is not None and is_letter_in(pk, 0x1780, 0x17FF)
        elif cp in HANGUL_FILLERS:
            bound = pk is not None and is_hangul_jamo(pk)
        elif cp in SCRIPT_CF:
            bound = pk is not None and is_letter_in(pk, *SCRIPT_CF[cp])
        elif cp in TAG_CHARS:
            bound = i in flag_tags
        return "glue", ("-a" if bound else "default"), ""

    if cp in ORTHOGRAPHIC_CF:
        return None
    cat = unicodedata.category(chr(cp))
    if cat == "Cf":
        return "format-control", "default", ""
    if cat == "Co":
        return "private-use", "--pua", ""
    if cp in SPACES:
        return "space", "-s", " "
    if cp in LINE_BREAKS:
        return "line-break", "-n", "\n"
    if cp in CONTROLS:
        return "control", "--controls", ""
    if cp in PUNCT:
        return "punct", "--punct", PUNCT[cp]
    if cp in GUTTERS and is_gutter(text, i):
        return "gutter", "--gutters", ""
    if cp in CONFUSABLES and (mixed[i] if mixed is not None
                              else in_mixed_script_word(text, i)):
        return "confusable", "--confusables", CONFUSABLES[cp]
    return None


def enabled_flags(args):
    # "--gutters" is never on here. GUTTER_RE removes the bar in a pre-pass,
    # together with the space after it; the classifier only reports the bar,
    # and acting on it again would strip the inner bar of a nested quote.
    on = {"default"}
    for flag, val in (("-a", args.aggressive), ("-s", args.spaces), ("-n", args.newlines),
                      ("--controls", args.controls), ("--bidi", args.bidi),
                      ("--pua", args.pua), ("--punct", args.punct),
                      ("--confusables", args.confusables)):
        if val:
            on.add(flag)
    return on


# ---------------------------------------------------------------- strict ----
#
# --strict: the MCP proxy's prose policy, as a clean option. The default clean
# keeps a character that does real work in ordinary text: a tag sequence that
# spells a subdivision flag, a variation selector after an ideograph, a mark
# between Hebrew letters, a joiner between Arabic letters. Each can carry one
# bit or one byte, and --strict removes them wherever the text gives no reason
# for them:
#
#   tag-sequence        every tag character outside the subdivision flags on
#                       Unicode's list of recommended emoji (England, Scotland,
#                       Wales);
#   variation-selector  every variation selector except VS16 after a base whose
#                       default presentation is text and VS15 after a base whose
#                       default is emoji, and those only when the text draws
#                       every occurrence of that base the same way (see
#                       selector_drops()); on a digit, # or * only VS16 inside a
#                       keycap, with U+20E3 next. There is no table of
#                       registered ideographic variation sequences here, so VS1
#                       to VS14 and VS17 to VS256 all go;
#   bidi-mark           every bidi mark: LRM, RLM, ALM and the isolates;
#   glue-density        glue bound to letters that ordinary writing would not
#                       put where it stands, or puts there fewer times: see
#                       misplaced_glue() for the rule. (The name dates from an
#                       earlier rule that counted density; it is kept so stored
#                       reports and the ports keep one vocabulary.)
#
# Real emoji keep everything they need: ZWJ sequences, the three flags, VS16 on
# a text-default base, keycaps.
#
# WHAT A READER CAN SEE CHANGE. Strict is not invisible on every text:
#   - an emoji written both with and without its selector ("I <heart>VS16 you
#     <heart>") is drawn without it everywhere, so every copy takes its default
#     form, which for a heart is text;
#   - a text-style selector (VS15) on a symbol whose default is already text
#     goes, and some platforms (Apple's) then draw that symbol as an emoji;
#   - removing bidi marks and isolates can reorder a line that mixes
#     right-to-left and left-to-right text (Arabic inside English, a number
#     after Hebrew);
#   - ideographic variation selectors go, so a Chinese, Japanese or Korean
#     glyph variant falls back to the standard form;
#   - a joiner strict judges out of place goes, and a conjunct or a word form
#     can render differently (four ZWNJ in one Persian word, a Malayalam ZWNJ
#     with no virama before it). strict_drops() judges a text; clean() deletes
# what it names, judged on the text after the whole-text passes and with the
# clean's own idea of the previous kept character (walk_hits()), so a second
# strict clean finds nothing more to remove.

STRICT_CATEGORIES = ("tag-sequence", "variation-selector", "bidi-mark", "glue-density")

# The subdivision flags on Unicode's list of recommended emoji, as tag letters.
RGI_SUBDIVISIONS = {"gbeng", "gbsct", "gbwls"}

# The bases a keycap is built on: a selector after one of them changes nothing
# unless U+20E3 COMBINING ENCLOSING KEYCAP follows.
KEYCAP_BASES = {0x23, 0x2A, *range(0x30, 0x3A)}
KEYCAP = 0x20E3

# The blocks whose letters bind glue, each with its script: joining_script()'s
# blocks, Hangul, Egyptian hieroglyphs and Duployan.
GLUE_SCRIPT_BLOCKS = (
    (0x0600, 0x08FF, "arabic"), (0x0900, 0x0DFF, "indic"), (0x0F00, 0x109F, "south-asian"),
    (0x1100, 0x11FF, "hangul"), (0x1780, 0x17FF, "khmer"), (0x1800, 0x18AF, "mongolian"),
    (0x3130, 0x318F, "hangul"), (0xAC00, 0xD7AF, "hangul"), (0xFB50, 0xFDFF, "arabic"),
    (0xFE70, 0xFEFF, "arabic"), (0x13000, 0x1345F, "egyptian"), (0x1BC00, 0x1BC9F, "duployan"),
)

# The viramas (and Myanmar's asat and Tibetan's halanta) after which Indic,
# Tibetan and Myanmar writing puts a ZWJ or ZWNJ to choose a conjunct form.
VIRAMAS = {0x094D, 0x09CD, 0x0A4D, 0x0ACD, 0x0B4D, 0x0BCD, 0x0C4D, 0x0CCD,
           0x0D3B, 0x0D3C, 0x0D4D, 0x0DCA, 0x0F84, 0x1039, 0x103A}

# Hangul conjoining jamo: the fillers' places in an old-style syllable.
HANGUL_LEADING = ((0x1100, 0x115E), (0xA960, 0xA97C))
HANGUL_VOWELS = ((0x1161, 0x11A7), (0xD7B0, 0xD7C6))

# The most letter-bound glue of one class a single word holds in ordinary
# writing. A Persian word carries one ZWNJ, now and then two ("you want it",
# mi-khahi-ash) or three; an Indic word one joiner after a virama, rarely more; a
# Mongolian word a selector or two. Over this, all of that word's glue of that
# class goes. Classes without an entry (Hangul fillers, Egyptian and Duployan
# controls) are judged by position alone: each is part of a visible cluster.
WORD_GLUE_MAX = {"arabic-zwnj": 3, "arabic-zwj": 1, "indic": 3, "mongolian": 2, "khmer": 1,
                 "hangul": 1}

# The most Egyptian or Duployan format controls in a row between two signs. A
# quadrat chains a joiner or two, and a segment marker beside one; a longer run
# draws nothing more and can only count something.
SCRIPT_CF_RUN_MAX = 3

# The most consecutive words that each carry glue of one of WORD_RUN_CLASSES.
# Indic conjunct controls, Mongolian selectors, Khmer inherent vowels and
# Hangul fillers are rare: the samples in tests/test_strict_plan.py never put
# more than two words in a row. A run longer than this is a train one word at
# a time, and all of that class's glue in it goes. Persian is not on the list:
# it writes a ZWNJ in word after word.
WORD_RUN_MAX = 3
WORD_RUN_CLASSES = ("indic", "mongolian", "hangul", "khmer")

# Finding kinds whose character a clean replaces with a visible one, or keeps:
# they end a word. Every other finding is a character a clean may delete, and
# it counts as part of the word around it, so deleting it can never join two
# words into one and push a word over WORD_GLUE_MAX on a second pass.
WORD_ENDING_KINDS = {"space", "line-break", "punct", "confusable"}

# Emoji presentation, from emoji-data.txt of Unicode 16.0 (the UCD version of
# every other table here), limited to is_emoji_base(): a VS15 or VS16 after any
# other base is not load-bearing glue in the first place. Python's unicodedata
# has no emoji properties, so the data travels as ranges, and the ports read
# the same ranges from tools/gen_unicode_tables.py.
# Emoji=Yes and Emoji_Presentation=No: VS16 turns these into emoji.
EMOJI_TEXT_DEFAULT_RANGES = (
    (0x0023, 0x0023), (0x002A, 0x002A), (0x0030, 0x0039), (0x00A9, 0x00A9), (0x00AE, 0x00AE),
    (0x2122, 0x2122), (0x2194, 0x2199), (0x21A9, 0x21AA), (0x2328, 0x2328), (0x23CF, 0x23CF),
    (0x23ED, 0x23EF), (0x23F1, 0x23F2), (0x23F8, 0x23FA), (0x24C2, 0x24C2), (0x25AA, 0x25AB),
    (0x25B6, 0x25B6), (0x25C0, 0x25C0), (0x25FB, 0x25FC), (0x2600, 0x2604), (0x260E, 0x260E),
    (0x2611, 0x2611), (0x2618, 0x2618), (0x261D, 0x261D), (0x2620, 0x2620), (0x2622, 0x2623),
    (0x2626, 0x2626), (0x262A, 0x262A), (0x262E, 0x262F), (0x2638, 0x263A), (0x2640, 0x2640),
    (0x2642, 0x2642), (0x265F, 0x2660), (0x2663, 0x2663), (0x2665, 0x2666), (0x2668, 0x2668),
    (0x267B, 0x267B), (0x267E, 0x267E), (0x2692, 0x2692), (0x2694, 0x2697), (0x2699, 0x2699),
    (0x269B, 0x269C), (0x26A0, 0x26A0), (0x26A7, 0x26A7), (0x26B0, 0x26B1), (0x26C8, 0x26C8),
    (0x26CF, 0x26CF), (0x26D1, 0x26D1), (0x26D3, 0x26D3), (0x26E9, 0x26E9), (0x26F0, 0x26F1),
    (0x26F4, 0x26F4), (0x26F7, 0x26F9), (0x2702, 0x2702), (0x2708, 0x2709), (0x270C, 0x270D),
    (0x270F, 0x270F), (0x2712, 0x2712), (0x2714, 0x2714), (0x2716, 0x2716), (0x271D, 0x271D),
    (0x2721, 0x2721), (0x2733, 0x2734), (0x2744, 0x2744), (0x2747, 0x2747), (0x2763, 0x2764),
    (0x27A1, 0x27A1), (0x2B05, 0x2B07), (0x3030, 0x3030), (0x303D, 0x303D), (0x3297, 0x3297),
    (0x3299, 0x3299), (0x1F170, 0x1F171), (0x1F17E, 0x1F17F), (0x1F202, 0x1F202),
    (0x1F237, 0x1F237), (0x1F321, 0x1F321), (0x1F324, 0x1F32C), (0x1F336, 0x1F336),
    (0x1F37D, 0x1F37D), (0x1F396, 0x1F397), (0x1F399, 0x1F39B), (0x1F39E, 0x1F39F),
    (0x1F3CB, 0x1F3CE), (0x1F3D4, 0x1F3DF), (0x1F3F3, 0x1F3F3), (0x1F3F5, 0x1F3F5),
    (0x1F3F7, 0x1F3F7), (0x1F43F, 0x1F43F), (0x1F441, 0x1F441), (0x1F4FD, 0x1F4FD),
    (0x1F549, 0x1F54A), (0x1F56F, 0x1F570), (0x1F573, 0x1F579), (0x1F587, 0x1F587),
    (0x1F58A, 0x1F58D), (0x1F590, 0x1F590), (0x1F5A5, 0x1F5A5), (0x1F5A8, 0x1F5A8),
    (0x1F5B1, 0x1F5B2), (0x1F5BC, 0x1F5BC), (0x1F5C2, 0x1F5C4), (0x1F5D1, 0x1F5D3),
    (0x1F5DC, 0x1F5DE), (0x1F5E1, 0x1F5E1), (0x1F5E3, 0x1F5E3), (0x1F5E8, 0x1F5E8),
    (0x1F5EF, 0x1F5EF), (0x1F5F3, 0x1F5F3), (0x1F5FA, 0x1F5FA), (0x1F6CB, 0x1F6CB),
    (0x1F6CD, 0x1F6CF), (0x1F6E0, 0x1F6E5), (0x1F6E9, 0x1F6E9), (0x1F6F0, 0x1F6F0),
    (0x1F6F3, 0x1F6F3),
)
# Emoji_Presentation=Yes: VS15 turns these into text.
EMOJI_PRESENTATION_RANGES = (
    (0x231A, 0x231B), (0x23E9, 0x23EC), (0x23F0, 0x23F0), (0x23F3, 0x23F3), (0x25FD, 0x25FE),
    (0x2614, 0x2615), (0x2648, 0x2653), (0x267F, 0x267F), (0x2693, 0x2693), (0x26A1, 0x26A1),
    (0x26AA, 0x26AB), (0x26BD, 0x26BE), (0x26C4, 0x26C5), (0x26CE, 0x26CE), (0x26D4, 0x26D4),
    (0x26EA, 0x26EA), (0x26F2, 0x26F3), (0x26F5, 0x26F5), (0x26FA, 0x26FA), (0x26FD, 0x26FD),
    (0x2705, 0x2705), (0x270A, 0x270B), (0x2728, 0x2728), (0x274C, 0x274C), (0x274E, 0x274E),
    (0x2753, 0x2755), (0x2757, 0x2757), (0x2795, 0x2797), (0x27B0, 0x27B0), (0x27BF, 0x27BF),
    (0x2B1B, 0x2B1C), (0x2B50, 0x2B50), (0x2B55, 0x2B55), (0x1F004, 0x1F004),
    (0x1F0CF, 0x1F0CF), (0x1F18E, 0x1F18E), (0x1F191, 0x1F19A), (0x1F1E6, 0x1F1FF),
    (0x1F201, 0x1F201), (0x1F21A, 0x1F21A), (0x1F22F, 0x1F22F), (0x1F232, 0x1F236),
    (0x1F238, 0x1F23A), (0x1F250, 0x1F251), (0x1F300, 0x1F320), (0x1F32D, 0x1F335),
    (0x1F337, 0x1F37C), (0x1F37E, 0x1F393), (0x1F3A0, 0x1F3CA), (0x1F3CF, 0x1F3D3),
    (0x1F3E0, 0x1F3F0), (0x1F3F4, 0x1F3F4), (0x1F3F8, 0x1F43E), (0x1F440, 0x1F440),
    (0x1F442, 0x1F4FC), (0x1F4FF, 0x1F53D), (0x1F54B, 0x1F54E), (0x1F550, 0x1F567),
    (0x1F57A, 0x1F57A), (0x1F595, 0x1F596), (0x1F5A4, 0x1F5A4), (0x1F5FB, 0x1F64F),
    (0x1F680, 0x1F6C5), (0x1F6CC, 0x1F6CC), (0x1F6D0, 0x1F6D2), (0x1F6D5, 0x1F6D7),
    (0x1F6DC, 0x1F6DF), (0x1F6EB, 0x1F6EC), (0x1F6F4, 0x1F6FC), (0x1F7E0, 0x1F7EB),
    (0x1F7F0, 0x1F7F0), (0x1F90C, 0x1F93A), (0x1F93C, 0x1F945), (0x1F947, 0x1F9FF),
    (0x1FA70, 0x1FA7C), (0x1FA80, 0x1FA89), (0x1FA8F, 0x1FAC6), (0x1FACE, 0x1FADC),
    (0x1FADF, 0x1FAE9), (0x1FAF0, 0x1FAF8),
)
EMOJI_TEXT_DEFAULT = {cp for lo, hi in EMOJI_TEXT_DEFAULT_RANGES for cp in range(lo, hi + 1)}
EMOJI_PRESENTATION = {cp for lo, hi in EMOJI_PRESENTATION_RANGES for cp in range(lo, hi + 1)}



def walk_hits(text, on=frozenset({"default"}), strict=False):
    """(index, cp, kind, flag, replacement) for every finding, classified as clean() walks.

    The classifier judges some glue against the previous KEPT character
    (prev_kept): a Mongolian selector binds to the letter before it even with
    a deleted character in between. A deleted character never becomes
    prev_kept, a replaced one leaves its replacement's last character, and
    what is kept advances it unless it is glue. on: the flags the clean acts
    on (enabled_flags()); strict: whether --strict is on, which deletes every
    bidi mark. scan_hits() is this walk under the default clean.
    """
    flag_tags = valid_flag_tag_indices(text)
    mixed = mixed_script_words(text)
    hits = []
    prev_kept = None
    for i, ch in enumerate(text):
        hit = classify(text, i, prev_kept, flag_tags, mixed)
        if hit is not None:
            hits.append((i, ord(ch), hit[0], hit[1], hit[2]))
            if hit[1] in on:
                if hit[2]:
                    prev_kept = hit[2][-1]
                continue
            if strict and hit[0] == "bidi-mark":
                continue
        if ord(ch) not in GLUE:
            prev_kept = ch
    return hits


def scan_hits(text):
    """(index, cp, kind, flag) for every finding, in order, as the default clean judges them."""
    return [hit[:4] for hit in walk_hits(text)]


def glue_script(cp):
    """The script of a letter that binds glue, or None for any other character."""
    if cp is None or unicodedata.category(chr(cp))[0] != "L":
        return None
    for lo, hi, name in GLUE_SCRIPT_BLOCKS:
        if lo <= cp <= hi:
            return name
    return None


def is_joining_mark(cp):
    """A combining mark of a joining script that is not itself glue."""
    return (cp is not None and cp not in GLUE and joining_script(cp) is not None
            and glue_script(cp) is None)


def changes_presentation(selector, base):
    """Whether VS16 (or VS15) after base changes its default presentation."""
    if base is None:
        return False
    return base in (EMOJI_TEXT_DEFAULT if selector == 0xFE0F else EMOJI_PRESENTATION)


def selector_drops(text):
    """The emoji presentation selectors --strict removes, as a set of indices.

    A selector stays only when it changes how its base is drawn AND the text
    is consistent about that base: every occurrence of the same base
    character has the same presentation. Otherwise presence or absence of a
    selector, base by base, is a bit per emoji, so when one base is drawn two
    ways all its selectors go and every occurrence falls back to the default
    presentation (strict only removes, so bare is the one state it can make
    them all agree on). A selector that restates the default always goes, and
    on a digit, # or * a selector stays only as VS16 inside a keycap (U+20E3
    next), judged with the other keycaps of that digit. An occurrence followed
    by a ZWJ and another emoji belongs to an emoji ZWJ sequence, and is judged
    with every ZWJ sequence that starts from the same base, whatever comes
    after the ZWJ: a rainbow flag written with and without its VS16, or one
    base sent into many different sequences with and without it, loses the
    selector from every copy, while sequences written one way throughout keep
    it whatever the plain copies of the base beside them do. A ZWJ with no
    emoji after it binds nothing, and the base is judged on its own.
    """
    seen = {}
    occurrences = selector_occurrences(text)
    for key, _, how in occurrences:
        seen.setdefault(key, set()).add(how)
    return {at for key, at, _ in occurrences if at is not None and len(seen[key]) > 1}


def selector_occurrences(text):
    """(key, selector index or None, presentation) of every emoji base selector_drops() judges.

    key is (base, None) for a base on its own, (base, ZWJ) inside a ZWJ
    sequence and (base, KEYCAP) for a keycap; presentation is "emoji" or
    "text" when a selector changes the default, else "default".
    """
    n = len(text)

    def state(j):
        """(selector index or None, presentation) of the base at j."""
        nxt = ord(text[j + 1]) if j + 1 < n else None
        if nxt in VS_EMOJI and changes_presentation(nxt, ord(text[j])):
            return j + 1, "emoji" if nxt == 0xFE0F else "text"
        return (j + 1 if nxt in VS_EMOJI else None), "default"

    occurrences = []
    for j, ch in enumerate(text):
        base = ord(ch)
        if base in KEYCAP_BASES:
            # A keycap is judged with the other keycaps of its digit: "1" with
            # and without VS16 before U+20E3 is a bit per keycap.
            at, how = state(j)
            after = (at if at is not None else j) + 1
            if after < n and ord(text[after]) == KEYCAP:
                key = (base, KEYCAP)
                occurrences.append((key, at, how))
            continue
        if not (base in EMOJI_TEXT_DEFAULT or base in EMOJI_PRESENTATION):
            continue
        at, how = state(j)
        after = (at if at is not None else j) + 1
        key = (base, None)
        if after + 1 < n and ord(text[after]) == ZWJ and is_emoji_base(ord(text[after + 1])):
            key = (base, ZWJ)
        occurrences.append((key, at, how))
    return occurrences


def rgi_flag_tags(text):
    """Indices of the tag characters that spell a recommended subdivision flag."""
    kept = set()
    n = len(text)
    i = 0
    while i < n:
        if ord(text[i]) != BLACK_FLAG:
            i += 1
            continue
        j = i + 1
        while j < n and 0xE0020 <= ord(text[j]) <= 0xE007E:
            j += 1
        spelled = "".join(chr(ord(c) - 0xE0000) for c in text[i + 1:j])
        if j < n and ord(text[j]) == TAG_END and spelled in RGI_SUBDIVISIONS:
            kept.update(range(i + 1, j + 1))
            i = j + 1
        else:
            i += 1
    return kept


def is_letter_glue(text, i, cp, kind, flag):
    """Glue the classifier binds to a letter rather than to an emoji.

    A joiner whose neighbours are letters or marks of one joining script (a
    mark counts: the joiner after a vowel sign or a virama is bound too), or
    any other bound glue that is neither a variation selector nor a tag
    character.
    """
    if kind != "glue" or flag != "-a":
        return False
    if cp in VS_EMOJI or cp in VS_TEXT or cp in VS_SUPPLEMENT or cp in TAG_CHARS:
        return False
    if cp in (ZWJ, ZWNJ):
        prev = ord(text[i - 1]) if i > 0 else None
        nxt = ord(text[i + 1]) if i + 1 < len(text) else None
        return (prev is not None and nxt is not None
                and joining_script(prev) is not None
                and joining_script(prev) == joining_script(nxt))
    return True


def strict_candidates(text, hits=None):
    """What --strict removes outright, and the letter-bound glue it judges.

    Returns (fixed, letter_glue): fixed maps index -> category for the tag
    characters, variation selectors and bidi marks that go whatever the rest
    of the text holds; letter_glue lists, in order, the indices of the glue
    bound to letters, which misplaced_glue() judges. hits: the findings as the
    clean judges them (walk_hits() under the clean's options, or scan_hits()),
    when the caller has them; by default the default clean with --strict on.
    """
    if hits is None:
        hits = [hit[:4] for hit in walk_hits(text, strict=True)]
    flags = rgi_flag_tags(text)
    mixed = selector_drops(text)
    n = len(text)
    fixed = {}
    letter_glue = []
    for i, cp, kind, flag in hits:
        if cp in TAG_CHARS:
            if i not in flags:
                fixed[i] = "tag-sequence"
        elif cp in VS_EMOJI or cp in VS_TEXT or cp in VS_SUPPLEMENT:
            bound = kind == "glue" and flag == "-a"
            prev = ord(text[i - 1]) if i > 0 else None
            nxt = ord(text[i + 1]) if i + 1 < n else None
            keycap_ok = prev not in KEYCAP_BASES or nxt == KEYCAP
            if (not (cp in VS_EMOJI and bound and changes_presentation(cp, prev) and keycap_ok)
                    or i in mixed):
                fixed[i] = "variation-selector"
        elif kind == "bidi-mark":
            fixed[i] = "bidi-mark"
        elif is_letter_glue(text, i, cp, kind, flag):
            letter_glue.append(i)
    return fixed, letter_glue


def _in(cp, spans):
    return cp is not None and any(lo <= cp <= hi for lo, hi in spans)


def glue_class_name(text, i):
    """The class of the letter-bound glue at i, which WORD_GLUE_MAX caps per word."""
    cp = ord(text[i])
    if cp in (ZWJ, ZWNJ):
        script = joining_script(ord(text[i - 1])) if i > 0 else None
        if script == "arabic":
            return "arabic-zwnj" if cp == ZWNJ else "arabic-zwj"
        if script in ("indic", "south-asian"):
            return "indic"
        return "khmer" if script == "khmer" else "mongolian"
    if cp in MONGOLIAN_FVS:
        return "mongolian"
    if cp in KHMER_VOWELS:
        return "khmer"
    if cp in HANGUL_FILLERS:
        return "hangul"
    if cp in SCRIPT_CF:
        return "egyptian" if SCRIPT_CF[cp][0] == 0x13000 else "duployan"
    return "other"


def script_cf_runs(text):
    """{index: (before, after)} for every Egyptian or Duployan format control.

    before and after are the indices just outside the run of controls of the
    same block the control belongs to, found in one pass, so judging every
    control of a long run stays linear.
    """
    out = {}
    n = len(text)
    i = 0
    while i < n:
        block = SCRIPT_CF.get(ord(text[i]))
        if block is None:
            i += 1
            continue
        k = i
        while k < n and SCRIPT_CF.get(ord(text[k])) == block:
            k += 1
        for j in range(i, k):
            out[j] = (i - 1, k)
        i = k
    return out


def glue_in_place(text, i, cf_runs=None):
    """Whether the letter-bound glue at i stands where its script puts glue: rule 1 of misplaced_glue().

    cf_runs: script_cf_runs(text), which a caller judging many characters
    passes so a long run of format controls is walked once.
    """
    n = len(text)
    cp = ord(text[i])
    prev = ord(text[i - 1]) if i > 0 else None
    nxt = ord(text[i + 1]) if i + 1 < n else None
    if cp in SCRIPT_CF:
        lo, hi = SCRIPT_CF[cp]
        j, k = (cf_runs if cf_runs is not None else script_cf_runs(text))[i]
        return (k - j - 1 <= SCRIPT_CF_RUN_MAX
                and j >= 0 and is_letter_in(ord(text[j]), lo, hi)
                and k < n and is_letter_in(ord(text[k]), lo, hi))
    if prev in GLUE or nxt in GLUE:
        # Glue beside glue: doubled, or leaning on a selector or an inherent
        # vowel that may itself go. No spelling needs it.
        return False
    cls = glue_class_name(text, i)
    if cls in ("arabic-zwnj", "arabic-zwj"):
        j = i - 1
        while j >= 0 and is_joining_mark(ord(text[j])):
            j -= 1
        base = ord(text[j]) if j >= 0 else None
        return glue_script(base) == "arabic" and glue_script(nxt) == "arabic"
    if cls == "indic":
        script = joining_script(prev)
        after_virama = prev in VIRAMAS and glue_script(nxt) == script
        before_virama = cp == ZWJ and glue_script(prev) == script and nxt in VIRAMAS
        return after_virama or before_virama
    if cp in MONGOLIAN_FVS:
        return glue_script(prev) == "mongolian"
    if cp in KHMER_VOWELS:
        j = i - 1
        while j >= 0 and is_joining_mark(ord(text[j])):
            j -= 1
        return j >= 0 and glue_script(ord(text[j])) == "khmer"
    if cp == 0x115F:
        return _in(nxt, HANGUL_VOWELS)
    if cp == 0x1160:
        return _in(prev, HANGUL_LEADING)
    # A Khmer or Mongolian joiner between two letters or marks of its script.
    return True


def misplaced_glue(text, letter_glue, hits=None):
    """The letter-bound glue --strict removes, in index order.

    THE RULE. Letter-bound glue is judged by what ordinary writing does with
    it, not by how much of it there is: glue outside the place its script
    gives it goes; a word holding more of one class than a word of that script
    ever needs loses all of it; and Arabic script never alternates ZWJ with
    ZWNJ. In detail:

    1. Place, read on the raw neighbours, stepping back over combining marks
       to the base letter (a joiner after a harakah or a vowel sign belongs to
       the letter that carries it):
       - Arabic script (Persian, Urdu, Kurdish, Arabic): a joiner after a
         letter and its marks, before a letter;
       - Indic scripts, Tibetan and Myanmar: a joiner right after a virama
         (asat, halanta) and before a letter, or a ZWJ between a letter and a
         virama (Bengali ya-phala, Sinhala touching letters, the old eyelash
         ra);
       - Mongolian: a free variation selector right after a Mongolian letter;
       - Khmer: an inherent vowel after a Khmer letter;
       - Hangul: the choseong filler before a vowel jamo, the jungseong filler
         after a leading consonant jamo;
       - Egyptian and Duployan format controls: between two letters of their
         block, chained only to each other, at most SCRIPT_CF_RUN_MAX in a
         row.
       Doubled glue never has a letter on both sides, so it never has a place.
    2. Count, per word. A word is a run of letters and marks of the glue
       scripts, with every character a clean can delete counted as part of it
       (so a deletion never joins two words into one). A word holds at most
       WORD_GLUE_MAX of a class: three ZWNJ in Arabic script, one ZWJ, three
       Indic joiners, two Mongolian selectors or joiners, one Khmer joiner or
       inherent vowel. Over that, the word loses all of that class.
       Indic joiners, Mongolian selectors, Khmer inherent vowels and Hangul
       fillers also go when more than WORD_RUN_MAX words in a row each carry
       one: they are rare, a train is not. A word whose letters come from
       more than one glue script, with no space between, loses all its glue:
       no orthography writes one, and it would stack every script's count.
    3. Arabic script does not alternate. Persian, Urdu and Kurdish write ZWNJ;
       a ZWJ between letters is rare. A word holding both loses both, and a
       text with any letter-bound ZWNJ in Arabic script loses every
       letter-bound ZWJ in it.

    A ZWNJ after a letter that does not join to the left (alef, dal, re, vav)
    changes nothing a reader sees, and a rule could remove it; the engine
    carries no Joining_Type table, so this one does not, and Persian typists
    put one there often enough that it would cost real text.

    Measured on the legitimate corpus (the 28 Persian sentences and the other
    scripts' samples in tests/test_strict_plan.py, and every golden text
    fixture in a glue script, 60 texts): no character removed. The density
    rule this replaced removed every ZWNJ from 4 of them.

    WHAT THIS LEAVES, and how much it can carry. A message written as the
    presence or absence of ZWNJ at places Persian puts one, at the rate
    Persian has, is ordinary Persian to this rule and to any rule that keeps
    Persian whole: at most 3 bits per word (the cap; the place rule does not
    look at whether the letter before joins), about 1 per word in text that
    reads naturally, and it reads as nothing to the decoder, because absence
    is not a character. Joiners after viramas carry at most 3 bits per word,
    Mongolian selectors at most 2 per word (one of five choices after each of
    two letters: under 5 bits), a Khmer inherent vowel or a Hangul filler 1
    bit per word, each in runs of at most WORD_RUN_MAX words ended by a word
    without one. A text that keeps 16 or more such characters in two states
    is reported by decode_payloads as a kept-carriers fingerprint with an
    upper bound on what it could carry. --aggressive removes all of it, and decode_payloads reads any
    train of ZWJ and ZWNJ whatever stands between them, so a message spelled
    in both joiners is reported by verify_clean() wherever strict keeps it.

    Each condition only tightens as glue goes, and deleting a character never
    joins words, so what one strict clean keeps a second keeps too. Linear.
    hits: the findings strict_candidates() was given.
    """
    if not letter_glue:
        return []
    if hits is None:
        hits = [hit[:4] for hit in walk_hits(text, strict=True)]
    # Words are numbered as if every character a clean can delete were
    # already gone: such a character neither starts a word nor ends one, so a
    # word made only of them (a ZERO WIDTH SPACE between two spaces) is no
    # word, and deleting it changes no number.
    deletable = {i for i, _, kind, _ in hits if kind not in WORD_ENDING_KINDS}
    word = []
    current = 0
    in_word = False
    for i, ch in enumerate(text):
        cp = ord(ch)
        if joining_script(cp) is not None or glue_script(cp) is not None:
            if not in_word:
                current += 1
            in_word = True
        elif i not in deletable:
            in_word = False
        word.append(current if in_word else 0)
    cf_runs = script_cf_runs(text)
    # The glue scripts each word's letters come from, to find a word that runs
    # through several of them without a space.
    scripts = {}
    for i, ch in enumerate(text):
        script = glue_script(ord(ch))
        if script is not None and word[i]:
            scripts.setdefault(word[i], set()).add(script)
    judged = {}
    per_word = {}
    arabic_zwnj = False
    for i in letter_glue:
        cls = glue_class_name(text, i)
        judged[i] = (cls, glue_in_place(text, i, cf_runs))
        per_word.setdefault((word[i], cls), []).append(i)
        if cls == "arabic-zwnj":
            arabic_zwnj = True
    out = set()
    for (w, cls), where in per_word.items():
        cap = WORD_GLUE_MAX.get(cls)
        if cap is not None and len(where) > cap:
            out.update(where)
        if cls == "arabic-zwj" and (arabic_zwnj or (w, "arabic-zwnj") in per_word):
            out.update(where)
        if cls == "arabic-zwnj" and (w, "arabic-zwj") in per_word:
            out.update(where)
    for cls in WORD_RUN_CLASSES:
        carrying = sorted(w for w, c in per_word if c == cls)
        run = []
        for w in carrying + [None]:
            if run and (w is None or w != run[-1] + 1):
                if len(run) > WORD_RUN_MAX:
                    for v in run:
                        out.update(per_word[(v, cls)])
                run = []
            if w is not None:
                run.append(w)
    for i, (cls, placed) in judged.items():
        if not placed or len(scripts.get(word[i], ())) > 1:
            out.add(i)
    return sorted(out)


def strict_drops(text, hits=None):
    """{index: category} of every character --strict removes, in index order.

    category is one of STRICT_CATEGORIES. Every index is a finding: glue or a
    bidi mark. hits: the findings as the clean judges them (see
    strict_candidates()), when the caller has them.
    """
    if hits is None:
        hits = [hit[:4] for hit in walk_hits(text, strict=True)]
    fixed, letter_glue = strict_candidates(text, hits)
    misplaced = set(misplaced_glue(text, letter_glue, hits))
    out = {}
    for i, _, _, _ in hits:
        if i in fixed:
            out[i] = fixed[i]
        elif i in misplaced:
            out[i] = "glue-density"
    return out


def clean(text, args):
    if args.nfkc:
        text = unicodedata.normalize("NFKC", text)
    elif args.nfc:
        text = unicodedata.normalize("NFC", text)
    if args.newlines:
        text = text.replace("\r\n", "\n").replace("\r", "\n")
    # After -n, so a lone CR has become a line break; before the dash rule, which
    # should see a quoted line without its bar.
    if args.gutters:
        text = GUTTER_RE.sub(r"\1", text)
    if args.punct:
        text = DASH_RE.sub(" - ", text)
    if args.trailing:  # after --gutters, so a bare-bar line followed by spaces trails clean
        text = TRAILING_RE.sub("", text)
    if args.collapse:
        text = COLLAPSE_RE.sub(" ", text)
    on = enabled_flags(args)
    # getattr: callers that build their own namespace predate the option.
    strict = getattr(args, "strict", False)
    # One walk classifies every character exactly as the loop below acts on
    # it, so --strict judges what this clean keeps: a deletion leaves
    # prev_kept alone, as -a, --bidi and --strict deletions all do.
    hits = walk_hits(text, on, strict)
    drops = strict_drops(text, [hit[:4] for hit in hits]) if strict else {}
    acted = {i: rep for i, _, _, flag, rep in hits if flag in on or i in drops}
    text = "".join(acted.get(i, ch) for i, ch in enumerate(text))
    # Again after the loop: a deleted character between two spaces, or at the
    # end of a line after one, leaves the very whitespace these two options
    # promise is gone, and a pattern of it can spell a message the input did
    # not hold.
    if args.trailing:
        text = TRAILING_RE.sub("", text)
    if args.collapse:
        text = COLLAPSE_RE.sub(" ", text)
    return text


def find(text):
    """Every suspicious codepoint as (line, col, cp, kind, flag), in order.

    Glue is judged as the default clean judges it (scan_hits()), so a finding
    and the clean agree about every character.
    """
    hits = {i: (cp, kind, flag) for i, cp, kind, flag in scan_hits(text)}
    out = []
    line = col = 1
    for i, ch in enumerate(text):
        hit = hits.get(i)
        if hit is not None:
            out.append((line, col, *hit))
        if ch == "\n":
            line, col = line + 1, 1
        else:
            col += 1
    return out


def for_terminal(text, limit=1000):
    """A file name or other outside text, safe to print: every control and
    hidden character as an escape (decode_payloads.escape_message), cut to limit."""
    import decode_payloads  # imports this module, so not at the top

    text = str(text)
    out = decode_payloads.escape_message(text[:limit])
    return f"{out} ... ({len(text)} chars)" if len(text) > limit else out


def show(text, label):
    """Report every suspicious codepoint with its location. Returns count.

    Any hidden payload decode_payloads.decode() recognises follows the findings
    as a "Hidden message found" block. It does not change the count.
    """
    import decode_payloads  # imports this module, so not at the top

    hits = find(text)
    if not hits:
        print(f"{for_terminal(label)}: clean")
    else:
        print(f"{for_terminal(label)}: {len(hits)} found")
    for ln, cl, cp, kind, flag in hits:
        name = unicodedata.name(chr(cp), "<unnamed>")
        note = "" if flag == "default" else f"(needs {flag})"
        print(f"  {ln}:{cl}\tU+{cp:04X}\t{kind:<15} {note:<20} {name}")
    for line in decode_payloads.payload_lines(text):
        print(line)
    return len(hits)


# ------------------------------------------------------------------- cli ----

def read_text(path):
    try:
        with open(path, encoding="utf-8", newline="") as f:
            return f.read()
    except UnicodeDecodeError:
        print(f"{for_terminal(path)}: not valid UTF-8, skipped", file=sys.stderr)
        return None


# --max leaves out --strict and --nfc: -a and --bidi already remove everything
# --strict does, and --nfkc subsumes --nfc.
MAX_FLAGS = ("aggressive", "spaces", "newlines", "bidi", "controls", "pua",
             "punct", "confusables", "nfkc", "gutters", "trailing", "collapse")

# Every cleaning option, in the order the ports list them (CLEAN_OPTION_KEYS).
CLEAN_KEYS = ("aggressive", "spaces", "newlines", "bidi", "controls", "pua", "punct",
              "confusables", "nfc", "nfkc", "gutters", "trailing", "collapse", "strict")


def option_args(on=()):
    """A namespace with every option in CLEAN_KEYS, the named ones on."""
    unknown = set(on) - set(CLEAN_KEYS)
    if unknown:
        raise ValueError(f"unknown clean options: {sorted(unknown)}")
    return argparse.Namespace(**{key: key in on for key in CLEAN_KEYS})


def options_on(args):
    """The CLEAN_KEYS a namespace has on; None means none."""
    if args is None:
        return frozenset()
    return frozenset(key for key in CLEAN_KEYS if getattr(args, key, False))


def add_clean_flags(p):
    """The cleaning options, shared with clean_file.py."""
    p.add_argument("-a", "--aggressive", action="store_true",
                   help="strip glue even when load-bearing (breaks emoji, Persian, flags)")
    p.add_argument("-s", "--spaces", action="store_true",
                   help="normalize NBSP and exotic spaces to a plain space")
    p.add_argument("-n", "--newlines", action="store_true",
                   help="fold CRLF, CR, NEL, U+2028 and U+2029 to a plain LF")
    p.add_argument("--bidi", action="store_true",
                   help="strip LRM/RLM/isolates even next to RTL text")
    p.add_argument("--controls", action="store_true",
                   help="strip C0/C1 control characters (keeps tab and line breaks)")
    p.add_argument("--pua", action="store_true",
                   help="strip private-use characters (breaks icon-font glyphs)")
    p.add_argument("--punct", action="store_true",
                   help="ASCII-ify em/en dashes, curly quotes, ellipsis, minus")
    p.add_argument("--confusables", action="store_true",
                   help="map look-alike Cyrillic/Greek letters to Latin inside mixed-script words "
                        "(\"аpple\", \"Miсrosoft\"); pure Cyrillic/Greek words are left alone")
    p.add_argument("--nfc", action="store_true",
                   help="NFC-normalize: composes e+accent into é (kills normalization-form stego)")
    p.add_argument("--nfkc", action="store_true",
                   help="NFKC-normalize: NFC plus styled math letters, ligatures, fullwidth")
    p.add_argument("--gutters", action="store_true",
                   help="strip terminal quote bars (U+258C-U+258F, U+2502, U+2503) that open a "
                        "line, with one space after; keeps indentation and box-drawn tables")
    p.add_argument("--trailing", action="store_true",
                   help="strip trailing spaces/tabs on every line (SNOW-style stego)")
    p.add_argument("--collapse", action="store_true",
                   help="collapse runs of spaces inside lines to one (keeps indentation)")
    p.add_argument("--strict", action="store_true",
                   help="also strip what the default keeps as load-bearing when it could carry a "
                        "message: tag characters outside the England/Scotland/Wales flags, "
                        "variation selectors that do not change an emoji's look, every bidi mark, "
                        "and dense trains of joiners between letters. Real emoji and ordinary "
                        "Persian, Arabic and Indic text survive")
    p.add_argument("--max", action="store_true",
                   help="every pass on: -a -s -n --bidi --controls --pua --punct --confusables "
                        "--nfkc --gutters --trailing --collapse, and in strip_invisible.py also "
                        "--markdown, except that a .md, .mdx or .markdown file keeps its Markdown "
                        "syntax. Destructive to emoji and non-Latin text.")


def apply_max(args):
    if args.max:
        for name in MAX_FLAGS:
            setattr(args, name, True)
    return args


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="*", help="files to clean (default: stdin)")
    p.add_argument("-i", "--in-place", action="store_true", help="rewrite files in place")
    add_clean_flags(p)
    p.add_argument("--markdown", action="store_true",
                   help="after the clean, remove Markdown marks (**bold**, ## headings, backticks, "
                        "> quotes; see markdown_marks.py), in every file, .md files included")
    p.add_argument("--show", action="store_true",
                   help="report what is present, with locations; change nothing")
    p.add_argument("--check", action="store_true",
                   help="exit 1 if anything would be changed; write nothing")
    p.add_argument("-c", "--count", action="store_true",
                   help="report per-file totals to stderr")
    args = apply_max(p.parse_args())

    if args.in_place and not args.files:
        p.error("-i needs file arguments")

    sys.stdin.reconfigure(newline="")
    sys.stdout.reconfigure(newline="")

    found = failed = 0
    for path in args.files or [None]:
        label = path or "<stdin>"
        text = sys.stdin.read() if path is None else read_text(path)
        if text is None:
            failed = 1
            continue
        if args.show:
            found += show(text, label)
            continue

        if args.markdown or args.max:
            # --max turns the Markdown pass on but keeps a Markdown file's
            # syntax, and says so; --markdown asks for the pass by name.
            import markdown_marks
            done = markdown_marks.clean_with_markdown(text, args, True, path, args.markdown)
            cleaned = done["text"]
            if done["markdown_pass"] == "kept-markdown-file":
                print(f"{for_terminal(label)}: a Markdown file, so its Markdown syntax is kept; "
                      "add --markdown to remove it", file=sys.stderr)
        else:
            cleaned = clean(text, args)
        changed = cleaned != text
        found += changed
        if args.check:
            if changed and args.count:
                print(f"{for_terminal(label)}: would change", file=sys.stderr)
        elif args.in_place:
            if changed:
                with open(path, "w", encoding="utf-8", newline="") as f:
                    f.write(cleaned)
        else:
            sys.stdout.write(cleaned)
        if args.count and not args.check:
            print(f"{for_terminal(label)}: {len(text) - len(cleaned):+d} chars", file=sys.stderr)

    if failed:
        return 2
    if (args.check or args.show) and found:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
