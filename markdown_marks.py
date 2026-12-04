#!/usr/bin/env python3
"""Find, and optionally remove, the Markdown marks in plain text.

A chat answer copied as plain text keeps the Markdown it was written in:
`**bold**` asterisks, `## heading` hashes, backticks, `> ` quote bars. Nothing
here is hidden; a reader sees every mark. This module reports those marks and,
when asked, returns the text a person would have typed without Markdown.

    find_markdown(text)               # {"findings": [...], "counts": {...}}
    strip_markdown(text)              # the same, plus "text": the text without the marks
    clean_with_markdown(text, args, markdown=True, name=None, markdown_files=False)
                                      # strip_invisible.clean(text, args), then strip_markdown

    markdown_marks.py [file ...]           # print the text without its marks
    markdown_marks.py --find [file ...]    # list the marks, change nothing
    markdown_marks.py --json [file ...]    # strip_markdown() as JSON

THE SWITCH. Removing marks changes visible characters and would damage a real
Markdown file, so it is a pass of its own, outside strip_invisible.clean(),
which never calls it. The surfaces run it, through clean_with_markdown(), when
its switch is on. The Maximum level turns the switch on; Standard and Strict
leave it off, where it is an individual switch (MARKDOWN_BY_LEVEL). The character
options of Maximum (strip_invisible.MAX_FLAGS, MAX_OPTIONS in TypeScript)
do not include it, so a caller that wants Maximum
without the pass cleans with those options alone, or passes markdown=False.

MARKDOWN FILES. A text whose file name ends in .md, .mdx or .markdown keeps its
syntax even with the pass on, and clean_with_markdown() reports
"kept-markdown-file" so the caller can say so. Only a caller that asked for the
pass by name (markdown_files=True) strips such a file. strip_invisible.py
follows this: --max turns the pass on and keeps Markdown files with a notice;
--markdown asks for it by name.

ORDER. The pass runs after the existing clean, never before, and
clean_with_markdown() is the one place that composes the two (cleanWithMarkdown
in the TypeScript and Swift ports). An invisible character beside a delimiter
changes whether it opens or closes, so the marks are judged on the text the
reader sees. Findings of a composed run are positions in the cleaned text.

A FINDING

    {"kind": "strong", "line": 3, "column": 5, "length": 2, "replacement": ""}

  kind         one of KINDS (below)
  line, column 1-based position of the first character the finding covers,
               counted in codepoints, with lines split on LF
  length       codepoints covered, in the input. A finding that removes a
               whole line counts its line ending too
  replacement  what the covered characters become: "" (removed), "-" (a
               bullet), or the " (url)" that ends a link

Each finding is one mark: `**bold**` gives two "strong" findings, one per pair
of asterisks. Findings never overlap and are listed in text order. "counts"
holds every kind in KINDS with its number of findings.

KINDS

  heading   an ATX opening `## ` (with up to three spaces before it), an ATX
            closing sequence ` ##` (with the spaces around it), or a whole
            setext underline line
  rule      a whole thematic-break line (`---`, `***`, `___`)
  fence     a whole code-fence line (``` or ~~~ with its info string)
  quote     one block-quote marker `> ` (with up to three spaces before it)
  bullet    a `*` or `+` list bullet, replaced by "-"
  strong    one `**` or `__` delimiter
  emphasis  one `*` or `_` delimiter
  strike    one `~~` delimiter
  code      the backticks that open or close an inline code span
  link      the `[` of a link, or its `](url)` part
  image     the `![` of an image, or its `](url)` part
  autolink  the `<` or the `>` around an autolink
  escape    a backslash before an escapable character

THE RULES. Every rule reads the text one line at a time; lines are split on
LF, and a CR before the LF belongs to the line ending. Whitespace, punctuation
and CJK are the classes defined in WHITESPACE, PUNCTUATION_RANGES and
CJK_RANGES below, never a regular-expression engine's own idea of them.
"Spaces" means U+0020; "spaces or tabs" adds U+0009.

Block marks, checked in this order for each line outside a fence or table:

 1. Block quotes. Up to three spaces, `>`, and one optional space form a
    marker, removed. Markers repeat (`> > x`, `>> x`). The rest of the line is
    read by the rules below; a line that is only markers becomes empty.
 2. Tables. A line holding `|`, outside any quote, followed by a delimiter
    row (cells of `-` with optional `:` at either end, separated by `|`, at
    least one `|`), starts a table. The table runs until a blank line or a
    line with no `|`. Table lines are left exactly as they are, Markdown
    inside cells included.
 3. Code fences. Spaces or tabs (any amount, because chat answers indent
    fences inside list items), then three or more backticks or tildes, then an
    info string (which may not hold a backtick when the fence is backticks).
    The line is removed. Every following line is kept verbatim, with no rule
    applied, until a closing line: spaces or tabs, the same character at least
    as many times, then only spaces or tabs. The closing line is removed. A
    fence opened inside a quote keeps removing that many quote markers from
    its lines, and ends without a closing line where a line has fewer. A fence
    never closed runs to the end of the text.
 4. Setext underlines. Up to three spaces, then three or more `=` or three or
    more `-`, then only spaces or tabs, directly under a paragraph line at the
    same quote depth: the underline line is removed. One or two characters
    are not enough here (CommonMark accepts one), so an email signature `--`
    under a line of text is kept.
 5. Thematic breaks. Up to three spaces, then three or more of one of `-`,
    `*`, `_`, with only spaces or tabs between and after: the line is
    removed. When the line after it is empty and the line before it is empty
    or absent, that empty line goes too, so a break between two paragraphs
    leaves one blank line rather than two.
 6. ATX headings. Up to three spaces, one to six `#`, then a space, a tab or
    the end of the line. The indent, the hashes and the spaces or tabs after
    them are removed. A closing run of `#` is removed with the spaces or tabs
    on both sides of it when it is preceded by a space or tab (or is all that
    follows the opening). `#hashtag`, `####### seven` and `C#` are text.
    The heading's text is then read again as the start of a line: a further
    ATX opening or quote marker in it is removed too, a thematic break makes
    the whole line go (as rule 5), and rule 7 applies to what is left. So
    `## * item` gives `- item`, and no heading leaves a mark at the start of
    its line.
 7. Lists. Spaces or tabs (any amount), then `*` or `+`, then a space or a
    tab: the bullet becomes `-`. A `-` bullet, an ordered number (`1.`,
    `1)`) and a task box (`[ ]`, `[x]`) stay as they are.
 8. Anything else is a paragraph line.

Whenever a whole line is removed (a fence line, a setext underline, a
thematic break), its line ending goes with it. When that line is the last
line and has no line ending, the line ending before it goes instead, if the
line before it is kept.

Inline marks, read left to right within one line (of a paragraph, a heading,
a list item or a quote); no inline construct crosses a line break:

 a. Backslash escapes. A backslash before any ASCII punctuation character
    makes that character literal. The backslash itself is removed only before
    one of ESCAPABLE: * _ ` # ~ < >. Before anything else it stays, so
    `C:\\path`, LaTeX `\\[ x \\]`, `\\(`, and regular expressions keep it.
 b. Code spans. A run of N backticks opens a span that the next run of
    exactly N backticks on the line closes; the backticks are removed and the
    content is kept verbatim, with no other rule applied inside. When the
    content starts and ends with a space and is not only spaces, one space on
    each side goes with the backticks. A run with no closer is text.
 c. Autolinks. `<scheme:...>` (an ASCII letter, then 1 to 31 letters,
    digits, `+`, `.` or `-`, then `:`, then no space, `<`, `>` or control
    character) loses its angle brackets. Email autolinks are not recognised.
 d. Raw HTML. `<tag ...>` and `</tag ...>` (an ASCII letter after `<` or
    `</`, up to the next `>` with no `<` before it) is kept as written, and
    nothing inside it is read.
 e. Bare URLs. `http://`, `https://` or `www.` followed by an ASCII letter or
    digit, at the start of a line or after whitespace or one of * _ ~ ( [ " ',
    runs to the next whitespace, `<`, `>`, `[`, `]` or backtick. Trailing
    `?!.,:*_~'"` and any `)` beyond the URL's own `(` are not part of it.
    Nothing inside the URL is read, so `*` and `_` in a URL stay.
 f. Links and images. `[text](destination)` becomes `text (destination)`;
    `![alt](destination)` becomes `alt (destination)`. The destination is
    `<...>` or a run with no space or tab and balanced parentheses; an
    optional title in "", '' or () after a space is dropped. When the text
    equals the destination, or the destination is empty, only the text is
    kept; when the text is empty, only the destination. A link may not hold
    another link; an image may. Reference links `[text][ref]`, their
    definitions `[ref]: url`, and footnotes `[^1]` are left untouched.
 g. Emphasis, strong and strikethrough. Runs of `*`, runs of `_`, and runs of
    exactly two `~` are delimiters, matched by the CommonMark algorithm
    ("process emphasis", including the rule of three and the
    openers-bottom table that keeps it linear). For a run, `before` is the
    character before it on the line and `after` the one after it; the start
    and end of a line count as whitespace.
      left-flanking:  after is not whitespace, and either after is not
                      punctuation, or before is whitespace, punctuation or CJK
      right-flanking: before is not whitespace, and either before is not
                      punctuation, or after is whitespace, punctuation or CJK
    The CJK clauses are not in CommonMark. They let `**注意：**这是` close
    after a full-width colon and `_기능_은` close before a Korean particle, as
    chat answers in Chinese, Japanese and Korean need.
    `*` and `~~` open when left-flanking and close when right-flanking. `_`
    opens when left-flanking and either not right-flanking or before is
    punctuation or CJK; it closes when right-flanking and either not
    left-flanking or after is punctuation or CJK, so `snake_case` and
    `file_name.txt` stay.
    A run of `*` with an ASCII letter or digit on both sides neither opens nor
    closes when it is a single `*` or either neighbour is a digit, so
    `2*3*4`, `a*b*c` and `x**2` stay; `**API**s` loses its marks.
    A pair of delimiters removes two characters from each side (strong, or a
    strikethrough) when both runs have two left, else one (emphasis); a
    `***x***` loses all six. Unmatched delimiters are text, so `2 * 3 * 4`,
    `price*`, a lone `*` and a `~5` stay.

Not in this version: reference links, footnotes, tables (all left as they
are), indented code blocks (their lines are read as paragraph text), email
autolinks, HTML comments, and emphasis across a line break.

IDEMPOTENCE. A second strip finds nothing in what the first one returns,
except where the first removal exposes text that is itself Markdown. The
output carries no record of what was code or escaped, so no pass can tell
these apart from Markdown typed on purpose:
  - the verbatim content of a code span or fence (`` `*x*` `` leaves `*x*`);
  - an escaped character (`\\*x\\*` leaves `*x*`);
  - inline marks whose removal leaves a block mark at the start of a line
    (`**#** x` leaves `# x`, `[*](u)` leaves `* (u)`);
  - a link inside link text, which CommonMark does not allow
    (`[a [b](c) d](e)` leaves `[a b (c) d](e)`, a link the second time);
  - a link destination ending in `*`, `_` or `~`, which the bare-URL rule
    then ends before;
  - rarely, delimiters left unmatched beside removed ones, which the
    emphasis algorithm's nesting kept apart and a second pass can pair
    (`**)*)**__*~~`). Random chat-like prose without the shapes above showed
    none in 100,000 samples.

LINEAR TIME. Every rule makes one pass over its line, with lookup tables built
in one pass each: backtick runs by length, the next `<` `>` `"` `'` `)`, the
end of each run of non-space characters, and, for link destinations, the first
unbalanced `)` from any position. No rule rescans text it has already read.
"""

from __future__ import annotations

import argparse
import bisect
import json
import sys

KINDS = ("heading", "rule", "fence", "quote", "bullet", "strong", "emphasis",
         "strike", "code", "link", "image", "autolink", "escape")

# The cleaning levels and whether each runs the Markdown pass. The character
# options of each level are strip_invisible's (Maximum is MAX_FLAGS, which
# stays the character passes only, so clean(text, MAX_FLAGS) is Maximum
# without the Markdown pass).
LEVELS = ("standard", "strict", "maximum")
MARKDOWN_BY_LEVEL = {"standard": False, "strict": False, "maximum": True}

# A file whose name ends in one of these keeps its Markdown syntax unless the
# caller asked for the pass by name (clean_with_markdown's markdown_files).
MARKDOWN_FILE_SUFFIXES = (".md", ".mdx", ".markdown")

# What clean_with_markdown() did: ran the pass, had it off, or had it on and
# kept a Markdown file's syntax.
MARKDOWN_PASSES = ("ran", "off", "kept-markdown-file")

# The characters a backslash before them loses its backslash for. Any other
# ASCII punctuation is still made literal by a backslash, which stays.
ESCAPABLE = frozenset("*_`#~<>")
ASCII_PUNCTUATION = frozenset("!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~")

# Unicode whitespace as CommonMark defines it: tab, line feed, form feed,
# carriage return, and the space separators (general category Zs).
WHITESPACE = frozenset((0x0009, 0x000A, 0x000C, 0x000D, 0x0020, 0x00A0, 0x1680,
                        0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006,
                        0x2007, 0x2008, 0x2009, 0x200A, 0x202F, 0x205F, 0x3000))

# The scripts that write without spaces between words, for the CJK clause of
# the flanking rules: Hangul Jamo, CJK radicals through CJK compatibility
# (U+3000 to U+33FF holds the CJK symbols and punctuation, kana, Bopomofo and
# the enclosed forms), CJK ideographs and extension A, Hangul Jamo extensions
# and syllables, compatibility ideographs and forms, half-width and full-width
# forms, the kana supplements, and the supplementary ideographic planes.
CJK_RANGES = (
    (0x1100, 0x11FF), (0x2E80, 0x33FF), (0x3400, 0x4DBF), (0x4E00, 0x9FFF),
    (0xA960, 0xA97F), (0xAC00, 0xD7FF), (0xF900, 0xFAFF), (0xFE30, 0xFE4F),
    (0xFF00, 0xFFEF), (0x1B000, 0x1B16F), (0x20000, 0x3FFFF),
)

# Punctuation for the flanking rules: every codepoint whose general category
# is P (Pc Pd Ps Pe Pi Pf Po) or S (Sc Sk Sm So) in Unicode 16.0.0, as
# CommonMark counts both. Inclusive ranges. The table is pinned rather than
# read from unicodedata so the three engines agree whatever Unicode version
# each runtime ships; tools/gen_golden.py writes it into the fixture and the
# TypeScript table, and a native port generates its table from the same fixture.
PUNCTUATION_UNICODE_VERSION = "16.0.0"
PUNCTUATION_RANGES = (
    (0x0021, 0x002F), (0x003A, 0x0040), (0x005B, 0x0060), (0x007B, 0x007E), (0x00A1, 0x00A9),
    (0x00AB, 0x00AC), (0x00AE, 0x00B1), (0x00B4, 0x00B4), (0x00B6, 0x00B8), (0x00BB, 0x00BB),
    (0x00BF, 0x00BF), (0x00D7, 0x00D7), (0x00F7, 0x00F7), (0x02C2, 0x02C5), (0x02D2, 0x02DF),
    (0x02E5, 0x02EB), (0x02ED, 0x02ED), (0x02EF, 0x02FF), (0x0375, 0x0375), (0x037E, 0x037E),
    (0x0384, 0x0385), (0x0387, 0x0387), (0x03F6, 0x03F6), (0x0482, 0x0482), (0x055A, 0x055F),
    (0x0589, 0x058A), (0x058D, 0x058F), (0x05BE, 0x05BE), (0x05C0, 0x05C0), (0x05C3, 0x05C3),
    (0x05C6, 0x05C6), (0x05F3, 0x05F4), (0x0606, 0x060F), (0x061B, 0x061B), (0x061D, 0x061F),
    (0x066A, 0x066D), (0x06D4, 0x06D4), (0x06DE, 0x06DE), (0x06E9, 0x06E9), (0x06FD, 0x06FE),
    (0x0700, 0x070D), (0x07F6, 0x07F9), (0x07FE, 0x07FF), (0x0830, 0x083E), (0x085E, 0x085E),
    (0x0888, 0x0888), (0x0964, 0x0965), (0x0970, 0x0970), (0x09F2, 0x09F3), (0x09FA, 0x09FB),
    (0x09FD, 0x09FD), (0x0A76, 0x0A76), (0x0AF0, 0x0AF1), (0x0B70, 0x0B70), (0x0BF3, 0x0BFA),
    (0x0C77, 0x0C77), (0x0C7F, 0x0C7F), (0x0C84, 0x0C84), (0x0D4F, 0x0D4F), (0x0D79, 0x0D79),
    (0x0DF4, 0x0DF4), (0x0E3F, 0x0E3F), (0x0E4F, 0x0E4F), (0x0E5A, 0x0E5B), (0x0F01, 0x0F17),
    (0x0F1A, 0x0F1F), (0x0F34, 0x0F34), (0x0F36, 0x0F36), (0x0F38, 0x0F38), (0x0F3A, 0x0F3D),
    (0x0F85, 0x0F85), (0x0FBE, 0x0FC5), (0x0FC7, 0x0FCC), (0x0FCE, 0x0FDA), (0x104A, 0x104F),
    (0x109E, 0x109F), (0x10FB, 0x10FB), (0x1360, 0x1368), (0x1390, 0x1399), (0x1400, 0x1400),
    (0x166D, 0x166E), (0x169B, 0x169C), (0x16EB, 0x16ED), (0x1735, 0x1736), (0x17D4, 0x17D6),
    (0x17D8, 0x17DB), (0x1800, 0x180A), (0x1940, 0x1940), (0x1944, 0x1945), (0x19DE, 0x19FF),
    (0x1A1E, 0x1A1F), (0x1AA0, 0x1AA6), (0x1AA8, 0x1AAD), (0x1B4E, 0x1B4F), (0x1B5A, 0x1B6A),
    (0x1B74, 0x1B7F), (0x1BFC, 0x1BFF), (0x1C3B, 0x1C3F), (0x1C7E, 0x1C7F), (0x1CC0, 0x1CC7),
    (0x1CD3, 0x1CD3), (0x1FBD, 0x1FBD), (0x1FBF, 0x1FC1), (0x1FCD, 0x1FCF), (0x1FDD, 0x1FDF),
    (0x1FED, 0x1FEF), (0x1FFD, 0x1FFE), (0x2010, 0x2027), (0x2030, 0x205E), (0x207A, 0x207E),
    (0x208A, 0x208E), (0x20A0, 0x20C0), (0x2100, 0x2101), (0x2103, 0x2106), (0x2108, 0x2109),
    (0x2114, 0x2114), (0x2116, 0x2118), (0x211E, 0x2123), (0x2125, 0x2125), (0x2127, 0x2127),
    (0x2129, 0x2129), (0x212E, 0x212E), (0x213A, 0x213B), (0x2140, 0x2144), (0x214A, 0x214D),
    (0x214F, 0x214F), (0x218A, 0x218B), (0x2190, 0x2429), (0x2440, 0x244A), (0x249C, 0x24E9),
    (0x2500, 0x2775), (0x2794, 0x2B73), (0x2B76, 0x2B95), (0x2B97, 0x2BFF), (0x2CE5, 0x2CEA),
    (0x2CF9, 0x2CFC), (0x2CFE, 0x2CFF), (0x2D70, 0x2D70), (0x2E00, 0x2E2E), (0x2E30, 0x2E5D),
    (0x2E80, 0x2E99), (0x2E9B, 0x2EF3), (0x2F00, 0x2FD5), (0x2FF0, 0x2FFF), (0x3001, 0x3004),
    (0x3008, 0x3020), (0x3030, 0x3030), (0x3036, 0x3037), (0x303D, 0x303F), (0x309B, 0x309C),
    (0x30A0, 0x30A0), (0x30FB, 0x30FB), (0x3190, 0x3191), (0x3196, 0x319F), (0x31C0, 0x31E5),
    (0x31EF, 0x31EF), (0x3200, 0x321E), (0x322A, 0x3247), (0x3250, 0x3250), (0x3260, 0x327F),
    (0x328A, 0x32B0), (0x32C0, 0x33FF), (0x4DC0, 0x4DFF), (0xA490, 0xA4C6), (0xA4FE, 0xA4FF),
    (0xA60D, 0xA60F), (0xA673, 0xA673), (0xA67E, 0xA67E), (0xA6F2, 0xA6F7), (0xA700, 0xA716),
    (0xA720, 0xA721), (0xA789, 0xA78A), (0xA828, 0xA82B), (0xA836, 0xA839), (0xA874, 0xA877),
    (0xA8CE, 0xA8CF), (0xA8F8, 0xA8FA), (0xA8FC, 0xA8FC), (0xA92E, 0xA92F), (0xA95F, 0xA95F),
    (0xA9C1, 0xA9CD), (0xA9DE, 0xA9DF), (0xAA5C, 0xAA5F), (0xAA77, 0xAA79), (0xAADE, 0xAADF),
    (0xAAF0, 0xAAF1), (0xAB5B, 0xAB5B), (0xAB6A, 0xAB6B), (0xABEB, 0xABEB), (0xFB29, 0xFB29),
    (0xFBB2, 0xFBC2), (0xFD3E, 0xFD4F), (0xFDCF, 0xFDCF), (0xFDFC, 0xFDFF), (0xFE10, 0xFE19),
    (0xFE30, 0xFE52), (0xFE54, 0xFE66), (0xFE68, 0xFE6B), (0xFF01, 0xFF0F), (0xFF1A, 0xFF20),
    (0xFF3B, 0xFF40), (0xFF5B, 0xFF65), (0xFFE0, 0xFFE6), (0xFFE8, 0xFFEE), (0xFFFC, 0xFFFD),
    (0x10100, 0x10102), (0x10137, 0x1013F), (0x10179, 0x10189), (0x1018C, 0x1018E), (0x10190, 0x1019C),
    (0x101A0, 0x101A0), (0x101D0, 0x101FC), (0x1039F, 0x1039F), (0x103D0, 0x103D0), (0x1056F, 0x1056F),
    (0x10857, 0x10857), (0x10877, 0x10878), (0x1091F, 0x1091F), (0x1093F, 0x1093F), (0x10A50, 0x10A58),
    (0x10A7F, 0x10A7F), (0x10AC8, 0x10AC8), (0x10AF0, 0x10AF6), (0x10B39, 0x10B3F), (0x10B99, 0x10B9C),
    (0x10D6E, 0x10D6E), (0x10D8E, 0x10D8F), (0x10EAD, 0x10EAD), (0x10F55, 0x10F59), (0x10F86, 0x10F89),
    (0x11047, 0x1104D), (0x110BB, 0x110BC), (0x110BE, 0x110C1), (0x11140, 0x11143), (0x11174, 0x11175),
    (0x111C5, 0x111C8), (0x111CD, 0x111CD), (0x111DB, 0x111DB), (0x111DD, 0x111DF), (0x11238, 0x1123D),
    (0x112A9, 0x112A9), (0x113D4, 0x113D5), (0x113D7, 0x113D8), (0x1144B, 0x1144F), (0x1145A, 0x1145B),
    (0x1145D, 0x1145D), (0x114C6, 0x114C6), (0x115C1, 0x115D7), (0x11641, 0x11643), (0x11660, 0x1166C),
    (0x116B9, 0x116B9), (0x1173C, 0x1173F), (0x1183B, 0x1183B), (0x11944, 0x11946), (0x119E2, 0x119E2),
    (0x11A3F, 0x11A46), (0x11A9A, 0x11A9C), (0x11A9E, 0x11AA2), (0x11B00, 0x11B09), (0x11BE1, 0x11BE1),
    (0x11C41, 0x11C45), (0x11C70, 0x11C71), (0x11EF7, 0x11EF8), (0x11F43, 0x11F4F), (0x11FD5, 0x11FF1),
    (0x11FFF, 0x11FFF), (0x12470, 0x12474), (0x12FF1, 0x12FF2), (0x16A6E, 0x16A6F), (0x16AF5, 0x16AF5),
    (0x16B37, 0x16B3F), (0x16B44, 0x16B45), (0x16D6D, 0x16D6F), (0x16E97, 0x16E9A), (0x16FE2, 0x16FE2),
    (0x1BC9C, 0x1BC9C), (0x1BC9F, 0x1BC9F), (0x1CC00, 0x1CCEF), (0x1CD00, 0x1CEB3), (0x1CF50, 0x1CFC3),
    (0x1D000, 0x1D0F5), (0x1D100, 0x1D126), (0x1D129, 0x1D164), (0x1D16A, 0x1D16C), (0x1D183, 0x1D184),
    (0x1D18C, 0x1D1A9), (0x1D1AE, 0x1D1EA), (0x1D200, 0x1D241), (0x1D245, 0x1D245), (0x1D300, 0x1D356),
    (0x1D6C1, 0x1D6C1), (0x1D6DB, 0x1D6DB), (0x1D6FB, 0x1D6FB), (0x1D715, 0x1D715), (0x1D735, 0x1D735),
    (0x1D74F, 0x1D74F), (0x1D76F, 0x1D76F), (0x1D789, 0x1D789), (0x1D7A9, 0x1D7A9), (0x1D7C3, 0x1D7C3),
    (0x1D800, 0x1D9FF), (0x1DA37, 0x1DA3A), (0x1DA6D, 0x1DA74), (0x1DA76, 0x1DA83), (0x1DA85, 0x1DA8B),
    (0x1E14F, 0x1E14F), (0x1E2FF, 0x1E2FF), (0x1E5FF, 0x1E5FF), (0x1E95E, 0x1E95F), (0x1ECAC, 0x1ECAC),
    (0x1ECB0, 0x1ECB0), (0x1ED2E, 0x1ED2E), (0x1EEF0, 0x1EEF1), (0x1F000, 0x1F02B), (0x1F030, 0x1F093),
    (0x1F0A0, 0x1F0AE), (0x1F0B1, 0x1F0BF), (0x1F0C1, 0x1F0CF), (0x1F0D1, 0x1F0F5), (0x1F10D, 0x1F1AD),
    (0x1F1E6, 0x1F202), (0x1F210, 0x1F23B), (0x1F240, 0x1F248), (0x1F250, 0x1F251), (0x1F260, 0x1F265),
    (0x1F300, 0x1F6D7), (0x1F6DC, 0x1F6EC), (0x1F6F0, 0x1F6FC), (0x1F700, 0x1F776), (0x1F77B, 0x1F7D9),
    (0x1F7E0, 0x1F7EB), (0x1F7F0, 0x1F7F0), (0x1F800, 0x1F80B), (0x1F810, 0x1F847), (0x1F850, 0x1F859),
    (0x1F860, 0x1F887), (0x1F890, 0x1F8AD), (0x1F8B0, 0x1F8BB), (0x1F8C0, 0x1F8C1), (0x1F900, 0x1FA53),
    (0x1FA60, 0x1FA6D), (0x1FA70, 0x1FA7C), (0x1FA80, 0x1FA89), (0x1FA8F, 0x1FAC6), (0x1FACE, 0x1FADC),
    (0x1FADF, 0x1FAE9), (0x1FAF0, 0x1FAF8), (0x1FB00, 0x1FB92), (0x1FB94, 0x1FBEF),
)

_PUNCT_STARTS = [r[0] for r in PUNCTUATION_RANGES]
_CJK_STARTS = [r[0] for r in CJK_RANGES]


def _in_ranges(cp, starts, ranges):
    k = bisect.bisect_right(starts, cp) - 1
    return k >= 0 and cp <= ranges[k][1]


def is_whitespace(ch):
    return ord(ch) in WHITESPACE


def is_punctuation(ch):
    return _in_ranges(ord(ch), _PUNCT_STARTS, PUNCTUATION_RANGES)


def is_cjk(ch):
    return _in_ranges(ord(ch), _CJK_STARTS, CJK_RANGES)


def _ascii_alnum(ch):
    return ch is not None and ("0" <= ch <= "9" or "a" <= ch <= "z" or "A" <= ch <= "Z")


def _ascii_letter(ch):
    return "a" <= ch <= "z" or "A" <= ch <= "Z"


def _ascii_digit(ch):
    return ch is not None and "0" <= ch <= "9"


# --------------------------------------------------------------- lines ----

def _lines(text):
    """(start, body_end, line_end) per line: the body excludes the line
    ending, which is LF or CR LF; a lone CR is part of the body."""
    out = []
    i, n = 0, len(text)
    while True:
        nl = text.find("\n", i)
        if nl < 0:
            out.append((i, n, n))
            return out
        body_end = nl - 1 if nl > i and text[nl - 1] == "\r" else nl
        out.append((i, body_end, nl + 1))
        i = nl + 1
        if i == n:
            return out


def _skip_spaces(s, i, end, limit=None):
    """Index after up to `limit` spaces (U+0020) from i."""
    n = 0
    while i < end and s[i] == " " and (limit is None or n < limit):
        i += 1
        n += 1
    return i


def _skip_blanks(s, i, end):
    """Index after every space or tab from i."""
    while i < end and s[i] in " \t":
        i += 1
    return i


def _quote_markers(s, i, end, limit):
    """The block-quote markers from i: [(start, stop)], and where the rest
    starts. At most `limit` markers (None: no limit)."""
    markers = []
    while limit is None or len(markers) < limit:
        j = _skip_spaces(s, i, end, 3)
        if j < end and s[j] == ">":
            j += 1
            if j < end and s[j] == " ":
                j += 1
            markers.append((i, j))
            i = j
        else:
            break
    return markers, i


def _fence_open(s, i, end):
    """(char, length) when the rest of the line from i opens a fence."""
    j = _skip_blanks(s, i, end)
    if j >= end or s[j] not in "`~":
        return None
    ch = s[j]
    k = j
    while k < end and s[k] == ch:
        k += 1
    if k - j < 3:
        return None
    if ch == "`" and "`" in s[k:end]:
        return None
    return ch, k - j


def _fence_close(s, i, end, fence):
    ch, length = fence
    j = _skip_blanks(s, i, end)
    k = j
    while k < end and s[k] == ch:
        k += 1
    return k - j >= length and _skip_blanks(s, k, end) == end


def _setext(s, i, end):
    j = _skip_spaces(s, i, end, 3)
    if j >= end or s[j] not in "=-":
        return False
    ch = s[j]
    k = j
    while k < end and s[k] == ch:
        k += 1
    return k - j >= 3 and _skip_blanks(s, k, end) == end


def _thematic(s, i, end):
    j = _skip_spaces(s, i, end, 3)
    if j >= end or s[j] not in "-*_":
        return False
    ch = s[j]
    count = 0
    while j < end:
        if s[j] == ch:
            count += 1
        elif s[j] not in " \t":
            return False
        j += 1
    return count >= 3


def _list_marker(s, i, end):
    """(bullet index or None, True) when the line from i is a list item."""
    j = _skip_blanks(s, i, end)
    if j < end and s[j] in "-*+" and j + 1 < end and s[j + 1] in " \t":
        return (j if s[j] != "-" else None), True
    k = j
    while k < end and k - j < 9 and "0" <= s[k] <= "9":
        k += 1
    if k > j and k < end and s[k] in ".)" and (k + 1 == end or s[k + 1] in " \t"):
        return None, True
    return None, False


def _delimiter_row(s, i, end):
    """A table delimiter row: cells of `:?-+:?` separated by `|`, one `|` at least."""
    i = _skip_blanks(s, i, end)
    while end > i and s[end - 1] in " \t":
        end -= 1
    if i >= end or "|" not in s[i:end]:
        return False
    if s[i] == "|":
        i += 1
    if end > i and s[end - 1] == "|":
        end -= 1
    if i >= end:
        return False
    for cell in s[i:end].split("|"):
        cell = cell.strip(" \t")
        if cell.startswith(":"):
            cell = cell[1:]
        if cell.endswith(":"):
            cell = cell[:-1]
        if not cell or cell.strip("-"):
            return False
    return True


# -------------------------------------------------------------- inline ----

class _Delim:
    __slots__ = ("ch", "start", "length", "count", "can_open", "can_close",
                 "left_used", "right_used", "id", "prev", "next")

    def __init__(self, ch, start, length, can_open, can_close, ident):
        self.ch, self.start, self.length, self.count = ch, start, length, length
        self.can_open, self.can_close = can_open, can_close
        self.left_used = self.right_used = 0
        self.id = ident
        self.prev = self.next = None


class _Inline:
    """The inline rules over s[lo:hi], one line whose body is s[ls:le]."""

    def __init__(self, s, lo, hi, ls, le, edits):
        self.s, self.lo, self.hi, self.ls, self.le = s, lo, hi, ls, le
        self.edits = edits
        self.tail = None
        self.next_id = 0
        self.backticks = None
        self.link_tables = None

    # -- delimiter list
    def _push(self, d):
        d.prev = self.tail
        if self.tail is not None:
            self.tail.next = d
        self.tail = d

    def _unlink(self, d):
        if d.prev is not None:
            d.prev.next = d.next
        if d.next is not None:
            d.next.prev = d.prev
        if self.tail is d:
            self.tail = d.prev
        d.prev = d.next = None

    def _emphasis(self, bottom):
        """CommonMark's process emphasis over the delimiters with id > bottom,
        which are all removed afterwards."""
        closer = self.tail
        if closer is None or closer.id <= bottom:
            return
        while closer.prev is not None and closer.prev.id > bottom:
            closer = closer.prev
        openers_bottom = {}
        while closer is not None:
            if not closer.can_close:
                closer = closer.next
                continue
            key = (closer.ch, closer.length % 3, closer.can_open)
            floor = max(bottom, openers_bottom.get(key, bottom))
            opener = closer.prev
            found = False
            while opener is not None and opener.id > floor:
                if opener.ch == closer.ch and opener.can_open:
                    if closer.ch == "~":
                        found = True
                    elif not ((opener.can_close or closer.can_open)
                              and (opener.length + closer.length) % 3 == 0
                              and not (opener.length % 3 == 0 and closer.length % 3 == 0)):
                        found = True
                    if found:
                        break
                opener = opener.prev
            if found:
                if closer.ch == "~":
                    use, kind = 2, "strike"
                elif opener.count >= 2 and closer.count >= 2:
                    use, kind = 2, "strong"
                else:
                    use, kind = 1, "emphasis"
                o_end = opener.start + opener.length - opener.right_used
                self.edits.append((o_end - use, o_end, "", kind))
                opener.right_used += use
                c_start = closer.start + closer.left_used
                self.edits.append((c_start, c_start + use, "", kind))
                closer.left_used += use
                opener.count -= use
                closer.count -= use
                d = opener.next
                while d is not None and d is not closer:
                    nxt = d.next
                    self._unlink(d)
                    d = nxt
                if opener.count == 0:
                    self._unlink(opener)
                if closer.count == 0:
                    nxt = closer.next
                    self._unlink(closer)
                    closer = nxt
            else:
                openers_bottom[key] = closer.prev.id if closer.prev is not None else bottom
                if not closer.can_open:
                    nxt = closer.next
                    self._unlink(closer)
                    closer = nxt
                else:
                    closer = closer.next
        while self.tail is not None and self.tail.id > bottom:
            self._unlink(self.tail)

    # -- character context
    def _before(self, i):
        return self.s[i - 1] if i > self.ls else None

    def _after(self, j):
        return self.s[j] if j < self.le else None

    def _flanking(self, ch, i, j):
        before, after = self._before(i), self._after(j)
        ws_b = before is None or is_whitespace(before)
        ws_a = after is None or is_whitespace(after)
        p_b = not ws_b and is_punctuation(before)
        p_a = not ws_a and is_punctuation(after)
        cjk_b = not ws_b and is_cjk(before)
        cjk_a = not ws_a and is_cjk(after)
        left = not ws_a and (not p_a or ws_b or p_b or cjk_b)
        right = not ws_b and (not p_b or ws_a or p_a or cjk_a)
        if ch == "_":
            return left and (not right or p_b or cjk_b), right and (not left or p_a or cjk_a)
        if ch == "*" and _ascii_alnum(before) and _ascii_alnum(after) and (
                j - i == 1 or _ascii_digit(before) or _ascii_digit(after)):
            return False, False
        return left, right

    # -- code spans
    def _closer_run(self, length, after):
        """Start of the first backtick run of exactly `length` at or after
        `after`, from the line's runs, or -1."""
        if self.backticks is None:
            runs = {}
            s, i, hi = self.s, self.lo, self.hi
            while i < hi:
                if s[i] == "`":
                    j = i
                    while j < hi and s[j] == "`":
                        j += 1
                    runs.setdefault(j - i, [[], 0])[0].append(i)
                    i = j
                else:
                    i += 1
            self.backticks = runs
        entry = self.backticks.get(length)
        if entry is None:
            return -1
        starts, k = entry
        while k < len(starts) and starts[k] < after:
            k += 1
        entry[1] = k
        return starts[k] if k < len(starts) else -1

    # -- links
    def _tables(self):
        """Per-line lookups for link destinations, built once in linear time:
        next index of each of < > " ' ), next non-blank index, end of the run
        of non-blank characters, and the first unbalanced `)` from each index
        within that run (or the run's end)."""
        if self.link_tables is not None:
            return self.link_tables
        s, lo, hi = self.s, self.lo, self.hi
        n = hi - lo
        nxt = {c: [hi] * (n + 1) for c in "<>\"')"}
        nonblank = [hi] * (n + 1)
        run_end = [hi] * (n + 1)
        drop = [hi] * (n + 1)
        for k in range(n - 1, -1, -1):
            c = s[lo + k]
            for key, arr in nxt.items():
                arr[k] = lo + k if c == key else arr[k + 1]
            stop = c in " \t" or ord(c) < 0x20 or ord(c) == 0x7F
            nonblank[k] = nonblank[k + 1] if c in " \t" else lo + k
            run_end[k] = lo + k if stop else run_end[k + 1]
        # Depth before each index within its run, then for each index the
        # nearest `)` to its right in the same run that brings the depth below
        # the depth at that index.
        depth = [0] * (n + 1)
        k = 0
        while k < n:
            if run_end[k] == lo + k:
                k += 1
                continue
            start = k
            d = 0
            while k < n and run_end[k] != lo + k:
                depth[k] = d
                c = s[lo + k]
                d += 1 if c == "(" else -1 if c == ")" else 0
                k += 1
            nearest = {}
            end_run = k
            for m in range(end_run - 1, start - 1, -1):
                if s[lo + m] == ")":
                    nearest[depth[m] - 1] = lo + m
                drop[m] = nearest.get(depth[m] - 1, lo + end_run)
        self.link_tables = (nxt, nonblank, run_end, drop)
        return self.link_tables

    def _link_tail(self, p):
        """Parse `(destination "title")` after the `]` at p: (destination, end
        after `)`) or None."""
        s, lo, hi = self.s, self.lo, self.hi
        if p + 1 >= hi or s[p + 1] != "(":
            return None
        nxt, nonblank, run_end, drop = self._tables()
        i = nonblank[p + 2 - lo] if p + 2 < hi else hi
        if i >= hi:
            return None
        if s[i] == ")":
            return "", i + 1
        if s[i] == "<":
            gt = nxt[">"][i + 1 - lo]
            if gt >= hi or nxt["<"][i + 1 - lo] < gt:
                return None
            dest, j = s[i + 1:gt], gt + 1
        else:
            j = min(drop[i - lo], run_end[i - lo])
            if j == i:
                return None
            dest = s[i:j]
        if j < hi and s[j] == ")":
            return dest, j + 1
        if j >= hi or s[j] not in " \t":
            return None
        j = nonblank[j - lo]
        if j >= hi:
            return None
        if s[j] in "\"'(":
            close = nxt[")" if s[j] == "(" else s[j]][j + 1 - lo] if j + 1 < hi else hi
            if close >= hi:
                return None
            j = nonblank[close + 1 - lo] if close + 1 < hi else hi
            if j >= hi:
                return None
        return (dest, j + 1) if s[j] == ")" else None

    # -- bare URLs
    def _url_end(self, i):
        """End of the bare URL starting at i, or -1."""
        s, hi = self.s, self.hi
        if s.startswith("https://", i, hi):
            k = i + 8
        elif s.startswith("http://", i, hi):
            k = i + 7
        elif s.startswith("www.", i, hi):
            k = i + 4
        else:
            return -1
        if k >= hi or not _ascii_alnum(s[k]):
            return -1
        before = self._before(i)
        if before is not None and not is_whitespace(before) and before not in "*_~([\"'":
            return -1
        j = k
        while j < hi and not is_whitespace(s[j]) and s[j] not in "<>[]`":
            j += 1
        opens = closes = 0
        for m in range(i, j):
            if s[m] == "(":
                opens += 1
            elif s[m] == ")":
                closes += 1
        while j > k:
            c = s[j - 1]
            if c in "?!.,:*_~'\"":
                j -= 1
            elif c == ")" and closes > opens:
                closes -= 1
                j -= 1
            else:
                break
        return j

    # -- the scan
    def run(self):
        s, hi = self.s, self.hi
        brackets = []  # [pos, image, delimiter bottom id]
        link_floor = 0  # `[` openers below this index may not form a link
        i = self.lo
        while i < hi:
            c = s[i]
            if c == "\\":
                if i + 1 < hi and s[i + 1] in ASCII_PUNCTUATION:
                    if s[i + 1] in ESCAPABLE:
                        self.edits.append((i, i + 1, "", "escape"))
                    i += 2
                else:
                    i += 1
                continue
            if c == "`":
                j = i
                while j < hi and s[j] == "`":
                    j += 1
                k = j - i
                close = self._closer_run(k, j)
                if close < 0:
                    i = j
                    continue
                a, b = j, close
                if b - a >= 2 and s[a] == " " and s[b - 1] == " " and s[a:b].strip(" "):
                    a, b = a + 1, b - 1
                self.edits.append((i, a, "", "code"))
                self.edits.append((b, close + k, "", "code"))
                i = close + k
                continue
            if c == "<":
                end = self._angle(i)
                if end > 0:
                    i = end
                    continue
                i += 1
                continue
            if c in "*_~":
                j = i
                while j < hi and s[j] == c:
                    j += 1
                if c != "~" or j - i == 2:
                    can_open, can_close = self._flanking(c, i, j)
                    if can_open or can_close:
                        self._push(_Delim(c, i, j - i, can_open, can_close, self.next_id))
                        self.next_id += 1
                i = j
                continue
            if c == "!" and i + 1 < hi and s[i + 1] == "[":
                brackets.append([i, True, self._bottom()])
                i += 2
                continue
            if c == "[":
                brackets.append([i, False, self._bottom()])
                i += 1
                continue
            if c == "]":
                if not brackets:
                    i += 1
                    continue
                pos, image, bottom = brackets[-1]
                if not image and len(brackets) - 1 < link_floor:
                    brackets.pop()
                    link_floor = min(link_floor, len(brackets))
                    i += 1
                    continue
                tail = self._link_tail(i)
                brackets.pop()
                link_floor = min(link_floor, len(brackets))
                if tail is None:
                    i += 1
                    continue
                dest, end = tail
                self._emphasis(bottom)
                text_start = pos + (2 if image else 1)
                text = s[text_start:i]
                kind = "image" if image else "link"
                if dest == "" or text == dest:
                    suffix = ""
                elif text == "":
                    suffix = dest
                else:
                    suffix = f" ({dest})"
                self.edits.append((pos, text_start, "", kind))
                self.edits.append((i, end, suffix, kind))
                if not image:
                    link_floor = len(brackets)
                i = end
                continue
            if c in "hw":
                end = self._url_end(i)
                if end > 0:
                    i = end
                    continue
            i += 1
        self._emphasis(-1)

    def _bottom(self):
        return self.tail.id if self.tail is not None else -1

    def _angle(self, i):
        """An autolink (recorded) or an HTML tag at the `<` at i: the index
        after its `>`, else 0. Scans stop at the next `<`, so the total is
        linear."""
        s, hi = self.s, self.hi
        j = i + 1
        if j < hi and _ascii_letter(s[j]):
            k = j + 1
            while k < hi and k - j < 32 and (_ascii_alnum(s[k]) or s[k] in "+.-"):
                k += 1
            if k < hi and s[k] == ":" and k - j >= 2:
                m = k + 1
                while m < hi and s[m] not in " <>" and 0x20 <= ord(s[m]) != 0x7F:
                    m += 1
                if m < hi and s[m] == ">":
                    self.edits.append((i, i + 1, "", "autolink"))
                    self.edits.append((m, m + 1, "", "autolink"))
                    return m + 1
        if j < hi and s[j] == "/":
            j += 1
        if j < hi and _ascii_letter(s[j]):
            m = j + 1
            while m < hi and s[m] not in "<>":
                m += 1
            if m < hi and s[m] == ">":
                return m + 1
        return 0


# --------------------------------------------------------------- blocks ----

def _edits(text):
    """Every mark in text as (start, stop, replacement, kind), in text order."""
    s = text
    lines = _lines(s)
    edits = []
    removed = [False] * len(lines)
    whole = []  # (line index, kind, also remove the next line)
    fence = None  # (char, length, quote depth)
    in_table = False
    prev_text_depth = -1  # quote depth of the previous paragraph line, else -1
    k = 0
    while k < len(lines):
        start, bend, _ = lines[k]
        if fence is not None:
            markers, p = _quote_markers(s, start, bend, fence[2])
            if len(markers) == fence[2]:
                if _fence_close(s, p, bend, fence[:2]):
                    removed[k] = True
                    whole.append((k, "fence", False))
                    fence = None
                else:
                    edits.extend((a, b, "", "quote") for a, b in markers)
                k += 1
                continue
            fence = None
        if in_table:
            if "|" in s[start:bend] and _skip_blanks(s, start, bend) < bend:
                k += 1
                continue
            in_table = False
        markers, p = _quote_markers(s, start, bend, None)
        depth = len(markers)
        quotes = [(a, b, "", "quote") for a, b in markers]
        if _skip_blanks(s, p, bend) == bend:
            edits.extend(quotes)
            prev_text_depth = -1
            k += 1
            continue
        if (depth == 0 and "|" in s[start:bend] and k + 1 < len(lines)
                and _delimiter_row(s, lines[k + 1][0], lines[k + 1][1])):
            in_table = True
            prev_text_depth = -1
            k += 1
            continue
        opened = _fence_open(s, p, bend)
        if opened is not None:
            fence = (opened[0], opened[1], depth)
            removed[k] = True
            whole.append((k, "fence", False))
            prev_text_depth = -1
            k += 1
            continue
        if prev_text_depth == depth and _setext(s, p, bend):
            removed[k] = True
            whole.append((k, "heading", False))
            prev_text_depth = -1
            k += 1
            continue
        if _thematic(s, p, bend):
            removed[k] = True
            collapse = (k + 1 < len(lines) and lines[k + 1][0] == lines[k + 1][1]
                        and (k == 0 or lines[k - 1][0] == lines[k - 1][1]))
            if collapse:
                removed[k + 1] = True
            whole.append((k, "rule", collapse))
            prev_text_depth = -1
            k += 2 if collapse else 1
            continue
        # A heading's text, and the text after a quote marker inside it, is
        # read again as the start of a line, so that what the line becomes
        # never starts with a mark a second pass would find.
        prefix = list(quotes)
        hi = bend
        headed = False
        while True:
            heading = _atx(s, p, hi)
            if heading is not None:
                open_end, content_end = heading
                prefix.append((p, open_end, "", "heading"))
                if content_end < hi:
                    prefix.append((content_end, hi, "", "heading"))
                p, hi, headed = open_end, content_end, True
                continue
            inner, p2 = _quote_markers(s, p, hi, None)
            if headed and inner:
                prefix.extend((a, b, "", "quote") for a, b in inner)
                p = p2
                continue
            break
        if headed and _thematic(s, p, hi):
            removed[k] = True
            whole.append((k, "rule", False))
            prev_text_depth = -1
            k += 1
            continue
        edits.extend(prefix)
        bullet, is_item = _list_marker(s, p, hi)
        if bullet is not None:
            edits.append((bullet, bullet + 1, "-", "bullet"))
            _Inline(s, bullet + 1, hi, start, bend, edits).run()
        else:
            _Inline(s, p, hi, start, bend, edits).run()
        prev_text_depth = -1 if is_item or headed else depth
        k += 1
    last = len(lines) - 1
    for idx, kind, collapse in whole:
        start = lines[idx][0]
        stop = lines[idx + 1][2] if collapse else lines[idx][2]
        end_idx = idx + 1 if collapse else idx
        if end_idx == last and lines[end_idx][1] == lines[end_idx][2] and idx > 0 \
                and not removed[idx - 1]:
            start = lines[idx - 1][1]
        edits.append((start, stop, "", kind))
    edits.sort(key=lambda e: (e[0], e[1]))
    return edits


def _atx(s, p, bend):
    """(end of the opening marker, start of the closing sequence or bend)."""
    j = _skip_spaces(s, p, bend, 3)
    h = j
    while h < bend and s[h] == "#":
        h += 1
    if not 1 <= h - j <= 6 or (h < bend and s[h] not in " \t"):
        return None
    c = _skip_blanks(s, h, bend)
    e = bend
    while e > c and s[e - 1] in " \t":
        e -= 1
    m = e
    while m > c and s[m - 1] == "#":
        m -= 1
    if m < e and (m == c or s[m - 1] in " \t"):
        while m > c and s[m - 1] in " \t":
            m -= 1
        return c, m
    return c, bend


def _position_table(text):
    starts = [0]
    i = text.find("\n")
    while i >= 0:
        starts.append(i + 1)
        i = text.find("\n", i + 1)
    return starts


def _report(text, edits):
    starts = _position_table(text)
    findings = []
    counts = {kind: 0 for kind in KINDS}
    for a, b, rep, kind in edits:
        line = bisect.bisect_right(starts, a)
        findings.append({"kind": kind, "line": line, "column": a - starts[line - 1] + 1,
                         "length": b - a, "replacement": rep})
        counts[kind] += 1
    return findings, counts


def find_markdown(text):
    """Every Markdown mark in text. Changes nothing."""
    findings, counts = _report(text, _edits(text))
    return {"findings": findings, "counts": counts}


def strip_markdown(text):
    """text without its Markdown marks, with the findings of find_markdown()."""
    edits = _edits(text)
    out = []
    at = 0
    for a, b, rep, _ in edits:
        out.append(text[at:a])
        out.append(rep)
        at = b
    out.append(text[at:])
    findings, counts = _report(text, edits)
    return {"text": "".join(out), "findings": findings, "counts": counts}


def level_strips_markdown(level):
    """Whether a cleaning level turns the Markdown pass on (LEVELS)."""
    return MARKDOWN_BY_LEVEL[level]


def is_markdown_file(name):
    """Whether a file name ends in one of MARKDOWN_FILE_SUFFIXES, in any case."""
    return name is not None and name.lower().endswith(MARKDOWN_FILE_SUFFIXES)


def clean_with_markdown(text, args, markdown=True, name=None, markdown_files=False):
    """The existing clean, then strip_markdown() of its output when the pass is
    on: the one place the two passes are composed.

    markdown        whether the pass is on (a level's MARKDOWN_BY_LEVEL, or
                    the individual switch)
    name            the file the text came from, if any
    markdown_files  also strip a file whose name says it is Markdown; only a
                    caller that asked for the pass by name sets it

    Returns {"text": the final text, "clean": the cleaned text before the
    pass, "markdown": strip_markdown()'s result (positions in "clean") or
    None, "markdown_pass": one of MARKDOWN_PASSES}. "kept-markdown-file" means
    the pass was on and was not run because name is a Markdown file; a caller
    tells the person so.
    """
    import strip_invisible
    cleaned = strip_invisible.clean(text, args)
    if not markdown:
        return {"text": cleaned, "clean": cleaned, "markdown": None, "markdown_pass": "off"}
    if is_markdown_file(name) and not markdown_files:
        return {"text": cleaned, "clean": cleaned, "markdown": None,
                "markdown_pass": "kept-markdown-file"}
    result = strip_markdown(cleaned)
    return {"text": result["text"], "clean": cleaned, "markdown": result, "markdown_pass": "ran"}


# ----------------------------------------------------------------- CLI ----

def main(argv=None):
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="*", help="files to read (default: stdin)")
    p.add_argument("--find", action="store_true", help="list the marks; change nothing")
    p.add_argument("--json", action="store_true", help="print strip_markdown() as JSON")
    args = p.parse_args(argv)

    from strip_invisible import for_terminal

    status = 0
    for path in args.files or [None]:
        label = path or "<stdin>"
        if path is None:
            text = sys.stdin.read()
        else:
            try:
                with open(path, encoding="utf-8", newline="") as f:
                    text = f.read()
            except (UnicodeDecodeError, OSError) as e:
                print(f"{for_terminal(label)}: {for_terminal(str(e))}", file=sys.stderr)
                status = 1
                continue
        result = strip_markdown(text)
        if args.json:
            print(json.dumps(result, indent=1, ensure_ascii=False))
        elif args.find:
            for f in result["findings"]:
                rep = f" -> {for_terminal(repr(f['replacement']))}" if f["replacement"] else ""
                print(f"{for_terminal(label)}:{f['line']}:{f['column']}: {f['kind']} "
                      f"({f['length']}){rep}")
            total = len(result["findings"])
            print(f"{for_terminal(label)}: {total} Markdown mark{'s' if total != 1 else ''}",
                  file=sys.stderr)
        else:
            sys.stdout.write(result["text"])
    return status


if __name__ == "__main__":
    sys.exit(main())
