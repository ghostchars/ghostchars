#!/usr/bin/env python3
"""Tests for markdown_marks.py. Run: python3 tests/test_markdown_marks.py

Every rule removes what it should and keeps what it should, the protected
shapes (arithmetic, intraword underscores, hashtags, URLs, reference links,
tables, raw HTML) come back byte-identical, chat answers in several scripts
lose exactly their marks, findings describe the edit exactly, a second strip
changes nothing outside the documented exposures, and every rule stays linear
on hostile input. tools/gen_golden.py imports CASES, ADVERSARIAL and
EXPOSURES, so the TypeScript and Swift ports are held to the same inputs.
Invisible and no-break characters are spelled as escapes.
"""
import os
import random
import subprocess
import sys
import tempfile
import time
import unicodedata

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, ".."))

import markdown_marks as mm  # noqa: E402
import strip_invisible as si  # noqa: E402

# (id, note, input, expected text after strip_markdown)
CASES = [
    # ---------------------------------------------------------- emphasis
    ("strong-stars", "** around a word", "a **bold** word", "a bold word"),
    ("strong-underscores", "__ around a word", "a __bold__ word", "a bold word"),
    ("em-star", "* around a word", "an *italic* word", "an italic word"),
    ("em-underscore", "_ around a word", "an _italic_ word", "an italic word"),
    ("strong-em", "*** around a word", "very ***loud*** text", "very loud text"),
    ("strike", "~~ around a word", "was ~~wrong~~ right", "was wrong right"),
    ("nested-emphasis", "emphasis inside strong", "**bold *and italic* text**",
     "bold and italic text"),
    ("nested-strong-in-em", "strong inside emphasis", "*a **b** c*", "a b c"),
    ("strong-whole-line", "a bold line", "**Summary**", "Summary"),
    ("strong-colon-inside", "the chat label shape", "**Price:** 20 euros", "Price: 20 euros"),
    ("strong-colon-outside", "colon after the marks", "**Price**: 20 euros", "Price: 20 euros"),
    ("strong-intraword-letters", "a plural after the marks", "two **API**s", "two APIs"),
    ("em-unmatched-open", "an opener with no closer", "a **b c", "a **b c"),
    ("em-unmatched-close", "a closer with no opener", "a b** c", "a b** c"),
    ("em-mismatched-counts", "** closed by *", "**a* b", "*a b"),
    ("strike-single-tilde", "one tilde is approximately", "~5 minutes and ~x~", "~5 minutes and ~x~"),
    ("strike-triple-tilde", "three tildes inline are text", "a ~~~b~~~ c", "a ~~~b~~~ c"),
    ("em-across-lines", "no emphasis across a line break", "a *b\nc* d", "a *b\nc* d"),
    ("em-punctuation-inside", "emphasis around punctuation", "say *\"hi\"* now", "say \"hi\" now"),
    ("em-rule-of-three", "CommonMark rule of three", "*foo**bar**baz*", "foobarbaz"),
    # ---------------------------------------------------------- protected
    ("arith-spaced", "spaced arithmetic", "2 * 3 * 4 = 24", "2 * 3 * 4 = 24"),
    ("arith-tight", "unspaced arithmetic", "2*3*4 = 24 and a*b*c", "2*3*4 = 24 and a*b*c"),
    ("arith-power", "powers", "x**2 + y**2 and 2**10", "x**2 + y**2 and 2**10"),
    ("footnote-star", "a footnote asterisk", "price* (*excluding tax)", "price* (*excluding tax)"),
    ("lone-star", "a star alone", "rate it * out of 5", "rate it * out of 5"),
    ("snake-case", "intraword underscores", "call snake_case_name and file_name.txt",
     "call snake_case_name and file_name.txt"),
    ("hashtag", "hashtags and C#", "#hashtag at the start\nwritten in C# and F#",
     "#hashtag at the start\nwritten in C# and F#"),
    ("seven-hashes", "seven hashes are not a heading", "####### seven", "####### seven"),
    ("url-stars", "asterisks inside a URL", "see https://example.com/*path*/x_y_z here",
     "see https://example.com/*path*/x_y_z here"),
    ("url-in-strong", "a URL in bold", "**https://example.com/a_b**", "https://example.com/a_b"),
    ("url-www", "a www URL", "go to www.example.com/*x*.", "go to www.example.com/*x*."),
    ("url-paren", "a URL in parentheses", "(see https://example.com/a_(b)_c)",
     "(see https://example.com/a_(b)_c)"),
    ("reference-link", "reference links are left", "see [the docs][1]\n\n[1]: https://example.com",
     "see [the docs][1]\n\n[1]: https://example.com"),
    ("footnote", "footnotes are left", "a claim[^1]\n\n[^1]: the source", "a claim[^1]\n\n[^1]: the source"),
    ("raw-html", "raw HTML tags are left", "a <b>bold</b> and <span title=\"*x*\">y</span>",
     "a <b>bold</b> and <span title=\"*x*\">y</span>"),
    ("html-with-emphasis", "emphasis between tags goes", "<b>**x**</b>", "<b>x</b>"),
    ("comparison", "less-than and greater-than in prose", "if a < b and c > d then 1 <2",
     "if a < b and c > d then 1 <2"),
    ("plain-prose", "text with no Markdown", "Hello, world.\r\nIt costs $5 - or 4.50 EUR.\n",
     "Hello, world.\r\nIt costs $5 - or 4.50 EUR.\n"),
    ("email-signature", "an email signature dash pair", "Best,\nAnna\n--\nsent from a phone",
     "Best,\nAnna\n--\nsent from a phone"),
    ("latex", "LaTeX delimiters keep their backslashes", "\\[ E = mc^2 \\] and \\( x \\)",
     "\\[ E = mc^2 \\] and \\( x \\)"),
    ("windows-path", "a Windows path", "open C:\\Users\\me\\file_1.txt", "open C:\\Users\\me\\file_1.txt"),
    ("task-list", "task boxes stay", "- [ ] buy milk\n- [x] pay rent", "- [ ] buy milk\n- [x] pay rent"),
    ("ordered", "ordered list numbers stay", "1. one\n2) two\n10. ten", "1. one\n2) two\n10. ten"),
    ("dash-list", "a dash list stays", "- one\n  - nested", "- one\n  - nested"),
    ("indented-text", "indentation of plain lines", "    indented line\n\tand a tab",
     "    indented line\n\tand a tab"),
    ("empty", "the empty text", "", ""),
    # ---------------------------------------------------------- headings
    ("atx-levels", "every ATX level",
     "# One\n## Two\n### Three\n#### Four\n##### Five\n###### Six",
     "One\nTwo\nThree\nFour\nFive\nSix"),
    ("atx-closing", "a closing hash sequence", "## Title ##\n# Also #   ", "Title\nAlso"),
    ("atx-hash-in-text", "a hash inside the title", "# Use C# here", "Use C# here"),
    ("atx-no-closing", "a hash glued to the title is kept", "# Title#", "Title#"),
    ("atx-indent", "up to three spaces of indent", "   # Three\n    # Four", "Three\n    # Four"),
    ("atx-empty", "an empty heading", "#\n## ##", "\n"),
    ("atx-emphasis", "emphasis in a heading", "### **Step 1:** Install", "Step 1: Install"),
    ("atx-tab", "a tab after the hashes", "#\tTabbed", "Tabbed"),
    ("setext-equals", "a setext level 1", "Title\n=====\ntext", "Title\ntext"),
    ("setext-dashes", "a setext level 2", "Title\n---\ntext", "Title\ntext"),
    ("setext-short", "two signs are not an underline", "Title\n==\ntext", "Title\n==\ntext"),
    ("setext-no-paragraph", "equals with nothing above", "\n=====\n", "\n=====\n"),
    ("setext-at-end", "an underline as the last line", "Title\n====", "Title"),
    # ---------------------------------------------------------- code
    ("code-span", "backticks around code", "run `npm install` now", "run npm install now"),
    ("code-verbatim", "no emphasis inside code", "use `**kwargs` and `a_b_`", "use **kwargs and a_b_"),
    ("code-double", "a double-backtick span holding a backtick", "type `` a`b `` here", "type a`b here"),
    ("code-unclosed", "a backtick with no closer", "it`s fine", "it`s fine"),
    ("code-longer-run", "runs must match in length", "a ``b` c``", "a b` c"),
    ("code-space-only", "a span of spaces keeps them", "a `  ` b", "a    b"),
    ("fence-in-list", "a fence indented under a list item",
     "1. Install:\n    ```sh\n    pip install x\n    ```\n2. Run it",
     "1. Install:\n    pip install x\n2. Run it"),
    ("fence-backtick-info", "a backtick in the info string makes it inline code", "```a`b```", "a`b"),
    ("fence-inline", "triple backticks inline", "say ```code``` here", "say code here"),
    ("fence-crlf", "a fence with CR LF endings", "```\r\nx\r\n```\r\ny", "x\r\ny"),
    ("fence-quote-ends", "a quoted fence ends where the quote does", "> ```\n> code\nplain *x*",
     "code\nplain x"),
    # ---------------------------------------------------------- quotes, lists, rules
    ("quote", "a block quote", "> quoted **text**\n> second line", "quoted text\nsecond line"),
    ("quote-nested", "nested quotes", "> > deep\n>> also\n> \n>", "deep\nalso\n\n"),
    ("quote-no-space", "a marker with no space", ">tight", "tight"),
    ("quote-heading", "a heading in a quote", "> ## Title", "Title"),
    ("bullet-star", "star bullets become dashes", "* one\n* two\n  * nested", "- one\n- two\n  - nested"),
    ("bullet-plus", "plus bullets become dashes", "+ one\n+ two", "- one\n- two"),
    ("bullet-tab", "a bullet followed by a tab", "*\tone", "-\tone"),
    ("bullet-in-quote", "a bullet in a quote", "> * item", "- item"),
    ("bullet-bold-label", "a bold label in a bullet", "* **Speed:** fast", "- Speed: fast"),
    ("rule-dashes", "a dash rule between paragraphs", "above\n\n---\n\nbelow", "above\n\nbelow"),
    ("rule-stars", "a star rule", "above\n\n***\n\nbelow", "above\n\nbelow"),
    ("rule-underscores-spaced", "a spaced underscore rule", "a\n\n_ _ _\n\nb", "a\n\nb"),
    ("rule-start", "a rule as the first line", "---\n\ntext", "text"),
    ("rule-end", "a rule as the last line", "text\n\n---", "text\n"),
    ("rule-no-blank", "a rule under a list item", "- item\n***\nnext", "- item\nnext"),
    ("rule-indented-four", "four spaces of indent are text", "    ---", "    ---"),
    # ---------------------------------------------------------- links
    ("link", "an inline link", "read [the guide](https://example.com/guide) first",
     "read the guide (https://example.com/guide) first"),
    ("link-same", "link text equal to the URL", "[https://example.com](https://example.com)",
     "https://example.com"),
    ("link-title", "a link with a title", "[a](https://x.com \"Title\") and [b](u 'T') [c](v (T))",
     "a (https://x.com) and b (u) c (v)"),
    ("link-angle", "a destination in angle brackets", "[a](<my file.txt>)", "a (my file.txt)"),
    ("link-parens", "balanced parentheses in a destination", "[wiki](https://w.org/A_(b))",
     "wiki (https://w.org/A_(b))"),
    ("link-empty-dest", "an empty destination", "[text]()", "text"),
    ("link-empty-text", "empty link text", "[](https://x.com)", "https://x.com"),
    ("link-emphasis", "emphasis in link text", "[**Docs**](https://x.com/*a*)", "Docs (https://x.com/*a*)"),
    ("link-unclosed", "a bracket with no link after it", "[not a link] and [x] (y)",
     "[not a link] and [x] (y)"),
    ("link-space-dest", "a space ends a destination", "[a](b c)", "[a](b c)"),
    ("image", "an image", "![a cat](cat.png)", "a cat (cat.png)"),
    ("image-in-link", "an image inside a link", "[![logo](l.png)](https://x.com)",
     "logo (l.png) (https://x.com)"),
    ("autolink", "an autolink", "<https://example.com/*x*> and <mailto:a@b.c>",
     "https://example.com/*x* and mailto:a@b.c"),
    ("autolink-email", "an email autolink is left", "<anna@example.com>", "<anna@example.com>"),
    # ---------------------------------------------------------- escapes
    ("escape-kept", "other escapes keep the backslash", "a \\- b \\. c \\! d \\\\ e",
     "a \\- b \\. c \\! d \\\\ e"),
    ("escape-bracket", "an escaped bracket is not a link", "\\[a](b)", "\\[a](b)"),
    # ---------------------------------------------------------- tables
    ("table", "a table is left as it is",
     "| Name | **Score** |\n|:-----|------:|\n| *a* | 1 |\n\n**after**",
     "| Name | **Score** |\n|:-----|------:|\n| *a* | 1 |\n\nafter"),
    ("table-no-pipes-edge", "a delimiter row without outer pipes",
     "a | **b**\n--- | ---\nc | d\nplain **x**", "a | **b**\n--- | ---\nc | d\nplain x"),
    ("table-not", "a pipe with no delimiter row", "a | **b**", "a | b"),
    # ---------------------------------------------------------- line endings
    ("crlf", "CR LF endings are kept", "# T\r\n\r\n**b**\r\n", "T\r\n\r\nb\r\n"),
    ("lone-cr", "a lone CR is part of the line", "**a**\rb", "a\rb"),
    ("trailing-spaces", "trailing spaces stay", "**a**   \nb  ", "a   \nb  "),
    # ---------------------------------------------------------- scripts
    ("cjk-strong", "bold inside Chinese text", "这是**重要**的内容", "这是重要的内容"),
    ("cjk-colon", "bold ending in a full-width colon", "**注意：**这是测试", "注意：这是测试"),
    ("cjk-quotes", "bold around full-width quotes", "这是**「重要」**的", "这是「重要」的"),
    ("japanese", "a Japanese answer",
     "## 手順\n\n1. **インストール：**`npm i`を実行します。\n2. *設定*を確認。",
     "手順\n\n1. インストール：npm iを実行します。\n2. 設定を確認。"),
    ("korean", "a Korean answer", "**참고:** 이 _기능_은 ~~베타~~입니다", "참고: 이 기능은 베타입니다"),
    ("arabic", "an Arabic answer", "## ملخص\n\n- **مهم:** هذا *نص* تجريبي،\n> اقتباس",
     "ملخص\n\n- مهم: هذا نص تجريبي،\nاقتباس"),
    ("arabic-punct", "Arabic punctuation beside a delimiter", "**كلمة**، ثم *أخرى*؟",
     "كلمة، ثم أخرى؟"),
    ("hebrew", "a Hebrew line", "**שלום** עולם", "שלום עולם"),
    ("russian", "a Russian answer", "### Итог\n\n* **Важно:** это _тест_.\n* См. [документацию](https://x.ru)",
     "Итог\n\n- Важно: это тест.\n- См. документацию (https://x.ru)"),
    ("nbsp-flanking", "a no-break space counts as whitespace", "a *\u00a0b* c", "a *\u00a0b* c"),
    ("ideographic-space", "U+3000 counts as whitespace", "\u3000**\u3000x**", "\u3000**\u3000x**"),
    ("emoji", "emoji beside marks", "**\U0001F680 Launch**", "\U0001F680 Launch"),
    # ---------------------------------------------------------- chat answers
    ("chat-answer", "a typical chat answer",
     "## How to fix it\n\nHere's what to do:\n\n1. **Check the logs:** look for `ERROR`.\n"
     "2. **Restart** the service:\n\n   ```bash\n   sudo systemctl restart app\n   ```\n\n"
     "---\n\n### Notes\n\n* Use *staging* first.\n* See [the docs](https://docs.example.com).\n\n"
     "> **Tip:** keep a backup.",
     "How to fix it\n\nHere's what to do:\n\n1. Check the logs: look for ERROR.\n"
     "2. Restart the service:\n\n   sudo systemctl restart app\n\n"
     "Notes\n\n- Use staging first.\n- See the docs (https://docs.example.com).\n\n"
     "Tip: keep a backup."),
    ("chat-bold-labels", "bold-lead bullets",
     "- **Speed:** fast\n- **Cost**: low\n- **Risk** - none\n\n**Bottom line:** ship it.",
     "- Speed: fast\n- Cost: low\n- Risk - none\n\nBottom line: ship it."),
    ("chat-code-python", "a Python answer",
     "Use a dict:\n\n```python\ndef f(**kwargs):\n    return kwargs['a_b'] * 2\n```\n\n"
     "The `**kwargs` collects *keyword* arguments.",
     "Use a dict:\n\ndef f(**kwargs):\n    return kwargs['a_b'] * 2\n\n"
     "The **kwargs collects keyword arguments."),
    ("chat-nested-list", "a nested list with emphasis",
     "1. **Prepare**\n   * Gather *all* files\n   * Check `size_limit`\n2. **Ship**",
     "1. Prepare\n   - Gather all files\n   - Check size_limit\n2. Ship"),
    ("chat-mixed-script", "an answer mixing scripts",
     "**Summary / Итог / 总结：**\n\n- English *word*\n- Русское **слово**\n- 中文**词语**测试",
     "Summary / Итог / 总结：\n\n- English word\n- Русское слово\n- 中文词语测试"),
    # ---------------------------------------------------------- idempotence edges
    ("heading-then-bullet", "a heading whose text starts with a star", "## * item", "- item"),
    ("heading-then-quote", "a heading whose text starts with a quote", "# > x", "x"),
    ("heading-of-hashes", "a heading whose text is another heading", "# # x", "x"),
    ("heading-rule", "a heading whose text is a rule", "text\n## ***\nmore", "text\nmore"),
]

# Text the first strip turns into Markdown: the documented exceptions to
# idempotence. (id, note, input, expected after one strip, after two)
EXPOSURES = [
    ("exposed-code", "code content that is itself Markdown", "`*x*`", "*x*", "x"),
    ("exposed-fence", "a fenced Markdown sample", "```md\n# Title\n```", "# Title", "Title"),
    ("exposed-escape", "escaped emphasis", "\\*x\\*", "*x*", "x"),
    ("exposed-line-start", "emphasis around a heading mark", "**#** x", "# x", "x"),
    ("fence-backticks", "a fenced block keeps its content verbatim",
     "Run this:\n\n```bash\nnpm i **x**\n```\n\nDone.",
     "Run this:\n\nnpm i **x**\n\nDone.", "Run this:\n\nnpm i x\n\nDone."),
    ("fence-tildes", "a tilde fence", "~~~\n# not a heading\n~~~", "# not a heading", "not a heading"),
    ("fence-longer-close", "a closing fence longer than the opening",
     "````md\n```\ninner\n```\n`````\nafter", "```\ninner\n```\nafter", "inner\nafter"),
    ("fence-unclosed", "an unclosed fence runs to the end", "```\na *b*\nc", "a *b*\nc", "a b\nc"),
    ("fence-in-quote", "a fence inside a quote", "> ```\n> code *x*\n> ```\n> after",
     "code *x*\nafter", "code x\nafter"),
    ("link-nested", "a link inside link text is not a link", "[a [b](c) d](e)",
     "[a b (c) d](e)", "a b (c) d (e)"),
    ("escapes", "escaped marks lose the backslash", "\\*not italic\\* \\_x\\_ \\# \\` \\~ \\< \\>",
     "*not italic* _x_ # ` ~ < >", "not italic x # ` ~ < >"),
    ("escape-in-code", "no escapes inside code", "`a\\*b`", "a\\*b", "a*b"),
]

# Hostile inputs, repeated enough to show a quadratic scan, small enough to
# store in the fixture. The timing test below repeats them far more.
ADVERSARIAL = [
    ("adv-stars", "a long run of stars", "*", 2000),
    ("adv-star-words", "alternating stars and letters", "*a", 2000),
    ("adv-underscores", "alternating underscores and letters", "_a", 2000),
    ("adv-tildes", "alternating tilde pairs", "~~a", 2000),
    ("adv-brackets", "unclosed brackets", "[", 2000),
    ("adv-link-openers", "link openers with no closing parenthesis", "[a](", 2000),
    ("adv-images", "image openers", "![[", 2000),
    ("adv-backticks", "backticks between letters", "`a``b", 1000),
    ("adv-angles", "angle brackets", "<a", 2000),
    ("adv-mixed", "every opener in turn", "*_[`<](", 1000),
    ("adv-strong-em", "alternating emphasis and strong openers", "*a **b ", 1000),
    ("adv-quotes", "nested quote markers", "> ", 2000),
]


def adversarial_text(unit, times):
    return unit * times


fails = []


def check(desc, cond, got=""):
    print(("  ok  " if cond else " FAIL ") + desc + ("" if cond else f"   got={got!r}"))
    if not cond:
        fails.append(desc)


def apply(text, findings):
    """Rebuild the stripped text from the findings alone."""
    starts = [0]
    for i, c in enumerate(text):
        if c == "\n":
            starts.append(i + 1)
    out, at = [], 0
    for f in findings:
        a = starts[f["line"] - 1] + f["column"] - 1
        out.append(text[at:a])
        out.append(f["replacement"])
        at = a + f["length"]
    out.append(text[at:])
    return "".join(out)


def well_formed(text, result):
    findings = result["findings"]
    starts = [0] + [i + 1 for i, c in enumerate(text) if c == "\n"]
    offsets = [(starts[f["line"] - 1] + f["column"] - 1, f["length"]) for f in findings]
    ordered = all(a + n <= b for (a, n), (b, _) in zip(offsets, offsets[1:]))
    kinds = all(f["kind"] in mm.KINDS for f in findings)
    counts = result["counts"] == {k: sum(1 for f in findings if f["kind"] == k) for k in mm.KINDS}
    return ordered and kinds and counts and apply(text, findings) == result["text"]


def main():
    ids = [c[0] for c in CASES] + [c[0] for c in EXPOSURES] + [c[0] for c in ADVERSARIAL]
    check("case ids are unique", len(ids) == len(set(ids)))

    for cid, note, text, want in CASES:
        got = mm.strip_markdown(text)
        check(f"{cid}: {note}", got["text"] == want, got["text"])
        check(f"{cid}: findings rebuild the text, in order, counted", well_formed(text, got))
        again = mm.strip_markdown(got["text"])
        check(f"{cid}: a second strip changes nothing", again["text"] == got["text"], again["text"])
        found = mm.find_markdown(text)
        check(f"{cid}: find_markdown reports what strip_markdown does",
              found == {"findings": got["findings"], "counts": got["counts"]})
        if want == text:
            check(f"{cid}: nothing is found", got["findings"] == [], got["findings"])

    for cid, note, text, once, twice in EXPOSURES:
        first = mm.strip_markdown(text)["text"]
        second = mm.strip_markdown(first)["text"]
        check(f"{cid}: {note} (documented exposure)", (first, second) == (once, twice),
              (first, second))

    # The finding shape, spelled out once.
    got = mm.find_markdown("a **b**\n* c")
    check("finding shape", got["findings"] == [
        {"kind": "strong", "line": 1, "column": 3, "length": 2, "replacement": ""},
        {"kind": "strong", "line": 1, "column": 6, "length": 2, "replacement": ""},
        {"kind": "bullet", "line": 2, "column": 1, "length": 1, "replacement": "-"},
    ], got["findings"])
    check("counts list every kind", list(got["counts"]) == list(mm.KINDS))
    got = mm.find_markdown("[a](u)")["findings"]
    check("link findings carry the replacement",
          [(f["column"], f["length"], f["replacement"]) for f in got] == [(1, 1, ""), (3, 4, " (u)")], got)
    got = mm.find_markdown("x\n---")["findings"]
    check("a last removed line takes the line ending before it",
          [(f["kind"], f["line"], f["column"], f["length"]) for f in got] == [("heading", 1, 2, 4)], got)
    got = mm.find_markdown("a\n\n---\n\nb")["findings"]
    check("a rule between blank lines takes one blank line with it",
          [(f["kind"], f["line"], f["column"], f["length"]) for f in got] == [("rule", 3, 1, 5)], got)
    got = mm.find_markdown("x \U0001F680 **y**")["findings"]
    check("columns count codepoints, not UTF-16 units", got[0]["column"] == 5, got)

    # The levels: Maximum turns the pass on, Standard and Strict do not, and
    # the character clean never runs it, so Maximum's character options alone
    # are Maximum without the pass.
    sample = "## Title\n\n**bold** and `code` and [a](b)\n* item"
    check("levels", mm.LEVELS == ("standard", "strict", "maximum")
          and [mm.level_strips_markdown(lv) for lv in mm.LEVELS] == [False, False, True])
    for label, on in (("standard", ()), ("strict", ("strict",)), ("maximum", si.MAX_FLAGS)):
        check(f"the {label} character clean leaves Markdown alone",
              si.clean(sample, si.option_args(on)) == sample)
    maximum = si.option_args(si.MAX_FLAGS)
    at_max = mm.clean_with_markdown(sample, maximum, mm.level_strips_markdown("maximum"))
    check("Maximum with the pass strips the marks",
          at_max["markdown_pass"] == "ran" and at_max["text"] == "Title\n\nbold and code and a (b)\n- item",
          at_max)
    without = mm.clean_with_markdown(sample, maximum, markdown=False)
    check("Maximum without the pass is the character clean",
          without == {"text": sample, "clean": sample, "markdown": None, "markdown_pass": "off"}, without)

    # The order: clean first, then the marks, in one place.
    dirty = "**a\u200b** and *\u200bb*"
    composed = mm.clean_with_markdown(dirty, si.option_args())
    check("clean_with_markdown cleans, then strips", composed["text"] == "a and b", composed["text"])
    check("clean_with_markdown reports positions in the cleaned text",
          composed["clean"] == "**a** and *b*"
          and composed["markdown"] == mm.strip_markdown(si.clean(dirty, si.option_args())))
    check("the order matters: marks beside an invisible character",
          mm.strip_markdown(dirty)["text"] != composed["text"])

    # Markdown files keep their syntax unless the pass is asked for by name.
    for name in ("notes.md", "docs/Page.MDX", "README.markdown"):
        kept = mm.clean_with_markdown(sample, maximum, True, name)
        check(f"{name}: kept, and said so", kept["markdown_pass"] == "kept-markdown-file"
              and kept["text"] == sample and kept["markdown"] is None, kept)
        forced = mm.clean_with_markdown(sample, maximum, True, name, markdown_files=True)
        check(f"{name}: stripped when asked by name", forced["markdown_pass"] == "ran", forced)
    for name in ("notes.txt", "notes.md.txt", "md", None):
        check(f"{name!r} is not a Markdown file name", not mm.is_markdown_file(name)
              and mm.clean_with_markdown(sample, maximum, True, name)["markdown_pass"] == "ran")

    # strip_invisible.py: --max runs the pass, keeps a Markdown file's syntax
    # with a notice, and --markdown asks for it by name.
    script = os.path.join(HERE, "..", "strip_invisible.py")
    with tempfile.TemporaryDirectory() as tmp:
        md, txt = os.path.join(tmp, "a.md"), os.path.join(tmp, "a.txt")
        for path in (md, txt):
            with open(path, "w", encoding="utf-8") as f:
                f.write(sample)

        def cli(*flags, data=None):
            return subprocess.run([sys.executable, script, *flags], input=data, capture_output=True,
                                  text=True, encoding="utf-8")
        done = cli("--max", "-i", md, txt)
        with open(md, encoding="utf-8") as f:
            md_after = f.read()
        with open(txt, encoding="utf-8") as f:
            txt_after = f.read()
        check("--max -i keeps a .md file's syntax", md_after == sample, md_after)
        check("--max -i says so", "a.md: a Markdown file" in done.stderr, done.stderr)
        check("--max -i strips the marks in a .txt file", txt_after == at_max["text"], txt_after)
        cli("--max", "--markdown", "-i", md)
        with open(md, encoding="utf-8") as f:
            md_after = f.read()
        check("--markdown strips a .md file", md_after == at_max["text"], md_after)
        check("--max strips a paste", cli("--max", data="**x**").stdout == "x")
        check("--markdown alone strips a paste", cli("--markdown", data="**x**").stdout == "x")
        check("the default leaves Markdown alone", cli(data="**x**").stdout == "**x**")
        check("--strict leaves Markdown alone", cli("--strict", data="**x**").stdout == "**x**")

    # The character classes.
    check("whitespace is CommonMark's", all(
        unicodedata.category(chr(cp)) == "Zs" or cp in (9, 10, 12, 13) for cp in mm.WHITESPACE)
        and all(cp in mm.WHITESPACE for cp in range(0x10000) if unicodedata.category(chr(cp)) == "Zs"))
    ranges = mm.PUNCTUATION_RANGES
    check("punctuation ranges are sorted and disjoint",
          all(a <= b < c for (a, b), (c, _) in zip(ranges, ranges[1:])))
    if unicodedata.unidata_version == mm.PUNCTUATION_UNICODE_VERSION:
        want = []
        for cp in range(0x110000):
            if unicodedata.category(chr(cp))[0] in "PS":
                if want and want[-1][1] == cp - 1:
                    want[-1][1] = cp
                else:
                    want.append([cp, cp])
        check("punctuation is general categories P and S", [tuple(r) for r in want] == list(ranges))
    else:
        print(f"  --  punctuation table check skipped: this Python has Unicode "
              f"{unicodedata.unidata_version}, the table is {mm.PUNCTUATION_UNICODE_VERSION}")
    check("full-width colon is punctuation and CJK", mm.is_punctuation("\uff1a") and mm.is_cjk("\uff1a"))
    check("Arabic comma is punctuation", mm.is_punctuation("\u060c"))
    check("Cyrillic and Arabic letters are neither", not any(
        mm.is_punctuation(c) or mm.is_cjk(c) or mm.is_whitespace(c) for c in "\u0416\u0628"))

    # Idempotence on generated chat-like prose: headings, quotes, every kind
    # of bullet, emphasis, strong, strikethrough, colon labels, links, and the
    # protected shapes, in four scripts. Seeded, so a failure reproduces.
    rng = random.Random(20261203)
    words = ["the", "price", "is", "2", "3", "snake_case", "file_name.txt", "x**2", "中文",
             "重要", "важно", "مهم", "C#", "#tag",
             "(see)", "note:", "a.b", "—", ",", "."]
    wraps = (("**", "**"), ("*", "*"), ("_", "_"), ("~~", "~~"), ("**", ":**"))
    unstable = []
    for _ in range(5000):
        lines = []
        for _ in range(rng.randint(1, 4)):
            prefix = rng.choice(["", "", "## ", "- ", "* ", "1. ", "> ", "  - "])
            tokens = []
            for _ in range(rng.randint(1, 10)):
                w, r = rng.choice(words), rng.random()
                if r < 0.20:
                    a, b = wraps[int(r * 25)]
                    w = a + w + b
                elif r < 0.22:
                    w = f"[{w}](http://u.co/{w})"
                elif r < 0.24:
                    w = rng.choice(["*", "_", "**", "~~"]) + w
                tokens.append(w)
            lines.append(prefix + " ".join(tokens))
        text = "\n".join(lines)
        once = mm.strip_markdown(text)["text"]
        if mm.strip_markdown(once)["text"] != once:
            unstable.append(text)
    check("5,000 generated chat-like texts: a second strip changes nothing", not unstable,
          unstable[:3])

    # Hostile input stays linear.
    for cid, note, unit, times in ADVERSARIAL:
        text = adversarial_text(unit, times * 100)
        t0 = time.perf_counter()
        result = mm.strip_markdown(text)
        took = time.perf_counter() - t0
        # Generous, for a loaded machine: a quadratic scan takes minutes here.
        check(f"{cid}: {note}, {len(text):,} characters in under 10 s", took < 10, f"{took:.2f}s")
        check(f"{cid}: findings rebuild the text", apply(text, result["findings"]) == result["text"])

    print(f"\n{len(fails)} failed" if fails else "\nall passed")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
