#!/usr/bin/env python3
"""Clean hidden characters inside documents, not just plain text.

Formats: .txt .md .markdown .html .htm .docx .odt  (stdlib only, no server)

    clean_file.py --show report.docx            # what is hiding, incl. document-level
    clean_file.py -i --metadata --rsids x.docx   # clean text, blank metadata, drop rsids
    clean_file.py -s --punct essay.docx          # writes essay.clean.docx
    clean_file.py --hidden-content page.html     # also drop text hidden by formatting

Text inside the document goes through the same context-aware cleaner as
strip_invisible.py, with the same flags. On top of that, documents get an
inspection of the things that hide *around* the text: invisible runs, comments,
tracked changes, authoring metadata, and Word's per-session rsid fingerprints.
Content hidden by inline formatting (white or tiny text, CSS-hidden elements,
comments, hidden runs, stored deletions) is listed by --show and removed by
--hidden-content; see hidden_content.py for what can and cannot be judged.
"""
import argparse
import html
import os
import posixpath
import re
import shutil
import sys
import tempfile
import unicodedata
import zipfile
from collections import Counter
from xml.sax.saxutils import escape as xml_escape

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import decode_payloads  # noqa: E402
import hidden_content as hc  # noqa: E402
import strip_invisible as si  # noqa: E402

TEXT_EXT = {".txt", ".md", ".markdown"}
MARKDOWN_EXT = {".md", ".markdown"}
HTML_EXT = {".html", ".htm"}
DOCX_EXT = {".docx"}
ODT_EXT = {".odt"}
SUPPORTED = TEXT_EXT | HTML_EXT | DOCX_EXT | ODT_EXT

# ------------------------------------------------------------- reporting ----

# Document text is read run by run with no line breaks between paragraphs,
# so a message carried by line ends is not decoded there.
DOCUMENT_LINE_SCHEMES = ("A message written in the spaces at the ends of paragraphs, or as tabs "
                         "versus spaces, is not read in Word and OpenDocument files.")


def summarize_hits(text):
    """Counter of (kind, flag) and Counter of codepoints for one text blob."""
    hits = si.find(text)
    return Counter((k, f) for _, _, _, k, f in hits), Counter(cp for _, _, cp, _, _ in hits)


def print_char_summary(label, by_kind, by_cp, indent="  "):
    total = sum(by_kind.values())
    if not total:
        print(f"{indent}{label}: clean")
        return
    print(f"{indent}{label}: {total} suspicious characters")
    for (kind, flag), n in sorted(by_kind.items(), key=lambda x: -x[1]):
        note = "" if flag == "default" else f"(needs {flag})"
        print(f"{indent}  {n:>5}  {kind:<16} {note}")
    for cp, n in by_cp.most_common(8):
        print(f"{indent}         U+{cp:04X} ×{n}  {unicodedata.name(chr(cp), '<unnamed>')}")


def print_payloads(text, indent="    "):
    """The hidden-message block of decode_payloads, under the text summary."""
    for line in decode_payloads.payload_lines(text, indent=indent):
        print(line)


def for_terminal(text, limit=200):
    """Document-derived text, safe for a terminal: strip_invisible's helper,
    with the shorter cap a report line wants."""
    return si.for_terminal(text, limit)


def print_hidden_report(records, indent="  ", unchecked=None):
    """The hidden-content block of --show: one line per record, or the reason
    the parts could not be read, which is never shown as an empty result."""
    if unchecked is not None:
        print(f"{indent}could not check this file for text hidden by formatting: "
              f"{for_terminal(unchecked, 300)}")
        return
    if not records:
        return
    print(f"{indent}hidden content (judged from inline formatting only):")
    for r in records:
        if r["line"] is not None:
            where = f"{r['line']}:{r['col']}"
        elif r["paragraph"] is not None:
            where = f"{for_terminal(r['part'], 80)} paragraph {r['paragraph']}"
        else:
            where = for_terminal(r["part"], 80)
        keep = "" if r["removable"] else ", not removable"
        print(f"{indent}  {for_terminal(r['kind'], 24):<18} {for_terminal(r['class'], 12):<10} {where}  "
              f"({for_terminal(r['trigger'], 120)}){keep}")
        print(f"{indent}    {for_terminal(r['text'], hc.PREVIEW_CHARS)}"
              + (f" ... ({r['length']} chars)" if r["length"] > len(r["text"]) else ""))


# --------------------------------------------------------- XML part text ----

# An XML part may be saved as UTF-8 or as UTF-16 (little or big endian), with or
# without a byte order mark, and Word opens either. A part decoded as UTF-8
# when it is UTF-16 reads as garbage and every check over it as "nothing
# found", so each part is decoded by what it says it is, strictly, and written
# back the same way. Detection follows the XML spec: a byte order mark, then
# the bytes of "<?" in UTF-16, then the encoding in the declaration, which is
# parsed by its grammar (XML 1.0 production 23) and never by a byte window.
# Whatever cannot be decided is PartDecodeError, so a caller says the part was
# not checked; tools/fuzz_xml_parts.py holds every decision to expat's.
XML_S = " \t\r\n"
XML_DECL = re.compile(
    r"<\?xml[ \t\r\n]+version[ \t\r\n]*=[ \t\r\n]*(?:\"1\.[0-9]+\"|'1\.[0-9]+')"
    r"(?:[ \t\r\n]+encoding[ \t\r\n]*=[ \t\r\n]*"
    r"(?:\"([A-Za-z][A-Za-z0-9._-]*)\"|'([A-Za-z][A-Za-z0-9._-]*)'))?"
    r"(?:[ \t\r\n]+standalone[ \t\r\n]*=[ \t\r\n]*(?:\"(?:yes|no)\"|'(?:yes|no)'))?"
    r"[ \t\r\n]*\?>")
XML_CODECS = {"UTF-8": "utf-8", "UTF-16LE": "utf-16-le", "UTF-16BE": "utf-16-be"}
UTF8_NAMES = ("UTF-8", "UTF8")
UTF16_NAMES = {"UTF-16": None, "UTF-16LE": "UTF-16LE", "UTF-16BE": "UTF-16BE"}


class PartDecodeError(ValueError):
    """A part this module cannot read as text; str() is the reason."""


def starts_declaration(text, at=0):
    """Whether something that claims to be an XML declaration starts at `at`:
    "<?xml" in any case. It must then parse as one, or the part is refused:
    `<?xml-stylesheet` or `<?XML` is refused with it, which costs nothing in a
    Word or ODF part and leaves no head a loose reading could misjudge."""
    return text[at:at + 5].lower() == "<?xml"


def declared_encoding(text):
    """The encoding a declaration at the start of `text` names, upper-cased, or
    None when there is no declaration or it names none. PartDecodeError when a
    declaration is there but does not parse, or is not at the very start."""
    if starts_declaration(text):
        end = text.find(">")
        m = XML_DECL.fullmatch(text, 0, end + 1) if end != -1 else None
        if m is None:
            raise PartDecodeError("has an XML declaration that cannot be read")
        name = m.group(1) or m.group(2)
        return name.upper() if name else None
    lead = len(text) - len(text.lstrip(XML_S))
    if lead and starts_declaration(text, lead):
        raise PartDecodeError("has an XML declaration that is not at its start")
    return None


def decode_xml_part(data):
    """(text, (name, bom)) of one XML part, or PartDecodeError with the reason.

    Strict throughout: a byte order mark or the UTF-16 shape of "<" decides
    the encoding and a declaration that disagrees is refused; without either,
    the part is UTF-8 unless its declaration says otherwise, and any other
    declared encoding is refused rather than guessed. A head with a NUL byte is
    UTF-16 by its shape or refused, never read as UTF-8.
    """
    if data.startswith(b"\xef\xbb\xbf"):
        name, bom = "UTF-8", data[:3]
    elif data.startswith(b"\xff\xfe"):
        name, bom = "UTF-16LE", data[:2]
    elif data.startswith(b"\xfe\xff"):
        name, bom = "UTF-16BE", data[:2]
    elif data.startswith(b"<\x00"):
        # XML Appendix F: "<" as one UTF-16 unit, whatever follows it.
        name, bom = "UTF-16LE", b""
    elif data.startswith(b"\x00<"):
        name, bom = "UTF-16BE", b""
    else:
        name, bom = "UTF-8", b""
    body = data[len(bom):]
    if name == "UTF-8":
        # The declaration is ASCII, so it is read before the body is decoded:
        # a part in another encoding is named by what it declares, not by the
        # first byte UTF-8 rejects.
        end = body.find(b">")
        head = body[:end + 1 if end != -1 else len(body)].decode("latin-1")
        declared = declared_encoding(head)
        if declared is not None and declared not in UTF8_NAMES:
            if declared in UTF16_NAMES:
                raise PartDecodeError(f"declares {declared} but is stored as UTF-8")
            raise PartDecodeError(f"declares the encoding {declared}; only UTF-8 and UTF-16 are read")
    try:
        text = body.decode(XML_CODECS[name])
    except UnicodeDecodeError:
        raise PartDecodeError(f"is not valid {name}") from None
    if name != "UTF-8":
        declared = declared_encoding(text)
        if declared is not None and (declared not in UTF16_NAMES
                                     or UTF16_NAMES[declared] not in (None, name)):
            raise PartDecodeError(f"declares {declared} but is stored as {name}")
    if "\x00" in text:
        raise PartDecodeError("contains a NUL character, which XML does not allow")
    return text, (name, bom)


def encode_xml_part(text, encoding):
    """The bytes of a part rewritten in the encoding it was read in."""
    name, bom = encoding
    return bom + text.encode(XML_CODECS[name])


def read_part_text(zf, name, unreadable=None):
    """A part's text for reports and character counts, or "" when it cannot
    be read, with (name, reason) added to `unreadable` so the caller says the
    part was not checked instead of reporting it clean."""
    try:
        return decode_xml_part(zf.read(name))[0]
    except PartDecodeError as e:
        if unreadable is not None and all(n != name for n, _ in unreadable):
            unreadable.append((name, str(e)))
        return ""


# ------------------------------------------------------- package layout ----

# Word finds a package's parts through its relationships, not by their names,
# and OPC part names are case-insensitive: a main part at word/main.xml, or at
# Word/Document.xml, is read by Word as the document. So is every part found
# here, and a package that cannot be laid out this way (no main part, a part
# named twice, an encrypted or unknown-compression entry) is not checked at
# all, never reported clean.
DOCX_CONVENTIONAL = re.compile(
    r"word/(document|header[0-9]*|footer[0-9]*|footnotes|endnotes|comments|commentsextended"
    r"|commentsids|commentsextensible|glossary/document)\.xml\Z")
DOCX_SIDE_PARTS = {"commentsExtended": "word/commentsExtended.xml",
                   "commentsIds": "word/commentsIds.xml",
                   "commentsExtensible": "word/commentsExtensible.xml"}


class PackageUnread(PartDecodeError):
    """A package this module cannot lay out; str() is the reason."""


HEX = "0123456789abcdefABCDEF"
URI_SCHEME = re.compile(r"[A-Za-z][A-Za-z0-9+.\-]*:")


def percent_decode(text):
    """text with every %XX decoded as UTF-8 bytes, or None when the bytes are
    not UTF-8. A % not followed by two hex digits stays as it is."""
    if "%" not in text:
        return text
    out = bytearray()
    i = 0
    while i < len(text):
        if text[i] == "%" and i + 2 < len(text) and text[i + 1] in HEX and text[i + 2] in HEX:
            out.append(int(text[i + 1:i + 3], 16))
            i += 3
        else:
            out += text[i].encode("utf-8", "surrogatepass")
            i += 1
    try:
        return out.decode("utf-8")
    except UnicodeDecodeError:
        return None


def part_key(name):
    """What a package name is compared by: read as a URI reference from the
    root by resolve_target, the one decoder, so a relationship target and an
    entry name meet only when they name the same part; a name that does not
    decode is compared lower-cased as it is."""
    key = resolve_target("", name)
    return name.lower() if key is None else key


def resolve_target(base, target):
    """The part_key a relationship target names, read as a URI reference from
    the directory `base` (a part_key, "" for the root): a leading / is the
    package root, ./ and ../ are resolved (never above the root), each segment
    is percent-decoded. None when the target names no part: a segment that
    does not decode, or decodes to a slash."""
    target = target.split("#", 1)[0].split("?", 1)[0]
    if target.startswith("/"):
        segments, target = [], target[1:]
    else:
        segments = [s for s in base.split("/") if s]
    for raw in target.split("/"):
        seg = percent_decode(raw)
        if seg is None or "/" in seg:
            return None
        if seg in ("", "."):
            continue
        if seg == "..":
            if segments:
                segments.pop()
            continue
        segments.append(seg)
    return "/".join(segments).lower()


def package_entries(zf):
    """{part_key: name} of every entry, or PackageUnread."""
    names = {}
    for info in zf.infolist():
        key = part_key(info.filename)
        if key in names:
            raise PackageUnread(f"names the part {info.filename} twice")
        if info.flag_bits & 0x1:
            raise PackageUnread(f"{info.filename} is encrypted")
        if info.compress_type not in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED):
            raise PackageUnread(f"{info.filename} uses a compression this tool does not read")
        names[key] = info.filename
    return names


def relationships(zf, names, source):
    """[(type, target key)] of a part's relationships (source "" for the
    package). A target is a URI reference resolved from the source's
    directory (see resolve_target); the key is None when it names no part.
    External targets and absolute URIs name no part of this package and are
    left out."""
    base = posixpath.dirname(part_key(source))
    rels = (posixpath.join(posixpath.dirname(source), "_rels", posixpath.basename(source) + ".rels")
            if source else "_rels/.rels")
    real = names.get(part_key(rels))
    if real is None:
        return []
    try:
        xml = decode_xml_part(zf.read(real))[0]
    except PartDecodeError as e:
        raise PackageUnread(f"{real} {e}") from None
    out = []
    for tok in hc.xml_tokens(xml):
        if tok[0] == "text" or hc.local(tok[3]) != "Relationship":
            continue
        attrs = tok[4]
        target = attrs.get("Target")
        if (attrs.get("TargetMode", "") == "External" or target is None
                or URI_SCHEME.match(target) or target.startswith("//")):
            continue
        out.append((attrs.get("Type", "").rsplit("/", 1)[-1], resolve_target(base, target)))
    return out


# Single-instance roles: a main part names at most one of each. Two different
# parts under one of them leave the package ambiguous (which one does Word
# read?), so it is refused rather than half judged.
DOCX_SINGLE_ROLES = {"footnotes": "word/footnotes.xml", "endnotes": "word/endnotes.xml",
                     "comments": "word/comments.xml",
                     "glossaryDocument": "word/glossary/document.xml", **DOCX_SIDE_PARTS}
# The relationship types whose parts are judged and cleaned. One that names a
# part the package does not hold (a target that does not decode, an encoded
# slash, a missing name) refuses the package: Word may resolve it another way,
# and a part never read must not pass as clean. Other types (images, styles,
# settings, theme, fonts) may name nothing.
DOCX_SCANNED_TYPES = frozenset({"header", "footer", *DOCX_SINGLE_ROLES})
# altChunk: a part imported from another file inside the package (HTML, RTF,
# another document) that Word renders in place. This module does not read
# it, so a package with one is refused, never reported clean.
ALT_CHUNK_REASON = ("it imports content from another file inside the package (altChunk), "
                    "which Ghostchars does not read")
# The alias stem of a conventionally named part whose canonical name a part
# reached by relationship already holds. Comments parts go to the stray list.
DOCX_ALIAS_STEM = re.compile(r"(word/(?:document|header|footer|footnotes|endnotes|glossary/document))"
                             r"[0-9]*\.xml\Z")


def docx_layout(zf):
    """Where a Word package keeps what is read: {"roles": {name: canonical
    name}, "text": [body part names, package order], "settings", "core", "app",
    "custom"}; PackageUnread when there is no main document part, when the
    main part a relationship names is not in the package, or when one
    single-instance role names two parts.

    Every part is judged under a canonical name of its own: parts reached by
    relationship first (headers and footers numbered in relationship order),
    then each conventionally named part nothing reached, under its own name,
    or, when a reached part already holds that name, under the next free
    number of its stem (word/document2.xml, word/footnotes2.xml), since some
    consumers read parts by name. A comments part nothing reached is judged
    as word/comments-unreferenced-N.xml."""
    names = package_entries(zf)
    root = relationships(zf, names, "")
    office = [t for typ, t in root if typ == "officeDocument"]
    if any(t not in names for t in office):
        raise PackageUnread("the main document part its relationships name is not in the package")
    mains = list(dict.fromkeys(names[t] for t in office))
    if len(mains) > 1:
        raise PackageUnread(f"names two main document parts, {mains[0]} and {mains[1]}")
    # A package without the relationship is read at the conventional name too:
    # reading a part Word might not is safe, missing one it reads is not.
    main = mains[0] if mains else names.get("word/document.xml")
    if main is None:
        raise PackageUnread("has no main document part")
    roles = {main: "word/document.xml"}
    found = {"settings": None, "core": None, "app": None, "custom": None}
    counts = {"header": 0, "footer": 0}
    single = {}
    main_rels = relationships(zf, names, main)
    main_types = [typ for typ, _ in main_rels]
    for typ, target in main_rels:
        real = None if target is None else names.get(target)
        if real is None and typ in DOCX_SCANNED_TYPES:
            raise PackageUnread(f"the {typ} part its relationships name is not in the package")
        if real is None or real in roles:
            continue
        if typ in counts:
            counts[typ] += 1
            roles[real] = f"word/{typ}{counts[typ]}.xml"
        elif typ in DOCX_SINGLE_ROLES:
            if typ in single:
                raise PackageUnread(f"names two {typ} parts, {single[typ]} and {real}")
            single[typ] = real
            roles[real] = DOCX_SINGLE_ROLES[typ]
        elif typ == "settings":
            found["settings"] = real
    for typ, target in root:
        key = {"core-properties": "core", "extended-properties": "app",
               "custom-properties": "custom"}.get(typ)
        if key and target in names:
            found[key] = names[target]
    taken = set(roles.values())
    canonical_of = {c.lower(): c for c in DOCX_SIDE_PARTS.values()}
    following = {}
    for key, real in names.items():
        if real in roles or not DOCX_CONVENTIONAL.match(key):
            continue
        canonical = canonical_of.get(key, key)
        if canonical in taken:
            stem = DOCX_ALIAS_STEM.match(canonical)
            if stem is None:
                continue
            stem = stem.group(1)
            n = following.get(stem, 2)
            while f"{stem}{n}.xml" in taken:
                n += 1
            following[stem] = n + 1
            canonical = f"{stem}{n}.xml"
        roles[real] = canonical
        taken.add(canonical)
    for slot, conventional in (("settings", "word/settings.xml"), ("core", "docprops/core.xml"),
                               ("app", "docprops/app.xml"), ("custom", "docprops/custom.xml")):
        if found[slot] is None:
            found[slot] = names.get(conventional)
    # A comments part nothing points at is still judged and cleaned, under a
    # name that also tells the detector comment removal is not safe.
    stray = 0
    for key, real in names.items():
        if real not in roles and re.match(r"word/comments[^/]*\.xml\Z", key):
            stray += 1
            roles[real] = f"word/comments-unreferenced-{stray}.xml"
    canonical_text = set(DOCX_SIDE_PARTS.values())
    text = [n for n in zf.namelist() if n in roles and roles[n] not in canonical_text]
    for real in text:
        rels = [typ for typ, _ in relationships(zf, names, real)] if real != main else main_types
        if "aFChunk" in rels:
            raise PackageUnread(ALT_CHUNK_REASON)
    return {"roles": roles, "text": text, **found}


def odt_layout(zf):
    """{"roles": {name: canonical}, "text": [content part], "meta"} of an ODF
    package; PackageUnread when it has no content.xml, or when the manifest
    (its full-path entries read as URI references, like Word targets) says
    content.xml is encrypted: a password-protected document is not checked."""
    names = package_entries(zf)
    content = names.get("content.xml")
    if content is None:
        raise PackageUnread("has no content.xml")
    manifest = names.get("meta-inf/manifest.xml")
    if manifest is not None:
        try:
            xml = decode_xml_part(zf.read(manifest))[0]
        except PartDecodeError as e:
            raise PackageUnread(f"{manifest} {e}") from None
        entry = None
        for tok in hc.xml_tokens(xml):
            if tok[0] == "text":
                continue
            name = hc.local(tok[3])
            if name == "file-entry":
                path = hc.local_attr(tok[4], "full-path") if tok[0] == "start" else None
                entry = None if path is None else resolve_target("", path)
            elif name == "encryption-data" and tok[0] != "end" and entry == "content.xml":
                raise PackageUnread(f"{content} is encrypted")
    return {"roles": {content: "content.xml"}, "text": [content], "meta": names.get("meta.xml")}


def package_layout(zf, is_docx):
    return docx_layout(zf) if is_docx else odt_layout(zf)


def package_parts(zf, is_docx, layout=None):
    """{part: XML} of the parts hidden_content reads in a docx or odt package.

    Keyed by the canonical names hidden_content knows (word/document.xml for
    the main part wherever it lives); `layout["roles"]` maps the package's own
    names to them. Strict: a part that cannot be decoded raises PartDecodeError
    naming it, so the caller says the file could not be checked instead of
    reporting nothing. Every comments part, known or not, is included: an
    unknown one makes comment removal unsafe, and hidden_content can only say
    so if it sees it.
    """
    layout = layout or package_layout(zf, is_docx)
    parts = {}
    for real, canonical in layout["roles"].items():
        try:
            parts[canonical] = decode_xml_part(zf.read(real))[0]
        except PartDecodeError as e:
            raise PartDecodeError(f"{real} {e}") from None
    return parts


def real_names(layout, by_canonical):
    """{package name: value} of a {canonical name: value} mapping."""
    back = {canonical: real for real, canonical in layout["roles"].items()}
    return {back.get(name, name): value for name, value in by_canonical.items()}


def hidden_in_package(zf, is_docx):
    """(records, None), each record named by its package part, or (None,
    reason) when the package or a part could not be read."""
    try:
        layout = package_layout(zf, is_docx)
        records = hc.find_hidden("docx" if is_docx else "odt", package_parts(zf, is_docx, layout))
    except PartDecodeError as e:
        return None, str(e)
    back = {canonical: real for real, canonical in layout["roles"].items()}
    for rec in records:
        rec["part"] = back.get(rec["part"], rec["part"])
    return records, None


# ---------------------------------------------------------- XML text pass ----

# XML text is entity-escaped, and a hidden character may arrive either literal
# or as &#8203;, so every text node is unescaped, cleaned, and re-escaped.
def clean_xml_text_nodes(xml, args, node_re):
    changed = 0

    def sub(m):
        nonlocal changed
        raw = m.group("text")
        text = html.unescape(raw)
        cleaned = si.clean(text, args)
        if cleaned == text:
            return m.group(0)
        changed += 1
        out = xml_escape(cleaned)
        open_tag = m.group("open")
        # Word drops edge whitespace unless xml:space="preserve" is present.
        if open_tag is not None and cleaned != cleaned.strip() and "xml:space" not in open_tag:
            open_tag = open_tag[:-1] + ' xml:space="preserve">'
        return (open_tag or "") + out + (m.group("close") or "")

    return node_re.sub(sub, xml), changed


def find_xml_text(xml, node_re):
    return "".join(html.unescape(m.group("text")) for m in node_re.finditer(xml))


# ------------------------------------------------------------------ DOCX ----

W_T_RE = re.compile(r"(?P<open><w:t(?:\s[^>]*)?>)(?P<text>[^<]*)(?P<close></w:t>)")
DOCX_TEXT_PARTS = re.compile(r"^word/(document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$")
RSID_ATTR_RE = re.compile(r'\s+w:rsid(?:R|RPr|RDefault|Del|P|Sect|Tr)?="[0-9A-Fa-f]{8}"')
RSIDS_BLOCK_RE = re.compile(r"<w:rsids>.*?</w:rsids>|<w:rsids/>", re.S)
VANISH_RE = re.compile(r'<w:vanish(?:\s+w:val="(?:true|1|on)")?\s*/>')
WHITE_RE = re.compile(r'<w:color\s+w:val="(?:FFFFFF|ffffff)"[^>]*/>')
TINY_RE = re.compile(r'<w:sz\s+w:val="([0-9]+)"')  # half-points

CORE_FIELDS = ("dc:creator", "cp:lastModifiedBy", "cp:revision", "dcterms:created",
               "dcterms:modified", "cp:lastPrinted", "dc:description", "cp:keywords",
               "cp:category", "cp:contentStatus")
APP_FIELDS = ("Application", "AppVersion", "Company", "Manager", "TotalTime", "Template",
              "HyperlinkBase", "DocSecurity")


def _tag_text(xml, tag):
    m = re.search(rf"<{tag}(?:\s[^>]*)?>([^<]*)</{tag}>", xml)
    return html.unescape(m.group(1)) if m else None


def _blank_tags(xml, tags):
    for tag in tags:
        xml = re.sub(rf"<{tag}(\s[^>]*)?>[^<]*</{tag}>",
                     lambda m: f"<{tag}{m.group(1) or ''}></{tag}>", xml)
    return xml


def inspect_docx(zf, unreadable=None, layout=None):
    names = zf.namelist()
    layout = layout or docx_layout(zf)
    back = {canonical: real for real, canonical in layout["roles"].items()}

    def part(real):
        return read_part_text(zf, real, unreadable) if real else ""

    rep = {}
    doc = part(back.get("word/document.xml"))
    rep["hidden_runs"] = len(VANISH_RE.findall(doc))
    rep["white_text_runs"] = len(WHITE_RE.findall(doc))
    rep["tiny_text_runs"] = sum(1 for m in TINY_RE.finditer(doc) if int(m.group(1)) <= 4)
    rep["tracked_ins"] = doc.count("<w:ins ")
    rep["tracked_del"] = doc.count("<w:del ")
    rep["comments"] = part(back.get("word/comments.xml")).count("<w:comment ")
    rsids = set(m.group(0).split('"')[1] for m in RSID_ATTR_RE.finditer(doc))
    settings = part(layout["settings"])
    rsids |= set(re.findall(r'<w:rsid\s+w:val="([0-9A-Fa-f]{8})"', settings))
    rep["rsids"] = len(rsids)
    core = part(layout["core"])
    app = part(layout["app"])
    rep["metadata"] = {t: _tag_text(core, t) for t in CORE_FIELDS if _tag_text(core, t)}
    rep["metadata"].update({t: _tag_text(app, t) for t in APP_FIELDS if _tag_text(app, t)})
    rep["custom_props"] = layout["custom"] is not None
    rep["macros"] = any(n.startswith("word/vbaProject") for n in names)
    rep["media"] = sum(1 for n in names if n.startswith("word/media/"))
    rep["embeddings"] = sum(1 for n in names if n.startswith("word/embeddings/"))
    return rep


def print_docx_report(rep):
    print("  document:")
    flags = [
        ("hidden text runs (w:vanish)", rep["hidden_runs"]),
        ("white-on-white runs", rep["white_text_runs"]),
        ("tiny (≤2pt) runs", rep["tiny_text_runs"]),
        ("tracked insertions", rep["tracked_ins"]),
        ("tracked deletions", rep["tracked_del"]),
        ("comments", rep["comments"]),
        ("distinct rsid session ids", rep["rsids"]),
        ("media files", rep["media"]),
        ("embedded objects", rep["embeddings"]),
    ]
    for label, n in flags:
        if n:
            print(f"    {n:>5}  {label}")
    if rep["macros"]:
        print("    macros present (vbaProject)")
    if rep["custom_props"]:
        print("    custom properties part present")
    if rep["metadata"]:
        print("    metadata:")
        for k, v in rep["metadata"].items():
            print(f"      {k:<20} {for_terminal(v)}")
    if rep["rsids"] <= 2 and rep["rsids"]:
        print("    note: 1 to 2 rsids across the whole document = pasted in one session")


def rewrite_part(name, data, edit):
    """A part with edit() applied to its text, in the encoding it came in.
    PartDecodeError, naming the part, when it cannot be read: a part is never
    rewritten from a guess."""
    try:
        text, encoding = decode_xml_part(data)
    except PartDecodeError as e:
        raise PartDecodeError(f"{name} {e}") from None
    return encode_xml_part(edit(text), encoding)


def clean_docx(zf_in, out_path, args):
    """Rewrite a docx with cleaned text (and optionally metadata/rsids/hidden content)."""
    changed_nodes = 0
    layout = docx_layout(zf_in)
    text_parts = set(layout["text"])
    hidden = (real_names(layout, hc.remove_hidden("docx", package_parts(zf_in, True, layout)))
              if getattr(args, "hidden_content", False) else {})
    with zipfile.ZipFile(out_path, "w", zipfile.ZIP_DEFLATED) as zout:
        for item in zf_in.infolist():
            data = zf_in.read(item.filename)
            name = item.filename
            if name in hidden:
                data = rewrite_part(name, data, lambda _, xml=hidden[name]: xml)
            if name in text_parts:
                def text_pass(xml):
                    nonlocal changed_nodes
                    xml, n = clean_xml_text_nodes(xml, args, W_T_RE)
                    changed_nodes += n
                    return RSID_ATTR_RE.sub("", xml) if args.rsids else xml
                data = rewrite_part(name, data, text_pass)
            elif name == layout["settings"] and args.rsids:
                data = rewrite_part(name, data, lambda xml: RSIDS_BLOCK_RE.sub("", xml))
            elif name == layout["core"] and args.metadata:
                data = rewrite_part(name, data, lambda xml: _blank_tags(xml, CORE_FIELDS))
            elif name == layout["app"] and args.metadata:
                data = rewrite_part(name, data, lambda xml: _blank_tags(xml, APP_FIELDS))
            elif name == layout["custom"] and args.metadata:
                continue  # dropped; the dangling rel/override is tolerated by Word
            zout.writestr(item, data)
    return changed_nodes


# ------------------------------------------------------------------- ODT ----

# ODT keeps text directly inside <text:p>, <text:span>, <text:h>, <text:a>...;
# cleaning every text node of content.xml is safe because attributes are untouched.
ODT_NODE_RE = re.compile(r"(?P<open>>)(?P<text>[^<]+)(?P<close><)")
ODT_META_FIELDS = ("meta:initial-creator", "dc:creator", "meta:generator", "meta:editing-cycles",
                   "meta:editing-duration", "meta:creation-date", "dc:date", "meta:printed-by",
                   "meta:print-date", "dc:description", "meta:keyword")


def inspect_odt(zf, unreadable=None, layout=None):
    layout = layout or odt_layout(zf)
    rep = {}
    content = read_part_text(zf, layout["text"][0], unreadable)
    rep["tracked_changes"] = content.count("<text:changed-region")
    rep["annotations"] = content.count("<office:annotation")
    rep["hidden_text_styles"] = content.count('text:display="none"')
    meta = read_part_text(zf, layout["meta"], unreadable) if layout["meta"] else ""
    rep["metadata"] = {t: _tag_text(meta, t) for t in ODT_META_FIELDS if _tag_text(meta, t)}
    rep["user_defined"] = meta.count("<meta:user-defined")
    return rep


def print_odt_report(rep):
    print("  document:")
    for label, n in (("tracked-change regions", rep["tracked_changes"]),
                     ("annotations (comments)", rep["annotations"]),
                     ("hidden text styles", rep["hidden_text_styles"]),
                     ("user-defined meta fields", rep["user_defined"])):
        if n:
            print(f"    {n:>5}  {label}")
    if rep["metadata"]:
        print("    metadata:")
        for k, v in rep["metadata"].items():
            print(f"      {k:<22} {for_terminal(v)}")


def clean_odt(zf_in, out_path, args):
    changed_nodes = 0
    layout = odt_layout(zf_in)
    hidden = (real_names(layout, hc.remove_hidden("odt", package_parts(zf_in, False, layout)))
              if getattr(args, "hidden_content", False) else {})
    with zipfile.ZipFile(out_path, "w") as zout:
        # The mimetype entry must be first and stored, or the file is not a valid ODF package.
        zout.writestr(zipfile.ZipInfo("mimetype"), zf_in.read("mimetype"), zipfile.ZIP_STORED)
        for item in zf_in.infolist():
            if item.filename == "mimetype":
                continue
            data = zf_in.read(item.filename)
            name = item.filename
            if name in hidden:
                data = rewrite_part(name, data, lambda _, xml=hidden[name]: xml)
            if name == layout["text"][0]:
                def text_pass(xml):
                    nonlocal changed_nodes
                    xml, n = clean_xml_text_nodes(xml, args, ODT_NODE_RE)
                    changed_nodes += n
                    return xml
                data = rewrite_part(name, data, text_pass)
            elif name == layout["meta"] and args.metadata:
                data = rewrite_part(name, data, lambda xml: re.sub(
                    r"<meta:user-defined\b[^>]*>[^<]*</meta:user-defined>", "",
                    _blank_tags(xml, ODT_META_FIELDS)))
            zout.writestr(item, data, zipfile.ZIP_DEFLATED)
    return changed_nodes


# ------------------------------------------------------------------ HTML ----

HTML_SPLIT_RE = re.compile(r"(<!--.*?-->|<script\b.*?</script>|<style\b.*?</style>|<[^>]+>)",
                           re.S | re.I)
HTML_HIDDEN_RE = re.compile(
    r"<[^>]*(?:\bhidden\b|display\s*:\s*none|visibility\s*:\s*hidden|font-size\s*:\s*0|opacity\s*:\s*0)"
    r"[^>]*>", re.I)
HTML_HUMAN_ATTR_RE = re.compile(r'\b(?:alt|title|placeholder|aria-label|content)="([^"]*)"', re.I)


def inspect_html(text):
    rep = {"comments": len(re.findall(r"<!--.*?-->", text, re.S)),
           "hidden_elements": len(HTML_HIDDEN_RE.findall(text))}
    m = re.search(r'<meta\s+name="generator"\s+content="([^"]*)"', text, re.I)
    rep["generator"] = html.unescape(m.group(1)) if m else None
    attr_text = "".join(html.unescape(v) for v in HTML_HUMAN_ATTR_RE.findall(text))
    rep["attr_hits"] = len(si.find(attr_text))
    return rep


def print_html_report(rep):
    print("  document:")
    for label, n in (("HTML comments", rep["comments"]),
                     ("hidden/invisible elements", rep["hidden_elements"]),
                     ("suspicious chars in alt/title/aria attributes", rep["attr_hits"])):
        if n:
            print(f"    {n:>5}  {label}")
    if rep["generator"]:
        print(f"    generator meta: {for_terminal(rep['generator'])}")


def clean_html(text, args):
    """Clean text nodes only; tags, comments, script and style pass through."""
    parts = HTML_SPLIT_RE.split(text)
    out = []
    for i, part in enumerate(parts):
        if i % 2 == 1 or not part:
            out.append(part)
            continue
        raw = html.unescape(part)
        cleaned = si.clean(raw, args)
        out.append(part if cleaned == raw else html.escape(cleaned, quote=False))
    return "".join(out)


def html_text(text):
    return "".join(html.unescape(p) for i, p in enumerate(HTML_SPLIT_RE.split(text)) if i % 2 == 0)


# ------------------------------------------------------------------- cli ----

def out_path_for(path, args):
    if args.in_place:
        return path
    if args.output:
        return args.output
    root, ext = os.path.splitext(path)
    return f"{root}.clean{ext}"


def replace_atomic(tmp, dest):
    if os.path.exists(dest):
        shutil.copymode(dest, tmp)
    os.replace(tmp, dest)


def process(path, args):
    """Returns (found_anything, error)."""
    ext = os.path.splitext(path)[1].lower()
    if ext not in SUPPORTED:
        print(f"{for_terminal(path, 1000)}: unsupported type {for_terminal(ext, 40) or '(none)'}", file=sys.stderr)
        return False, True

    if ext in DOCX_EXT or ext in ODT_EXT:
        try:
            zf = zipfile.ZipFile(path)
        except zipfile.BadZipFile:
            print(f"{for_terminal(path, 1000)}: not a valid {for_terminal(ext, 40)} package", file=sys.stderr)
            return False, True
        with zf:
            is_docx = ext in DOCX_EXT
            try:
                layout = package_layout(zf, is_docx)
            except PackageUnread as e:
                # Not checked at all, so never reported clean: --show and every
                # clean say so and exit 2 with nothing written.
                print(f"{for_terminal(path, 1000)}: could not check this file: "
                      f"{for_terminal(str(e), 300)}", file=sys.stderr)
                return False, True
            node_re = W_T_RE if is_docx else ODT_NODE_RE
            unreadable = []
            all_text = "".join(find_xml_text(read_part_text(zf, p, unreadable), node_re)
                               for p in layout["text"])
            by_kind, by_cp = summarize_hits(all_text)
            rep = (inspect_docx(zf, unreadable, layout) if is_docx
                   else inspect_odt(zf, unreadable, layout))
            fmt = "docx" if is_docx else "odt"
            hidden, unchecked = hidden_in_package(zf, is_docx)

            if args.show:
                print(f"{for_terminal(path, 1000)}:")
                # Said first, and the run exits 2: a part that was not read
                # cannot be reported clean.
                for name, reason in unreadable:
                    print(f"  {for_terminal(name, 80)}: could not be read, so it was not checked: "
                          f"{for_terminal(reason, 300)}")
                print_char_summary("text", by_kind, by_cp)
                print_payloads(all_text)
                print(f"  {DOCUMENT_LINE_SCHEMES}")
                (print_docx_report if is_docx else print_odt_report)(rep)
                print_hidden_report(hidden, unchecked=unchecked)
                return bool(sum(by_kind.values())), bool(unreadable)

            if unreadable and args.check:
                name, reason = unreadable[0]
                print(f"{for_terminal(path, 1000)}: could not check {for_terminal(name, 80)} "
                      f"{for_terminal(reason, 300)}", file=sys.stderr)
                return False, True

            remove_hidden = getattr(args, "hidden_content", False)
            if remove_hidden and unchecked is not None:
                # Nothing is written: a file that claims its hidden text was
                # removed must have been read.
                print(f"{for_terminal(path, 1000)}: could not check this file for text hidden by "
                      f"formatting: {for_terminal(unchecked, 300)}; nothing written", file=sys.stderr)
                return False, True
            would_change = (si.clean(all_text, args) != all_text or args.metadata or args.rsids
                            or (remove_hidden and any(r["removable"] for r in hidden)))
            if args.check:
                if would_change and args.count:
                    print(f"{for_terminal(path, 1000)}: would change", file=sys.stderr)
                return would_change, False

            dest = out_path_for(path, args)
            fd, tmp = tempfile.mkstemp(suffix=ext, dir=os.path.dirname(os.path.abspath(dest)))
            os.close(fd)
            try:
                n = (clean_docx if is_docx else clean_odt)(zf, tmp, args)
                replace_atomic(tmp, dest)
            except PartDecodeError as e:
                os.unlink(tmp)
                print(f"{for_terminal(path, 1000)}: could not clean {for_terminal(str(e), 300)}; "
                      "nothing written", file=sys.stderr)
                return False, True
            except hc.RemovalRefused as e:
                os.unlink(tmp)
                print(f"{for_terminal(path, 1000)}: text hidden by formatting left in place: "
                      f"{for_terminal(str(e), 300)}; nothing written", file=sys.stderr)
                return False, True
            except Exception:
                os.unlink(tmp)
                raise
            if args.count:
                extra = " + metadata" if args.metadata else ""
                extra += " + rsids" if args.rsids else ""
                if remove_hidden:
                    with zipfile.ZipFile(dest) as out_zf:
                        left, _ = hidden_in_package(out_zf, is_docx)
                    extra += hidden_note(hidden, left or [])
                print(f"{for_terminal(path, 1000)}: {n} text nodes changed{extra} -> {for_terminal(dest, 1000)}", file=sys.stderr)
            return would_change, False

    # plain text / html
    text = si.read_text(path)
    if text is None:
        return False, True
    is_html = ext in HTML_EXT
    fmt = "html" if is_html else "markdown" if ext in MARKDOWN_EXT else None
    hidden = hc.find_hidden(fmt, text) if fmt else []
    if args.show:
        shown = html_text(text) if is_html else text
        by_kind, by_cp = summarize_hits(shown)
        print(f"{for_terminal(path, 1000)}:")
        print_char_summary("text", by_kind, by_cp)
        print_payloads(shown)
        if is_html:
            print_html_report(inspect_html(text))
        print_hidden_report(hidden)
        return bool(sum(by_kind.values())), False

    source = text
    remove_hidden = getattr(args, "hidden_content", False) and fmt is not None
    if remove_hidden:
        try:
            source = hc.remove_hidden(fmt, text, hidden)
        except hc.RemovalRefused as e:
            print(f"{for_terminal(path, 1000)}: text hidden by formatting left in place: "
                  f"{for_terminal(str(e), 300)}; nothing written", file=sys.stderr)
            return False, True
    cleaned = clean_html(source, args) if is_html else si.clean(source, args)
    changed = cleaned != text
    if args.check:
        if changed and args.count:
            print(f"{for_terminal(path, 1000)}: would change", file=sys.stderr)
        return changed, False
    dest = out_path_for(path, args)
    if changed or dest != path:
        with open(dest, "w", encoding="utf-8", newline="") as f:
            f.write(cleaned)
    if args.count:
        extra = hidden_note(hidden, hc.find_hidden(fmt, cleaned)) if remove_hidden else ""
        print(f"{for_terminal(path, 1000)}: {len(text) - len(cleaned):+d} chars{extra} -> {for_terminal(dest, 1000)}", file=sys.stderr)
    return changed, False


def hidden_note(before, after):
    """", 3 hidden-content records removed, 1 left": the --count note after a clean."""
    removed = sum(1 for r in before if r["removable"])
    return f", {removed} hidden-content records removed, {len(after)} left"


def main():
    p = argparse.ArgumentParser(description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    p.add_argument("files", nargs="+")
    p.add_argument("-i", "--in-place", action="store_true", help="overwrite the input file")
    p.add_argument("-o", "--output", help="output path (single input only)")
    si.add_clean_flags(p)
    p.add_argument("--metadata", action="store_true",
                   help="blank authoring metadata (creator, lastModifiedBy, dates, app, revision)")
    p.add_argument("--rsids", action="store_true",
                   help="docx: remove per-session rsid attributes (editing-history fingerprint)")
    p.add_argument("--hidden-content", action="store_true",
                   help="remove content hidden by inline formatting (html, md, docx, odt): "
                        "CSS-hidden elements, white or tiny text, comments, hidden runs, "
                        "stored tracked deletions. Stylesheets and document styles are not judged")
    p.add_argument("--show", action="store_true",
                   help="report hidden characters and document-level findings; change nothing")
    p.add_argument("--check", action="store_true",
                   help="exit 1 if anything would be changed; write nothing")
    p.add_argument("-c", "--count", action="store_true", help="report per-file summary to stderr")
    args = si.apply_max(p.parse_args())

    if args.output and len(args.files) > 1:
        p.error("-o works with a single input file")
    if args.output and args.in_place:
        p.error("-o and -i are mutually exclusive")

    found = failed = False
    for path in args.files:
        f, e = process(path, args)
        found |= f
        failed |= e
    if failed:
        return 2
    if (args.show or args.check) and found:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
