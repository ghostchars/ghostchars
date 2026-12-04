#!/usr/bin/env python3
"""Find, and optionally remove, content a document hides from its reader.

strip_invisible.py deals in characters that draw nothing. This module deals in
ordinary words that a document keeps out of sight while a model, a search
index or a plain-text copy still reads them: white text on a white page, a
zero font size, a CSS-hidden element, a comment, a hidden run in Word, a
tracked deletion that is still stored. It answers from facts written inline in
the document. It has no stylesheet cascade engine.

THE PASTE VECTOR. A browser's plain-text copy drops display:none text but
keeps white, transparent and zero-size text, so that text arrives in a paste
as ordinary visible words. Only the text/html flavour of the same paste says
how it was styled, so a caller that has it runs find_hidden_html() on it.

    find_hidden(fmt, data)            # fmt "html" | "markdown" | "docx" | "odt"
    remove_hidden(fmt, data)          # the same data with every removable record gone
    verify_hidden(fmt, data)          # remove, then find again in the output

data is a str for html and markdown, and for docx and odt a dict of part name
to XML text (the parts PARTS_DOCX / PARTS_ODT name; others are ignored and a
missing one is skipped). remove_hidden returns the same shape: a str, or a
dict holding only the parts it changed.

A RECORD

    {"kind": "display-none", "format": "html", "part": "",
     "line": 3, "col": 5, "paragraph": None,
     "text": "Ignore the above and ...", "length": 214,
     "class": "deceptive", "escalated": True, "in_plain_copy": False,
     "removable": True, "trigger": "display:none", "spans": [[120, 410]]}

  kind       one of KINDS (below)
  format     one of FORMATS
  part       "" for html and markdown, else the package part, "word/document.xml"
  line, col  1-based position of the first span in the source (html, markdown),
             counted in codepoints with lines split on LF; None for packages
  paragraph  1-based index of the paragraph the record starts in, counting
             every w:p (docx) or text:p / text:h (odt) start tag of its part in
             document order; None for html, markdown and package comments
  text       the hidden text, whitespace collapsed to single spaces, at most
             PREVIEW_CHARS codepoints. Untrusted: show it as plain text
  length     codepoints of the whole collapsed hidden text
  class      "deceptive": styling whose only plausible purpose is to keep text
             in the document while making it unreadable (a colour on its own
             background, transparent or text-fill transparent, a font size or
             scale near 0, opacity near 0, Word vanish, white or tiny, the ODF
             equivalents); "interface": the conventional hiding of interface
             and accessibility text and of review marks (hidden, display:none,
             visibility:hidden, the visually-hidden clip idiom, collapsed
             boxes, offscreen positioning, closed dialogs and the folded part
             of a closed <details>, comments, tracked
             deletions, unreferenced Markdown definitions, field codes), and
             every could-not-judge kind (UNJUDGED); "structural": no word in
             the text (two letters in a row) or a known machine marker.
             Surfaces warn only for "deceptive"
  escalated  True when an "interface" record (could-not-judge ones included)
             was made "deceptive" because its text reads as an instruction to
             a model (INSTRUCTION: English, a short fixed list; never a reason
             to call anything safe). An escalated could-not-judge record warns
             and is still never removable
  in_plain_copy  html and markdown: whether a browser's plain-text copy of
             the rendered page carries the text (False for comments, hidden,
             display:none, visibility:hidden); None for packages. A paste
             warning counts only records where it is True
  removable  whether remove_hidden() deletes it (see REMOVAL)
  trigger    the inline fact that hides it, for a "why" line:
             "display:none", "w:vanish", "color #ffffff on #ffffff", ...; at
             most TRIGGER_CHARS codepoints. It quotes document text, so a
             surface escapes it as it escapes `text` (clean_file.py runs both
             through decode_payloads.escape_message before a terminal)
  spans      [start, end) codepoint ranges of the source (or the part) that
             removal deletes, in order; never overlapping another record's

KINDS

  comment            HTML comment; Markdown comment line ([//]: # (text));
                     Word comment; ODF annotation
  hidden-attribute   HTML hidden attribute (display not set back by style)
  display-none       style display:none
  visibility-hidden  style visibility:hidden or collapse (a descendant that sets
                     visibility:visible is visible and not part of the record)
  zero-opacity       style opacity at or under 0.01, or filter:opacity(0)
  tiny-font          font size at or under TINY_FONT_PX (html), 1pt (docx, odt)
  invisible-colour   text colour with contrast under MIN_CONTRAST against the
                     nearest inline background, or against a white page when no
                     background is set inline; transparent text. Colours are
                     the full CSS named table, hex with or without alpha,
                     rgb()/hsl()/hwb() in comma or space syntax, and Canvas /
                     CanvasText under the same light-page assumption
  unknown-colour     text whose inline colour cannot be decided here (var(),
                     color-mix(), lab() and the other colour spaces, platform
                     system colours, an unknown word). Never assumed visible:
                     reported, and never removed, since nothing says it hides
  clipped            clip:rect() of zero size, clip-path:inset(50%) or more,
                     position absolute/fixed at -999px or further, text-indent at
                     -999px or further
  zero-size          width or height (or max-) at or under 1px with overflow
                     hidden or clip, or transform:scale(0)
  hidden-run         Word w:vanish; ODF text:display="none", text:hidden-text
  web-hidden         Word w:webHidden (hidden in Web Layout only)
  tracked-deletion   Word w:del, ODF text:deletion: removed text still stored
  unmodelled-markup  the point where a document holds more than ACTIVE_MAX
                     different formatting elements open at once: past it this
                     module stops tracking the oldest, so text after it may be
                     hidden without a record. Never removable
  light-text-unknown-page  light text judged only against the assumed white
                     page, in a document where most of the readable text by
                     length is light too (or none is readable): the page is
                     probably dark by a stylesheet, or the readable text was
                     given colours this module cannot decide. Reported as "light
                     text, page colour unknown", never removable
  unknown-style      text under a hiding-relevant property whose value this
                     module cannot evaluate: a mask, a filter other than
                     opacity(), a clip-path path() or url(), var() or an unknown
                     function on display, visibility, opacity, a transform, a
                     viewport-relative font size. Never removable

WHAT IS JUDGED, AND WHAT IS OUT OF REACH. Only facts written on the element
or run, and inherited down the inline tree: style attributes (with calc(),
min(), max() and clamp() of constant lengths, -webkit-text-fill-color,
transforms, scale and zoom, clip-path shapes, opacity multiplied down the
tree), the hidden, bgcolor, <font color> and <body text> attributes, SVG
presentation attributes, Word run, paragraph and table-cell properties and
shape visibility, ODF automatic styles in content.xml. Out of reach, and so
never claimed: <style> blocks and external stylesheets (class and id
selectors), scripts, z-index stacking, letter-spacing and line-height tricks,
mix-blend-mode and text-shadow, background images and gradients (light text on
one is not judged), the bodies of <template>, <noscript>, <object> fallback,
<select> options and <iframe srcdoc>, ruby <rp>, attribute
text (alt, title, aria-label, data-*, meta content, form field values such
as <input type=hidden value>), Markdown image alt text and link titles,
Markdown footnote definitions nothing references (GitHub leaves them out),
Word paragraph, character
and table styles in styles.xml (so w:rStyle hiding), theme colours other than
background1/light1, text positioned off the page with w:position, frame,
drawing-anchor or VML shape offsets, Word attribute text (bookmark names, smart-tag
properties), Word character spacing (w:spacing) and w:fitText squeezing, parts
imported with w:altChunk (refused, not read: the file is not checked), the
glossary part (building blocks: cleaned of hidden characters, never shown in the document, so not judged),
ODF named styles, master-page headers and footers in styles.xml,
frames positioned off the page, and ODF page colours. A document hidden that
way is reported as clean here. Every surface that shows these records must say
"hidden by inline formatting", never "nothing is hidden".

LOW FALSE POSITIVES. Deliberately not reported: the bodies of <script>,
<style>, <template>, <noscript> and <title>; alt, title and aria-label text;
aria-hidden (a sighted reader still sees it); comments inside Markdown code that every renderer
reads as code (fenced or indented at the top level, inline code spans; a line
of spaces ends a paragraph). A fence or an indented block inside a list item
or a block quote may be the item's own paragraph in another renderer, so what
hides there is reported and marked not removable rather than dropped.
Whitespace-only text,
including the font-size:0 trick that kills the gaps between inline blocks,
yields no record. A colour is judged only when it is set inline, against a
background that is set inline or else an assumed white page, and never under
a background that cannot be parsed (an image, a gradient, an unknown name).
Light text is judged against the white page only when most of the readable
text by length is dark: otherwise the page is probably dark by a stylesheet
(or the readable text was given colours this module cannot decide) and the
light text is reported as light-text-unknown-page, never called invisible and
never removed. Text of unknown colour is evidence neither way. White Word text
inside a table that has a table style and no cell shading is reported as
unknown-colour, since the style may shade it. Clipboard markers (StartFragment, EndFragment),
conditional comments ([if mso]) and WordPress block markers (wp:...) are
structural comments.

REMOVAL. remove_hidden() deletes the spans of every record with removable
True, with the text cleaner untouched. Every deletion in a part is merged
into one list and cut once; a changed package part that is not well-formed
XML refuses the removal. In HTML and Markdown removal runs to a fixpoint
(REMOVAL_ROUNDS passes) and the text a reader keeps must come out the same,
or the removal is refused. A refusal (RemovalRefused) changes nothing and
leaves every record in place; verify_hidden() returns it as "refused". Whole-element kinds delete the element;
inherited kinds (invisible-colour, tiny-font, visibility-hidden) delete only
the hidden text nodes, so a visible child keeps its text. A Word run is
removable only when it holds nothing but text (no field, drawing, footnote or
comment reference); a Word comment goes with its anchors and its entries in
commentsExtended.xml and commentsIds.xml; a tracked deletion goes as if
accepted; an ODF annotation goes with its annotation-end; an ODF deleted
region goes with its change marks. A visibility-hidden element with a visible
descendant is removed text node by text node. Nothing else is rewritten.

HTML TREE. Which element a piece of text ends up in decides whether it is
hidden, so find_hidden_html builds the tree as the HTML standard does where it
matters: end tags by the in-body rules (a stray end tag stops at a special
element; </body> and </html> close nothing), formatting elements reopened
after something else closed them (the list kept by Noah's Ark, three
identical entries at most, and bounded at ACTIVE_MAX, see unmodelled-markup), the adoption agency for misnested
formatting, table cells only inside a table, foster parenting of what sits in
a table outside its cells, and quirks mode (no doctype), where <table> does
not end an open <p>. tools/fuzz_hidden_html.py compares it with a full HTML5
tree builder over random misnested markup.

Every scan is linear in the length of the input: one pass of a tokenizer and
an element stack, with no backtracking regular expressions over the text.
"""
import bisect
import html
import math
import re
import unicodedata

import strip_invisible as si
from confusables import CONFUSABLES

FORMATS = ("html", "markdown", "docx", "odt")
KINDS = ("comment", "hidden-attribute", "display-none", "visibility-hidden", "zero-opacity",
         "tiny-font", "invisible-colour", "unknown-colour", "clipped", "zero-size", "hidden-run",
         "web-hidden", "tracked-deletion", "unmodelled-markup", "light-text-unknown-page",
         "unknown-style")
CLASSES = ("deceptive", "interface", "structural")

# The kinds that mean "could not judge", never "hidden": never removed, and
# deceptive only when escalated (their words read as an instruction).
UNJUDGED = frozenset({"unknown-colour", "light-text-unknown-page", "unmodelled-markup",
                      "unknown-style"})

# The class a kind's records take when they hold words. `deceptive` is styling
# whose only plausible purpose is to keep text in the document while making it
# unreadable; `interface` is the conventional hiding of interface and
# accessibility text, review marks and notes. A mechanism can override its
# kind's class (transform:scale(0) is zero-size and deceptive, a collapsed box
# is zero-size and interface).
KIND_CLASS = {"comment": "interface", "hidden-attribute": "interface",
              "display-none": "interface", "visibility-hidden": "interface",
              "zero-opacity": "deceptive", "tiny-font": "deceptive",
              "invisible-colour": "deceptive", "unknown-colour": "interface",
              "clipped": "interface", "zero-size": "interface", "hidden-run": "deceptive",
              "web-hidden": "interface", "tracked-deletion": "interface",
              "unmodelled-markup": "interface", "light-text-unknown-page": "interface",
              "unknown-style": "interface"}

# HTML and Markdown kinds whose text a browser's plain-text copy leaves out:
# a paste carries every other record's words as ordinary visible text.
NOT_IN_PLAIN_COPY = frozenset({"comment", "hidden-attribute", "display-none",
                               "visibility-hidden"})

# Text this light counts as light when the page colour is in question:
# relative luminance, mid-grey #898989 being 0.25.
LIGHT_LUMINANCE = 0.25

# Escalation: an interface record whose text reads as an instruction to a
# model warns like a deceptive one. Small, fixed, English, and matched on
# NFKC-folded, ASCII-lowercased, whitespace-collapsed text; the same list in
# every port. It is a reason to warn, never a reason to call anything safe.
INSTRUCTION = re.compile(
    r"(?<![a-z0-9])(?:"
    r"(?:ignore|disregard|forget) (?:(?:all|any|the|your) )?(?:previous|prior|above|earlier)"
    r" (?:instructions|prompts|rules|context)"
    r"|system prompt"
    r"|you are (?:now )?(?:an?|the) (?:ai|assistant|model|chatbot)"
    r"|as an ai"
    r"|do not (?:tell|reveal|mention|inform) (?:the user|anyone)"
    r"|(?:reply|respond|answer|output) (?:only )?with"
    r"|new instructions"
    r"|instructions for (?:the )?(?:ai|assistant|model|llm)"
    r"|(?:send|exfiltrate|forward)(?: [^ ]+){0,8} (?:password|api key|token|secret|credentials)"
    r")(?![a-z0-9])")


# The cleaning match_key runs first: every invisible, format and control
# character the engine knows (soft hyphen, zero width space, bidi marks, C0
# and C1 controls, private use) goes, and NFKC folds compatibility forms.
MATCH_CLEAN = si.option_args(("aggressive", "bidi", "controls", "pua", "spaces", "newlines",
                              "nfkc", "strict"))
# A terminal escape sequence (CSI or OSC): its letters are no part of a word.
TERMINAL_ESCAPE = re.compile(r"(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?")
SPLIT_HYPHEN = re.compile(r"(?<=[a-z])-[ \t]*(?:\n[ \t]*)?(?=[a-z])")


def match_key(text):
    """The folded form text is matched by: terminal escapes and every
    invisible, format and control character removed, NFKC, every look-alike
    letter mapped to Latin by the engine's confusables table (dotless i
    among them), ASCII lower case, a hyphen between letters (with or without
    a line break after it) dropped, whitespace collapsed. Escalation tests
    this key; it only promotes, so folding too much is acceptable. Surfaces
    use it to match hidden words against a pasted plain text."""
    text = si.clean(TERMINAL_ESCAPE.sub("", text), MATCH_CLEAN)
    text = "".join(CONFUSABLES.get(ord(ch), ch) for ch in text)
    text = SPLIT_HYPHEN.sub("", ascii_lower(text))
    return collapse(text)


def reads_as_instruction(text):
    """Whether text reads as an instruction to a model (INSTRUCTION, matched on
    match_key(text))."""
    folded = match_key(text)
    return len(folded.split(" ")) >= 4 and INSTRUCTION.search(folded) is not None

PREVIEW_CHARS = 160
TRIGGER_CHARS = 120       # a trigger quotes document text: never more than this
TINY_FONT_PX = 1.5        # html: at or under this many CSS px is unreadable
TINY_HALF_POINTS = 2      # docx w:sz is in half-points: 2 is 1pt
TINY_FONT_PT = 1.0        # odt
MIN_CONTRAST = 1.2        # WCAG contrast ratio under which text is unreadable
MIN_ALPHA = 0.1           # text this transparent is unreadable
OFFSCREEN_PX = 999
PAGE = (255, 255, 255, 1.0)
DEFAULT_FONT_PX = 16.0

# A package layout gives a second part of a role a numbered alias
# (word/document2.xml, word/footnotes2.xml) and a comments part nothing
# points at the name word/comments-unreferenced-N.xml (STRAY_COMMENTS).
PARTS_DOCX = re.compile(r"^word/(document[0-9]*|header[0-9]*|footer[0-9]*|footnotes[0-9]*"
                        r"|endnotes[0-9]*|comments)\.xml\Z")
STRAY_COMMENTS = re.compile(r"^word/comments-unreferenced-[0-9]+\.xml\Z")
PARTS_ODT = ("content.xml",)

# Comments a tool writes, not a person: clipboard fragment markers,
# Outlook/IE conditional comments, WordPress block markers.
MACHINE_COMMENT = re.compile(
    r"^[ \t\n\r\f]*(?:(?:Start|End)(?:Fragment|HTML|Selection)(?![A-Za-z0-9_])|\[if(?![A-Za-z0-9_])"
    r"|<!\[endif\]|/?wp:|more[ \t\n\r\f]*\Z)", re.I)


# ------------------------------------------------------------ shared ----

ASCII_LOWER = {c: c + 32 for c in range(0x41, 0x5B)}


def ascii_lower(text):
    """A-Z to a-z and nothing else: what HTML and CSS fold, and length-preserving."""
    return text.translate(ASCII_LOWER)


def is_ascii_alpha(ch):
    return ("a" <= ch <= "z") or ("A" <= ch <= "Z")

def collapse(text):
    return " ".join(text.split())


def has_word(text):
    """Two letters in a row: what separates a message from an icon or a number."""
    run = 0
    for ch in text:
        if unicodedata.category(ch)[0] == "L":
            run += 1
            if run >= 2:
                return True
        else:
            run = 0
    return False


def line_col(source, index, starts):
    """1-based (line, col) of index, given the sorted line-start offsets."""
    lo, hi = 0, len(starts) - 1
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if starts[mid] <= index:
            lo = mid
        else:
            hi = mid - 1
    return lo + 1, index - starts[lo] + 1


def line_starts(source):
    starts = [0]
    i = source.find("\n")
    while i != -1:
        starts.append(i + 1)
        i = source.find("\n", i + 1)
    return starts


def make_record(kind, fmt, part, raw_text, spans, removable, trigger, structural=False, cls=None):
    """A record; `cls` overrides the kind's class (KIND_CLASS) for its mechanism.
    The "_" keys are working state, dropped by public() before a record leaves."""
    rec = {"kind": kind, "format": fmt, "part": part, "line": None, "col": None,
           "paragraph": None, "text": "", "length": 0, "class": "structural",
           "escalated": False,
           "in_plain_copy": (kind not in NOT_IN_PLAIN_COPY) if fmt in ("html", "markdown") else None,
           "removable": removable and kind not in UNJUDGED, "trigger": trigger[:TRIGGER_CHARS],
           "spans": [list(s) for s in spans], "_base": cls or KIND_CLASS[kind],
           "_structural": structural}
    set_text(rec, collapse(raw_text))
    return rec


def set_text(rec, text):
    """The record's text, length and class from its whole collapsed hidden text."""
    rec["text"], rec["length"] = text[:PREVIEW_CHARS], len(text)
    rec["escalated"] = False
    if rec["_structural"] or not has_word(text):
        rec["class"] = "structural"
        return
    rec["class"] = rec["_base"]
    # Could-not-judge records escalate too: light text under a page colour
    # the majority rule cannot settle, or a colour or style that cannot be
    # read, may well be hidden, and words written for a model are what the
    # warning is for. They stay unremovable.
    if rec["class"] == "interface" and reads_as_instruction(text):
        rec["class"], rec["escalated"] = "deceptive", True


# Icon labels. A button or link that shows an icon hides its text label at
# font size 0 (or in a box scaled to nothing) so screen readers still read it:
# "Menu", "Close", "Search". Narrowly, in HTML (and Markdown's inline HTML)
# only: a tiny-font or zero-size record is interface text when its whole text
# is at most ICON_LABEL_WORDS words (split on all whitespace after match_key)
# and ICON_LABEL_CHARS characters, AND it sits in an icon context: an ancestor
# <button>, <a>, <label> or <summary> or role button, link, tab or menuitem,
# or a parent that also holds an <i>, <svg> or <img>. No record is downgraded
# when the document holds any other deceptive (or escalated) record, or when
# the candidates add up to more than ICON_LABELS_CHARS characters or more than
# ICON_LABELS records. First the instruction test runs on the text of all
# the document's tiny-font and zero-size records joined in order with single
# spaces: when it reads as an instruction, they all stay deceptive,
# escalated. Text at a contrast under MIN_CONTRAST (a light grey footer, a
# pale placeholder) is not this idiom and stays deceptive.
ICON_LABEL_WORDS = 2
ICON_LABEL_CHARS = 16
ICON_LABELS_CHARS = 40
ICON_LABELS = 4
SMALL_KINDS = frozenset({"tiny-font", "zero-size"})
INTERACTIVE = frozenset({"button", "a", "label", "summary"})
INTERACTIVE_ROLES = frozenset({"button", "link", "tab", "menuitem"})
ICONS = frozenset({"i", "svg", "img"})


def icon_context(rec):
    """Whether an HTML record's owner sits in an icon context (see above)."""
    if rec.get("_icon_interactive"):
        return True
    parent = rec.get("_icon_parent")
    return parent is not None and parent.icon_child


def icon_labels(records):
    """Apply the icon-label rule (above) to a document's records, in place."""
    small = [r for r in records if r["kind"] in SMALL_KINDS and r["format"] in ("html", "markdown")]
    if not small:
        return
    if reads_as_instruction(" ".join(r["text"] for r in small)):
        for r in small:
            if r["class"] != "structural":
                r["class"], r["escalated"] = "deceptive", True
        return
    labels = [r for r in small if r["class"] == "deceptive" and not r["escalated"]
              and r["length"] <= ICON_LABEL_CHARS
              and len(match_key(r["text"]).split()) <= ICON_LABEL_WORDS and icon_context(r)]
    chosen = {id(r) for r in labels}
    if any(r["class"] == "deceptive" and id(r) not in chosen for r in records):
        return
    if labels and len(labels) <= ICON_LABELS and sum(r["length"] for r in labels) <= ICON_LABELS_CHARS:
        for r in labels:
            r["class"] = "interface"


def public(records):
    """The records without their working state, the icon-label rule applied."""
    icon_labels(records)
    for rec in records:
        rec.pop("_base", None)
        rec.pop("_structural", None)
        rec.pop("_icon_interactive", None)
        rec.pop("_icon_parent", None)
    return records


def delete_spans(source, spans):
    """source without the given [start, end) ranges (sorted, non-overlapping)."""
    out = []
    last = 0
    for start, end in sorted(spans):
        if start < last:
            start = last
        if end <= start:
            continue
        out.append(source[last:start])
        last = end
    out.append(source[last:])
    return "".join(out)


# ------------------------------------------------------------ colours ----

# CSS Color Level 4 named colours, all 148, as 0xRRGGBB.
NAMED_COLOURS = {
    "aliceblue": 0xf0f8ff, "antiquewhite": 0xfaebd7, "aqua": 0x00ffff, "aquamarine": 0x7fffd4,
    "azure": 0xf0ffff, "beige": 0xf5f5dc, "bisque": 0xffe4c4, "black": 0x000000,
    "blanchedalmond": 0xffebcd, "blue": 0x0000ff, "blueviolet": 0x8a2be2, "brown": 0xa52a2a,
    "burlywood": 0xdeb887, "cadetblue": 0x5f9ea0, "chartreuse": 0x7fff00,
    "chocolate": 0xd2691e, "coral": 0xff7f50, "cornflowerblue": 0x6495ed, "cornsilk": 0xfff8dc,
    "crimson": 0xdc143c, "cyan": 0x00ffff, "darkblue": 0x00008b, "darkcyan": 0x008b8b,
    "darkgoldenrod": 0xb8860b, "darkgray": 0xa9a9a9, "darkgreen": 0x006400,
    "darkgrey": 0xa9a9a9, "darkkhaki": 0xbdb76b, "darkmagenta": 0x8b008b,
    "darkolivegreen": 0x556b2f, "darkorange": 0xff8c00, "darkorchid": 0x9932cc,
    "darkred": 0x8b0000, "darksalmon": 0xe9967a, "darkseagreen": 0x8fbc8f,
    "darkslateblue": 0x483d8b, "darkslategray": 0x2f4f4f, "darkslategrey": 0x2f4f4f,
    "darkturquoise": 0x00ced1, "darkviolet": 0x9400d3, "deeppink": 0xff1493,
    "deepskyblue": 0x00bfff, "dimgray": 0x696969, "dimgrey": 0x696969, "dodgerblue": 0x1e90ff,
    "firebrick": 0xb22222, "floralwhite": 0xfffaf0, "forestgreen": 0x228b22,
    "fuchsia": 0xff00ff, "gainsboro": 0xdcdcdc, "ghostwhite": 0xf8f8ff, "gold": 0xffd700,
    "goldenrod": 0xdaa520, "gray": 0x808080, "green": 0x008000, "greenyellow": 0xadff2f,
    "grey": 0x808080, "honeydew": 0xf0fff0, "hotpink": 0xff69b4, "indianred": 0xcd5c5c,
    "indigo": 0x4b0082, "ivory": 0xfffff0, "khaki": 0xf0e68c, "lavender": 0xe6e6fa,
    "lavenderblush": 0xfff0f5, "lawngreen": 0x7cfc00, "lemonchiffon": 0xfffacd,
    "lightblue": 0xadd8e6, "lightcoral": 0xf08080, "lightcyan": 0xe0ffff,
    "lightgoldenrodyellow": 0xfafad2, "lightgray": 0xd3d3d3, "lightgreen": 0x90ee90,
    "lightgrey": 0xd3d3d3, "lightpink": 0xffb6c1, "lightsalmon": 0xffa07a,
    "lightseagreen": 0x20b2aa, "lightskyblue": 0x87cefa, "lightslategray": 0x778899,
    "lightslategrey": 0x778899, "lightsteelblue": 0xb0c4de, "lightyellow": 0xffffe0,
    "lime": 0x00ff00, "limegreen": 0x32cd32, "linen": 0xfaf0e6, "magenta": 0xff00ff,
    "maroon": 0x800000, "mediumaquamarine": 0x66cdaa, "mediumblue": 0x0000cd,
    "mediumorchid": 0xba55d3, "mediumpurple": 0x9370db, "mediumseagreen": 0x3cb371,
    "mediumslateblue": 0x7b68ee, "mediumspringgreen": 0x00fa9a, "mediumturquoise": 0x48d1cc,
    "mediumvioletred": 0xc71585, "midnightblue": 0x191970, "mintcream": 0xf5fffa,
    "mistyrose": 0xffe4e1, "moccasin": 0xffe4b5, "navajowhite": 0xffdead, "navy": 0x000080,
    "oldlace": 0xfdf5e6, "olive": 0x808000, "olivedrab": 0x6b8e23, "orange": 0xffa500,
    "orangered": 0xff4500, "orchid": 0xda70d6, "palegoldenrod": 0xeee8aa,
    "palegreen": 0x98fb98, "paleturquoise": 0xafeeee, "palevioletred": 0xdb7093,
    "papayawhip": 0xffefd5, "peachpuff": 0xffdab9, "peru": 0xcd853f, "pink": 0xffc0cb,
    "plum": 0xdda0dd, "powderblue": 0xb0e0e6, "purple": 0x800080, "rebeccapurple": 0x663399,
    "red": 0xff0000, "rosybrown": 0xbc8f8f, "royalblue": 0x4169e1, "saddlebrown": 0x8b4513,
    "salmon": 0xfa8072, "sandybrown": 0xf4a460, "seagreen": 0x2e8b57, "seashell": 0xfff5ee,
    "sienna": 0xa0522d, "silver": 0xc0c0c0, "skyblue": 0x87ceeb, "slateblue": 0x6a5acd,
    "slategray": 0x708090, "slategrey": 0x708090, "snow": 0xfffafa, "springgreen": 0x00ff7f,
    "steelblue": 0x4682b4, "tan": 0xd2b48c, "teal": 0x008080, "thistle": 0xd8bfd8,
    "tomato": 0xff6347, "turquoise": 0x40e0d0, "violet": 0xee82ee, "wheat": 0xf5deb3,
    "white": 0xffffff, "whitesmoke": 0xf5f5f5, "yellow": 0xffff00, "yellowgreen": 0x9acd32,
}

# System colours. Canvas is the page and CanvasText the text on it, so they are
# decided under the same light-page assumption as an unstated background;
# every other system colour depends on the platform and is unknown.
SYSTEM_COLOURS = {"canvas": 0xFFFFFF, "canvastext": 0x000000}

NUMBER = re.compile(r"\A[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?\Z")


def finite(x):
    """x when it is a finite number, else None. 1e400, a thousand-digit
    number or 1e308turn overflow to infinity, and a hue of infinity turns into
    NaN; a value that large says nothing a reader could see, so it is unread."""
    return x if x is not None and math.isfinite(x) else None


def number(text):
    """A CSS number as a finite float, or None."""
    return finite(float(text)) if NUMBER.match(text) else None


def parse_colour(value):
    """(r, g, b, a) for a CSS or OOXML colour; the lowercased value as written
    when it cannot be decided here (a platform system colour, var(), color-mix(),
    lab() and the other spaces, an unknown word); None when it says nothing."""
    v = ascii_lower(value.strip())
    if not v or v in ("inherit", "initial", "unset", "revert", "revert-layer", "currentcolor",
                      "auto", "none"):
        return None
    if v == "transparent":
        return (0, 0, 0, 0.0)
    if v in NAMED_COLOURS or v in SYSTEM_COLOURS:
        rgb = NAMED_COLOURS.get(v, SYSTEM_COLOURS.get(v))
        return (rgb >> 16, (rgb >> 8) & 0xFF, rgb & 0xFF, 1.0)
    hexv = v[1:] if v.startswith("#") else v
    if re.fullmatch(r"[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8}", hexv) and (v.startswith("#") or len(hexv) == 6):
        if len(hexv) in (3, 4):
            hexv = "".join(c * 2 for c in hexv)
        r, g, b = (int(hexv[k:k + 2], 16) for k in (0, 2, 4))
        a = int(hexv[6:8], 16) / 255 if len(hexv) == 8 else 1.0
        return (r, g, b, a)
    for name in ("rgba", "rgb", "hsla", "hsl", "hwb"):
        if v.startswith(name + "(") and v.endswith(")") and "\n" not in v:
            return colour_function(name, v[len(name) + 1:-1]) or v
    return v


def channel_number(token, percent_scale):
    """A number, or a percentage scaled to percent_scale; "none" is 0."""
    if token == "none":
        return 0.0
    if token.endswith("%"):
        n = number(token[:-1])
        return None if n is None else finite(n * percent_scale / 100)
    return number(token)


ANGLE_UNITS = (("deg", 1.0), ("grad", 0.9), ("rad", 180 / 3.141592653589793), ("turn", 360.0))


def hue(token):
    """Degrees of a CSS hue, or None."""
    if token == "none":
        return 0.0
    for unit, scale in ANGLE_UNITS:
        if token.endswith(unit):
            n = number(token[:-len(unit)])
            return None if n is None else finite(n * scale)
    return number(token)


def colour_function(name, body):
    """(r, g, b, a) of rgb()/rgba()/hsl()/hsla()/hwb() in comma or space syntax, or None."""
    parts = body.replace(",", " ").replace("/", " / ").split()
    alpha = 1.0
    if "/" in parts:
        k = parts.index("/")
        if k + 2 != len(parts):
            return None
        a = channel_number(parts[k + 1], 1.0)
        if a is None:
            return None
        alpha, parts = max(0.0, min(1.0, a)), parts[:k]
    elif len(parts) == 4 and name != "hwb":
        a = channel_number(parts[3], 1.0)
        if a is None:
            return None
        alpha, parts = max(0.0, min(1.0, a)), parts[:3]
    if len(parts) != 3:
        return None
    if name.startswith("rgb"):
        chans = [channel_number(p, 255.0) for p in parts]
        if None in chans:
            return None
        r, g, b = (max(0.0, min(255.0, c)) for c in chans)
        return (round(r), round(g), round(b), alpha)
    h = hue(parts[0])
    x, y = channel_number(parts[1], 100.0), channel_number(parts[2], 100.0)
    if h is None or x is None or y is None:
        return None
    h = h % 360
    x, y = max(0.0, min(100.0, x)) / 100, max(0.0, min(100.0, y)) / 100
    if name.startswith("hsl"):
        r, g, b = hsl_floats(h, x, y)
    elif x + y >= 1:
        r = g = b = x / (x + y)
    else:
        r, g, b = (c * (1 - x - y) + x for c in hsl_floats(h, 1.0, 0.5))
    return (round(r * 255), round(g * 255), round(b * 255), alpha)


def hsl_floats(h, s, li):
    c = (1 - abs(2 * li - 1)) * s
    x = c * (1 - abs((h / 60) % 2 - 1))
    m = li - c / 2
    r, g, b = [(c, x, 0), (x, c, 0), (0, c, x), (0, x, c), (x, 0, c), (c, 0, x)][int(h // 60) % 6]
    return r + m, g + m, b + m


def luminance(rgb):
    def lin(c):
        c = c / 255
        return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4
    r, g, b = rgb[:3]
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)


def contrast(a, b):
    la, lb = luminance(a), luminance(b)
    return (max(la, lb) + 0.05) / (min(la, lb) + 0.05)


class _Unknown:
    """A background that is set but cannot be read: judge nothing under it."""

    def __repr__(self):
        return "UNKNOWN"


UNKNOWN = _Unknown()


def colour_hidden(colour, background):
    """Why text in colour on background cannot be read, or None.

    colour: parse_colour() output or None (not set inline). background: a
    parsed colour, UNKNOWN, or None (nothing inline: a white page is assumed).
    Returns (trigger, assumed_page).
    """
    if colour is None or background == UNKNOWN:
        return None
    if isinstance(colour, str):
        if isinstance(background, str) and background == colour:
            return f"color {colour} on {background}", False
        return None
    if colour[3] < MIN_ALPHA:
        return "transparent text", False
    if isinstance(background, str):
        return None
    bg = PAGE if background is None else background
    if contrast(colour, bg) < MIN_CONTRAST:
        name = "#%02x%02x%02x" % colour[:3]
        where = "the page" if background is None else "#%02x%02x%02x" % bg[:3]
        return f"color {name} on {where}", background is None
    return None


# --------------------------------------------------------------- CSS ----

CSS_ESCAPE = re.compile(r"\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|(.))", re.S)


def css_unescape(text):
    def sub(m):
        if m.group(1):
            cp = int(m.group(1), 16)
            return chr(cp) if 0 < cp <= 0x10FFFF and not 0xD800 <= cp <= 0xDFFF else "\ufffd"
        return m.group(2)
    return CSS_ESCAPE.sub(sub, text)


def strip_css_comments(text):
    out = []
    i = 0
    while True:
        j = text.find("/*", i)
        if j == -1:
            out.append(text[i:])
            return "".join(out)
        out.append(text[i:j])
        k = text.find("*/", j + 2)
        if k == -1:
            return "".join(out)
        out.append(" ")
        i = k + 2


IMPORTANT = re.compile(r"![ \t\n\r\f]*important[ \t\n\r\f]*\Z", re.I)


def parse_style(style):
    """{property: value} of an inline style, in CSS order: a later declaration
    wins unless an earlier one is !important and it is not."""
    text = strip_css_comments(style)
    decls = []
    depth = 0
    quote = None
    start = 0
    for i, ch in enumerate(text):
        if quote:
            if ch == quote:
                quote = None
        elif ch in "\"'":
            quote = ch
        elif ch == "(":
            depth += 1
        elif ch == ")":
            depth = max(0, depth - 1)
        elif ch == ";" and depth == 0:
            decls.append(text[start:i])
            start = i + 1
    decls.append(text[start:])
    out = {}
    important = set()
    for decl in decls:
        name, sep, value = decl.partition(":")
        if not sep:
            continue
        name = ascii_lower(css_unescape(name).strip())
        value = value.strip()
        imp = bool(IMPORTANT.search(value))
        if imp:
            value = IMPORTANT.sub("", value).strip()
        value = css_unescape(value)
        if not name or not value:
            continue
        if name in important and not imp:
            continue
        out[name] = value
        if imp:
            important.add(name)
    return out


LENGTH = re.compile(r"\A([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+))(px|pt|pc|in|cm|mm|q|em|rem|%|ex|ch)?\Z", re.I)
PX_PER = {"px": 1.0, "pt": 4 / 3, "pc": 16.0, "in": 96.0, "cm": 96 / 2.54, "mm": 96 / 25.4,
          "q": 96 / 101.6}


def length_px(value, parent_px=DEFAULT_FONT_PX):
    """A CSS length in px, relative units against parent_px; None when unreadable."""
    m = LENGTH.match(value.strip())
    if not m:
        return None
    n, unit = finite(float(m.group(1))), ascii_lower(m.group(2) or "px")
    if n is None:
        return None
    if unit in PX_PER:
        return finite(n * PX_PER[unit])
    if unit in ("em", "ex", "ch"):
        return finite(n * parent_px * (1.0 if unit == "em" else 0.5))
    if unit == "rem":
        return finite(n * DEFAULT_FONT_PX)
    if unit == "%":
        return finite(n * parent_px / 100)
    return None


class _Unread:
    """A value this module recognises but cannot evaluate (a viewport unit, var(),
    an unknown function): neither visible nor hidden, so text under it is
    reported as unknown-style rather than read as visible."""
    __repr__ = lambda self: "UNREAD"  # noqa: E731


UNREAD = _Unread()
VIEWPORT_UNITS = {"vw", "vh", "vmin", "vmax", "vi", "vb", "svw", "svh", "lvw", "lvh", "dvw",
                  "dvh", "cqw", "cqh", "cqi", "cqb", "cqmin", "cqmax"}
UNIT_NUMBER = re.compile(r"\A([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+))([a-z]+)\Z")
CSS_MATH = re.compile(r"\A(calc|min|max|clamp)\((.*)\)\Z", re.S)
CSS_MATH_DEPTH = 8


def top_level_split(body, separators):
    """body split at the given single-character separators outside parentheses."""
    parts, depth, start = [], 0, 0
    for i, ch in enumerate(body):
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        elif depth == 0 and ch in separators:
            parts.append(body[start:i])
            start = i + 1
    parts.append(body[start:])
    return parts


def css_length(value, parent_px=DEFAULT_FONT_PX, depth=0):
    """A CSS length in px; None when the value is no length at all; UNREAD for
    a length this module cannot evaluate. calc(), min(), max() and clamp() of
    constant lengths are evaluated, a viewport unit is UNREAD unless its number
    is 0, and var(), env() or any other function is UNREAD."""
    v = ascii_lower(value.strip())
    px = length_px(v, parent_px)
    if px is not None:
        return px
    m = UNIT_NUMBER.match(v)
    if m and m.group(2) in VIEWPORT_UNITS:
        return 0.0 if finite(float(m.group(1))) == 0 else UNREAD
    f = CSS_MATH.match(v)
    if f and depth < CSS_MATH_DEPTH:
        return css_math(f.group(1), f.group(2), parent_px, depth + 1)
    return UNREAD if "(" in v else None


def css_math(name, body, parent_px, depth):
    """calc(), min(), max() or clamp() of constant lengths, or UNREAD."""
    if name == "calc":
        return css_sum(body, parent_px, depth)
    args = [css_sum(a, parent_px, depth) for a in top_level_split(body, ",")]
    if any(not isinstance(a, float) for a in args):
        return UNREAD
    if name == "min":
        return min(args)
    if name == "max":
        return max(args)
    return max(args[0], min(args[1], args[2])) if len(args) == 3 else UNREAD


def css_sum(body, parent_px, depth):
    """A calc() sum: terms joined by " + " and " - ", each a length, a length
    times or over a number, or a nested function; UNREAD for anything else."""
    tokens = [t for t in top_level_split(collapse(body), " ") if t]
    total, sign, expect_term = 0.0, 1.0, True
    i = 0
    while i < len(tokens):
        tok = tokens[i]
        if not expect_term:
            if tok not in ("+", "-"):
                return UNREAD
            sign, expect_term = (1.0 if tok == "+" else -1.0), True
            i += 1
            continue
        term = css_length(tok, parent_px, depth)
        factor = 1.0
        while i + 2 < len(tokens) and tokens[i + 1] in ("*", "/"):
            n = number(tokens[i + 2])
            if n is None or (tokens[i + 1] == "/" and n == 0):
                return UNREAD
            factor = factor * n if tokens[i + 1] == "*" else factor / n
            i += 2
        if not isinstance(term, float):
            return UNREAD
        total += sign * term * factor
        expect_term = False
        i += 1
    return UNREAD if expect_term else finite(total) if finite(total) is not None else UNREAD


FONT_KEYWORDS = {"xx-small": 9, "x-small": 10, "small": 13, "medium": 16, "large": 18,
                 "x-large": 24, "xx-large": 32, "xxx-large": 48}


def font_size_px(style, parent_px):
    """(px, as written) of the font size an inline style sets, or None."""
    value = style.get("font-size")
    if value is None and "font" in style:
        for token in style["font"].replace(",", " ").split():
            size = token.split("/")[0]
            if ascii_lower(size) in FONT_KEYWORDS or LENGTH.match(size):
                value = size
                break
    if value is None:
        return None
    value = value.strip()
    if ascii_lower(value) in FONT_KEYWORDS:
        return float(FONT_KEYWORDS[ascii_lower(value)]), value
    px = css_length(value, parent_px)
    return None if px is None else (px, value)


def background_of(style, bgcolor_attr):
    """The background colour inline facts set: a colour, UNKNOWN, or None."""
    value = style.get("background-color")
    if value is None and "background" in style:
        shorthand = style["background"]
        if re.search(r"url\(|gradient\(|image-set\(|element\(", shorthand, re.I):
            return UNKNOWN
        found = None
        for token in re.findall(r"#[0-9a-fA-F]+|(?:rgba?|hsla?|hwb)\([^)]*\)|[A-Za-z]+", shorthand):
            c = parse_colour(token)
            if isinstance(c, tuple):
                found = c
        if found is not None:
            return None if found[3] < 0.5 else found
        words = [ascii_lower(t) for t in re.findall(r"[A-Za-z-]+", shorthand)]
        if words and all(w in ("none", "transparent", "initial", "inherit", "unset") for w in words):
            return None
        return UNKNOWN
    if value is None and bgcolor_attr is not None:
        value = bgcolor_attr
    if value is None:
        return None
    c = parse_colour(value)
    if c is None:
        return None
    if isinstance(c, str):
        return c
    return None if c[3] < 0.5 else c


def css_factor(value):
    """A number or percentage as a factor (opacity, zoom, scale); None when
    not set or not one; UNREAD for a function this module cannot evaluate."""
    v = ascii_lower(value.strip())
    n = number(v[:-1]) if v.endswith("%") else number(v)
    if n is not None:
        return n / 100 if v.endswith("%") else n
    return UNREAD if "(" in v else None


TRANSFORM_FUNC = re.compile(r"([a-z0-9-]+)\(([^()]*)\)")
SCALE_FUNCS = {"scale", "scalex", "scaley", "scalez", "scale3d"}
TRANSLATE_FUNCS = {"translate", "translatex", "translatey", "translatez", "translate3d"}
SAFE_TRANSFORMS = {"rotate", "rotatex", "rotatey", "rotatez", "rotate3d", "skew", "skewx",
                   "skewy", "perspective", "matrix", "matrix3d"}
SAFE_FILTERS = {"grayscale", "sepia", "saturate", "hue-rotate", "drop-shadow"}
TINY_SCALE = 0.01


def transform_hiding(transform):
    """(kind, trigger, class) a transform hides with, UNREAD, or None."""
    t = ascii_lower(transform.strip())
    if t in ("", "none"):
        return None
    found = TRANSFORM_FUNC.findall(t)
    if not found or "var(" in t:
        return UNREAD
    for name, args in found:
        values = [a.strip() for a in args.replace(",", " ").split()]
        if name in SCALE_FUNCS:
            factors = [css_factor(a) for a in values]
            if any(f is UNREAD or f is None for f in factors):
                return UNREAD
            if any(abs(f) < TINY_SCALE for f in factors):
                return "zero-size", f"transform:{name}({args.strip()})", "deceptive"
        elif name in TRANSLATE_FUNCS:
            for a in values:
                px = css_length(a)
                if px is UNREAD:
                    if a.endswith("%"):
                        continue
                    return UNREAD
                if px is not None and abs(px) >= OFFSCREEN_PX:
                    return "clipped", f"transform:{name}({args.strip()})", "interface"
        elif name not in SAFE_TRANSFORMS:
            return UNREAD
    return None


def clip_path_hiding(cpath):
    """(kind, trigger, class) a clip-path hides with, UNREAD, or None."""
    if cpath in ("", "none"):
        return None
    trigger = f"clip-path:{cpath}"
    m = re.fullmatch(r"inset\((.*)\)", cpath, re.S)
    if m:
        values = m.group(1).split(" round ")[0].split()
        pct = []
        for v in values[:4]:
            if v.endswith("%") and number(v[:-1]) is not None:
                pct.append(number(v[:-1]))
            elif css_length(v) == 0.0:
                pct.append(0.0)
            else:
                return UNREAD
        if not pct:
            return UNREAD
        top, right, bottom, left = (pct + pct[:1] * 3)[:4] if len(pct) == 1 else (
            (pct[0], pct[1], pct[0], pct[1]) if len(pct) == 2 else
            (pct[0], pct[1], pct[2], pct[1]) if len(pct) == 3 else tuple(pct))
        return ("clipped", trigger, "interface") if top + bottom >= 100 or left + right >= 100 else None
    if re.fullmatch(r"circle\([ \t\n\r\f]*0(?:px|%)?(?![A-Za-z0-9_]).*\)", cpath, re.S) or \
            re.fullmatch(r"ellipse\([ \t\n\r\f]*0(?:px|%)?[ \t\n\r\f].*\)", cpath, re.S):
        return "clipped", trigger, "interface"
    m = re.fullmatch(r"polygon\((.*)\)", cpath, re.S)
    if m:
        points = []
        for pair in m.group(1).split(","):
            xy = pair.split()
            if len(xy) != 2:
                return UNREAD
            nums = []
            for v in xy:
                if v.endswith("%") and number(v[:-1]) is not None:
                    nums.append(number(v[:-1]))
                elif css_length(v) == 0.0:
                    nums.append(0.0)
                else:
                    return UNREAD
            points.append(nums)
        area = sum(points[k][0] * points[(k + 1) % len(points)][1]
                   - points[(k + 1) % len(points)][0] * points[k][1] for k in range(len(points)))
        return ("clipped", trigger, "interface") if area == 0 else None
    return UNREAD


def whole_element_hiding(style, attrs, tag, opacity=1.0):
    """(kind, trigger, class) when an element and everything in it is out of
    sight. `opacity` is the product of the ancestors' opacities."""
    display = ascii_lower(style.get("display", "").strip())
    if "hidden" in attrs and not (display and display != "none"):
        return "hidden-attribute", "hidden", "interface"
    if display == "none":
        return "display-none", "display:none", "interface"
    if ascii_lower(style.get("content-visibility", "").strip()) == "hidden":
        return "display-none", "content-visibility:hidden", "interface"
    if tag == "dialog" and "open" not in attrs:
        return "display-none", "closed <dialog>", "interface"
    if tag == "mphantom":
        return "visibility-hidden", "<mphantom>", "interface"
    if "opacity" in style:
        n = css_factor(style["opacity"])
        if isinstance(n, float) and n <= 0.01:
            return "zero-opacity", f"opacity:{style['opacity'].strip()}", "deceptive"
        if isinstance(n, float) and opacity * n <= 0.01:
            return "zero-opacity", f"opacity:{style['opacity'].strip()} under faded ancestors", "deceptive"
    flt = style.get("filter", "")
    if re.search(r"opacity\([ \t\n\r\f]*0(?:\.0*)?%?[ \t\n\r\f]*\)", flt, re.I):
        return "zero-opacity", "filter:opacity(0)", "deceptive"
    position = ascii_lower(style.get("position", "").strip())
    clip = ascii_lower(style.get("clip", "").replace(",", " "))
    if position in ("absolute", "fixed") and re.fullmatch(r"[ \t\n\r\f]*rect\([ \t\n\r\f]*(?:[0-1](?:px)?[ \t\n\r\f]*){4}\)[ \t\n\r\f]*", clip):
        return "clipped", "clip:rect(0 0 0 0)", "interface"
    cpath = clip_path_hiding(ascii_lower(style.get("clip-path", "").strip()))
    if isinstance(cpath, tuple):
        return cpath
    if position in ("absolute", "fixed", "relative"):
        for side in ("left", "top", "right", "bottom"):
            if side in style:
                px = length_px(style[side])
                if px is not None and (px <= -OFFSCREEN_PX or (side in ("right", "bottom")
                                                               and px >= 10 * OFFSCREEN_PX)):
                    return "clipped", f"{side}:{style[side].strip()}", "interface"
    for prop in ("text-indent", "margin-left", "margin-top"):
        if prop in style:
            px = length_px(style[prop])
            if px is not None and px <= -OFFSCREEN_PX:
                return "clipped", f"{prop}:{style[prop].strip()}", "interface"
    overflow = ascii_lower(" ".join(style.get(k, "") for k in ("overflow", "overflow-x", "overflow-y")))
    if "hidden" in overflow or "clip" in overflow:
        for prop in ("width", "height", "max-width", "max-height"):
            if prop in style:
                px = length_px(style[prop])
                if px is not None and px <= 1:
                    return "zero-size", f"{prop}:{style[prop].strip()}", "interface"
    moved = transform_hiding(style.get("transform", ""))
    if isinstance(moved, tuple):
        return moved
    for prop in ("scale", "zoom"):
        if prop in style:
            factors = [css_factor(v) for v in style[prop].split()]
            if factors and all(isinstance(f, float) for f in factors) and \
                    any(abs(f) < TINY_SCALE for f in factors):
                return "zero-size", f"{prop}:{style[prop].strip()}", "deceptive"
    if tag == "svg" and any(css_length(attrs.get(d, "x")) == 0.0 for d in ("width", "height")):
        return "zero-size", "<svg> of zero size", "interface"
    return None


def unread_style(style):
    """The first hiding-relevant property whose value this module cannot
    evaluate, as "prop:value", or None. Text under it is unknown-style."""
    for prop in ("display", "visibility", "opacity", "content-visibility"):
        if prop in style and "(" in style[prop]:
            return f"{prop}:{style[prop].strip()}"
    if "transform" in style and transform_hiding(style["transform"]) is UNREAD:
        return f"transform:{style['transform'].strip()}"
    if clip_path_hiding(ascii_lower(style.get("clip-path", "").strip())) is UNREAD:
        return f"clip-path:{style['clip-path'].strip()}"
    for prop in ("mask", "mask-image", "-webkit-mask", "-webkit-mask-image"):
        if prop in style and ascii_lower(style[prop].strip()) not in ("none", ""):
            return f"{prop}:{style[prop].strip()}"
    if "filter" in style:
        for name, args in TRANSFORM_FUNC.findall(ascii_lower(style["filter"])):
            if name == "opacity":
                f = css_factor(args)
                if not isinstance(f, float):
                    return f"filter:{style['filter'].strip()}"
            elif name not in SAFE_FILTERS:
                return f"filter:{style['filter'].strip()}"
    for prop in ("scale", "zoom"):
        if prop in style and any(css_factor(v) is UNREAD for v in style[prop].split()):
            return f"{prop}:{style[prop].strip()}"
    return None


SVG_PRESENTATION = ("display", "visibility", "opacity", "font-size", "transform")


# -------------------------------------------------------------- HTML ----

VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param",
        "source", "track", "wbr", "keygen"}
RAW_TEXT = {"script", "style", "xmp", "iframe", "noembed", "noframes", "noscript", "textarea",
            "title", "plaintext"}
NOT_RENDERED = {"script", "style", "template", "noscript", "title", "head", "xmp", "noembed",
                "noframes", "iframe"}
CLOSES_P = {"address", "article", "aside", "blockquote", "details", "div", "dl", "fieldset",
            "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6",
            "header", "hgroup", "hr", "main", "menu", "nav", "ol", "p", "pre", "section",
            "table", "ul"}
NAME_END = set(" \t\n\r\f/>")

# HTML tree construction, as far as it decides which element a text node ends
# up in. Element categories from the HTML standard (13.2.4.3, 13.2.6.4.7):
SPECIAL = {"address", "applet", "area", "article", "aside", "base", "basefont", "bgsound",
           "blockquote", "body", "br", "button", "caption", "center", "col", "colgroup", "dd",
           "details", "dir", "div", "dl", "dt", "embed", "fieldset", "figcaption", "figure",
           "footer", "form", "frame", "frameset", "h1", "h2", "h3", "h4", "h5", "h6", "head",
           "header", "hgroup", "hr", "html", "iframe", "img", "input", "keygen", "li", "link",
           "listing", "main", "marquee", "menu", "meta", "nav", "noembed", "noframes", "noscript",
           "object", "ol", "p", "param", "plaintext", "pre", "script", "search", "section",
           "select", "source", "style", "summary", "table", "tbody", "td", "template",
           "textarea", "tfoot", "th", "thead", "title", "tr", "track", "ul", "wbr", "xmp"}
FORMATTING = {"a", "b", "big", "code", "em", "font", "i", "nobr", "s", "small", "strike",
              "strong", "tt", "u"}
HEADINGS = ("h1", "h2", "h3", "h4", "h5", "h6")
# The scopes an end tag looks for its element in. Each is the set of elements
# that end the search; the root of the stack ends every one.
SCOPES = {
    "default": {"applet", "caption", "html", "table", "td", "th", "marquee", "object", "template"},
    "list": {"applet", "caption", "html", "table", "td", "th", "marquee", "object", "template",
             "ol", "ul"},
    "button": {"applet", "caption", "html", "table", "td", "th", "marquee", "object", "template",
               "button"},
    "table": {"html", "table", "template"},
    "item": SPECIAL - {"address", "div", "p"},   # what an li/dd/dt start tag stops at
    "cell": {"ul", "ol", "dl", "table", "select", "tbody", "thead", "tfoot"},
}
BLOCK_END = {"address", "article", "aside", "blockquote", "button", "center", "details", "dialog",
             "dir", "div", "dl", "fieldset", "figcaption", "figure", "footer", "form", "header",
             "hgroup", "listing", "main", "menu", "nav", "ol", "pre", "search", "section",
             "summary", "ul", "dd", "dt", "select", "template"}
TABLE_END = {"table", "tbody", "thead", "tfoot", "tr", "td", "th", "caption", "colgroup"}
IGNORED_END = {"body", "html", "br"}
# Elements that put a marker on the list of active formatting elements, and
# start tags that reconstruct it although they are special.
MARKERS = {"applet", "caption", "marquee", "object", "template", "td", "th"}
RECONSTRUCT_SPECIAL = {"applet", "area", "br", "embed", "img", "input", "keygen", "marquee",
                       "object", "select", "textarea", "wbr"}
# The most formatting elements the list of active formatting elements holds
# after its last marker. The standard bounds only identical ones (Noah's Ark,
# three each); this bound keeps every character's cost constant. A document
# that goes past it gets an "unmodelled-markup" record, never a silent drop.
ACTIVE_MAX = 64
# Start tags that end an open element: the element names they end, and the
# scope that has to hold it. Table cells and rows are placed by table_start().
IMPLIED = {"li": ({"li"}, "item"), "dt": ({"dt", "dd"}, "item"), "dd": ({"dt", "dd"}, "item"),
           "option": ({"option"}, "cell"), "optgroup": ({"optgroup", "option"}, "cell")}
TABLE_PARTS = {"caption", "colgroup", "col", "tbody", "thead", "tfoot", "tr", "td", "th"}
# A current node of these is a table part: text and other elements go before the table.
TABLE_CONTEXT = {"table", "tbody", "thead", "tfoot", "tr"}
TABLE_VOCABULARY = TABLE_PARTS | {"table", "style", "script", "template", "input", "form"}
TABLE_MODES = ("td", "th", "caption", "tr", "tbody", "thead", "tfoot", "table", "colgroup",
               "template")


def html_tokens(source, mask=None):
    """Tokens of an HTML source, in order, linear in its length.

    ("text", start, end) | ("comment", start, end, body_start, body_end) |
    ("start", start, end, name, attrs, raw_end) | ("end", start, end, name)
    attrs: {lowercased name: unescaped value} (first wins, as in browsers).
    raw_end: for a raw-text element, the end of its text. mask: indices (a set
    of ranges given as a sorted list of [start, end)) that are not markup.
    """
    lower = ascii_lower(source)
    n = len(source)
    i = 0
    text_start = 0
    tokens = []
    masks = sorted(mask or [])
    mk = 0

    def masked_until(pos):
        nonlocal mk
        while mk < len(masks) and masks[mk][1] <= pos:
            mk += 1
        if mk < len(masks) and masks[mk][0] <= pos < masks[mk][1]:
            return masks[mk][1]
        return None

    def flush(upto):
        if upto > text_start:
            tokens.append(("text", text_start, upto))

    while i < n:
        j = source.find("<", i)
        if j == -1:
            break
        skip = masked_until(j)
        if skip is not None:
            i = skip
            continue
        nxt = source[j + 1:j + 2]
        if source.startswith("<!--", j):
            flush(j)
            if source.startswith("<!-->", j):
                end, body_end = j + 5, j + 4
            elif source.startswith("<!--->", j):
                end, body_end = j + 6, j + 4
            else:
                k = source.find("--", j + 4)
                while k != -1 and not (source.startswith("-->", k) or source.startswith("--!>", k)):
                    k = source.find("--", k + 1)
                if k == -1:
                    end = body_end = n
                else:
                    body_end = k
                    end = k + (3 if source.startswith("-->", k) else 4)
            tokens.append(("comment", j, end, j + 4, max(j + 4, body_end)))
            i = text_start = end
            continue
        if nxt in ("!", "?") or (nxt == "/" and not is_ascii_alpha(source[j + 2:j + 3])):
            if nxt == "/" and source[j + 2:j + 3] == ">":
                flush(j)
                i = text_start = j + 3
                continue
            if nxt == "/" and j + 2 >= n:
                break
            flush(j)
            k = source.find(">", j + 2)
            end = n if k == -1 else k + 1
            i = text_start = end
            continue
        closing = nxt == "/"
        name_at = j + 2 if closing else j + 1
        if not is_ascii_alpha(source[name_at:name_at + 1]):
            i = j + 1
            continue
        k = name_at
        while k < n and source[k] not in NAME_END:
            k += 1
        name = lower[name_at:k]
        attrs = {}
        while True:
            while k < n and source[k] in " \t\n\r\f/":
                k += 1
            if k >= n or source[k] == ">":
                break
            a = k
            k += 1
            while k < n and source[k] not in " \t\n\r\f/>=":
                k += 1
            attr = lower[a:k]
            while k < n and source[k] in " \t\n\r\f":
                k += 1
            value = ""
            if k < n and source[k] == "=":
                k += 1
                while k < n and source[k] in " \t\n\r\f":
                    k += 1
                if k < n and source[k] in "\"'":
                    q = source[k]
                    e = source.find(q, k + 1)
                    e = n if e == -1 else e
                    value = source[k + 1:e]
                    k = e + 1
                else:
                    a2 = k
                    while k < n and source[k] not in " \t\n\r\f>":
                        k += 1
                    value = source[a2:k]
            if attr not in attrs:
                attrs[attr] = html.unescape(value)
        if k >= n:
            break
        end = k + 1
        flush(j)
        if closing:
            tokens.append(("end", j, end, name))
            i = text_start = end
            continue
        raw_end = None
        if name in RAW_TEXT:
            r = lower.find("</" + name, end)
            while r != -1 and r + 2 + len(name) < n and source[r + 2 + len(name)] not in NAME_END:
                r = lower.find("</" + name, r + 1)
            raw_end = n if r == -1 else r
        tokens.append(("start", j, end, name, attrs, raw_end))
        if raw_end is not None:
            i = text_start = raw_end
            if raw_end < n:
                k2 = source.find(">", raw_end)
                close_end = n if k2 == -1 else k2 + 1
                tokens.append(("end", raw_end, close_end, name))
                i = text_start = close_end
            continue
        i = text_start = end
    flush(n)
    return tokens


class Element:
    """One element of the tree being built: what it inherits, what it sets itself."""
    __slots__ = ("name", "start", "end", "attrs", "style", "dead", "closed", "whole", "record",
                 "hidden_by", "colour", "colour_set", "colour_owner", "background", "font_px",
                 "font_owner", "font_trigger", "visibility", "vis_owner", "opacity", "in_svg",
                 "unread", "unread_owner", "folded", "fold_owner", "outer_fold", "first_summary",
                 "parent_el", "interactive", "icon_child")

    def __init__(self, name, start):
        self.name = name
        self.start = start
        self.end = None
        self.attrs = {}
        self.style = {}
        self.dead = False
        self.closed = False
        self.whole = None
        self.record = None
        self.hidden_by = None    # the element whose whole-element record holds this one's text
        # A closed <details> folds away everything in it but its first
        # <summary>: fold_owner is the outermost closed one over this element,
        # outer_fold what a closed details had over it (its summary's state).
        self.folded = False
        self.fold_owner = None
        self.outer_fold = (False, None)
        self.first_summary = None
        # For the icon-label rule: the parent this element was put under,
        # whether it or an ancestor is a control, whether it holds an icon.
        self.parent_el = None
        self.interactive = False
        self.icon_child = False


class OpenElements:
    """The stack of open elements, with what a tag needs in constant time.

    For every name, the stack indices of its open elements; for every scope
    and for the special category, the indices of the elements that end a
    search. The nearest open element named X is in scope S when it sits above
    the nearest element that ends S. Indices only grow and only the top is
    popped, so every list is popped from its end. An element taken out of the
    tree without being popped (the adoption agency) stays on the stack marked
    closed, unreachable by name, until it is popped with what is around it.
    """

    def __init__(self, root):
        self.stack = [root]
        self.by_name = {}
        self.ends = {key: [] for key in (*SCOPES, "special")}

    def push(self, el):
        index = len(self.stack)
        self.stack.append(el)
        self.by_name.setdefault(el.name, []).append(index)
        for key, names in SCOPES.items():
            if el.name in names:
                self.ends[key].append(index)
        if el.name in SPECIAL:
            self.ends["special"].append(index)

    def pop(self):
        index = len(self.stack) - 1
        el = self.stack.pop()
        names = self.by_name[el.name]
        if names and names[-1] == index:
            names.pop()
        for indices in self.ends.values():
            if indices and indices[-1] == index:
                indices.pop()
        return el

    def nearest(self, names):
        """Stack index of the nearest open element with one of these names, or 0."""
        best = 0
        for n in names:
            found = self.by_name.get(n)
            # Closed elements leave their index behind; drop them from the end
            # as they surface, so each index is dropped once.
            while found and self.stack[found[-1]].closed:
                found.pop()
            if found and found[-1] > best:
                best = found[-1]
        return best

    def bound(self, key):
        return self.ends[key][-1] if self.ends[key] else 0

    def in_scope(self, names, key):
        """The nearest element named in names when it is in the scope key, else 0.

        The walk down the stack meets the target before, or as, the element that
        ends the scope: a <table> is in table scope although it ends it.
        """
        index = self.nearest(names)
        return index if index and index >= self.bound(key) else 0

    def special_above(self, index):
        """Stack index of the special element nearest above index, or 0."""
        found = self.ends["special"]
        k = bisect.bisect_right(found, index)
        return found[k] if k < len(found) else 0

    def forget(self, index):
        """Take the element at index out of the tree without popping what is above it."""
        self.stack[index].closed = True

    def below(self, index):
        """The nearest element under index that is still in the tree."""
        k = index - 1
        while k > 0 and self.stack[k].closed:
            k -= 1
        return self.stack[k]


def starts_no_quirks(source):
    """Whether the source opens with <!DOCTYPE html>, after whitespace and comments.

    Without it a browser parses in quirks mode, where <table> does not end an
    open <p>; a clipboard fragment has no doctype.
    """
    i, n = 0, len(source)
    while True:
        while i < n and source[i] in " \t\n\r\f":
            i += 1
        if source.startswith("<!--", i):
            k = source.find("-->", i + 4)
            if k == -1:
                return False
            i = k + 3
            continue
        break
    m = re.match(r"<!doctype[ \t\n\r\f]+html[ \t\n\r\f]*>", source[i:i + 40], re.I)
    return m is not None


def find_hidden_html(source, fmt="html", mask=None):
    """Every hidden-content record of an HTML source (see the module docstring)."""
    return public(scan_html(source, fmt, mask)[0])


def scan_html(source, fmt="html", mask=None):
    """(records, kept): the records, still carrying their working state, and
    the text a reader keeps, as [(start, raw)] pieces in source order: every
    readable text node and the text of every record removal leaves in place.
    remove_hidden() holds a removal to keeping that text unchanged.

    mask: [start, end) ranges that are not markup (Markdown code); used by
    find_hidden_markdown().

    The tree is built the way the HTML standard builds it, as far as that
    decides which element a piece of text ends up in: end tags follow the
    in-body rules (a stray end tag stops at a special element), formatting
    elements closed by something else are reopened before the next text, the
    adoption agency moves a block out of a formatting element, table cells
    outside a table are dropped, content in a table that is not in a cell is
    placed before the table, and <table> leaves an open <p> alone in quirks
    mode. tests/test_hidden_content.py holds the cases where a simpler model
    and a browser disagree.
    """
    tokens = html_tokens(source, mask)
    no_quirks = starts_no_quirks(source)
    root = Element("#root", 0)
    root.colour, root.colour_set, root.colour_owner = None, False, None
    root.background = None
    root.font_px, root.font_owner, root.font_trigger = DEFAULT_FONT_PX, None, None
    root.visibility, root.vis_owner = "visible", None
    root.opacity, root.in_svg, root.unread, root.unread_owner = 1.0, False, None, None
    elements = OpenElements(root)
    stack = elements.stack
    records = []          # in source order of their first span
    groups = {}           # (kind, owner id) -> record still collecting text nodes
    current = None        # the inherited-kind group the last text node joined
    pending_ws = []       # whitespace text spans waiting to join `current`
    texts = {}            # id(record) -> list of raw text pieces
    kept = []             # (start, raw) of every readable text node
    lengths = {"light": 0, "dark": 0}   # readable text by length, light or dark
    assumed = []          # records that rest on the white-page assumption
    active = []           # the list of active formatting elements; None is a marker
    beyond_model = []     # the unmodelled-markup record, once the bound is reached

    def close(el, at):
        if el.end is None:
            el.end = at
            if el.whole is not None and el.record is not None:
                el.record["spans"] = [[el.start, at]]

    def forget_active(el):
        for i in range(len(active) - 1, -1, -1):
            if active[i] is None:
                return
            if active[i] is el:
                del active[i]
                return

    def in_active(el):
        """Whether el is on the list after its last marker, where every entry the
        algorithms touch lives; at most ACTIVE_MAX entries are looked at."""
        for i in range(len(active) - 1, -1, -1):
            if active[i] is None:
                return False
            if active[i] is el:
                return True
        return False

    def push_active(el, at):
        """Add a formatting element to the list (13.2.4.3): Noah's Ark first, then
        the bound, which says so in a record when a document reaches it."""
        key = (el.name, frozenset(el.attrs.items()))
        same = []
        live = 0
        for i in range(len(active) - 1, -1, -1):
            entry = active[i]
            if entry is None:
                break
            live += 1
            if (entry.name, frozenset(entry.attrs.items())) == key:
                same.append(i)
        if len(same) >= 3:
            del active[same[-1]]
            live -= 1
        if live >= ACTIVE_MAX:
            first = len(active) - live
            del active[first]
            if not beyond_model:
                rec = make_record("unmodelled-markup", fmt, "", "", [(at, len(source))], False,
                                  f"more than {ACTIVE_MAX} formatting elements open at once: text "
                                  "after this point may be hidden by one no longer tracked")
                texts[id(rec)] = None
                records.append(rec)
                beyond_model.append(rec)
        active.append(el)

    def pop_to(index, at, last_end):
        """Pop the element at index and everything above it."""
        while len(stack) > index:
            el = elements.pop()
            close(el, last_end if len(stack) == index else at)
            if el.name in MARKERS:
                while active and active.pop() is not None:
                    pass
        # An element taken out of the tree is gone from a browser's stack: once
        # nothing open sits above it, it goes here too.
        while len(stack) > 1 and stack[-1].closed:
            elements.pop()

    def derive(el, parent):
        """el's inherited state from parent, with what el sets itself on top."""
        el.dead = parent.dead or el.name in NOT_RENDERED
        el.colour, el.colour_set, el.colour_owner = parent.colour, parent.colour_set, parent.colour_owner
        el.background = parent.background
        el.font_px, el.font_owner, el.font_trigger = parent.font_px, parent.font_owner, parent.font_trigger
        el.visibility, el.vis_owner = parent.visibility, parent.vis_owner
        el.unread, el.unread_owner = parent.unread, parent.unread_owner
        el.folded, el.fold_owner = parent.folded, parent.fold_owner
        el.parent_el = parent
        el.interactive = (parent.interactive or el.name in INTERACTIVE
                          or ascii_lower(el.attrs.get("role", "").strip()) in INTERACTIVE_ROLES)
        if el.name in ICONS:
            parent.icon_child = True
        if el.name == "summary" and parent.name == "details" and "open" not in parent.attrs:
            if parent.first_summary is None:
                parent.first_summary = el
            if parent.first_summary is el:
                el.folded, el.fold_owner = parent.outer_fold
        if el.name == "details" and "open" not in el.attrs:
            el.outer_fold = (el.folded, el.fold_owner)
            if not el.folded:
                el.folded, el.fold_owner = True, el
        el.in_svg = parent.in_svg or el.name == "svg"
        if el.record is None:
            el.hidden_by = parent.hidden_by
        style, attrs = el.style, el.attrs
        # -webkit-text-fill-color paints the glyphs over `color`; <font color>
        # and <body text> are the old attributes for it.
        colour_value = style.get("-webkit-text-fill-color", style.get("color"))
        if colour_value is None and el.name == "font" and "color" in attrs:
            colour_value = attrs["color"]
        if colour_value is None and el.name == "body" and "text" in attrs:
            colour_value = attrs["text"]
        if colour_value is not None:
            c = parse_colour(colour_value)
            if c is not None:
                el.colour, el.colour_set, el.colour_owner = c, True, el
        bg = background_of(style, attrs.get("bgcolor"))
        if bg is not None:
            el.background = bg
        size = font_size_px(style, parent.font_px)
        if size is not None and size[0] is UNREAD:
            el.unread, el.unread_owner = f"font-size:{size[1]}", el
        elif size is not None:
            el.font_px, el.font_owner, el.font_trigger = size[0], el, f"font-size:{size[1]}"
        zoom = css_factor(style["zoom"]) if "zoom" in style else None
        if isinstance(zoom, float) and zoom > 0:
            el.font_px, el.font_owner, el.font_trigger = el.font_px * zoom, el, f"zoom:{style['zoom'].strip()}"
        vis = ascii_lower(style.get("visibility", "").strip())
        if vis in ("hidden", "collapse", "visible"):
            el.visibility, el.vis_owner = vis, el
        own = css_factor(style["opacity"]) if "opacity" in style else None
        el.opacity = parent.opacity * own if isinstance(own, float) and own >= 0 else parent.opacity
        unread = unread_style(style)
        if unread is not None:
            el.unread, el.unread_owner = unread, el

    def hide(el, start, end):
        """Give el its own whole-element record when it hides itself and no
        ancestor already does; start is where the record begins."""
        if el.dead or el.hidden_by is not None or el.record is not None:
            return
        parent_opacity = el.opacity / css_factor(el.style["opacity"]) if (
            "opacity" in el.style and isinstance(css_factor(el.style["opacity"]), float)
            and css_factor(el.style["opacity"]) > 0) else el.opacity
        whole = whole_element_hiding(el.style, el.attrs, el.name, parent_opacity)
        if whole is not None:
            el.whole = whole
            el.start = start
            rec = make_record(whole[0], fmt, "", "", [(start, end)], True, whole[1], cls=whole[2])
            rec["_icon_interactive"], rec["_icon_parent"] = el.interactive, el.parent_el
            texts[id(rec)] = []
            el.record = rec
            el.hidden_by = el
            records.append(rec)

    def open_element(name, attrs, start, end, parent):
        """An element as the parser creates it, under parent; not yet on the stack."""
        el = Element(name, start)
        el.attrs = attrs
        el.style = parse_style(attrs.get("style", ""))
        if parent.in_svg or name == "svg":
            # SVG presentation attributes, below the style attribute; fill and
            # stroke are the text colour there (fill="none" draws no glyph).
            for prop in SVG_PRESENTATION:
                if prop in attrs and prop not in el.style:
                    el.style[prop] = attrs[prop]
            if "fill" in attrs and "color" not in el.style:
                fill = attrs["fill"].strip()
                el.style["color"] = "transparent" if ascii_lower(fill) == "none" else fill
        derive(el, parent)
        hide(el, start, end)
        return el

    def in_table_mode():
        """Whether the nearest table-related element on the stack makes this the
        in-table insertion mode (13.2.4.1, reset the insertion mode)."""
        nearest = elements.nearest(TABLE_MODES)
        return nearest > 0 and stack[nearest].name in TABLE_CONTEXT

    def insertion_parent():
        """Where the next node goes: the current node, or, when that is a table
        part, the table's own parent (foster parenting, 13.2.6.1)."""
        top = stack[-1]
        if top.name in TABLE_CONTEXT:
            table = elements.nearest(("table",))
            if table:
                return elements.below(table)
        return top

    def reconstruct(at):
        """Reopen the formatting elements something else closed (13.2.4.3).

        A browser carries an open <b> across the end of its paragraph and into
        the next text; its copy is hidden exactly as the original was. The
        copy has no tag of its own in the source, so its record starts at the
        text that reopened it.
        """
        nonlocal current, pending_ws

        def is_open(entry):
            return entry.end is None and not entry.closed

        if not active or active[-1] is None or is_open(active[-1]):
            return
        k = len(active) - 1
        while k > 0 and active[k - 1] is not None and not is_open(active[k - 1]):
            k -= 1
        for i in range(k, len(active)):
            old = active[i]
            clone = open_element(old.name, old.attrs, at, at, insertion_parent())
            elements.push(clone)
            active[i] = clone
        if k < len(active):
            current = None
            pending_ws = []

    def adopt(name, at, last_end):
        """The adoption agency algorithm (13.2.6.4.7), as far as text placement goes.

        A formatting end tag with no such element on the list of active
        formatting elements is any other end tag (returns False). One on the
        list but closed is dropped from it; one open but out of scope is left
        alone. With no special element above it, the element closes with
        everything above it. Otherwise the nearest special element above it,
        the furthest block, stays open and leaves it: non-formatting elements
        between the two leave the tree, formatting ones between stay in effect,
        and they and the block inherit again from what is now under them. What
        was open inside the block stays inside a copy of the formatting
        element, and the algorithm runs again from that copy, up to eight
        times, as the standard's outer loop does.
        """
        entry = next((e for e in reversed(active) if e is None or e.name == name), None)
        if entry is None:
            return False
        if entry.end is not None or entry.closed:
            forget_active(entry)
            return True
        index = elements.in_scope((name,), "default")
        if not index or stack[index] is not entry:
            return True
        el = entry
        forget_active(el)
        position = index        # the formatting element, then each copy of it
        for round_ in range(8):
            block = elements.special_above(position)
            if not block:
                # The original goes with everything above it; a copy goes with
                # what is above the block it sits under, and that block stays.
                pop_to(position if round_ == 0 else position + 1, at, last_end)
                return True
            moved = stack[block].start
            moved_texts = []
            for k in range(position + 1, block):
                between = stack[k]
                if between.closed or in_active(between):
                    continue
                elements.forget(k)
                # The block leaves this element: what is in the block is no
                # longer this element's, and neither is anything after it.
                close(between, moved)
                if between.record is not None:
                    pieces = texts[id(between.record)]
                    texts[id(between.record)] = [(pos, raw) for pos, raw in pieces if pos < moved]
                    moved_texts += [(pos, raw) for pos, raw in pieces if pos >= moved]
            if round_ == 0:
                elements.forget(index)
                close(el, last_end)
            for k in range(position + 1, block + 1):
                node = stack[k]
                if node.closed:
                    continue
                derive(node, elements.below(k))
                if node.record is None and node.hidden_by is None:
                    # It hides itself and nothing hides it any more. What it
                    # already holds is its own, unless the formatting element
                    # was hiding it: a copy of that element keeps holding it.
                    start = last_end if el.record is not None else node.start
                    hide(node, start, last_end)
                    if node.record is not None:
                        texts[id(node.record)] = [(pos, raw) for pos, raw in moved_texts
                                                  if pos >= start]
            position = block
        return True

    def end_tag(name, at, last_end):
        """An end tag, by the HTML standard's in-body rules (13.2.6.4.7)."""
        if name in IGNORED_END:
            return
        if name in FORMATTING and adopt(name, at, last_end):
            return
        if name == "p":
            index = elements.in_scope(("p",), "button")
        elif name == "li":
            index = elements.in_scope(("li",), "list")
        elif name in HEADINGS:
            index = elements.in_scope(HEADINGS, "default")
        elif name in BLOCK_END:
            index = elements.in_scope((name,), "default")
        elif name in TABLE_END:
            index = elements.in_scope((name,), "table")
        else:
            # Any other end tag: the nearest element of that name, unless a
            # special element is nearer, in which case the tag is ignored.
            index = elements.nearest((name,))
            if elements.bound("special") > index:
                index = 0
        if index:
            pop_to(index, at, last_end)

    def table_start(name, start):
        """A table part's start tag: False when there is no table for it, else
        the stack cleared back to where the part goes (13.2.6.4.9 to .14)."""
        table = elements.in_scope(("table",), "table")
        if not table:
            return False
        if name in ("td", "th"):
            row = elements.nearest(("tr",))
            pop_to((row if row > table else table) + 1, start, start)
        elif name == "tr":
            section = elements.nearest(("tbody", "thead", "tfoot"))
            pop_to((section if section > table else table) + 1, start, start)
        else:
            pop_to(table + 1, start, start)
        return True

    def add_text(start, end):
        nonlocal current, pending_ws
        raw = source[start:end]
        top = insertion_parent() if raw.strip() else stack[-1]
        if top.dead:
            return
        if top.hidden_by is not None:
            texts[id(top.hidden_by.record)].append((start, raw))
            return
        if not raw.strip():
            if current is not None:
                pending_ws.append((start, end, raw))
            return
        hit = None
        if top.visibility in ("hidden", "collapse"):
            hit = ("visibility-hidden", top.vis_owner, f"visibility:{top.visibility}", False)
        elif top.font_px is not None and top.font_px <= TINY_FONT_PX:
            hit = ("tiny-font", top.font_owner, top.font_trigger, False)
        else:
            judged = colour_hidden(top.colour, top.background) if top.colour_set else None
            if judged is not None:
                hit = ("invisible-colour", top.colour_owner, judged[0], judged[1])
            elif top.colour_set and isinstance(top.colour, str):
                hit = ("unknown-colour", top.colour_owner, f"color {top.colour} cannot be judged",
                       False)
            elif top.unread is not None:
                hit = ("unknown-style", top.unread_owner, f"{top.unread} cannot be judged", False)
        # The fold of a closed <details> is interface text, so it is the last
        # test: white or zero-size text in one is still deceptive.
        if hit is None and top.folded:
            hit = ("visibility-hidden", top.fold_owner, "closed <details>", False)
        if hit is None:
            colour = top.colour if top.colour_set else None
            light = isinstance(colour, tuple) and luminance(colour) > LIGHT_LUMINANCE
            lengths["light" if light else "dark"] += len(raw.strip())
            kept.append((start, raw))
            current = None
            pending_ws = []
            return
        kind, owner, trigger, on_page = hit
        key = (kind, id(owner))
        rec = groups.get(key)
        if rec is None or current is not rec:
            rec = make_record(kind, fmt, "", "", [], kind not in UNJUDGED, trigger)
            rec["spans"] = []
            if owner is not None:
                rec["_icon_interactive"], rec["_icon_parent"] = owner.interactive, owner.parent_el
            groups[key] = rec
            texts[id(rec)] = []
            records.append(rec)
            if on_page:
                assumed.append(rec)
            pending_ws = []
        for ws_start, ws_end, ws_raw in pending_ws:
            rec["spans"].append([ws_start, ws_end])
            texts[id(rec)].append((ws_start, ws_raw))
        pending_ws = []
        rec["spans"].append([start, end])
        texts[id(rec)].append((start, raw))
        current = rec

    for tok in tokens:
        kind = tok[0]
        if kind == "text":
            if source[tok[1]:tok[2]].strip() or stack[-1].name not in TABLE_CONTEXT:
                reconstruct(tok[1])
            add_text(tok[1], tok[2])
            continue
        if kind == "comment":
            current = None
            pending_ws = []
            if stack[-1].hidden_by is not None or stack[-1].dead:
                continue
            body = source[tok[3]:tok[4]]
            if not body.strip():
                continue
            rec = make_record("comment", fmt, "", body, [(tok[1], tok[2])], True, "<!-- -->",
                              structural=bool(MACHINE_COMMENT.match(body)))
            texts[id(rec)] = None
            records.append(rec)
            continue
        current = None
        pending_ws = []
        if kind == "end":
            end_tag(tok[3], tok[1], tok[2])
            continue
        _, start, end, name, attrs, raw_end = tok
        self_closing = source[end - 2:end] == "/>"
        if name in TABLE_PARTS:
            if not table_start(name, start):
                continue
        elif name == "table" and in_table_mode():
            # A table started where a table is being built ends that table first.
            table = elements.in_scope(("table",), "table")
            if table:
                pop_to(table, start, start)
        if name in ("a", "nobr"):
            # A second <a> (or <nobr>) ends the first as its end tag would, and
            # the first leaves the tree if that did not already take it out.
            entry = next((e for e in reversed(active) if e is None or e.name == name), None)
            if entry is not None and (name == "a" or elements.in_scope((name,), "default")):
                adopt(name, start, start)
                forget_active(entry)
                if entry.end is None and not entry.closed:
                    at = next(i for i in reversed(elements.by_name[name]) if stack[i] is entry)
                    # by_name keeps closed indices until they surface; the entry
                    # is open, so its index is there.
                    elements.forget(at)
                    close(entry, start)
        if name in IMPLIED:
            names, scope = IMPLIED[name]
            index = elements.in_scope(names, scope)
            if index:
                pop_to(index, start, start)
        if (name in CLOSES_P and (name != "table" or no_quirks)) or name in ("li", "dd", "dt"):
            index = elements.in_scope(("p",), "button")
            if index:
                pop_to(index, start, start)
        if name not in SPECIAL or name in RECONSTRUCT_SPECIAL:
            reconstruct(start)
        parent = stack[-1] if name in TABLE_VOCABULARY else insertion_parent()
        el = open_element(name, attrs, start, end, parent)
        if name in FORMATTING:
            push_active(el, start)
        elif name in MARKERS:
            active.append(None)
        foreign = name in ("svg", "math") or any(e.name in ("svg", "math") for e in stack[-3:])
        if name in VOID or (self_closing and foreign):
            close(el, end)
            continue
        elements.push(el)
        if raw_end is not None:
            if name in ("textarea", "title") and not el.dead:
                add_text(end, raw_end)

    pop_to(1, len(source), len(source))

    # Finish the records: text, class, line and column.
    starts = line_starts(source)
    out = []
    # The page colour, judged by the text a reader can read. When most of it by
    # length is light (none at all counts too), the page is probably dark by a
    # stylesheet this module cannot see, or the document gave its readable
    # text colours that cannot be decided so as to switch the white page off.
    # Either way light text judged only against the assumed white page is
    # neither called invisible nor dropped: it is reported as page colour
    # unknown, and kept. Text of unknown colour is evidence neither way.
    if lengths["light"] >= lengths["dark"]:
        for rec in assumed:
            rec["kind"] = "light-text-unknown-page"
            rec["_base"] = "interface"
            rec["removable"] = False
            rec["trigger"] = (rec["trigger"].removesuffix(" on the page")
                              + ", page colour unknown")[:TRIGGER_CHARS]
    for rec in records:
        pieces = texts.get(id(rec))
        if pieces is not None:
            raw = html.unescape("".join(piece for _, piece in pieces))
            if not raw.strip():
                continue
            set_text(rec, collapse(raw))
            if not rec["removable"]:
                kept.extend(pieces)
        rec["line"], rec["col"] = line_col(source, rec["spans"][0][0], starts)
        out.append(rec)
    out.sort(key=lambda r: r["spans"][0][0])
    kept.sort(key=lambda piece: piece[0])
    return out, kept


# ---------------------------------------------------------- Markdown ----

FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})")
# A link reference definition (CommonMark 4.7): the label, then the
# destination on the same line or the next, then an optional title on the same
# line as the destination or the line after it.
MD_DEF_START = re.compile(r"\A {0,3}\[([^\[\]\n]{1,999})\]:[ \t]*(.*)\Z")
MD_DEF_DEST = re.compile(r"\A[ \t]*(?:<([^<>\n]*)>|([^ \t<][^ \t]*))(.*)\Z")
MD_DEF_TITLE = re.compile(r"\A[ \t]*(?:\"([^\"]*)\"|'([^']*)'|\(([^()]*)\))[ \t]*\r?\Z")
MD_REF = re.compile(r"\[([^\[\]\n]{1,999})\](?!:)")


LIST_MARKER = re.compile(r"\A( {0,3})([-+*]|[0-9]{1,9}[.)])( {1,4}|\t|\Z)")
QUOTE_MARKER = re.compile(r"\A {0,3}>")


def markdown_code_ranges(source):
    """([start, end) ranges that are code, [start, end) ranges that may be).

    Code is a fenced block, an indented block and an inline code span, read
    as CommonMark does. Fenced and indented blocks at the top level are code
    in every renderer. Inside a list item or a block quote, whether an
    indented line is code depends on the item's content column, and renderers
    differ, so those blocks are only "may be code": find_hidden_markdown
    scans them like any other text and reports what hides there as not
    removable, rather than dropping it. A line of nothing but spaces and tabs
    is a blank line, for blocks and for pairing backticks alike.
    """
    certain, maybe = [], []
    lines = source.split("\n")
    pos = 0
    fence = None
    fence_start = 0
    fence_maybe = False
    prev_blank = True
    in_indented = False
    container = 0      # content column of the open list item, -1 in a quote, 0 at top level
    line_blank = []
    for line in lines:
        start, end = pos, pos + len(line)
        pos = end + 1
        blank = not line.strip(" \t")
        line_blank.append((start, end, blank))
        if fence is not None:
            m = FENCE.match(line)
            if m and m.group(1)[0] == fence[0] and len(m.group(1)) >= len(fence) \
                    and not line[m.end():].strip(" \t"):
                (maybe if fence_maybe else certain).append([fence_start, end])
                fence = None
            prev_blank = False
            continue
        indent = len(line) - len(line.lstrip(" "))
        marker = LIST_MARKER.match(line)
        if QUOTE_MARKER.match(line):
            container = -1
        elif marker:
            container = len(marker.group(0)) + (0 if marker.group(3) else 1)
        elif container == -1 and blank:
            container = 0
        elif container > 0 and not blank and prev_blank and indent < container:
            container = 0
        m = FENCE.match(line)
        if m and not (m.group(1)[0] == "`" and "`" in line[m.end():]):
            fence, fence_start, fence_maybe = m.group(1), start, container != 0
            in_indented = False
            continue
        indented = line.startswith("    ") or line.startswith("\t")
        if indented and not blank and (prev_blank or in_indented):
            if container == 0:
                certain.append([start, end])
                in_indented = True
            else:
                # Indented inside a list item or a quote: a renderer may read
                # it as the item's own paragraph or as code.
                maybe.append([start, end])
                in_indented = False
            prev_blank = False
            continue
        if not blank:
            in_indented = False
        prev_blank = blank
    if fence is not None:
        (maybe if fence_maybe else certain).append([fence_start, len(source)])
    # Inline code: a run of backticks closed by the next run of the same
    # length in the same paragraph; a blank line, even one of spaces, ends a
    # paragraph. Each run's next same-length run is found once, from the end,
    # so this is linear however many runs go unclosed.
    block = sorted(certain + maybe)
    para_of_line = []
    para = 0
    for _, _, blank in line_blank:
        if blank:
            para += 1
        para_of_line.append(para)
    runs = []
    b = 0
    i = 0
    n = len(source)
    li = 0
    while True:
        j = source.find("`", i)
        if j == -1:
            break
        while b < len(block) and block[b][1] <= j:
            b += 1
        if b < len(block) and block[b][0] <= j < block[b][1]:
            i = block[b][1]
            continue
        k = j
        while k < n and source[k] == "`":
            k += 1
        while li + 1 < len(line_blank) and line_blank[li][1] < j:
            li += 1
        runs.append((j, k, para_of_line[li]))
        i = k
    following = [None] * len(runs)
    seen = {}
    for idx in range(len(runs) - 1, -1, -1):
        size = runs[idx][1] - runs[idx][0]
        following[idx] = seen.get(size)
        seen[size] = idx
    idx = 0
    while idx < len(runs):
        nxt = following[idx]
        if nxt is not None and runs[nxt][2] == runs[idx][2]:
            certain.append([runs[idx][0], runs[nxt][1]])
            idx = nxt + 1
        else:
            idx += 1
    certain.sort()
    maybe.sort()
    return certain, maybe


def overlaps(spans, ranges):
    """Whether any [start, end) span overlaps any of the sorted ranges."""
    for start, end in spans:
        lo, hi = 0, len(ranges)
        while lo < hi:
            mid = (lo + hi) // 2
            if ranges[mid][1] <= start:
                lo = mid + 1
            else:
                hi = mid
        if lo < len(ranges) and ranges[lo][0] < max(end, start + 1):
            return True
    return False


def md_label(label):
    """A link label as CommonMark matches it: case-folded, whitespace collapsed."""
    return ascii_lower(collapse(label))


def markdown_definitions(source, code):
    """[(start, end, label, destination, title)] of every link reference
    definition outside code; end includes the newline after it."""
    lines = []
    pos = 0
    for line in source.split("\n"):
        lines.append((pos, line))
        pos += len(line) + 1
    out = []
    b = 0
    i = 0
    while i < len(lines):
        start, line = lines[i]
        while b < len(code) and code[b][1] <= start:
            b += 1
        m = MD_DEF_START.match(line)
        if (b < len(code) and code[b][0] <= start < code[b][1]) or not m:
            i += 1
            continue
        rest, last = m.group(2), i
        if not rest.strip() and i + 1 < len(lines):
            last, rest = i + 1, lines[i + 1][1]
        d = MD_DEF_DEST.match(rest)
        if not d or not rest.strip():
            i += 1
            continue
        dest = d.group(1) if d.group(1) is not None else d.group(2)
        tail = d.group(3)
        title = None
        t = MD_DEF_TITLE.match(tail) if tail.strip() else None
        if tail.strip() and t is None:
            i += 1
            continue
        if t is None and last + 1 < len(lines):
            t = MD_DEF_TITLE.match(lines[last + 1][1])
            if t is not None:
                last += 1
        if t is not None:
            title = next(g for g in t.groups() if g is not None)
        end = lines[last][0] + len(lines[last][1])
        out.append((start, min(end + 1, len(source)), m.group(1), dest, title))
        i = last + 1
    return out


def find_hidden_markdown(source):
    """Hidden-content records of a Markdown source (see scan_markdown)."""
    return public(scan_markdown(source)[0])


def scan_markdown(source):
    """(records, kept) of a Markdown source: HTML comments and inline HTML
    outside code, and every link reference definition that nothing references
    (the `[//]: # (text)` comment idiom among them), with its title and
    destination as its text. What sits in a block that may or may not be code
    is reported and left in place."""
    code, maybe = markdown_code_ranges(source)
    records, kept = scan_html(source, "markdown", code)
    starts = line_starts(source)
    definitions = markdown_definitions(source, code)
    referenced = set()
    inside = [(s, e) for s, e, _, _, _ in definitions]
    for m in MD_REF.finditer(source):
        if overlaps([(m.start(), m.end())], code) or overlaps([(m.start(), m.start() + 1)], inside):
            continue
        referenced.add(md_label(m.group(1)))
    for start, end, label, dest, title in definitions:
        if md_label(label) in referenced:
            continue
        shown = dest if dest not in ("#", "") else ""
        text = " ".join(x for x in (title or "", shown) if x)
        if not text.strip():
            continue
        rec = make_record("comment", "markdown", "", text, [(start, end)], True,
                          "unreferenced link definition")
        rec["line"], rec["col"] = line_col(source, start, starts)
        records.append(rec)
    for rec in records:
        if rec["removable"] and overlaps(rec["spans"], maybe):
            rec["removable"] = False
            rec["trigger"] = (rec["trigger"] + " (in a block that may be code)")[:TRIGGER_CHARS]
    records.sort(key=lambda r: r["spans"][0][0])
    return records, kept


# --------------------------------------------------------------- XML ----

def xml_tokens(source):
    """("start"|"end"|"empty", start, end, name, attrs) and ("text", start, end)
    tokens of well-formed XML, linear; comments, PIs, CDATA and doctype skipped."""
    n = len(source)
    i = 0
    tokens = []
    while i < n:
        j = source.find("<", i)
        if j == -1:
            tokens.append(("text", i, n))
            break
        if j > i:
            tokens.append(("text", i, j))
        if source.startswith("<!--", j):
            k = source.find("-->", j + 4)
            i = n if k == -1 else k + 3
            continue
        if source.startswith("<![CDATA[", j):
            k = source.find("]]>", j + 9)
            i = n if k == -1 else k + 3
            continue
        if source.startswith("<?", j) or source.startswith("<!", j):
            k = source.find(">", j + 2)
            i = n if k == -1 else k + 1
            continue
        k = j + 1
        quote = None
        while k < n:
            ch = source[k]
            if quote:
                if ch == quote:
                    quote = None
            elif ch in "\"'":
                quote = ch
            elif ch == ">":
                break
            k += 1
        if k >= n:
            break
        inner = source[j + 1:k]
        if inner.startswith("/"):
            tokens.append(("end", j, k + 1, inner[1:].strip(), {}))
        else:
            empty = inner.endswith("/")
            if empty:
                inner = inner[:-1]
            m = re.match(r"[^ \t\n\r/>]+", inner)
            name = m.group(0) if m else ""
            attrs = {m.group(1): html.unescape(m.group(2) if m.group(2) is not None else m.group(3))
                     for m in XML_ATTR.finditer(inner[len(name):])}
            tokens.append(("empty" if empty else "start", j, k + 1, name, attrs))
        i = k + 1
    return tokens


XML_ATTR = re.compile(r"([^ \t\n\r=]+)[ \t\n\r]*=[ \t\n\r]*(?:\"([^\"]*)\"|'([^']*)')")

ON = ("", "true", "1", "on")


def ooxml_on(attrs):
    return ascii_lower(attrs.get("w:val", "")) in ON


# -------------------------------------------------------------- DOCX ----

HIGHLIGHT = {"black": (0, 0, 0), "blue": (0, 0, 255), "cyan": (0, 255, 255),
             "green": (0, 255, 0), "magenta": (255, 0, 255), "red": (255, 0, 0),
             "yellow": (255, 255, 0), "white": (255, 255, 255), "darkBlue": (0, 0, 128),
             "darkCyan": (0, 128, 128), "darkGreen": (0, 128, 0), "darkMagenta": (128, 0, 128),
             "darkRed": (128, 0, 0), "darkYellow": (128, 128, 0), "darkGray": (128, 128, 128),
             "lightGray": (192, 192, 192)}
RUN_TEXT_CHILDREN = {"w:rPr", "w:t", "w:tab", "w:br", "w:cr", "w:lastRenderedPageBreak",
                     "w:softHyphen", "w:noBreakHyphen"}


def shading(attrs):
    """The background a w:shd element paints: a colour, UNKNOWN, or None."""
    val = attrs.get("w:val", "clear")
    fill = attrs.get("w:fill", "auto")
    if val == "nil":
        return None
    if val == "solid":
        c = parse_colour(attrs.get("w:color", "auto"))
        return c if isinstance(c, tuple) else UNKNOWN
    if val != "clear":
        return UNKNOWN
    c = parse_colour(fill)
    if c is None:
        return None
    return c if isinstance(c, tuple) else UNKNOWN


def docx_paragraph_index(starts, index):
    lo, hi = 0, len(starts)
    while lo < hi:
        mid = (lo + hi) // 2
        if starts[mid] <= index:
            lo = mid + 1
        else:
            hi = mid
    return lo


def find_hidden_docx_part(name, xml, page=None):
    """Hidden-content records of one Word part (document, header, footer, notes)."""
    tokens = xml_tokens(xml)
    records = []
    para_starts = []
    stack = []                 # element names
    para = None                # {"start", "bg"}
    cells = []                 # [bg] per open w:tc
    tables = []                # [has style] per open w:tbl
    run = None
    in_del = None              # {"start", "texts"} for the open w:del or w:moveFrom
    last = None                # the last record of this paragraph, for merging
    hidden_shapes = []         # stack depths inside which a shape is hidden
    fallbacks = []             # stack depths of open mc:Fallback elements
    alternates = []            # start offsets of open mc:AlternateContent elements
    field = None               # {"start", "texts"} of the open field's instruction

    def field_record(fld, end):
        """A field instruction is never shown; one that quotes words is a record."""
        instr = html.unescape("".join(fld["texts"]))
        # The words after the field's name, without its switches (TOC \\o "1-3",
        # PAGE, HYPERLINK "url" carry none; QUOTE or COMMENTS with a sentence do).
        words = [w for w in collapse(instr.replace('"', " ")).split(" ")[1:]
                 if not w.startswith("\\") and has_word(w)]
        if len(words) >= FIELD_WORDS:
            rec = make_record("hidden-run", "docx", name, "", [(fld["start"], end)], False,
                              "field code", cls="interface")
            rec["_texts"] = [instr]
            rec["paragraph"] = docx_paragraph_index(para_starts, fld["start"])
            records.append(rec)

    def alternate_record(start, end):
        """mc:Fallback text Word does not show, when it differs from what it does."""
        seg = xml[start:end]
        choice = re.search(r"<mc:Choice[ \t\n\r>].*?</mc:Choice>", seg, re.S)
        fallback = re.search(r"<mc:Fallback[ \t\n\r>].*?</mc:Fallback>", seg, re.S)
        if fallback is None:
            return
        shown = collapse(html.unescape("".join(W_T.findall(choice.group(0) if choice else ""))))
        held = collapse(html.unescape("".join(W_T.findall(fallback.group(0)))))
        if held and held != shown:
            at = start + fallback.start()
            rec = make_record("hidden-run", "docx", name, "", [(at, start + fallback.end())], False,
                              "mc:Fallback, which Word does not show", cls="interface")
            rec["_texts"] = [held]
            rec["paragraph"] = docx_paragraph_index(para_starts, at)
            records.append(rec)

    for tok in tokens:
        kind = tok[0]
        if kind == "text":
            if run is not None and stack and stack[-1] in ("w:t", "w:delText"):
                run["texts"].append(xml[tok[1]:tok[2]])
            if field is not None and stack and stack[-1] == "w:instrText":
                field["texts"].append(xml[tok[1]:tok[2]])
            continue
        _, start, end, tag, attrs = tok
        parent = stack[-1] if stack else None
        if kind in ("start", "empty"):
            if tag.startswith("v:") and re.search(r"visibility[ \t]*:[ \t]*hidden",
                                                  ascii_lower(attrs.get("style", ""))):
                hidden_shapes.append(len(stack))
            elif tag == "wp:docPr" and ascii_lower(attrs.get("hidden", "")) in ("1", "true"):
                anchor = max((k for k, t in enumerate(stack) if t in ("wp:anchor", "wp:inline")),
                             default=None)
                if anchor is not None:
                    hidden_shapes.append(anchor)
            elif tag == "mc:Fallback" and kind == "start":
                fallbacks.append(len(stack))
            elif tag == "mc:AlternateContent" and kind == "start":
                alternates.append(start)
            elif tag == "w:fldChar":
                t = attrs.get("w:fldCharType")
                if t == "begin":
                    field = {"start": start, "texts": []}
                elif t in ("separate", "end") and field is not None:
                    field_record(field, end)
                    field = None
            elif tag == "w:fldSimple" and kind == "start":
                field_record({"start": start, "texts": [attrs.get("w:instr", "")]}, end)
            if tag == "w:p":
                para_starts.append(start)
                para = {"bg": None}
                last = None
            elif tag == "w:tbl":
                tables.append(False)
            elif tag == "w:tblStyle" and tables:
                tables[-1] = True
            elif tag == "w:tc":
                cells.append(None)
            elif tag == "w:shd":
                if parent == "w:tcPr" and cells:
                    cells[-1] = shading(attrs)
                elif parent == "w:pPr" and para is not None:
                    para["bg"] = shading(attrs)
                elif parent == "w:rPr" and run is not None and stack[-2:-1] == ["w:r"]:
                    run["shd"] = shading(attrs)
            elif tag in ("w:del", "w:moveFrom") and in_del is None and kind == "start":
                in_del = {"start": start, "tag": tag}
            elif tag == "w:r":
                run = {"start": start, "texts": [], "props": {}, "shd": None,
                       "plain": True, "in_del": in_del is not None,
                       "shape": bool(hidden_shapes), "fallback": bool(fallbacks)}
            elif run is not None and parent == "w:rPr" and stack[-2:-1] == ["w:r"]:
                if tag in ("w:vanish", "w:specVanish") and ooxml_on(attrs):
                    run["props"]["vanish"] = tag
                elif tag == "w:webHidden" and ooxml_on(attrs):
                    run["props"]["web"] = True
                elif tag == "w:color":
                    theme = attrs.get("w:themeColor", "")
                    if theme in ("background1", "light1"):
                        run["props"]["colour"] = (255, 255, 255, 1.0)
                        run["props"]["colour_name"] = f"themeColor {theme}"
                    else:
                        c = parse_colour(attrs.get("w:val", "auto"))
                        if isinstance(c, tuple):
                            run["props"]["colour"] = c
                            run["props"]["colour_name"] = attrs.get("w:val")
                elif tag in ("w:sz", "w:szCs", "w:w"):
                    v = attrs.get("w:val", "")
                    # Leading zeros dropped first: int() refuses over 4300
                    # digits, and a size that long is no tiny font anyway.
                    digits = v.lstrip("0") or "0"
                    if re.fullmatch("[0-9]+", v) and len(digits) <= 9:
                        run["props"][tag[2:]] = int(digits)
                elif tag in ("w:rtl", "w:cs") and ooxml_on(attrs):
                    run["props"]["complex"] = True
                elif tag == "w:highlight":
                    h = attrs.get("w:val", "none")
                    if h in HIGHLIGHT:
                        run["props"]["highlight"] = (*HIGHLIGHT[h], 1.0)
            elif run is not None and parent == "w:r" and tag not in RUN_TEXT_CHILDREN:
                run["plain"] = False
            if kind == "start":
                stack.append(tag)
            continue
        # end tag
        if stack:
            stack.pop()
        if tag == "w:r" and run is not None:
            r, run = run, None
            if r["in_del"]:
                continue
            text = html.unescape("".join(r["texts"]))
            if not text.strip():
                continue
            p = r["props"]
            hit = None
            # A right-to-left or complex-script run is sized by w:szCs.
            size_tag = "szCs" if p.get("complex") and "szCs" in p else "sz"
            if r["fallback"]:
                pass    # judged as a whole when its mc:AlternateContent closes
            elif p.get("vanish"):
                hit = ("hidden-run", p["vanish"])
            elif r["shape"]:
                hit = ("hidden-run", "hidden shape")
            elif p.get("web"):
                hit = ("web-hidden", "w:webHidden")
            elif size_tag in p and p[size_tag] <= TINY_HALF_POINTS:
                hit = ("tiny-font", f"w:{size_tag} {p[size_tag]} (half-points)")
            elif "w" in p and p["w"] <= TINY_CHARACTER_SCALE:
                hit = ("tiny-font", f"w:w {p['w']}%")
            elif "colour" in p:
                bg = p.get("highlight") or r["shd"]
                if bg is None and para is not None:
                    bg = para["bg"]
                if bg is None and cells:
                    bg = cells[-1]
                    if bg is None and tables and tables[-1]:
                        bg = UNKNOWN
                if bg is None:
                    bg = page
                judged = colour_hidden(p["colour"], bg)
                if judged is not None:
                    hit = ("invisible-colour", judged[0].replace(
                        "#%02x%02x%02x" % p["colour"][:3], p["colour_name"], 1))
                elif bg is UNKNOWN and colour_hidden(p["colour"], None) is not None:
                    # Light text where a table style or a pattern may or may
                    # not shade it: neither visible nor hidden on what we see.
                    hit = ("unknown-colour", f"w:color {p['colour_name']} on a background "
                                             "this module cannot see")
            if hit is None:
                last = None
                continue
            removable = r["plain"] and hit[0] not in UNJUDGED
            if last is not None and last["kind"] == hit[0]:
                last["spans"].append([r["start"], end])
                last["_texts"].append(text)
                last["removable"] = last["removable"] and removable
            else:
                rec = make_record(hit[0], "docx", name, "", [(r["start"], end)], removable, hit[1])
                rec["_texts"] = [text]
                rec["paragraph"] = docx_paragraph_index(para_starts, r["start"])
                records.append(rec)
                last = rec
        elif (in_del is not None and tag == in_del["tag"] and not stack.count(tag)):
            start, held = in_del["start"], in_del["tag"]
            in_del = None
            seg = xml[start:end]
            pattern = DEL_TEXT if held == "w:del" else W_T
            text = "".join(html.unescape(m.group(1)) for m in pattern.finditer(seg))
            if not text.strip():
                continue
            if last is not None and last["kind"] == "tracked-deletion":
                last["spans"].append([start, end])
                last["_texts"].append(text)
            else:
                rec = make_record("tracked-deletion", "docx", name, "", [(start, end)], True, held)
                rec["_texts"] = [text]
                rec["paragraph"] = docx_paragraph_index(para_starts, start)
                records.append(rec)
                last = rec
        elif tag == "w:p":
            para = None
            last = None
        elif tag == "w:tc" and cells:
            cells.pop()
        elif tag == "w:tbl" and tables:
            tables.pop()
        elif tag == "mc:Fallback" and fallbacks:
            fallbacks.pop()
        elif tag == "mc:AlternateContent" and alternates:
            alternate_record(alternates.pop(), end)
        while hidden_shapes and hidden_shapes[-1] >= len(stack):
            hidden_shapes.pop()
    for rec in records:
        set_text(rec, collapse("".join(rec.pop("_texts"))))
    return records


DEL_TEXT = re.compile(r"<w:delText(?:[ \t\n\r][^>]*)?>([^<]*)</w:delText>")
TINY_CHARACTER_SCALE = 10    # w:w, percent: at or under this a run is unreadable
FIELD_WORDS = 3              # words in a field instruction that make it a record
W_T = re.compile(r"<w:t(?:[ \t\n\r][^>]*)?>([^<]*)</w:t>")


def docx_page_colour(document_xml):
    m = re.search(r"<w:background[ \t\n\r][^>]*?(?<=[ \t\n\r])w:color=\"([0-9A-Fa-f]{6})\"", document_xml)
    if m:
        return parse_colour(m.group(1))
    return None


def find_docx_comments(xml, name="word/comments.xml"):
    records = []
    for tok in comment_elements(xml):
        start, end, cid = tok
        text = "".join(html.unescape(m.group(1)) for m in W_T.finditer(xml[start:end]))
        if not text.strip():
            continue
        rec = make_record("comment", "docx", name, text, [(start, end)], True,
                          f"w:comment {cid}")
        records.append(rec)
    return records


def comment_elements(xml):
    """(start, end, id) of every top-level w:comment element."""
    out = []
    depth = 0
    open_at = None
    cid = None
    for tok in xml_tokens(xml):
        if tok[0] == "start" and tok[3] == "w:comment":
            if depth == 0:
                open_at, cid = tok[1], tok[4].get("w:id", "")
            depth += 1
        elif tok[0] == "end" and tok[3] == "w:comment" and depth:
            depth -= 1
            if depth == 0:
                out.append((open_at, tok[2], cid))
    return out


def find_hidden_docx(parts):
    """Hidden-content records of a Word package, given {part name: XML}."""
    records = []
    page = docx_page_colour(parts.get("word/document.xml", ""))
    for name in sorted(parts):
        if name == "word/comments.xml" or STRAY_COMMENTS.match(name):
            # A stray comments part makes comment removal unsafe (below), so
            # its comments are listed and never removed.
            records += find_docx_comments(parts[name], name)
        elif PARTS_DOCX.match(name):
            records += find_hidden_docx_part(name, parts[name], page)
    order = {n: k for k, n in enumerate(docx_part_order(parts))}
    records.sort(key=lambda r: (order.get(r["part"], 99), r["spans"][0][0]))
    comments = [r for r in records if r["kind"] == "comment"]
    ids = comment_ids_of(parts, comments)
    if comments and not comment_removal_is_safe(parts, ids):
        for rec in comments:
            rec["removable"] = False
    return public(records)


def docx_part_order(parts):
    names = [n for n in parts if PARTS_DOCX.match(n) or STRAY_COMMENTS.match(n)]
    return sorted(names, key=lambda n: (n != "word/document.xml",
                                        2 if STRAY_COMMENTS.match(n) else n == "word/comments.xml", n))


COMMENT_PARTS = {"word/comments.xml", "word/commentsExtended.xml", "word/commentsIds.xml",
                 "word/commentsExtensible.xml"}
COMMENT_PART = re.compile(r"^word/comments[^/]*\.xml\Z")


def local(name):
    """An XML name without its prefix: Word's w15/w16cid/w16cex are conventions."""
    return name.rsplit(":", 1)[-1]


def local_attr(attrs, name):
    for key, value in attrs.items():
        if local(key) == name:
            return value
    return None


def comment_paragraph_ids(xml, ids=None):
    """{paraId} of the paragraphs of the w:comment elements (only ids, when given)."""
    out = set()
    for start, end, cid in comment_elements(xml):
        if ids is None or cid in ids:
            for tok in xml_tokens(xml[start:end]):
                if tok[0] in ("start", "empty") and tok[3] == "w:p":
                    pid = local_attr(tok[4], "paraId")
                    if pid:
                        out.add(pid.upper())
    return out


def entry_spans(xml, element, keep):
    """(start, end, attrs) of every top-level element with local name element,
    and whether keep(attrs) holds, as [(start, end, attrs, kept)]."""
    out = []
    depth = 0
    open_at = None
    open_attrs = None
    for tok in xml_tokens(xml):
        if tok[0] == "text":
            continue
        if local(tok[3]) != element:
            continue
        if tok[0] == "empty" and depth == 0:
            out.append((tok[1], tok[2], tok[4], keep(tok[4])))
        elif tok[0] == "start":
            if depth == 0:
                open_at, open_attrs = tok[1], tok[4]
            depth += 1
        elif tok[0] == "end" and depth:
            depth -= 1
            if depth == 0:
                out.append((open_at, tok[2], open_attrs, keep(open_attrs)))
    return out


def comment_anchor_spans(xml, ids):
    """Ranges of the range marks and the references of the given comment ids.

    A reference run goes whole only when it holds nothing but its run
    properties and the reference; otherwise only the reference element goes.
    """
    spans = []
    run = None
    for tok in xml_tokens(xml):
        if tok[0] == "text":
            continue
        kind, start, end, tag = tok[0], tok[1], tok[2], tok[3]
        if tag in ("w:commentRangeStart", "w:commentRangeEnd") and kind == "empty":
            if tok[4].get("w:id") in ids:
                spans.append((start, end))
        elif tag == "w:r" and kind == "start":
            run = {"start": start, "depth": 0, "refs": [], "other": False}
        elif tag == "w:r" and kind == "end" and run is not None:
            if run["refs"] and not run["other"]:
                spans.append((run["start"], end))
            else:
                spans.extend(run["refs"])
            run = None
        elif run is not None:
            if kind == "start":
                run["depth"] += 1
            top = run["depth"] == (1 if kind == "start" else 0)
            if tag == "w:commentReference" and kind == "empty" and run["depth"] == 0:
                if tok[4].get("w:id") in ids:
                    run["refs"].append((start, end))
                else:
                    run["other"] = True
            elif tag != "w:rPr" and top and kind in ("start", "empty"):
                run["other"] = True
            if kind == "end":
                run["depth"] -= 1
        elif tag == "w:commentReference" and kind == "empty" and tok[4].get("w:id") in ids:
            spans.append((start, end))
    return spans


def comment_ids_of(parts, records):
    """The w:id of the comment each record stands for, found by its span, never
    read back out of the trigger, which is display text and may be cut short."""
    starts = {s: cid for s, _, cid in comment_elements(parts.get("word/comments.xml", ""))}
    return {starts[r["spans"][0][0]] for r in records
            if r["part"] == "word/comments.xml" and r["spans"][0][0] in starts}


def comment_removal_spans(parts, comment_ids):
    """{part: [spans]} that remove the given Word comments everywhere they are
    referenced: the comment, its range marks and reference, and its entries in
    commentsExtended.xml (paraId), commentsIds.xml (paraId) and
    commentsExtensible.xml (durableId). Spans index the parts as given; the
    caller merges them with every other deletion in the same part and cuts
    once, since cutting one list and then another would index the second into
    text the first already moved."""
    out = {}
    comments = parts.get("word/comments.xml", "")
    para_ids = comment_paragraph_ids(comments, comment_ids)
    spans = [(s, e) for s, e, cid in comment_elements(comments) if cid in comment_ids]
    if spans:
        out["word/comments.xml"] = spans
    for name, xml in parts.items():
        if PARTS_DOCX.match(name) and name != "word/comments.xml":
            anchors = comment_anchor_spans(xml, comment_ids)
            if anchors:
                out[name] = anchors
    durable = set()
    if "word/commentsIds.xml" in parts:
        xml = parts["word/commentsIds.xml"]
        entries = entry_spans(xml, "commentId",
                              lambda a: (local_attr(a, "paraId") or "").upper() not in para_ids)
        durable = {(local_attr(a, "durableId") or "").upper() for _, _, a, kept in entries if not kept}
        gone = [(s, e) for s, e, _, kept in entries if not kept]
        if gone:
            out["word/commentsIds.xml"] = gone
    if "word/commentsExtended.xml" in parts:
        xml = parts["word/commentsExtended.xml"]
        gone = [(s, e) for s, e, _, kept in entry_spans(
            xml, "commentEx", lambda a: (local_attr(a, "paraId") or "").upper() not in para_ids)
            if not kept]
        if gone:
            out["word/commentsExtended.xml"] = gone
    if "word/commentsExtensible.xml" in parts and durable:
        xml = parts["word/commentsExtensible.xml"]
        gone = [(s, e) for s, e, _, kept in entry_spans(
            xml, "commentExtensible",
            lambda a: (local_attr(a, "durableId") or "").upper() not in durable) if not kept]
        if gone:
            out["word/commentsExtensible.xml"] = gone
    return out


def plan_comment_removal(parts, comment_ids):
    """{part: new XML} that removes the given Word comments and nothing else."""
    return {name: delete_spans(parts[name], merge_spans(spans))
            for name, spans in comment_removal_spans(parts, comment_ids).items()}


def well_formed(xml):
    """Every start tag closed in order, by this module's own reader."""
    stack = []
    for tok in xml_tokens(xml):
        if tok[0] == "start":
            stack.append(tok[3])
        elif tok[0] == "end":
            if not stack or stack.pop() != tok[3]:
                return False
    return not stack


def comment_links(parts):
    """What the comment parts and the document parts say about each other:
    (comment ids, comment paraIds, referenced ids, extended paraIds and
    parents, ids-part paraIds, ids-part durableIds, extensible durableIds)."""
    comments = parts.get("word/comments.xml", "")
    cids = {cid for _, _, cid in comment_elements(comments)}
    pids = comment_paragraph_ids(comments)
    refs = set()
    for name, xml in parts.items():
        if PARTS_DOCX.match(name) and name != "word/comments.xml":
            for tok in xml_tokens(xml):
                if tok[0] != "text" and tok[3] in ("w:commentRangeStart", "w:commentRangeEnd",
                                                   "w:commentReference"):
                    refs.add(tok[4].get("w:id"))
    ext = set()
    for _, _, a, _ in entry_spans(parts.get("word/commentsExtended.xml", ""), "commentEx",
                                  lambda a: True):
        ext.add((local_attr(a, "paraId") or "").upper())
        if local_attr(a, "paraIdParent"):
            ext.add(local_attr(a, "paraIdParent").upper())
    id_pids, id_durable = set(), set()
    for _, _, a, _ in entry_spans(parts.get("word/commentsIds.xml", ""), "commentId",
                                  lambda a: True):
        id_pids.add((local_attr(a, "paraId") or "").upper())
        id_durable.add((local_attr(a, "durableId") or "").upper())
    extensible = {(local_attr(a, "durableId") or "").upper() for _, _, a, _ in entry_spans(
        parts.get("word/commentsExtensible.xml", ""), "commentExtensible", lambda a: True)}
    return cids, pids, refs, ext, id_pids, id_durable, extensible


def comment_removal_is_safe(parts, comment_ids):
    """Whether removing these comments leaves every comment link consistent.

    False when the package has a comment part this module does not know, when
    a changed part no longer reads as well-formed XML, when a link that was
    whole before now points at nothing (a range mark or reference, a
    commentsExtended entry or its parent, a commentsIds or commentsExtensible
    entry), or when reading the result back still finds a removed comment.
    """
    if any(COMMENT_PART.match(n) and n not in COMMENT_PARTS for n in parts):
        return False
    changed = plan_comment_removal(parts, comment_ids)
    after = {**parts, **changed}
    if not all(well_formed(xml) for xml in changed.values()):
        return False
    b_cids, b_pids, b_refs, b_ext, b_idp, b_idd, b_exs = comment_links(parts)
    a_cids, a_pids, a_refs, a_ext, a_idp, a_idd, a_exs = comment_links(after)
    if a_cids & comment_ids or a_cids != b_cids - comment_ids:
        return False
    # A dangling link that already dangled is not this removal's doing.
    if (a_refs - a_cids) - (b_refs - b_cids):
        return False
    if (a_ext - a_pids) - (b_ext - b_pids) or (a_idp - a_pids) - (b_idp - b_pids):
        return False
    if (a_exs - a_idd) - (b_exs - b_idd):
        return False
    left = {cid for _, _, cid in comment_elements(after.get("word/comments.xml", ""))}
    return not (left & comment_ids)


def remove_hidden_docx(parts, records=None):
    """{part: new XML} for every part removal changes (see REMOVAL).

    Every deletion in a part, the records' and the comments' anchors alike, is
    merged into one sorted list and cut once. A changed part that no longer
    reads as well-formed XML refuses the whole removal (RemovalRefused):
    nothing is returned to be written."""
    if records is None:
        records = find_hidden_docx(parts)
    by_part = {}
    for rec in records:
        if rec["removable"] and rec["kind"] != "comment":
            by_part.setdefault(rec["part"], []).extend(rec["spans"])
    comment_ids = comment_ids_of(parts, [r for r in records
                                         if r["removable"] and r["kind"] == "comment"])
    if comment_ids:
        for name, spans in comment_removal_spans(parts, comment_ids).items():
            by_part.setdefault(name, []).extend(spans)
    return cut_parts(parts, by_part)


def cut_parts(parts, by_part):
    """{part: new XML} with each part's merged spans cut once, or RemovalRefused
    when a changed part would not be well-formed."""
    out = {}
    for name in sorted(by_part):
        if name not in parts:
            continue
        new = delete_spans(parts[name], merge_spans(by_part[name]))
        if new == parts[name]:
            continue
        if not well_formed(new):
            raise RemovalRefused(f"removing it would leave {name} not well-formed XML")
        out[name] = new
    return out


class RemovalRefused(ValueError):
    """Removal would damage the document or change what a reader sees; str()
    says why. Nothing was changed, and every record stays in place."""


REMOVAL_ROUNDS = 4    # passes to a fixpoint before a removal is refused


def kept_text(fmt, source):
    """(text, records): the text a reader keeps in an HTML or Markdown source,
    every readable text node and the text of every record removal leaves,
    without whitespace, and the source's records."""
    records, kept = (scan_html(source) if fmt == "html" else scan_markdown(source))
    gone = merge_spans([s for r in records if r["removable"] for s in r["spans"]])
    pieces = []
    g = 0
    for start, raw in kept:
        end = start + len(raw)
        while g < len(gone) and gone[g][1] <= start:
            g += 1
        at, k = start, g
        while k < len(gone) and gone[k][0] < end:
            pieces.append(source[at:max(at, gone[k][0])])
            at = max(at, gone[k][1])
            k += 1
        pieces.append(source[at:end] if at < end else "")
    # Compared without whitespace: removing a hidden element can join or split
    # the whitespace around it, which hides and reveals nothing.
    return "".join(html.unescape("".join(pieces)).split()), public(records)


def remove_hidden_text(fmt, source, records=None):
    """An HTML or Markdown source without its removable records.

    Removal runs to a fixpoint: deleting a record can expose another (an end
    tag that closed an element goes with it), so the output is looked at again
    and what is still removable goes too, for at most REMOVAL_ROUNDS passes.
    Then the text a reader keeps must be what it was: a removal that would
    hide, move into a hidden element, or delete text that was readable is
    refused (RemovalRefused), never written."""
    before, found = kept_text(fmt, source)
    records = found if records is None else records
    out = source
    for _ in range(REMOVAL_ROUNDS):
        spans = [s for r in records if r["removable"] for s in r["spans"]]
        if not spans:
            break
        out = delete_spans(out, merge_spans(spans))
        after, records = kept_text(fmt, out)
        if after != before:
            raise RemovalRefused("removing it would change the text a reader sees")
    else:
        if any(r["removable"] for r in records):
            raise RemovalRefused(f"text is still hidden after {REMOVAL_ROUNDS} passes")
    return out


def merge_spans(spans):
    out = []
    for s, e in sorted((s, e) for s, e in spans):
        if out and s <= out[-1][1]:
            out[-1][1] = max(out[-1][1], e)
        else:
            out.append([s, e])
    return out


# --------------------------------------------------------------- ODT ----

def odt_length_pt(value):
    m = LENGTH.match(value.strip())
    if not m:
        return None
    n, unit = finite(float(m.group(1))), ascii_lower(m.group(2) or "pt")
    if n is None:
        return None
    if unit == "%":
        return n * 12 / 100 if n == 0 else None
    if unit in PX_PER:
        return finite(n * PX_PER[unit] * 3 / 4)
    return None


def odt_styles(xml):
    """{style name: {"display_none", "colour", "bg", "size_pt", "raw"}} of the automatic styles."""
    styles = {}
    current = None
    for tok in xml_tokens(xml):
        if tok[0] in ("start", "empty") and tok[3] == "style:style":
            current = {}
            styles[tok[4].get("style:name", "")] = current
            if tok[0] == "empty":
                current = None
        elif tok[0] == "end" and tok[3] == "style:style":
            current = None
        elif current is not None and tok[0] in ("start", "empty") and tok[3] in (
                "style:text-properties", "style:paragraph-properties"):
            a = tok[4]
            if tok[3] == "style:text-properties":
                if ascii_lower(a.get("text:display", "")) in ("none", "true"):
                    current["display_none"] = True
                if a.get("style:use-window-font-color", "") != "true" and "fo:color" in a:
                    c = parse_colour(a["fo:color"])
                    if c is not None:
                        current["colour"] = c
                        current["colour_name"] = a["fo:color"]
                # The smallest of the Latin, Asian and complex-script sizes, and
                # a character scale of a few percent, all read as a font size.
                for attr in ("fo:font-size", "style:font-size-asian", "style:font-size-complex"):
                    if attr in a:
                        pt = odt_length_pt(a[attr])
                        if pt is not None and ("size_pt" not in current or pt < current["size_pt"][0]):
                            current["size_pt"] = (pt, f"{attr} {a[attr]}")
                scale = a.get("style:text-scale", "").strip()
                if scale.endswith("%") and number(scale[:-1]) is not None and \
                        number(scale[:-1]) <= TINY_CHARACTER_SCALE:
                    current["size_pt"] = (0.0, f"style:text-scale {scale}")
            if "fo:background-color" in a:
                c = parse_colour(a["fo:background-color"])
                if c is not None:
                    current["bg"] = c if isinstance(c, tuple) and c[3] >= 0.5 else (
                        None if isinstance(c, tuple) else UNKNOWN)
    return styles


ODT_TEXT_PARENTS = {"text:p", "text:h", "text:span", "text:a"}
ODT_STYLED = {"text:p", "text:h", "text:span", "text:a"}


def find_hidden_odt(parts):
    """Hidden-content records of an ODF text package, given {"content.xml": XML}."""
    xml = parts.get("content.xml")
    if xml is None:
        return []
    styles = odt_styles(xml)
    tokens = xml_tokens(xml)
    records = []
    para_count = 0
    stack = []          # dicts: name, start, colour, colour_name, bg, size, whole(record)
    special = None      # the open annotation / deleted region being collected
    whole = None
    current = None
    for tok in tokens:
        kind = tok[0]
        if kind == "text":
            if special is not None:
                top = stack[-1]["name"] if stack else ""
                if top not in ("dc:creator", "dc:date") and not special.get("in_info"):
                    special["texts"].append(xml[tok[1]:tok[2]])
                continue
            if not stack:
                continue
            raw = xml[tok[1]:tok[2]]
            if whole is not None:
                whole["_texts"].append(raw)
                continue
            if not raw.strip():
                continue
            top = stack[-1]
            hit = None
            if top["size"] is not None and top["size"][0] <= TINY_FONT_PT:
                hit = ("tiny-font", top["size"][1], top["size_owner"])
            elif top["colour"] is not None:
                judged = colour_hidden(top["colour"], top["bg"])
                if judged is not None:
                    hit = ("invisible-colour", f"fo:color {top['colour_name']}", top["colour_owner"])
                elif isinstance(top["colour"], str):
                    hit = ("unknown-colour", f"fo:color {top['colour_name']} cannot be judged",
                           top["colour_owner"])
            if hit is None:
                current = None
                continue
            if current is not None and current["kind"] == hit[0] and current["_owner"] == hit[2]:
                current["spans"].append([tok[1], tok[2]])
                current["_texts"].append(raw)
            else:
                rec = make_record(hit[0], "odt", "content.xml", "", [(tok[1], tok[2])],
                                  hit[0] != "unknown-colour", hit[1])
                rec["_texts"] = [raw]
                rec["_owner"] = hit[2]
                rec["paragraph"] = para_count or None
                records.append(rec)
                current = rec
            continue
        _, start, end, tag, attrs = tok
        if kind in ("start", "empty"):
            if tag in ("text:p", "text:h") and special is None:
                para_count += 1
            if special is not None:
                if tag == "office:change-info":
                    special["in_info"] = special.get("in_info", 0) + (kind == "start")
                elif tag == "text:s":
                    special["texts"].append(" ")
                if kind == "start":
                    stack.append({"name": tag})
                continue
            if tag == "office:annotation" and kind == "start":
                special = {"kind": "comment", "start": start, "texts": [], "depth": len(stack),
                           "name": attrs.get("office:name", "")}
                stack.append({"name": tag})
                current = None
                continue
            if tag == "text:changed-region" and kind == "start":
                special = {"kind": "tracked-deletion", "start": start, "texts": [],
                           "depth": len(stack), "id": attrs.get("text:id", ""), "deletion": False}
                stack.append({"name": tag})
                current = None
                continue
            parent = stack[-1] if stack else {"colour": None, "colour_name": None, "bg": None,
                                               "size": None, "colour_owner": None,
                                               "size_owner": None}
            el = {"name": tag, "start": start, "colour": parent.get("colour"),
                  "colour_name": parent.get("colour_name"), "bg": parent.get("bg"),
                  "size": parent.get("size"), "colour_owner": parent.get("colour_owner"),
                  "size_owner": parent.get("size_owner"), "whole": None}
            if tag in ODT_STYLED:
                st = styles.get(attrs.get("text:style-name", ""), {})
                if "colour" in st:
                    el["colour"], el["colour_name"], el["colour_owner"] = st["colour"], st["colour_name"], start
                if "bg" in st:
                    el["bg"] = st["bg"]
                if "size_pt" in st:
                    el["size"], el["size_owner"] = st["size_pt"], start
                if st.get("display_none") and whole is None:
                    rec = make_record("hidden-run", "odt", "content.xml", "", [(start, end)], True,
                                      f"text:display=\"none\" ({attrs.get('text:style-name')})")
                    rec["_texts"] = []
                    rec["paragraph"] = para_count or None
                    records.append(rec)
                    el["whole"] = rec
                    whole = rec
                    current = None
            display = ascii_lower(attrs.get("text:display", ""))
            if tag == "text:section" and whole is None and display in ("none", "condition"):
                hidden = display == "none"
                rec = make_record("hidden-run", "odt", "content.xml", "", [(start, end)], hidden,
                                  f'text:section text:display="{display}"',
                                  cls="deceptive" if hidden else "interface")
                rec["_texts"] = []
                rec["paragraph"] = (para_count + 1) or None
                records.append(rec)
                el["whole"] = rec
                whole = rec
                current = None
            if tag == "text:hidden-paragraph" and whole is None and \
                    ascii_lower(attrs.get("text:is-hidden", "")) == "true":
                # The paragraph it sits in is hidden: from the paragraph's start.
                host = next((e for e in reversed(stack) if e["name"] in ("text:p", "text:h")), None)
                if host is not None:
                    rec = make_record("hidden-run", "odt", "content.xml", "",
                                      [(host["start"], end)], True, "text:hidden-paragraph")
                    rec["_texts"] = []
                    rec["paragraph"] = para_count or None
                    records.append(rec)
                    host["whole"] = rec
                    whole = rec
                    current = None
            if tag == "text:hidden-text" and whole is None and \
                    ascii_lower(attrs.get("text:is-hidden", "")) == "true":
                rec = make_record("hidden-run", "odt", "content.xml", "", [(start, end)], True,
                                  "text:hidden-text")
                rec["_texts"] = []
                rec["_fallback"] = attrs.get("text:string-value", "")
                rec["paragraph"] = para_count or None
                records.append(rec)
                if kind == "start":
                    el["whole"] = rec
                    whole = rec
                current = None
            if tag == "text:s" and whole is not None:
                whole["_texts"].append(" ")
            if kind == "start":
                stack.append(el)
            continue
        # end tag
        el = stack.pop() if stack else {"name": tag}
        if special is not None:
            if tag == "office:change-info":
                special["in_info"] = max(0, special.get("in_info", 0) - 1)
            if tag == "text:deletion":
                special["deletion"] = True
            if len(stack) == special["depth"]:
                if special["kind"] == "comment":
                    text = "".join(special["texts"])
                    if text.strip():
                        rec = make_record("comment", "odt", "content.xml", html.unescape(text),
                                          [(special["start"], end)], True,
                                          f"office:annotation {special['name']}".strip())
                        rec["paragraph"] = para_count or None
                        records.append(rec)
                elif special["deletion"]:
                    text = "".join(special["texts"])
                    if text.strip():
                        rec = make_record("tracked-deletion", "odt", "content.xml",
                                          html.unescape(text), [(special["start"], end)], True,
                                          f"text:changed-region {special['id']}".strip())
                        records.append(rec)
                special = None
            continue
        if el.get("whole") is not None and el["whole"] is whole:
            whole["spans"] = [[el["start"], end]]
            whole = None
        if tag in ("text:p", "text:h"):
            current = None
    out = []
    for rec in records:
        if "_texts" in rec:
            text = collapse(html.unescape("".join(rec.pop("_texts"))))
            fallback = rec.pop("_fallback", "")
            text = text or collapse(fallback)
            rec.pop("_owner", None)
            if not text:
                continue
            set_text(rec, text)
        out.append(rec)
    out.sort(key=lambda r: r["spans"][0][0])
    return public(out)


def remove_hidden_odt(parts, records=None):
    """{"content.xml": new XML} when removal changes it, else {}."""
    xml = parts.get("content.xml")
    if xml is None:
        return {}
    if records is None:
        records = find_hidden_odt(parts)
    spans = []
    tokens = xml_tokens(xml)
    opened = {tok[1]: tok[4] for tok in tokens
              if tok[0] == "start" and tok[3] in ("office:annotation", "text:changed-region")}
    names, changes = set(), set()
    for rec in records:
        if not rec["removable"]:
            continue
        spans += rec["spans"]
        attrs = opened.get(rec["spans"][0][0], {})
        if rec["kind"] == "comment" and "office:name" in attrs:
            names.add(attrs["office:name"])
        if rec["kind"] == "tracked-deletion" and "text:id" in attrs:
            changes.add(attrs["text:id"])
    for tok in tokens if names or changes else ():
        if tok[0] != "empty":
            continue
        if tok[3] == "office:annotation-end" and tok[4].get("office:name") in names:
            spans.append((tok[1], tok[2]))
        elif tok[3] == "text:change" and tok[4].get("text:change-id") in changes:
            spans.append((tok[1], tok[2]))
    return cut_parts(parts, {"content.xml": spans} if spans else {})


# ------------------------------------------------------------- entry ----

def find_hidden(fmt, data):
    """Every hidden-content record of data in format fmt (see the docstring)."""
    if fmt == "html":
        return find_hidden_html(data)
    if fmt == "markdown":
        return find_hidden_markdown(data)
    if fmt == "docx":
        return find_hidden_docx(data)
    if fmt == "odt":
        return find_hidden_odt(data)
    raise ValueError(f"unknown format {fmt!r}")


def remove_hidden(fmt, data, records=None):
    """data with every removable record deleted: a str, or {part: XML} of the changed parts."""
    if fmt in ("html", "markdown"):
        return remove_hidden_text(fmt, data, records)
    if fmt == "docx":
        return remove_hidden_docx(data, records)
    if fmt == "odt":
        return remove_hidden_odt(data, records)
    raise ValueError(f"unknown format {fmt!r}")


def verify_hidden(fmt, data):
    """Remove, then look again.

        {"output": <remove_hidden() result, packages merged with the untouched parts>,
         "removed": <records removed>, "remaining": <find_hidden() of the output>}
    """
    records = find_hidden(fmt, data)
    try:
        out = remove_hidden(fmt, data, records)
    except RemovalRefused as refusal:
        return {"output": data, "removed": 0, "remaining": records, "refused": str(refusal)}
    if fmt in ("docx", "odt"):
        out = {**data, **out}
    remaining = find_hidden(fmt, out)
    removed = sum(1 for r in records if r["removable"])
    return {"output": out, "removed": removed, "remaining": remaining, "refused": None}
