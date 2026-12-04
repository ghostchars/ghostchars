#!/usr/bin/env python3
"""Differential fuzz: hidden_content's HTML tree against a full HTML5 tree builder.

    python3 -m pip install --target /tmp/somewhere html5lib==1.1
    python3 tools/fuzz_hidden_html.py --lib /tmp/somewhere [--seed 1] [--cases 5000]

Builds random misnested markup from a small vocabulary of elements, some of
them hidden by inline style or the hidden attribute, parses it with html5lib
and with hidden_content.find_hidden_html(), and compares the words each puts
inside a whole-element-hidden element. Both sides use hidden_content's own
rules for what hides an element, so a difference is a difference in where the
tree puts the text. Not part of the gate: html5lib is not a dependency.
Exits 1 when any case differs.
"""
import argparse
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

import hidden_content as hc  # noqa: E402

WHOLE = {"hidden-attribute", "display-none", "zero-opacity", "clipped", "zero-size"}
OPENS = ["<div>", "<p>", "<span>", "<b>", "<i>", "<em>", "<a>", "<li>", "<ul>", "<table>", "<td>",
         "<div hidden>", '<span style="display:none">', '<b style="display:none">', "<p hidden>",
         '<i style="opacity:0">', "<section>", "<font>"]
CLOSES = ["</div>", "</p>", "</span>", "</b>", "</i>", "</em>", "</a>", "</li>", "</ul>",
          "</table>", "</td>", "</section>", "</font>", "</body>"]
UNRENDERED = ("script", "style", "template", "noscript", "title", "head")


def oracle_words(html5lib, source):
    doc = html5lib.parse(source, treebuilder="etree", namespaceHTMLElements=False)
    words = []

    def walk(el, hidden):
        tag = el.tag if isinstance(el.tag, str) else ""
        if tag in UNRENDERED or not isinstance(el.tag, str):
            return
        attrs = {k.lower(): v for k, v in el.attrib.items()}
        style = hc.parse_style(attrs.get("style", ""))
        hidden = hidden or hc.whole_element_hiding(style, attrs, tag) is not None
        if el.text and hidden:
            words.extend(el.text.split())
        for child in el:
            walk(child, hidden)
            if child.tail and hidden:
                words.extend(child.tail.split())

    walk(doc, False)
    return sorted(words)


def model_words(source):
    return sorted(w for r in hc.find_hidden("html", source) if r["kind"] in WHOLE
                  for w in r["text"].split())


def main():
    p = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    p.add_argument("--lib", required=True, help="directory html5lib was installed into")
    p.add_argument("--seed", type=int, default=1)
    p.add_argument("--cases", type=int, default=5000)
    args = p.parse_args()
    sys.path.insert(0, args.lib)
    import html5lib

    rng = random.Random(args.seed)
    differ = 0
    for _ in range(args.cases):
        parts = []
        for k in range(rng.randint(2, 12)):
            r = rng.random()
            parts.append(rng.choice(OPENS) if r < 0.4 else rng.choice(CLOSES) if r < 0.7
                         else f" w{k} ")
        source = "".join(parts)
        want, got = oracle_words(html5lib, source), model_words(source)
        if want != got:
            differ += 1
            if differ <= 10:
                print("DIFF", repr(source), "html5lib", want, "hidden_content", got)
    print(f"{args.cases} cases, {differ} differ")
    return 1 if differ else 0


if __name__ == "__main__":
    sys.exit(main())
