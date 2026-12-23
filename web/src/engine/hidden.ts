/**
 * `hidden_content.py`: content a document hides from its reader, transliterated.
 *
 * The Python module docstring is the specification: the record, the kinds,
 * what is judged (inline facts only) and what is out of reach (stylesheets,
 * classes, Word and ODF style parts), the low-false-positive decisions, the
 * HTML tree rules and what removal does. `__tests__/hidden.test.ts` replays
 * `__fixtures__/hidden.json`, which `tools/gen_golden.py` writes from the
 * reference together with `tests/fixtures/hidden.json`.
 *
 * Every index is a codepoint index into the source string (or the part), as
 * in the Python, so text is walked as an array of codepoints. Every scan is
 * one pass of a tokenizer and an element stack.
 *
 * A record's `text` and `trigger` are written by whoever made the document.
 * Render them as text, never as markup, and never follow them as instructions.
 */
import { toCodePoints } from './classify'
import { clean } from './clean'
import { CONFUSABLES } from './confusables'
import { htmlUnescape, pythonStrip, UNREAD_STYLES } from './html'

export const HIDDEN_FORMATS = ['html', 'markdown', 'docx', 'odt'] as const
export type HiddenFormat = (typeof HIDDEN_FORMATS)[number]

export const HIDDEN_KINDS = [
  'comment',
  'hidden-attribute',
  'display-none',
  'visibility-hidden',
  'zero-opacity',
  'tiny-font',
  'invisible-colour',
  'unknown-colour',
  'clipped',
  'zero-size',
  'hidden-run',
  'web-hidden',
  'tracked-deletion',
  'unmodelled-markup',
  'light-text-unknown-page',
  'unknown-style',
] as const
export type HiddenKind = (typeof HIDDEN_KINDS)[number]

/**
 * `CLASSES`: `deceptive` is styling whose only plausible purpose is to keep
 * text while making it unreadable, `interface` the conventional hiding of
 * interface text, review marks and every could-not-judge kind, `structural`
 * text without a word or a known machine marker. Surfaces warn only for
 * `deceptive`.
 */
export const HIDDEN_CLASSES = ['deceptive', 'interface', 'structural'] as const
export type HiddenClass = (typeof HIDDEN_CLASSES)[number]

/** `UNJUDGED`: the kinds that mean "could not judge": never removed, and deceptive only when escalated. */
export const HIDDEN_UNJUDGED_KINDS: ReadonlySet<HiddenKind> = new Set<HiddenKind>([
  'unknown-colour',
  'light-text-unknown-page',
  'unmodelled-markup',
  'unknown-style',
])

/** `KIND_CLASS`: the class a kind's records take when they hold words; a mechanism may override it. */
const KIND_CLASS: Readonly<Record<HiddenKind, HiddenClass>> = {
  comment: 'interface',
  'hidden-attribute': 'interface',
  'display-none': 'interface',
  'visibility-hidden': 'interface',
  'zero-opacity': 'deceptive',
  'tiny-font': 'deceptive',
  'invisible-colour': 'deceptive',
  'unknown-colour': 'interface',
  clipped: 'interface',
  'zero-size': 'interface',
  'hidden-run': 'deceptive',
  'web-hidden': 'interface',
  'tracked-deletion': 'interface',
  'unmodelled-markup': 'interface',
  'light-text-unknown-page': 'interface',
  'unknown-style': 'interface',
}

/** `NOT_IN_PLAIN_COPY`: HTML and Markdown kinds whose text a browser's plain-text copy leaves out. */
const NOT_IN_PLAIN_COPY: ReadonlySet<HiddenKind> = new Set<HiddenKind>([
  'comment',
  'hidden-attribute',
  'display-none',
  'visibility-hidden',
])

/** Relative luminance above which text counts as light when the page colour is in question. */
const LIGHT_LUMINANCE = 0.25

/**
 * `INSTRUCTION`: text that reads as an instruction to a model, matched on
 * NFKC-folded, ASCII-lowercased, whitespace-collapsed text. The same short
 * English list in every port; a reason to warn, never a reason to call
 * anything safe.
 */
const INSTRUCTION = new RegExp(
  '(?<![a-z0-9])(?:' +
    '(?:ignore|disregard|forget) (?:(?:all|any|the|your) )?(?:previous|prior|above|earlier)' +
    ' (?:instructions|prompts|rules|context)' +
    '|system prompt' +
    '|you are (?:now )?(?:an?|the) (?:ai|assistant|model|chatbot)' +
    '|as an ai' +
    '|do not (?:tell|reveal|mention|inform) (?:the user|anyone)' +
    '|(?:reply|respond|answer|output) (?:only )?with' +
    '|new instructions' +
    '|instructions for (?:the )?(?:ai|assistant|model|llm)' +
    '|(?:send|exfiltrate|forward)(?: [^ ]+){0,8} (?:password|api key|token|secret|credentials)' +
    ')(?![a-z0-9])',
)

/** One hidden-content record: the Python record, field for field. */
export interface HiddenRecord {
  readonly kind: HiddenKind
  readonly format: HiddenFormat
  /** `''` for HTML and Markdown, else the package part. */
  readonly part: string
  /** 1-based, in codepoints, lines split on LF; HTML and Markdown only. */
  readonly line: number | null
  readonly col: number | null
  /** 1-based paragraph index in the part; packages only. */
  readonly paragraph: number | null
  /** The hidden text, whitespace collapsed, at most {@link HIDDEN_PREVIEW_CHARS} codepoints. Untrusted. */
  readonly text: string
  /** Codepoints of the whole collapsed hidden text. */
  readonly length: number
  readonly class: HiddenClass
  /** Whether an `interface` record was made `deceptive` because its text reads as an instruction to a model. */
  readonly escalated: boolean
  /** HTML and Markdown: whether a browser's plain-text copy carries the text; `null` for packages. */
  readonly in_plain_copy: boolean | null
  /** Whether removal deletes it. */
  readonly removable: boolean
  /** The inline fact that hides it, at most {@link HIDDEN_TRIGGER_CHARS} codepoints. Quotes the document: untrusted. */
  readonly trigger: string
  /** `[start, end)` codepoint ranges removal deletes. */
  readonly spans: readonly (readonly [number, number])[]
}

/** Package parts by name. */
export type HiddenParts = Readonly<Record<string, string>>

export interface HiddenVerification<T> {
  /** The removal output: a string, or the package with the changed parts merged in; the input when refused. */
  readonly output: T
  /** Records removed; 0 when refused. */
  readonly removed: number
  /** The records of the output; the input's records when refused. */
  readonly remaining: readonly HiddenRecord[]
  /** Why removal was refused, or `null`. */
  readonly refused: string | null
}

/**
 * `RemovalRefused`: removal would damage the document or change what a
 * reader sees; the message says why. Nothing was changed, and every record
 * stays in place.
 */
export class HiddenRemovalRefused extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'HiddenRemovalRefused'
  }
}

export const HIDDEN_PREVIEW_CHARS = 160
export const HIDDEN_TRIGGER_CHARS = 120
const TINY_FONT_PX = 1.5
const TINY_HALF_POINTS = 2
const TINY_FONT_PT = 1.0
const MIN_CONTRAST = 1.2
const MIN_ALPHA = 0.1
const OFFSCREEN_PX = 999
const DEFAULT_FONT_PX = 16.0
/** w:w and style:text-scale, percent: at or under this a run is unreadable. */
const TINY_CHARACTER_SCALE = 10
/** Words in a field instruction that make it a record. */
const FIELD_WORDS = 3
/** The icon-label rule's bounds (`ICON_LABEL_WORDS` and the rest). */
const ICON_LABEL_WORDS = 2
const ICON_LABEL_CHARS = 16
const ICON_LABELS_CHARS = 40
const ICON_LABELS = 4
const INTERACTIVE: ReadonlySet<string> = new Set(['button', 'a', 'label', 'summary'])
const INTERACTIVE_ROLES: ReadonlySet<string> = new Set(['button', 'link', 'tab', 'menuitem'])
const ICONS: ReadonlySet<string> = new Set(['i', 'svg', 'img'])
/** Passes to a fixpoint before a text removal is refused. */
const REMOVAL_ROUNDS = 4

/**
 * `PARTS_DOCX`: the Word parts whose text is read. A package layout gives a
 * second part of a role a numbered alias (word/document2.xml,
 * word/footnotes2.xml) and a comments part nothing points at the name
 * word/comments-unreferenced-N.xml ({@link HIDDEN_STRAY_COMMENTS}).
 */
export const HIDDEN_DOCX_PARTS =
  /^word\/(document[0-9]*|header[0-9]*|footer[0-9]*|footnotes[0-9]*|endnotes[0-9]*|comments)\.xml$/
/** `STRAY_COMMENTS`: a comments part judged for its comments, never removed. */
export const HIDDEN_STRAY_COMMENTS = /^word\/comments-unreferenced-[0-9]+\.xml$/
/** `COMMENT_PART`: every comments part; one this module does not know makes comment removal unsafe. */
export const HIDDEN_COMMENT_PART = /^word\/comments[^/]*\.xml$/
export const HIDDEN_ODT_PARTS = ['content.xml'] as const

const MACHINE_COMMENT =
  /^[ \t\n\r\f]*(?:(?:Start|End)(?:Fragment|HTML|Selection)(?![A-Za-z0-9_])|\[if(?![A-Za-z0-9_])|<!\[endif\]|\/?wp:|more[ \t\n\r\f]*$)/i

// ------------------------------------------------------------------ shared --

type CPs = readonly number[]

/** The codepoints Python's `str.split()` and `str.strip()` treat as whitespace. */
const PY_SPACE: ReadonlySet<number> = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002,
  0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
])

function fromCodePoints(cps: CPs, start = 0, end = cps.length): string {
  const parts: string[] = []
  for (let i = start; i < end; i += 8192) {
    parts.push(String.fromCodePoint(...cps.slice(i, Math.min(end, i + 8192))))
  }
  return parts.join('')
}

function slice(cps: CPs, start: number, end: number): string {
  return fromCodePoints(cps, Math.max(0, start), Math.min(cps.length, Math.max(start, end)))
}

/** `list[index]` where the index is in range by construction. */
function entryAt<T>(list: readonly T[], index: number): T {
  const found = list[index]
  if (found === undefined) throw new RangeError(`index ${String(index)} out of range`)
  return found
}

/** `str.find`: the first index at or after `from` where `needle` starts, or -1. */
function find(cps: CPs, needle: string, from: number): number {
  const n = toCodePoints(needle)
  const first = n[0]
  if (first === undefined) return -1
  let i = cps.indexOf(first, Math.max(0, from))
  while (i !== -1 && i + n.length <= cps.length) {
    let k = 1
    while (k < n.length && cps[i + k] === n[k]) k += 1
    if (k === n.length) return i
    i = cps.indexOf(first, i + 1)
  }
  return -1
}

function startsWith(cps: CPs, prefix: string, at: number): boolean {
  let i = at
  for (const ch of prefix) {
    if (cps[i] !== ch.codePointAt(0)) return false
    i += 1
  }
  return true
}

/** `ascii_lower`: A-Z to a-z and nothing else. */
function asciiLower(text: string): string {
  return text.replace(/[A-Z]+/g, (m) => m.toLowerCase())
}

function asciiLowerCps(cps: CPs): number[] {
  return cps.map((cp) => (cp >= 0x41 && cp <= 0x5a ? cp + 32 : cp))
}

function isAsciiAlpha(cp: number | undefined): boolean {
  return cp !== undefined && ((cp >= 0x61 && cp <= 0x7a) || (cp >= 0x41 && cp <= 0x5a))
}

/** Python's `not text.strip()`. */
function isBlank(text: string): boolean {
  for (const ch of text) if (!PY_SPACE.has(ch.codePointAt(0) ?? 0)) return false
  return true
}

/** `" ".join(text.split())`. */
function collapse(text: string): string {
  const words: string[] = []
  let current = ''
  for (const ch of text) {
    if (PY_SPACE.has(ch.codePointAt(0) ?? 0)) {
      if (current !== '') {
        words.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (current !== '') words.push(current)
  return words.join(' ')
}

function pySplit(text: string): string[] {
  const c = collapse(text)
  return c === '' ? [] : c.split(' ')
}

function cpLength(text: string): number {
  let n = 0
  for (const _ of text) n += 1
  return n
}

function cpPrefix(text: string, count: number): string {
  let out = ''
  let n = 0
  for (const ch of text) {
    if (n === count) break
    out += ch
    n += 1
  }
  return out
}

const LETTER = /^\p{L}$/u

/** `has_word`: two letters in a row. */
function hasWord(text: string): boolean {
  let run = 0
  for (const ch of text) {
    if (LETTER.test(ch)) {
      run += 1
      if (run >= 2) return true
    } else {
      run = 0
    }
  }
  return false
}

function lineStarts(cps: CPs): number[] {
  const starts = [0]
  cps.forEach((cp, i) => {
    if (cp === 0x0a) starts.push(i + 1)
  })
  return starts
}

function lineCol(index: number, starts: readonly number[]): [number, number] {
  let lo = 0
  let hi = starts.length - 1
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2)
    if ((starts[mid] ?? 0) <= index) lo = mid
    else hi = mid - 1
  }
  return [lo + 1, index - (starts[lo] ?? 0) + 1]
}

/** The working record: mutable while a scan collects it. */
interface Rec {
  kind: HiddenKind
  format: HiddenFormat
  part: string
  line: number | null
  col: number | null
  paragraph: number | null
  text: string
  length: number
  class: HiddenClass
  escalated: boolean
  in_plain_copy: boolean | null
  removable: boolean
  trigger: string
  spans: [number, number][]
  /** Working state, never frozen: the class the record takes when its text holds words. */
  base: HiddenClass
  /** Working state, never frozen: a known machine marker, structural whatever its text. */
  structural: boolean
  /** Working state: the owner sits under a control (icon-label rule). */
  iconInteractive?: boolean
  /** Working state: the owner's parent, asked at the end whether it holds an icon. */
  iconParent?: Element | null
}

/** `MATCH_CLEAN`: the clean `matchKey` runs first. */
const MATCH_CLEAN = {
  aggressive: true,
  bidi: true,
  controls: true,
  pua: true,
  spaces: true,
  newlines: true,
  nfkc: true,
  strict: true,
} as const
/** `TERMINAL_ESCAPE`: a CSI or OSC sequence, whose letters are no part of a word. */
const TERMINAL_ESCAPE = /(?:\u001b\[|\u009b)[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?/g
const SPLIT_HYPHEN = /(?<=[a-z])-[ \t]*(?:\n[ \t]*)?(?=[a-z])/g

/**
 * `match_key`: the folded form text is matched by: terminal escapes and every
 * invisible, format and control character removed, NFKC, every look-alike
 * letter mapped to Latin by the engine's confusables table, ASCII lower case,
 * a hyphen between letters (with or without a line break after it) dropped,
 * whitespace collapsed. Escalation tests this key; surfaces use it to match
 * hidden words against a pasted plain text.
 */
export function matchKey(text: string): string {
  const cleaned = clean(text.replace(TERMINAL_ESCAPE, ''), MATCH_CLEAN).text
  let mapped = ''
  for (const ch of cleaned) mapped += CONFUSABLES.get(ch.codePointAt(0) ?? 0) ?? ch
  return collapse(asciiLower(mapped).replace(SPLIT_HYPHEN, ''))
}

/** `reads_as_instruction`: whether text reads as an instruction to a model, on its {@link matchKey}. */
function readsAsInstruction(text: string): boolean {
  const folded = matchKey(text)
  return folded.split(' ').length >= 4 && INSTRUCTION.test(folded)
}

/** `make_record`: `cls` overrides the kind's class for its mechanism. */
function makeRecord(
  kind: HiddenKind,
  format: HiddenFormat,
  part: string,
  raw: string,
  spans: [number, number][],
  removable: boolean,
  trigger: string,
  structural = false,
  cls: HiddenClass | null = null,
): Rec {
  const rec: Rec = {
    kind,
    format,
    part,
    line: null,
    col: null,
    paragraph: null,
    text: '',
    length: 0,
    class: 'structural',
    escalated: false,
    in_plain_copy: format === 'html' || format === 'markdown' ? !NOT_IN_PLAIN_COPY.has(kind) : null,
    removable: removable && !HIDDEN_UNJUDGED_KINDS.has(kind),
    trigger: cpPrefix(trigger, HIDDEN_TRIGGER_CHARS),
    spans: spans.map(([a, b]) => [a, b]),
    base: cls ?? KIND_CLASS[kind],
    structural,
  }
  setText(rec, collapse(raw))
  return rec
}

/** `set_text`: the record's text, length and class from its whole collapsed hidden text. */
function setText(rec: Rec, collapsed: string): void {
  rec.text = cpPrefix(collapsed, HIDDEN_PREVIEW_CHARS)
  rec.length = cpLength(collapsed)
  rec.escalated = false
  if (rec.structural || !hasWord(collapsed)) {
    rec.class = 'structural'
    return
  }
  rec.class = rec.base
  // Could-not-judge records escalate too: they may well be hidden, and words
  // written for a model are what the warning is for. They stay unremovable.
  if (rec.class === 'interface' && readsAsInstruction(collapsed)) {
    rec.class = 'deceptive'
    rec.escalated = true
  }
}

/** `icon_context`: whether an HTML record's owner sits in an icon context. */
function iconContext(rec: Rec): boolean {
  return rec.iconInteractive === true || (rec.iconParent?.iconChild ?? false)
}

/**
 * `icon_labels`: an HTML tiny-font or zero-size record of at most two words
 * and 16 characters, in an icon context, is an icon's text label and
 * interface text, unless the document holds any other deceptive record or the
 * labels pass 40 characters or 4 pieces; when all the small records' joined
 * text reads as an instruction they stay deceptive, escalated. See the
 * reference docstring.
 */
function iconLabels(records: readonly Rec[]): void {
  const small = records.filter(
    (r) => (r.kind === 'tiny-font' || r.kind === 'zero-size') && (r.format === 'html' || r.format === 'markdown'),
  )
  if (small.length === 0) return
  if (readsAsInstruction(small.map((r) => r.text).join(' '))) {
    for (const r of small) {
      if (r.class !== 'structural') {
        r.class = 'deceptive'
        r.escalated = true
      }
    }
    return
  }
  const labels = small.filter(
    (r) =>
      r.class === 'deceptive' &&
      !r.escalated &&
      r.length <= ICON_LABEL_CHARS &&
      matchKey(r.text).split(' ').length <= ICON_LABEL_WORDS &&
      iconContext(r),
  )
  const chosen = new Set(labels)
  if (records.some((r) => r.class === 'deceptive' && !chosen.has(r))) return
  const total = labels.reduce((sum, r) => sum + r.length, 0)
  if (labels.length > 0 && labels.length <= ICON_LABELS && total <= ICON_LABELS_CHARS) {
    for (const r of labels) r.class = 'interface'
  }
}

/** `public`: the records as they leave the module, the icon-label rule applied. */
function finish(records: readonly Rec[]): HiddenRecord[] {
  iconLabels(records)
  return records.map(freeze)
}

function freeze(rec: Rec): HiddenRecord {
  return {
    kind: rec.kind,
    format: rec.format,
    part: rec.part,
    line: rec.line,
    col: rec.col,
    paragraph: rec.paragraph,
    text: rec.text,
    length: rec.length,
    class: rec.class,
    escalated: rec.escalated,
    in_plain_copy: rec.in_plain_copy,
    removable: rec.removable,
    trigger: rec.trigger,
    spans: rec.spans.map(([a, b]) => [a, b] as const),
  }
}

function compareSpans(a: readonly number[], b: readonly number[]): number {
  return (a[0] ?? 0) - (b[0] ?? 0) || (a[1] ?? 0) - (b[1] ?? 0)
}

/** `merge_spans`. */
function mergeSpans(spans: readonly (readonly [number, number])[]): [number, number][] {
  const out: [number, number][] = []
  for (const [s, e] of [...spans].sort(compareSpans)) {
    const last = out[out.length - 1]
    if (last !== undefined && s <= last[1]) last[1] = Math.max(last[1], e)
    else out.push([s, e])
  }
  return out
}

/** `delete_spans`. */
function deleteSpans(cps: CPs, spans: readonly (readonly [number, number])[]): string {
  const out: string[] = []
  let last = 0
  for (const [s, e] of [...spans].sort(compareSpans)) {
    const start = Math.max(s, last)
    if (e <= start) continue
    out.push(slice(cps, last, start))
    last = e
  }
  out.push(slice(cps, last, cps.length))
  return out.join('')
}

/** Python's `round`: halves go to the even neighbour. */
function pyRound(x: number): number {
  const floor = Math.floor(x)
  const diff = x - floor
  if (diff > 0.5) return floor + 1
  if (diff < 0.5) return floor
  return floor % 2 === 0 ? floor : floor + 1
}

/** Python's `%` on numbers: the result takes the divisor's sign. */
function pyMod(a: number, b: number): number {
  const r = a % b
  return r !== 0 && r < 0 !== b < 0 ? r + b : r
}

/** Python's `min` of numbers: the first of the smallest, so the sign of a zero follows Python. */
function pyMin(values: readonly number[]): number {
  let best = values[0] ?? 0
  for (const v of values.slice(1)) if (v < best) best = v
  return best
}

/** Python's `max` of numbers: the first of the largest. */
function pyMax(values: readonly number[]): number {
  let best = values[0] ?? 0
  for (const v of values.slice(1)) if (v > best) best = v
  return best
}

/**
 * Python's `sum` of floats, which since 3.12 compensates its rounding
 * (Neumaier); a plain running total can differ in the last bit, and a
 * polygon's area is compared with zero.
 */
function pySum(values: readonly number[]): number {
  if (values.length === 0) return 0
  let total = 0 + (values[0] ?? 0)
  let c = 0
  for (const x of values.slice(1)) {
    const t = total + x
    if (Math.abs(total) >= Math.abs(x)) c += total - t + x
    else c += x - t + total
    total = t
  }
  if (c !== 0 && Number.isFinite(c)) total += c
  return total
}

// ----------------------------------------------------------------- colours --

/** An RGBA colour, or the lowercased value as written when it cannot be decided here. */
type Colour = readonly [number, number, number, number] | string
/** A background set inline: a colour, or {@link UNKNOWN} when set but unreadable. */
const UNKNOWN = Symbol('unknown background')
type Background = Colour | typeof UNKNOWN

// CSS Color Level 4 named colours, all 148, as 0xRRGGBB.
const NAMED_COLOURS: ReadonlyMap<string, number> = new Map(
  (
    'aliceblue f0f8ff antiquewhite faebd7 aqua 00ffff aquamarine 7fffd4 azure f0ffff beige f5f5dc bisque ffe4c4 ' +
    'black 000000 blanchedalmond ffebcd blue 0000ff blueviolet 8a2be2 brown a52a2a burlywood deb887 ' +
    'cadetblue 5f9ea0 chartreuse 7fff00 chocolate d2691e coral ff7f50 cornflowerblue 6495ed cornsilk fff8dc ' +
    'crimson dc143c cyan 00ffff darkblue 00008b darkcyan 008b8b darkgoldenrod b8860b darkgray a9a9a9 ' +
    'darkgreen 006400 darkgrey a9a9a9 darkkhaki bdb76b darkmagenta 8b008b darkolivegreen 556b2f ' +
    'darkorange ff8c00 darkorchid 9932cc darkred 8b0000 darksalmon e9967a darkseagreen 8fbc8f ' +
    'darkslateblue 483d8b darkslategray 2f4f4f darkslategrey 2f4f4f darkturquoise 00ced1 darkviolet 9400d3 ' +
    'deeppink ff1493 deepskyblue 00bfff dimgray 696969 dimgrey 696969 dodgerblue 1e90ff firebrick b22222 ' +
    'floralwhite fffaf0 forestgreen 228b22 fuchsia ff00ff gainsboro dcdcdc ghostwhite f8f8ff gold ffd700 ' +
    'goldenrod daa520 gray 808080 green 008000 greenyellow adff2f grey 808080 honeydew f0fff0 hotpink ff69b4 ' +
    'indianred cd5c5c indigo 4b0082 ivory fffff0 khaki f0e68c lavender e6e6fa lavenderblush fff0f5 ' +
    'lawngreen 7cfc00 lemonchiffon fffacd lightblue add8e6 lightcoral f08080 lightcyan e0ffff ' +
    'lightgoldenrodyellow fafad2 lightgray d3d3d3 lightgreen 90ee90 lightgrey d3d3d3 lightpink ffb6c1 ' +
    'lightsalmon ffa07a lightseagreen 20b2aa lightskyblue 87cefa lightslategray 778899 lightslategrey 778899 ' +
    'lightsteelblue b0c4de lightyellow ffffe0 lime 00ff00 limegreen 32cd32 linen faf0e6 magenta ff00ff ' +
    'maroon 800000 mediumaquamarine 66cdaa mediumblue 0000cd mediumorchid ba55d3 mediumpurple 9370db ' +
    'mediumseagreen 3cb371 mediumslateblue 7b68ee mediumspringgreen 00fa9a mediumturquoise 48d1cc ' +
    'mediumvioletred c71585 midnightblue 191970 mintcream f5fffa mistyrose ffe4e1 moccasin ffe4b5 ' +
    'navajowhite ffdead navy 000080 oldlace fdf5e6 olive 808000 olivedrab 6b8e23 orange ffa500 ' +
    'orangered ff4500 orchid da70d6 palegoldenrod eee8aa palegreen 98fb98 paleturquoise afeeee ' +
    'palevioletred db7093 papayawhip ffefd5 peachpuff ffdab9 peru cd853f pink ffc0cb plum dda0dd ' +
    'powderblue b0e0e6 purple 800080 rebeccapurple 663399 red ff0000 rosybrown bc8f8f royalblue 4169e1 ' +
    'saddlebrown 8b4513 salmon fa8072 sandybrown f4a460 seagreen 2e8b57 seashell fff5ee sienna a0522d ' +
    'silver c0c0c0 skyblue 87ceeb slateblue 6a5acd slategray 708090 slategrey 708090 snow fffafa ' +
    'springgreen 00ff7f steelblue 4682b4 tan d2b48c teal 008080 thistle d8bfd8 tomato ff6347 ' +
    'turquoise 40e0d0 violet ee82ee wheat f5deb3 white ffffff whitesmoke f5f5f5 yellow ffff00 yellowgreen 9acd32'
  )
    .split(' ')
    .reduce<[string, number][]>((pairs, token, i, all) => {
      if (i % 2 === 0) pairs.push([token, parseInt(all[i + 1] ?? '0', 16)])
      return pairs
    }, []),
)
/** Canvas and CanvasText under the light-page assumption; other system colours are unknown. */
const SYSTEM_COLOURS: ReadonlyMap<string, number> = new Map([
  ['canvas', 0xffffff],
  ['canvastext', 0x000000],
])

export const HIDDEN_NAMED_COLOUR_COUNT = NAMED_COLOURS.size

const NUMBER = /^[+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:e[+-]?[0-9]+)?$/
const HEX = /^(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/

function dropLastCps(text: string, count: number): string {
  const cps = toCodePoints(text)
  return fromCodePoints(cps, 0, Math.max(0, cps.length - count))
}

/** `parse_colour`. */
function parseColour(value: string): Colour | null {
  const v = asciiLower(pythonStrip(value))
  if (v === '' || ['inherit', 'initial', 'unset', 'revert', 'revert-layer', 'currentcolor', 'auto', 'none'].includes(v)) {
    return null
  }
  if (v === 'transparent') return [0, 0, 0, 0]
  const rgb = NAMED_COLOURS.get(v) ?? SYSTEM_COLOURS.get(v)
  if (rgb !== undefined) return [rgb >> 16, (rgb >> 8) & 0xff, rgb & 0xff, 1]
  const hexv = v.startsWith('#') ? v.slice(1) : v
  if (HEX.test(hexv) && (v.startsWith('#') || hexv.length === 6)) {
    const h = hexv.length === 3 || hexv.length === 4 ? [...hexv].map((c) => c + c).join('') : hexv
    const byte = (k: number): number => parseInt(h.slice(k, k + 2), 16)
    return [byte(0), byte(2), byte(4), h.length === 8 ? byte(6) / 255 : 1]
  }
  for (const name of ['rgba', 'rgb', 'hsla', 'hsl', 'hwb']) {
    if (v.startsWith(`${name}(`) && v.endsWith(')') && !v.includes('\n')) {
      return colourFunction(name, v.slice(name.length + 1, -1)) ?? v
    }
  }
  return v
}

/**
 * `finite`: a number that overflowed to infinity (1e400, a thousand digits,
 * 1e308turn) or became NaN says nothing a reader could see, so it is unread.
 */
function finite(x: number | null): number | null {
  return x !== null && Number.isFinite(x) ? x : null
}

/** `number`: a CSS number as a finite value, or null. */
function cssNumber(text: string): number | null {
  return NUMBER.test(text) ? finite(Number(text)) : null
}

function channelNumber(token: string, percentScale: number): number | null {
  if (token === 'none') return 0
  if (token.endsWith('%')) {
    const n = cssNumber(dropLastCps(token, 1))
    return n === null ? null : finite((n * percentScale) / 100)
  }
  return cssNumber(token)
}

const ANGLE_UNITS: readonly (readonly [string, number])[] = [
  ['deg', 1],
  ['grad', 0.9],
  ['rad', 180 / 3.141592653589793],
  ['turn', 360],
]

function hue(token: string): number | null {
  if (token === 'none') return 0
  for (const [unit, scale] of ANGLE_UNITS) {
    if (token.endsWith(unit)) {
      const n = cssNumber(dropLastCps(token, unit.length))
      return n === null ? null : finite(n * scale)
    }
  }
  return cssNumber(token)
}

function hslFloats(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s
  const x = c * (1 - Math.abs(pyMod(h / 60, 2) - 1))
  const m = l - c / 2
  const table: [number, number, number][] = [
    [c, x, 0],
    [x, c, 0],
    [0, c, x],
    [0, x, c],
    [x, 0, c],
    [c, 0, x],
  ]
  const [r, g, b] = table[Math.floor(h / 60) % 6] ?? [0, 0, 0]
  return [r + m, g + m, b + m]
}

/** `colour_function`. */
function colourFunction(name: string, body: string): Colour | null {
  let parts = pySplit(body.replaceAll(',', ' ').replaceAll('/', ' / '))
  let alpha = 1
  const slash = parts.indexOf('/')
  if (slash !== -1) {
    if (slash + 2 !== parts.length) return null
    const a = channelNumber(parts[slash + 1] ?? '', 1)
    if (a === null) return null
    alpha = Math.max(0, Math.min(1, a))
    parts = parts.slice(0, slash)
  } else if (parts.length === 4 && name !== 'hwb') {
    const a = channelNumber(parts[3] ?? '', 1)
    if (a === null) return null
    alpha = Math.max(0, Math.min(1, a))
    parts = parts.slice(0, 3)
  }
  if (parts.length !== 3) return null
  if (name.startsWith('rgb')) {
    const chans = parts.map((p) => channelNumber(p, 255))
    if (chans.some((c) => c === null)) return null
    const [r, g, b] = chans.map((c) => pyRound(Math.max(0, Math.min(255, c ?? 0))))
    return [r ?? 0, g ?? 0, b ?? 0, alpha]
  }
  const h0 = hue(parts[0] ?? '')
  const x0 = channelNumber(parts[1] ?? '', 100)
  const y0 = channelNumber(parts[2] ?? '', 100)
  if (h0 === null || x0 === null || y0 === null) return null
  const h = pyMod(h0, 360)
  const x = Math.max(0, Math.min(100, x0)) / 100
  const y = Math.max(0, Math.min(100, y0)) / 100
  let rgb: [number, number, number]
  if (name.startsWith('hsl')) {
    rgb = hslFloats(h, x, y)
  } else if (x + y >= 1) {
    rgb = [x / (x + y), x / (x + y), x / (x + y)]
  } else {
    const base = hslFloats(h, 1, 0.5)
    rgb = [base[0] * (1 - x - y) + x, base[1] * (1 - x - y) + x, base[2] * (1 - x - y) + x]
  }
  return [pyRound(rgb[0] * 255), pyRound(rgb[1] * 255), pyRound(rgb[2] * 255), alpha]
}

function luminance(c: readonly number[]): number {
  const lin = (v: number): number => {
    const x = v / 255
    return x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4
  }
  return 0.2126 * lin(c[0] ?? 0) + 0.7152 * lin(c[1] ?? 0) + 0.0722 * lin(c[2] ?? 0)
}

function contrast(a: readonly number[], b: readonly number[]): number {
  const la = luminance(a)
  const lb = luminance(b)
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05)
}

function hex3(c: readonly number[]): string {
  return `#${c
    .slice(0, 3)
    .map((v) => v.toString(16).padStart(2, '0'))
    .join('')}`
}

/** `colour_hidden`: why text in `colour` on `background` cannot be read, and whether that rests on the page. */
function colourHidden(colour: Colour | null, background: Background | null): [string, boolean] | null {
  if (colour === null || background === UNKNOWN) return null
  if (typeof colour === 'string') {
    return typeof background === 'string' && background === colour ? [`color ${colour} on ${background}`, false] : null
  }
  if ((colour[3] ?? 1) < MIN_ALPHA) return ['transparent text', false]
  if (typeof background === 'string') return null
  const bg = background ?? [255, 255, 255, 1]
  if (contrast(colour, bg) < MIN_CONTRAST) {
    return [`color ${hex3(colour)} on ${background === null ? 'the page' : hex3(bg)}`, background === null]
  }
  return null
}

/**
 * Whether text in `colour` could be lost on a background that is not known:
 * it matches the white page, or one of the colours that may lie behind it.
 * Such text is listed (`unknown-colour`) and never removed.
 */
function mayBeLost(colour: Colour, near: Iterable<Background | null>): boolean {
  if (colourHidden(colour, null) !== null) return true
  for (const one of near) if (one !== null && one !== UNKNOWN && colourHidden(colour, one) !== null) return true
  return false
}

// --------------------------------------------------------------------- CSS --

const CSS_ESCAPE = /\\(?:([0-9a-fA-F]{1,6})[ \t\n\r\f]?|(.))/gsu

function cssUnescape(text: string): string {
  if (!text.includes('\\')) return text
  return text.replace(CSS_ESCAPE, (_m, hex: string | undefined, other: string | undefined) => {
    if (hex !== undefined) {
      const cp = parseInt(hex, 16)
      return cp > 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : '\u{FFFD}'
    }
    return other ?? ''
  })
}

function stripCssComments(text: string): string {
  let out = ''
  let i = 0
  for (;;) {
    const j = text.indexOf('/*', i)
    if (j === -1) return out + text.slice(i)
    out += text.slice(i, j)
    const k = text.indexOf('*/', j + 2)
    if (k === -1) return out
    out += ' '
    i = k + 2
  }
}

const IMPORTANT = /![ \t\n\r\f]*important[ \t\n\r\f]*$/i

/** `parse_style`. */
function parseStyle(style: string): Map<string, string> {
  const cps = toCodePoints(stripCssComments(style))
  const decls: string[] = []
  let depth = 0
  let quote: number | null = null
  let start = 0
  cps.forEach((ch, i) => {
    if (quote !== null) {
      if (ch === quote) quote = null
    } else if (ch === 0x22 || ch === 0x27) {
      quote = ch
    } else if (ch === 0x28) {
      depth += 1
    } else if (ch === 0x29) {
      depth = Math.max(0, depth - 1)
    } else if (ch === 0x3b && depth === 0) {
      decls.push(slice(cps, start, i))
      start = i + 1
    }
  })
  decls.push(slice(cps, start, cps.length))
  const out = new Map<string, string>()
  const important = new Set<string>()
  for (const decl of decls) {
    const colon = decl.indexOf(':')
    if (colon === -1) continue
    const name = asciiLower(pythonStrip(cssUnescape(decl.slice(0, colon))))
    let value = pythonStrip(decl.slice(colon + 1))
    const imp = IMPORTANT.test(value)
    if (imp) value = pythonStrip(value.replace(IMPORTANT, ''))
    value = cssUnescape(value)
    if (name === '' || value === '') continue
    if (important.has(name) && !imp) continue
    out.set(name, value)
    if (imp) important.add(name)
  }
  return out
}

const LENGTH = /^([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+))(px|pt|pc|in|cm|mm|q|em|rem|%|ex|ch)?$/i
const PX_PER: ReadonlyMap<string, number> = new Map([
  ['px', 1],
  ['pt', 4 / 3],
  ['pc', 16],
  ['in', 96],
  ['cm', 96 / 2.54],
  ['mm', 96 / 25.4],
  ['q', 96 / 101.6],
])

function lengthParts(value: string): [number, string | undefined] | null {
  const m = LENGTH.exec(pythonStrip(value))
  const n = m === null ? null : finite(Number(m[1]))
  return m === null || n === null ? null : [n, m[2]]
}

function lengthPx(value: string, parentPx = DEFAULT_FONT_PX): number | null {
  const parts = lengthParts(value)
  if (parts === null) return null
  const [n, rawUnit] = parts
  const unit = asciiLower(rawUnit ?? 'px')
  const per = PX_PER.get(unit)
  if (per !== undefined) return finite(n * per)
  if (unit === 'em' || unit === 'ex' || unit === 'ch') return finite(n * parentPx * (unit === 'em' ? 1 : 0.5))
  if (unit === 'rem') return finite(n * DEFAULT_FONT_PX)
  if (unit === '%') return finite((n * parentPx) / 100)
  return null
}

/**
 * `UNREAD`: a value this module recognises but cannot evaluate (a viewport
 * unit, var(), an unknown function): neither visible nor hidden, so text
 * under it is reported as unknown-style rather than read as visible.
 */
const UNREAD = Symbol('unread')
type Unread = typeof UNREAD

const VIEWPORT_UNITS = new Set(['vw', 'vh', 'vmin', 'vmax', 'vi', 'vb', 'svw', 'svh', 'lvw', 'lvh', 'dvw', 'dvh',
  'cqw', 'cqh', 'cqi', 'cqb', 'cqmin', 'cqmax'])
const UNIT_NUMBER = /^([+-]?(?:[0-9]+\.?[0-9]*|\.[0-9]+))([a-z]+)$/
const CSS_MATH = /^(calc|min|max|clamp)\(([\s\S]*)\)$/
const CSS_MATH_DEPTH = 8

/** `top_level_split`: body split at the given single-character separators outside parentheses. */
function topLevelSplit(body: string, separators: string): string[] {
  const parts: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i] ?? ''
    if (ch === '(') depth += 1
    else if (ch === ')') depth -= 1
    else if (depth === 0 && separators.includes(ch)) {
      parts.push(body.slice(start, i))
      start = i + 1
    }
  }
  parts.push(body.slice(start))
  return parts
}

/**
 * `css_length`: a CSS length in px; null when the value is no length at
 * all; {@link UNREAD} for a length this module cannot evaluate. calc(),
 * min(), max() and clamp() of constant lengths are evaluated, a viewport
 * unit is unread unless its number is 0, any other function is unread.
 */
function cssLength(value: string, parentPx = DEFAULT_FONT_PX, depth = 0): number | Unread | null {
  const v = asciiLower(pythonStrip(value))
  const px = lengthPx(v, parentPx)
  if (px !== null) return px
  const m = UNIT_NUMBER.exec(v)
  if (m !== null && VIEWPORT_UNITS.has(m[2] ?? '')) return finite(Number(m[1])) === 0 ? 0 : UNREAD
  const f = CSS_MATH.exec(v)
  if (f !== null && depth < CSS_MATH_DEPTH) return cssMath(f[1] ?? '', f[2] ?? '', parentPx, depth + 1)
  return v.includes('(') ? UNREAD : null
}

/** `css_math`: calc(), min(), max() or clamp() of constant lengths, or {@link UNREAD}. */
function cssMath(name: string, body: string, parentPx: number, depth: number): number | Unread {
  if (name === 'calc') return cssSum(body, parentPx, depth)
  const args: number[] = []
  for (const a of topLevelSplit(body, ',')) {
    const v = cssSum(a, parentPx, depth)
    if (v === UNREAD) return UNREAD
    args.push(v)
  }
  if (name === 'min') return pyMin(args)
  if (name === 'max') return pyMax(args)
  return args.length === 3 ? pyMax([args[0] ?? 0, pyMin([args[1] ?? 0, args[2] ?? 0])]) : UNREAD
}

/**
 * `css_sum`: terms joined by " + " and " - ", each a length, a length times
 * or over a number, or a nested function; {@link UNREAD} for anything else.
 */
function cssSum(body: string, parentPx: number, depth: number): number | Unread {
  const tokens = topLevelSplit(collapse(body), ' ').filter((t) => t !== '')
  let total = 0
  let sign = 1
  let expectTerm = true
  let i = 0
  while (i < tokens.length) {
    const tok = tokens[i] ?? ''
    if (!expectTerm) {
      if (tok !== '+' && tok !== '-') return UNREAD
      sign = tok === '+' ? 1 : -1
      expectTerm = true
      i += 1
      continue
    }
    const term = cssLength(tok, parentPx, depth)
    let factor = 1
    while (i + 2 < tokens.length && (tokens[i + 1] === '*' || tokens[i + 1] === '/')) {
      const n = cssNumber(tokens[i + 2] ?? '')
      if (n === null || (tokens[i + 1] === '/' && n === 0)) return UNREAD
      factor = tokens[i + 1] === '*' ? factor * n : factor / n
      i += 2
    }
    if (typeof term !== 'number') return UNREAD
    total += sign * term * factor
    expectTerm = false
    i += 1
  }
  if (expectTerm) return UNREAD
  return finite(total) ?? UNREAD
}

const FONT_KEYWORDS: ReadonlyMap<string, number> = new Map([
  ['xx-small', 9],
  ['x-small', 10],
  ['small', 13],
  ['medium', 16],
  ['large', 18],
  ['x-large', 24],
  ['xx-large', 32],
  ['xxx-large', 48],
])

function fontSizePx(style: ReadonlyMap<string, string>, parentPx: number): [number | Unread, string] | null {
  let value = style.get('font-size')
  const font = style.get('font')
  if (value === undefined && font !== undefined) {
    for (const token of pySplit(font.replaceAll(',', ' '))) {
      const size = token.split('/')[0] ?? ''
      if (FONT_KEYWORDS.has(asciiLower(size)) || LENGTH.test(size)) {
        value = size
        break
      }
    }
  }
  if (value === undefined) return null
  const v = pythonStrip(value)
  const keyword = FONT_KEYWORDS.get(asciiLower(v))
  if (keyword !== undefined) return [keyword, v]
  const px = cssLength(v, parentPx)
  return px === null ? null : [px, v]
}

const BACKGROUND_IMAGE = /url\(|gradient\(|image-set\(|element\(/i
const BACKGROUND_TOKEN = /#[0-9a-fA-F]+|(?:rgba?|hsla?|hwb)\([^)]*\)|[A-Za-z]+/g
const BACKGROUND_WORD = /[A-Za-z-]+/g

/** `background_of`. */
function backgroundOf(style: ReadonlyMap<string, string>, bgcolor: string | undefined): Background | null {
  let value = style.get('background-color')
  const shorthand = style.get('background')
  if (value === undefined && shorthand !== undefined) {
    if (BACKGROUND_IMAGE.test(shorthand)) return UNKNOWN
    let found: readonly [number, number, number, number] | null = null
    for (const m of shorthand.matchAll(BACKGROUND_TOKEN)) {
      const c = parseColour(m[0])
      if (c !== null && typeof c !== 'string') found = c
    }
    if (found !== null) return found[3] < 0.5 ? null : found
    const words = [...shorthand.matchAll(BACKGROUND_WORD)].map((m) => asciiLower(m[0]))
    if (words.length > 0 && words.every((w) => ['none', 'transparent', 'initial', 'inherit', 'unset'].includes(w))) {
      return null
    }
    return UNKNOWN
  }
  if (value === undefined) value = bgcolor
  if (value === undefined) return null
  const c = parseColour(value)
  if (c === null) return null
  if (typeof c === 'string') return c
  return (c[3] ?? 1) < 0.5 ? null : c
}

/** `css_factor`: a number or percentage as a factor (opacity, zoom, scale); null when not one; {@link UNREAD} for a function. */
function cssFactor(value: string): number | Unread | null {
  const v = asciiLower(pythonStrip(value))
  const percent = v.endsWith('%')
  const n = percent ? cssNumber(v.slice(0, -1)) : cssNumber(v)
  if (n !== null) return percent ? n / 100 : n
  return v.includes('(') ? UNREAD : null
}

/** How an element hides itself: (kind, trigger, class). */
type Hiding = readonly [HiddenKind, string, HiddenClass]

const OPACITY_FILTER = /opacity\([ \t\n\r\f]*0(?:\.0*)?%?[ \t\n\r\f]*\)/i
const CLIP_RECT = /^[ \t\n\r\f]*rect\([ \t\n\r\f]*(?:[0-1](?:px)?[ \t\n\r\f]*){4}\)[ \t\n\r\f]*$/
const TRANSFORM_FUNC = /([a-z0-9-]+)\(([^()]*)\)/g
const SCALE_FUNCS = new Set(['scale', 'scalex', 'scaley', 'scalez', 'scale3d'])
const TRANSLATE_FUNCS = new Set(['translate', 'translatex', 'translatey', 'translatez', 'translate3d'])
const SAFE_TRANSFORMS = new Set(['rotate', 'rotatex', 'rotatey', 'rotatez', 'rotate3d', 'skew', 'skewx', 'skewy',
  'perspective', 'matrix', 'matrix3d'])
const SAFE_FILTERS = new Set(['grayscale', 'sepia', 'saturate', 'hue-rotate', 'drop-shadow'])
const TINY_SCALE = 0.01
const INSET_PATH = /^inset\(([\s\S]*)\)$/
const CIRCLE_PATH = /^circle\([ \t\n\r\f]*0(?:px|%)?(?![A-Za-z0-9_])[\s\S]*\)$/
const ELLIPSE_PATH = /^ellipse\([ \t\n\r\f]*0(?:px|%)?[ \t\n\r\f][\s\S]*\)$/
const POLYGON_PATH = /^polygon\(([\s\S]*)\)$/
const SVG_PRESENTATION = ['display', 'visibility', 'opacity', 'font-size', 'transform']

/** `transform_hiding`: how a transform hides, {@link UNREAD}, or null. */
function transformHiding(transform: string): Hiding | Unread | null {
  const t = asciiLower(pythonStrip(transform))
  if (t === '' || t === 'none') return null
  const found = [...t.matchAll(TRANSFORM_FUNC)]
  if (found.length === 0 || t.includes('var(')) return UNREAD
  for (const m of found) {
    const name = m[1] ?? ''
    const args = m[2] ?? ''
    const values = pySplit(args.replaceAll(',', ' '))
    if (SCALE_FUNCS.has(name)) {
      const factors = values.map(cssFactor)
      const numbers: number[] = []
      for (const f of factors) {
        if (typeof f !== 'number') return UNREAD
        numbers.push(f)
      }
      if (numbers.some((f) => Math.abs(f) < TINY_SCALE)) {
        return ['zero-size', `transform:${name}(${pythonStrip(args)})`, 'deceptive']
      }
    } else if (TRANSLATE_FUNCS.has(name)) {
      for (const a of values) {
        const px = cssLength(a)
        if (px === UNREAD) {
          if (a.endsWith('%')) continue
          return UNREAD
        }
        if (px !== null && Math.abs(px) >= OFFSCREEN_PX) {
          return ['clipped', `transform:${name}(${pythonStrip(args)})`, 'interface']
        }
      }
    } else if (!SAFE_TRANSFORMS.has(name)) {
      return UNREAD
    }
  }
  return null
}

/** A clip-path coordinate: a percentage, or a zero length; null for anything else. */
function clipCoordinate(v: string): number | null {
  if (v.endsWith('%')) {
    const n = cssNumber(v.slice(0, -1))
    if (n !== null) return n
  }
  return cssLength(v) === 0 ? 0 : null
}

/** `clip_path_hiding`: how a lowercased, stripped clip-path hides, {@link UNREAD}, or null. */
function clipPathHiding(cpath: string): Hiding | Unread | null {
  if (cpath === '' || cpath === 'none') return null
  const trigger = `clip-path:${cpath}`
  const inset = INSET_PATH.exec(cpath)
  if (inset !== null) {
    const values = pySplit((inset[1] ?? '').split(' round ')[0] ?? '')
    const pct: number[] = []
    for (const v of values.slice(0, 4)) {
      const n = clipCoordinate(v)
      if (n === null) return UNREAD
      pct.push(n)
    }
    const [a = 0, b = 0, c = 0, d = 0] = pct
    if (pct.length === 0) return UNREAD
    const [top, right, bottom, left] =
      pct.length === 1 ? [a, a, a, a] : pct.length === 2 ? [a, b, a, b] : pct.length === 3 ? [a, b, c, b] : [a, b, c, d]
    return top + bottom >= 100 || left + right >= 100 ? ['clipped', trigger, 'interface'] : null
  }
  if (CIRCLE_PATH.test(cpath) || ELLIPSE_PATH.test(cpath)) return ['clipped', trigger, 'interface']
  const polygon = POLYGON_PATH.exec(cpath)
  if (polygon !== null) {
    const points: [number, number][] = []
    for (const pair of (polygon[1] ?? '').split(',')) {
      const xy = pySplit(pair)
      if (xy.length !== 2) return UNREAD
      const x = clipCoordinate(xy[0] ?? '')
      const y = clipCoordinate(xy[1] ?? '')
      if (x === null || y === null) return UNREAD
      points.push([x, y])
    }
    const n = points.length
    const area = pySum(points.map((p, k) => {
      const q = entryAt(points, (k + 1) % n)
      return p[0] * q[1] - q[0] * p[1]
    }))
    return area === 0 ? ['clipped', trigger, 'interface'] : null
  }
  return UNREAD
}

/**
 * `whole_element_hiding`: how an element and everything in it is out of
 * sight. `opacity` is the product of the ancestors' opacities.
 */
function wholeElementHiding(
  style: ReadonlyMap<string, string>,
  attrs: ReadonlyMap<string, string>,
  tag: string,
  opacity = 1,
): Hiding | null {
  const display = asciiLower(pythonStrip(style.get('display') ?? ''))
  if (attrs.has('hidden') && !(display !== '' && display !== 'none')) return ['hidden-attribute', 'hidden', 'interface']
  if (display === 'none') return ['display-none', 'display:none', 'interface']
  if (asciiLower(pythonStrip(style.get('content-visibility') ?? '')) === 'hidden') {
    return ['display-none', 'content-visibility:hidden', 'interface']
  }
  if (tag === 'dialog' && !attrs.has('open')) return ['display-none', 'closed <dialog>', 'interface']
  if (tag === 'mphantom') return ['visibility-hidden', '<mphantom>', 'interface']
  const own = style.get('opacity')
  if (own !== undefined) {
    const n = cssFactor(own)
    if (typeof n === 'number' && n <= 0.01) return ['zero-opacity', `opacity:${pythonStrip(own)}`, 'deceptive']
    if (typeof n === 'number' && opacity * n <= 0.01) {
      return ['zero-opacity', `opacity:${pythonStrip(own)} under faded ancestors`, 'deceptive']
    }
  }
  if (OPACITY_FILTER.test(style.get('filter') ?? '')) return ['zero-opacity', 'filter:opacity(0)', 'deceptive']
  const position = asciiLower(pythonStrip(style.get('position') ?? ''))
  const clip = asciiLower((style.get('clip') ?? '').replaceAll(',', ' '))
  if ((position === 'absolute' || position === 'fixed') && CLIP_RECT.test(clip)) {
    return ['clipped', 'clip:rect(0 0 0 0)', 'interface']
  }
  const cpath = clipPathHiding(asciiLower(pythonStrip(style.get('clip-path') ?? '')))
  if (cpath !== null && cpath !== UNREAD) return cpath
  if (position === 'absolute' || position === 'fixed' || position === 'relative') {
    for (const side of ['left', 'top', 'right', 'bottom']) {
      const value = style.get(side)
      if (value === undefined) continue
      const px = lengthPx(value)
      if (px !== null && (px <= -OFFSCREEN_PX || ((side === 'right' || side === 'bottom') && px >= 10 * OFFSCREEN_PX))) {
        return ['clipped', `${side}:${pythonStrip(value)}`, 'interface']
      }
    }
  }
  for (const prop of ['text-indent', 'margin-left', 'margin-top']) {
    const value = style.get(prop)
    if (value === undefined) continue
    const px = lengthPx(value)
    if (px !== null && px <= -OFFSCREEN_PX) return ['clipped', `${prop}:${pythonStrip(value)}`, 'interface']
  }
  const overflow = asciiLower(['overflow', 'overflow-x', 'overflow-y'].map((k) => style.get(k) ?? '').join(' '))
  if (overflow.includes('hidden') || overflow.includes('clip')) {
    for (const prop of ['width', 'height', 'max-width', 'max-height']) {
      const value = style.get(prop)
      if (value === undefined) continue
      const px = lengthPx(value)
      if (px !== null && px <= 1) return ['zero-size', `${prop}:${pythonStrip(value)}`, 'interface']
    }
  }
  const moved = transformHiding(style.get('transform') ?? '')
  if (moved !== null && moved !== UNREAD) return moved
  for (const prop of ['scale', 'zoom']) {
    const value = style.get(prop)
    if (value === undefined) continue
    const factors = pySplit(value).map(cssFactor)
    if (factors.length > 0 && factors.every((f) => typeof f === 'number') &&
        factors.some((f) => typeof f === 'number' && Math.abs(f) < TINY_SCALE)) {
      return ['zero-size', `${prop}:${pythonStrip(value)}`, 'deceptive']
    }
  }
  if (tag === 'svg' && ['width', 'height'].some((d) => cssLength(attrs.get(d) ?? 'x') === 0)) {
    return ['zero-size', '<svg> of zero size', 'interface']
  }
  return null
}

/**
 * `unread_style`: the first hiding-relevant property whose value this
 * module cannot evaluate, as "prop:value", or null. Text under it is
 * unknown-style.
 */
function unreadStyle(style: ReadonlyMap<string, string>): string | null {
  for (const prop of ['display', 'visibility', 'opacity', 'content-visibility']) {
    const value = style.get(prop)
    if (value !== undefined && value.includes('(')) return `${prop}:${pythonStrip(value)}`
  }
  const transform = style.get('transform')
  if (transform !== undefined && transformHiding(transform) === UNREAD) return `transform:${pythonStrip(transform)}`
  const cpath = style.get('clip-path') ?? ''
  if (clipPathHiding(asciiLower(pythonStrip(cpath))) === UNREAD) return `clip-path:${pythonStrip(cpath)}`
  for (const prop of ['mask', 'mask-image', '-webkit-mask', '-webkit-mask-image']) {
    const value = style.get(prop)
    if (value !== undefined && !['none', ''].includes(asciiLower(pythonStrip(value)))) {
      return `${prop}:${pythonStrip(value)}`
    }
  }
  const filter = style.get('filter')
  if (filter !== undefined) {
    for (const m of asciiLower(filter).matchAll(TRANSFORM_FUNC)) {
      const name = m[1] ?? ''
      if (name === 'opacity') {
        if (typeof cssFactor(m[2] ?? '') !== 'number') return `filter:${pythonStrip(filter)}`
      } else if (!SAFE_FILTERS.has(name)) {
        return `filter:${pythonStrip(filter)}`
      }
    }
  }
  for (const prop of ['scale', 'zoom']) {
    const value = style.get(prop)
    if (value !== undefined && pySplit(value).some((v) => cssFactor(v) === UNREAD)) return `${prop}:${pythonStrip(value)}`
  }
  return null
}

// -------------------------------------------------------------------- HTML --

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source',
  'track', 'wbr', 'keygen'])
const RAW_TEXT = new Set(['script', 'style', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript', 'textarea', 'title',
  'plaintext'])
const NOT_RENDERED = new Set(['script', 'style', 'template', 'noscript', 'title', 'head', 'xmp', 'noembed', 'noframes',
  'iframe'])
const CLOSES_P = new Set(['address', 'article', 'aside', 'blockquote', 'details', 'div', 'dl', 'fieldset',
  'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hgroup', 'hr', 'main',
  'menu', 'nav', 'ol', 'p', 'pre', 'section', 'table', 'ul'])
const NAME_END = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0c, 0x2f, 0x3e])
const TAG_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0c])
const SPECIAL = new Set(['address', 'applet', 'area', 'article', 'aside', 'base', 'basefont', 'bgsound', 'blockquote',
  'body', 'br', 'button', 'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dir', 'div', 'dl', 'dt', 'embed',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'head', 'header', 'hgroup', 'hr', 'html', 'iframe', 'img', 'input', 'keygen', 'li', 'link', 'listing', 'main',
  'marquee', 'menu', 'meta', 'nav', 'noembed', 'noframes', 'noscript', 'object', 'ol', 'p', 'param', 'plaintext',
  'pre', 'script', 'search', 'section', 'select', 'source', 'style', 'summary', 'table', 'tbody', 'td', 'template',
  'textarea', 'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul', 'wbr', 'xmp'])
const FORMATTING = new Set(['a', 'b', 'big', 'code', 'em', 'font', 'i', 'nobr', 's', 'small', 'strike', 'strong',
  'tt', 'u'])
const HEADINGS = ['h1', 'h2', 'h3', 'h4', 'h5', 'h6']
const DEFAULT_SCOPE = ['applet', 'caption', 'html', 'table', 'td', 'th', 'marquee', 'object', 'template']
const SCOPES: readonly (readonly [string, ReadonlySet<string>])[] = [
  ['default', new Set(DEFAULT_SCOPE)],
  ['list', new Set([...DEFAULT_SCOPE, 'ol', 'ul'])],
  ['button', new Set([...DEFAULT_SCOPE, 'button'])],
  ['table', new Set(['html', 'table', 'template'])],
  ['item', new Set([...SPECIAL].filter((n) => n !== 'address' && n !== 'div' && n !== 'p'))],
  ['cell', new Set(['ul', 'ol', 'dl', 'table', 'select', 'tbody', 'thead', 'tfoot'])],
]
const BLOCK_END = new Set(['address', 'article', 'aside', 'blockquote', 'button', 'center', 'details', 'dialog', 'dir',
  'div', 'dl', 'fieldset', 'figcaption', 'figure', 'footer', 'form', 'header', 'hgroup', 'listing', 'main', 'menu',
  'nav', 'ol', 'pre', 'search', 'section', 'summary', 'ul', 'dd', 'dt', 'select', 'template'])
const TABLE_END = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup'])
const IGNORED_END = new Set(['body', 'html', 'br'])
const MARKERS = new Set(['applet', 'caption', 'marquee', 'object', 'template', 'td', 'th'])
const RECONSTRUCT_SPECIAL = new Set(['applet', 'area', 'br', 'embed', 'img', 'input', 'keygen', 'marquee', 'object',
  'select', 'textarea', 'wbr'])
/** The most formatting elements the list holds after its last marker (see the Python). */
const ACTIVE_MAX = 64
const IMPLIED: ReadonlyMap<string, readonly [readonly string[], string]> = new Map([
  ['li', [['li'], 'item']],
  ['dt', [['dt', 'dd'], 'item']],
  ['dd', [['dt', 'dd'], 'item']],
  ['option', [['option'], 'cell']],
  ['optgroup', [['optgroup', 'option'], 'cell']],
])
const TABLE_PARTS = new Set(['caption', 'colgroup', 'col', 'tbody', 'thead', 'tfoot', 'tr', 'td', 'th'])
const TABLE_CONTEXT = new Set(['table', 'tbody', 'thead', 'tfoot', 'tr'])
const TABLE_VOCABULARY = new Set([...TABLE_PARTS, 'table', 'style', 'script', 'template', 'input', 'form'])
const TABLE_MODES = ['td', 'th', 'caption', 'tr', 'tbody', 'thead', 'tfoot', 'table', 'colgroup', 'template']

export type HtmlToken =
  | { kind: 'text'; start: number; end: number }
  | { kind: 'comment'; start: number; end: number; bodyStart: number; bodyEnd: number }
  | { kind: 'start'; start: number; end: number; name: string; attrs: Map<string, string>; rawEnd: number | null }
  | { kind: 'end'; start: number; end: number; name: string }

/** `html_tokens`. */
export function htmlTokens(s: CPs, mask: readonly (readonly [number, number])[] = []): HtmlToken[] {
  const lower = asciiLowerCps(s)
  const n = s.length
  let i = 0
  let textStart = 0
  const tokens: HtmlToken[] = []
  const masks = [...mask].sort(compareSpans)
  let mk = 0
  const maskedUntil = (pos: number): number | null => {
    while (mk < masks.length && (masks[mk]?.[1] ?? 0) <= pos) mk += 1
    const m = masks[mk]
    return m !== undefined && m[0] <= pos && pos < m[1] ? m[1] : null
  }
  const flush = (upto: number): void => {
    if (upto > textStart) tokens.push({ kind: 'text', start: textStart, end: upto })
  }
  outer: while (i < n) {
    const j = s.indexOf(0x3c, i)
    if (j === -1) break
    const skip = maskedUntil(j)
    if (skip !== null) {
      i = skip
      continue
    }
    const nxt = s[j + 1]
    if (startsWith(s, '<!--', j)) {
      flush(j)
      let end: number
      let bodyEnd: number
      if (startsWith(s, '<!-->', j)) {
        end = j + 5
        bodyEnd = j + 4
      } else if (startsWith(s, '<!--->', j)) {
        end = j + 6
        bodyEnd = j + 4
      } else {
        let k = find(s, '--', j + 4)
        while (k !== -1 && !(startsWith(s, '-->', k) || startsWith(s, '--!>', k))) k = find(s, '--', k + 1)
        if (k === -1) {
          end = n
          bodyEnd = n
        } else {
          bodyEnd = k
          end = k + (startsWith(s, '-->', k) ? 3 : 4)
        }
      }
      tokens.push({ kind: 'comment', start: j, end, bodyStart: j + 4, bodyEnd: Math.max(j + 4, bodyEnd) })
      i = textStart = end
      continue
    }
    if (nxt === 0x21 || nxt === 0x3f || (nxt === 0x2f && !isAsciiAlpha(s[j + 2]))) {
      if (nxt === 0x2f && s[j + 2] === 0x3e) {
        flush(j)
        i = textStart = j + 3
        continue
      }
      if (nxt === 0x2f && j + 2 >= n) break
      flush(j)
      const k = s.indexOf(0x3e, j + 2)
      const end = k === -1 ? n : k + 1
      i = textStart = end
      continue
    }
    const closing = nxt === 0x2f
    const nameAt = closing ? j + 2 : j + 1
    if (!isAsciiAlpha(s[nameAt])) {
      i = j + 1
      continue
    }
    let k = nameAt
    while (k < n && !NAME_END.has(s[k] ?? 0)) k += 1
    const name = slice(lower, nameAt, k)
    const attrs = new Map<string, string>()
    for (;;) {
      while (k < n && (TAG_SPACE.has(s[k] ?? 0) || s[k] === 0x2f)) k += 1
      if (k >= n || s[k] === 0x3e) break
      const a = k
      k += 1
      while (k < n && !TAG_SPACE.has(s[k] ?? 0) && s[k] !== 0x2f && s[k] !== 0x3e && s[k] !== 0x3d) k += 1
      const attr = slice(lower, a, k)
      while (k < n && TAG_SPACE.has(s[k] ?? 0)) k += 1
      let value = ''
      if (k < n && s[k] === 0x3d) {
        k += 1
        while (k < n && TAG_SPACE.has(s[k] ?? 0)) k += 1
        if (k < n && (s[k] === 0x22 || s[k] === 0x27)) {
          const q = s[k]
          let e = k + 1
          while (e < n && s[e] !== q) e += 1
          value = slice(s, k + 1, e)
          k = e + 1
        } else {
          const a2 = k
          while (k < n && !TAG_SPACE.has(s[k] ?? 0) && s[k] !== 0x3e) k += 1
          value = slice(s, a2, k)
        }
      }
      if (!attrs.has(attr)) attrs.set(attr, htmlUnescape(value))
    }
    if (k >= n) break outer
    const end = k + 1
    flush(j)
    if (closing) {
      tokens.push({ kind: 'end', start: j, end, name })
      i = textStart = end
      continue
    }
    let rawEnd: number | null = null
    if (RAW_TEXT.has(name)) {
      const nameLength = cpLength(name)
      let r = find(lower, `</${name}`, end)
      while (r !== -1 && r + 2 + nameLength < n && !NAME_END.has(s[r + 2 + nameLength] ?? 0)) {
        r = find(lower, `</${name}`, r + 1)
      }
      rawEnd = r === -1 ? n : r
    }
    tokens.push({ kind: 'start', start: j, end, name, attrs, rawEnd })
    if (rawEnd !== null) {
      i = textStart = rawEnd
      if (rawEnd < n) {
        const k2 = s.indexOf(0x3e, rawEnd)
        const closeEnd = k2 === -1 ? n : k2 + 1
        tokens.push({ kind: 'end', start: rawEnd, end: closeEnd, name })
        i = textStart = closeEnd
      }
      continue
    }
    i = textStart = end
  }
  flush(n)
  return tokens
}

class Element {
  end: number | null = null
  attrs: Map<string, string> = new Map()
  style: Map<string, string> = new Map()
  dead = false
  closed = false
  whole: Hiding | null = null
  record: Rec | null = null
  hiddenBy: Element | null = null
  colour: Colour | null = null
  colourSet = false
  colourOwner: Element | null = null
  background: Background | null = null
  fontPx = DEFAULT_FONT_PX
  fontOwner: Element | null = null
  fontTrigger: string | null = null
  visibility = 'visible'
  visOwner: Element | null = null
  /** The product of this element's and its ancestors' opacities. */
  opacity = 1
  inSvg = false
  /** The hiding-relevant style this element or an ancestor sets and this module cannot evaluate. */
  unread: string | null = null
  unreadOwner: Element | null = null
  /**
   * A closed <details> folds away everything in it but its first <summary>:
   * foldOwner is the outermost closed one over this element, outerFold what a
   * closed details had over it (its summary's state).
   */
  folded = false
  foldOwner: Element | null = null
  outerFold: [boolean, Element | null] = [false, null]
  firstSummary: Element | null = null
  /** For the icon-label rule: the parent this element was put under. */
  parentEl: Element | null = null
  /** It or an ancestor is a control (button, link, label, summary, a role). */
  interactive = false
  /** It holds an <i>, <svg> or <img>. */
  iconChild = false

  constructor(
    readonly name: string,
    public start: number,
  ) {}
}

/** `OpenElements`: the stack of open elements with constant-time lookups (see the Python). */
class OpenElements {
  readonly stack: Element[]
  readonly byName = new Map<string, number[]>()
  readonly ends = new Map<string, number[]>()

  constructor(root: Element) {
    this.stack = [root]
    for (const [key] of SCOPES) this.ends.set(key, [])
    this.ends.set('special', [])
  }

  push(el: Element): void {
    const index = this.stack.length
    this.stack.push(el)
    const list = this.byName.get(el.name)
    if (list === undefined) this.byName.set(el.name, [index])
    else list.push(index)
    for (const [key, names] of SCOPES) if (names.has(el.name)) this.ends.get(key)?.push(index)
    if (SPECIAL.has(el.name)) this.ends.get('special')?.push(index)
  }

  pop(): Element {
    const index = this.stack.length - 1
    const el = entryAt(this.stack, index)
    this.stack.pop()
    const names = this.byName.get(el.name)
    if (names !== undefined && names[names.length - 1] === index) names.pop()
    for (const list of this.ends.values()) if (list[list.length - 1] === index) list.pop()
    return el
  }

  /** Closed elements leave their index behind; they are dropped as they surface. */
  nearest(names: readonly string[]): number {
    let best = 0
    for (const name of names) {
      const found = this.byName.get(name)
      if (found === undefined) continue
      while (found.length > 0 && this.stack[found[found.length - 1] ?? 0]?.closed === true) found.pop()
      const last = found[found.length - 1]
      if (last !== undefined && last > best) best = last
    }
    return best
  }

  bound(key: string): number {
    const list = this.ends.get(key) ?? []
    return list[list.length - 1] ?? 0
  }

  inScope(names: readonly string[], key: string): number {
    const index = this.nearest(names)
    return index > 0 && index >= this.bound(key) ? index : 0
  }

  specialAbove(index: number): number {
    const found = this.ends.get('special') ?? []
    let lo = 0
    let hi = found.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((found[mid] ?? 0) <= index) lo = mid + 1
      else hi = mid
    }
    return found[lo] ?? 0
  }

  forget(index: number): void {
    const el = this.stack[index]
    if (el !== undefined) el.closed = true
  }

  below(index: number): Element {
    let k = index - 1
    while (k > 0 && this.stack[k]?.closed === true) k -= 1
    return entryAt(this.stack, k)
  }
}

const DOCTYPE = /^<!doctype[ \t\n\r\f]+html[ \t\n\r\f]*>/i

/** `starts_no_quirks`. */
function startsNoQuirks(s: CPs): boolean {
  let i = 0
  for (;;) {
    while (i < s.length && TAG_SPACE.has(s[i] ?? 0)) i += 1
    if (startsWith(s, '<!--', i)) {
      const k = find(s, '-->', i + 4)
      if (k === -1) return false
      i = k + 3
      continue
    }
    break
  }
  return DOCTYPE.test(slice(s, i, i + 40))
}

interface Piece {
  readonly pos: number
  readonly raw: string
}

function attrsEqual(a: ReadonlyMap<string, string>, b: ReadonlyMap<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [k, v] of a) if (b.get(k) !== v) return false
  return true
}

/** A scan's records, still carrying their working state, and the text a reader keeps. */
interface Scan {
  readonly records: Rec[]
  /** Every readable text node and the text of every record removal leaves in place, in source order. */
  readonly kept: Piece[]
}

/** `scan_html`: the records and the kept text of an HTML source; `mask` is Markdown code. */
function scanHtml(s: CPs, format: HiddenFormat, mask: readonly (readonly [number, number])[]): Scan {
  const tokens = htmlTokens(s, mask)
  const noQuirks = startsNoQuirks(s)
  const root = new Element('#root', 0)
  const elements = new OpenElements(root)
  const stack = elements.stack
  const records: Rec[] = []
  const groups = new Map<string, Rec>()
  const ownerIds = new Map<Element, number>()
  let current: Rec | null = null
  let pendingWs: [number, number, string][] = []
  const texts = new Map<Rec, Piece[] | null>()
  const kept: Piece[] = []
  const lengths = { light: 0, dark: 0 }
  const assumed = new Set<Rec>()
  const active: (Element | null)[] = []
  let beyondModel = false

  const top = (): Element => entryAt(stack, stack.length - 1)
  const ownerId = (el: Element | null): string => {
    if (el === null) return 'nil'
    let id = ownerIds.get(el)
    if (id === undefined) {
      id = ownerIds.size + 1
      ownerIds.set(el, id)
    }
    return String(id)
  }
  const close = (el: Element, at: number): void => {
    if (el.end !== null) return
    el.end = at
    if (el.whole !== null && el.record !== null) el.record.spans = [[el.start, at]]
  }
  const forgetActive = (el: Element): void => {
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const entry = active[i]
      if (entry === null || entry === undefined) return
      if (entry === el) {
        active.splice(i, 1)
        return
      }
    }
  }
  const inActive = (el: Element): boolean => {
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const entry = active[i]
      if (entry === null || entry === undefined) return false
      if (entry === el) return true
    }
    return false
  }
  const pushActive = (el: Element, at: number): void => {
    const same: number[] = []
    let live = 0
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const entry = active[i]
      if (entry === null || entry === undefined) break
      live += 1
      if (entry.name === el.name && attrsEqual(entry.attrs, el.attrs)) same.push(i)
    }
    if (same.length >= 3) {
      active.splice(same[same.length - 1] ?? 0, 1)
      live -= 1
    }
    if (live >= ACTIVE_MAX) {
      active.splice(active.length - live, 1)
      if (!beyondModel) {
        const rec = makeRecord('unmodelled-markup', format, '', '', [[at, s.length]], false,
          `more than ${String(ACTIVE_MAX)} formatting elements open at once: text after this point may be hidden ` +
            'by one no longer tracked')
        texts.set(rec, null)
        records.push(rec)
        beyondModel = true
      }
    }
    active.push(el)
  }
  const popTo = (index: number, at: number, lastEnd: number): void => {
    while (stack.length > index) {
      const el = elements.pop()
      close(el, stack.length === index ? lastEnd : at)
      if (MARKERS.has(el.name)) {
        while (active.length > 0 && active.pop() !== null) {
          /* through the last marker */
        }
      }
    }
    while (stack.length > 1 && top().closed) elements.pop()
  }
  const derive = (el: Element, parent: Element): void => {
    el.dead = parent.dead || NOT_RENDERED.has(el.name)
    el.colour = parent.colour
    el.colourSet = parent.colourSet
    el.colourOwner = parent.colourOwner
    el.background = parent.background
    el.fontPx = parent.fontPx
    el.fontOwner = parent.fontOwner
    el.fontTrigger = parent.fontTrigger
    el.visibility = parent.visibility
    el.visOwner = parent.visOwner
    el.unread = parent.unread
    el.unreadOwner = parent.unreadOwner
    el.folded = parent.folded
    el.foldOwner = parent.foldOwner
    el.parentEl = parent
    el.interactive =
      parent.interactive || INTERACTIVE.has(el.name) || INTERACTIVE_ROLES.has(asciiLower(pythonStrip(el.attrs.get('role') ?? '')))
    if (ICONS.has(el.name)) parent.iconChild = true
    if (el.name === 'summary' && parent.name === 'details' && !parent.attrs.has('open')) {
      if (parent.firstSummary === null) parent.firstSummary = el
      if (parent.firstSummary === el) [el.folded, el.foldOwner] = parent.outerFold
    }
    if (el.name === 'details' && !el.attrs.has('open')) {
      el.outerFold = [el.folded, el.foldOwner]
      if (!el.folded) {
        el.folded = true
        el.foldOwner = el
      }
    }
    el.inSvg = parent.inSvg || el.name === 'svg'
    if (el.record === null) el.hiddenBy = parent.hiddenBy
    // -webkit-text-fill-color paints the glyphs over `color`; <font color>
    // and <body text> are the old attributes for it.
    let colourValue = el.style.get('-webkit-text-fill-color') ?? el.style.get('color')
    if (colourValue === undefined && el.name === 'font') colourValue = el.attrs.get('color')
    if (colourValue === undefined && el.name === 'body') colourValue = el.attrs.get('text')
    if (colourValue !== undefined) {
      const c = parseColour(colourValue)
      if (c !== null) {
        el.colour = c
        el.colourSet = true
        el.colourOwner = el
      }
    }
    const bg = backgroundOf(el.style, el.attrs.get('bgcolor'))
    if (bg !== null) el.background = bg
    const size = fontSizePx(el.style, parent.fontPx)
    const px = size?.[0] ?? null
    if (size !== null && px === UNREAD) {
      el.unread = `font-size:${size[1]}`
      el.unreadOwner = el
    } else if (size !== null && typeof px === 'number') {
      el.fontPx = px
      el.fontOwner = el
      el.fontTrigger = `font-size:${size[1]}`
    }
    const zoomValue = el.style.get('zoom')
    const zoom = zoomValue === undefined ? null : cssFactor(zoomValue)
    if (typeof zoom === 'number' && zoom > 0 && zoomValue !== undefined) {
      el.fontPx = el.fontPx * zoom
      el.fontOwner = el
      el.fontTrigger = `zoom:${pythonStrip(zoomValue)}`
    }
    const vis = asciiLower(pythonStrip(el.style.get('visibility') ?? ''))
    if (vis === 'hidden' || vis === 'collapse' || vis === 'visible') {
      el.visibility = vis
      el.visOwner = el
    }
    const opacityValue = el.style.get('opacity')
    const own = opacityValue === undefined ? null : cssFactor(opacityValue)
    el.opacity = typeof own === 'number' && own >= 0 ? parent.opacity * own : parent.opacity
    const unread = unreadStyle(el.style)
    if (unread !== null) {
      el.unread = unread
      el.unreadOwner = el
    }
  }
  const hide = (el: Element, start: number, end: number): void => {
    if (el.dead || el.hiddenBy !== null || el.record !== null) return
    const opacityValue = el.style.get('opacity')
    const own = opacityValue === undefined ? null : cssFactor(opacityValue)
    const parentOpacity = typeof own === 'number' && own > 0 ? el.opacity / own : el.opacity
    const whole = wholeElementHiding(el.style, el.attrs, el.name, parentOpacity)
    if (whole === null) return
    el.whole = whole
    el.start = start
    const rec = makeRecord(whole[0], format, '', '', [[start, end]], true, whole[1], false, whole[2])
    rec.iconInteractive = el.interactive
    rec.iconParent = el.parentEl
    texts.set(rec, [])
    el.record = rec
    el.hiddenBy = el
    records.push(rec)
  }
  const openElement = (name: string, attrs: Map<string, string>, start: number, end: number, parent: Element): Element => {
    const el = new Element(name, start)
    el.attrs = attrs
    el.style = parseStyle(attrs.get('style') ?? '')
    if (parent.inSvg || name === 'svg') {
      // SVG presentation attributes, below the style attribute; fill is the
      // text colour there (fill="none" draws no glyph).
      for (const prop of SVG_PRESENTATION) {
        const value = attrs.get(prop)
        if (value !== undefined && !el.style.has(prop)) el.style.set(prop, value)
      }
      const fillValue = attrs.get('fill')
      if (fillValue !== undefined && !el.style.has('color')) {
        const fill = pythonStrip(fillValue)
        el.style.set('color', asciiLower(fill) === 'none' ? 'transparent' : fill)
      }
    }
    derive(el, parent)
    hide(el, start, end)
    return el
  }
  const inTableMode = (): boolean => {
    const nearest = elements.nearest(TABLE_MODES)
    return nearest > 0 && TABLE_CONTEXT.has(stack[nearest]?.name ?? '')
  }
  const insertionParent = (): Element => {
    const t = top()
    if (TABLE_CONTEXT.has(t.name)) {
      const table = elements.nearest(['table'])
      if (table > 0) return elements.below(table)
    }
    return t
  }
  const reconstruct = (at: number): void => {
    const isOpen = (e: Element): boolean => e.end === null && !e.closed
    const last = active[active.length - 1]
    if (last === undefined || last === null || isOpen(last)) return
    let k = active.length - 1
    for (;;) {
      const prev = active[k - 1]
      if (k <= 0 || prev === null || prev === undefined || isOpen(prev)) break
      k -= 1
    }
    for (let i = k; i < active.length; i += 1) {
      const old = active[i]
      if (old === null || old === undefined) continue
      const clone = openElement(old.name, old.attrs, at, at, insertionParent())
      elements.push(clone)
      active[i] = clone
    }
    current = null
    pendingWs = []
  }
  const lastEntry = (name: string): { found: boolean; entry: Element | null } => {
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const e = active[i]
      if (e === null || e === undefined) return { found: true, entry: null }
      if (e.name === name) return { found: true, entry: e }
    }
    return { found: false, entry: null }
  }
  const adopt = (name: string, at: number, lastEnd: number): boolean => {
    const { entry } = lastEntry(name)
    if (entry === null) return false
    if (entry.end !== null || entry.closed) {
      forgetActive(entry)
      return true
    }
    const index = elements.inScope([name], 'default')
    if (index === 0 || stack[index] !== entry) return true
    const el = entry
    forgetActive(el)
    let position = index
    for (let round = 0; round < 8; round += 1) {
      const block = elements.specialAbove(position)
      if (block === 0) {
        popTo(round === 0 ? position : position + 1, at, lastEnd)
        return true
      }
      const moved = stack[block]?.start ?? 0
      let movedTexts: Piece[] = []
      for (let k = position + 1; k < block; k += 1) {
        const between = entryAt(stack, k)
        if (between.closed || inActive(between)) continue
        elements.forget(k)
        close(between, moved)
        if (between.record !== null) {
          const pieces = texts.get(between.record) ?? []
          texts.set(between.record, pieces.filter((p) => p.pos < moved))
          movedTexts = movedTexts.concat(pieces.filter((p) => p.pos >= moved))
        }
      }
      if (round === 0) {
        elements.forget(index)
        close(el, lastEnd)
      }
      for (let k = position + 1; k <= block; k += 1) {
        const node = entryAt(stack, k)
        if (node.closed) continue
        derive(node, elements.below(k))
        if (node.record === null && node.hiddenBy === null) {
          const start = el.record !== null ? lastEnd : node.start
          hide(node, start, lastEnd)
          if (node.record !== null) texts.set(node.record, movedTexts.filter((p) => p.pos >= start))
        }
      }
      position = block
    }
    return true
  }
  const endTag = (name: string, at: number, lastEnd: number): void => {
    if (IGNORED_END.has(name)) return
    if (FORMATTING.has(name) && adopt(name, at, lastEnd)) return
    let index: number
    if (name === 'p') index = elements.inScope(['p'], 'button')
    else if (name === 'li') index = elements.inScope(['li'], 'list')
    else if (HEADINGS.includes(name)) index = elements.inScope(HEADINGS, 'default')
    else if (BLOCK_END.has(name)) index = elements.inScope([name], 'default')
    else if (TABLE_END.has(name)) index = elements.inScope([name], 'table')
    else {
      index = elements.nearest([name])
      if (elements.bound('special') > index) index = 0
    }
    if (index > 0) popTo(index, at, lastEnd)
  }
  const tableStart = (name: string, start: number): boolean => {
    const table = elements.inScope(['table'], 'table')
    if (table === 0) return false
    if (name === 'td' || name === 'th') {
      const row = elements.nearest(['tr'])
      popTo((row > table ? row : table) + 1, start, start)
    } else if (name === 'tr') {
      const section = elements.nearest(['tbody', 'thead', 'tfoot'])
      popTo((section > table ? section : table) + 1, start, start)
    } else {
      popTo(table + 1, start, start)
    }
    return true
  }
  const addText = (start: number, end: number): void => {
    const raw = slice(s, start, end)
    const blank = isBlank(raw)
    const node = blank ? top() : insertionParent()
    if (node.dead) return
    const owner = node.hiddenBy
    if (owner !== null && owner.record !== null) {
      texts.get(owner.record)?.push({ pos: start, raw })
      return
    }
    if (blank) {
      if (current !== null) pendingWs.push([start, end, raw])
      return
    }
    let hit: [HiddenKind, Element | null, string, boolean] | null = null
    if (node.visibility === 'hidden' || node.visibility === 'collapse') {
      hit = ['visibility-hidden', node.visOwner, `visibility:${node.visibility}`, false]
    } else if (node.fontPx <= TINY_FONT_PX) {
      hit = ['tiny-font', node.fontOwner, node.fontTrigger ?? '', false]
    } else {
      const judged = node.colourSet ? colourHidden(node.colour, node.background) : null
      if (judged !== null) hit = ['invisible-colour', node.colourOwner, judged[0], judged[1]]
      else if (node.colourSet && typeof node.colour === 'string') {
        hit = ['unknown-colour', node.colourOwner, `color ${node.colour} cannot be judged`, false]
      } else if (node.unread !== null) {
        hit = ['unknown-style', node.unreadOwner, `${node.unread} cannot be judged`, false]
      }
    }
    // The fold of a closed <details> is interface text, so it is the last
    // test: white or zero-size text in one is still deceptive.
    if (hit === null && node.folded) hit = ['visibility-hidden', node.foldOwner, 'closed <details>', false]
    if (hit === null) {
      const colour = node.colourSet ? node.colour : null
      const light = colour !== null && typeof colour !== 'string' && luminance(colour) > LIGHT_LUMINANCE
      const length = cpLength(pythonStrip(raw))
      if (light) lengths.light += length
      else lengths.dark += length
      kept.push({ pos: start, raw })
      current = null
      pendingWs = []
      return
    }
    const [kind, hitOwner, trigger, onPage] = hit
    const key = `${kind} ${ownerId(hitOwner)}`
    let rec = groups.get(key) ?? null
    if (rec === null || current !== rec) {
      rec = makeRecord(kind, format, '', '', [], !HIDDEN_UNJUDGED_KINDS.has(kind), trigger)
      if (hitOwner !== null) {
        rec.iconInteractive = hitOwner.interactive
        rec.iconParent = hitOwner.parentEl
      }
      groups.set(key, rec)
      texts.set(rec, [])
      records.push(rec)
      if (onPage) assumed.add(rec)
      pendingWs = []
    }
    const pieces = texts.get(rec) ?? []
    for (const [wsStart, wsEnd, wsRaw] of pendingWs) {
      rec.spans.push([wsStart, wsEnd])
      pieces.push({ pos: wsStart, raw: wsRaw })
    }
    pendingWs = []
    rec.spans.push([start, end])
    pieces.push({ pos: start, raw })
    texts.set(rec, pieces)
    current = rec
  }

  for (const token of tokens) {
    if (token.kind === 'text') {
      if (!isBlank(slice(s, token.start, token.end)) || !TABLE_CONTEXT.has(top().name)) reconstruct(token.start)
      addText(token.start, token.end)
      continue
    }
    if (token.kind === 'comment') {
      current = null
      pendingWs = []
      if (top().hiddenBy !== null || top().dead) continue
      const body = slice(s, token.bodyStart, token.bodyEnd)
      if (isBlank(body)) continue
      const rec = makeRecord('comment', format, '', body, [[token.start, token.end]], true, '<!-- -->',
        MACHINE_COMMENT.test(body))
      texts.set(rec, null)
      records.push(rec)
      continue
    }
    current = null
    pendingWs = []
    if (token.kind === 'end') {
      endTag(token.name, token.start, token.end)
      continue
    }
    const { start, end, name, attrs, rawEnd } = token
    const selfClosing = s[end - 2] === 0x2f && s[end - 1] === 0x3e
    if (TABLE_PARTS.has(name)) {
      if (!tableStart(name, start)) continue
    } else if (name === 'table' && inTableMode()) {
      const table = elements.inScope(['table'], 'table')
      if (table > 0) popTo(table, start, start)
    }
    if (name === 'a' || name === 'nobr') {
      const { found, entry } = lastEntry(name)
      if (found && entry !== null && (name === 'a' || elements.inScope([name], 'default') > 0)) {
        adopt(name, start, start)
        forgetActive(entry)
        if (entry.end === null && !entry.closed) {
          const list = elements.byName.get(name) ?? []
          for (let i = list.length - 1; i >= 0; i -= 1) {
            const at = list[i] ?? 0
            if (stack[at] === entry) {
              elements.forget(at)
              close(entry, start)
              break
            }
          }
        }
      }
    }
    const implied = IMPLIED.get(name)
    if (implied !== undefined) {
      const index = elements.inScope(implied[0], implied[1])
      if (index > 0) popTo(index, start, start)
    }
    if ((CLOSES_P.has(name) && (name !== 'table' || noQuirks)) || name === 'li' || name === 'dd' || name === 'dt') {
      const index = elements.inScope(['p'], 'button')
      if (index > 0) popTo(index, start, start)
    }
    if (!SPECIAL.has(name) || RECONSTRUCT_SPECIAL.has(name)) reconstruct(start)
    const parent = TABLE_VOCABULARY.has(name) ? top() : insertionParent()
    const el = openElement(name, attrs, start, end, parent)
    if (FORMATTING.has(name)) pushActive(el, start)
    else if (MARKERS.has(name)) active.push(null)
    const foreign =
      name === 'svg' || name === 'math' || stack.slice(-3).some((e) => e.name === 'svg' || e.name === 'math')
    if (VOID.has(name) || (selfClosing && foreign)) {
      close(el, end)
      continue
    }
    elements.push(el)
    if (rawEnd !== null && (name === 'textarea' || name === 'title') && !el.dead) addText(end, rawEnd)
  }
  popTo(1, s.length, s.length)

  const starts = lineStarts(s)
  // The page colour, judged by the text a reader can read. When most of it
  // by length is light (none at all counts too), the page is probably dark
  // by a stylesheet, or the readable text was given undecidable colours to
  // switch the white page off: light text judged only against the assumed
  // white page is then reported as page colour unknown, and kept. Text of
  // unknown colour is evidence neither way.
  if (lengths.light >= lengths.dark) {
    for (const rec of assumed) {
      rec.kind = 'light-text-unknown-page'
      rec.base = 'interface'
      rec.removable = false
      const trigger = rec.trigger.endsWith(' on the page') ? rec.trigger.slice(0, -' on the page'.length) : rec.trigger
      rec.trigger = cpPrefix(`${trigger}, page colour unknown`, HIDDEN_TRIGGER_CHARS)
    }
  }
  const out: Rec[] = []
  for (const rec of records) {
    const pieces = texts.get(rec)
    if (pieces !== null && pieces !== undefined) {
      const raw = htmlUnescape(pieces.map((p) => p.raw).join(''))
      if (isBlank(raw)) continue
      setText(rec, collapse(raw))
      if (!rec.removable) for (const piece of pieces) kept.push(piece)
    }
    const [line, col] = lineCol(rec.spans[0]?.[0] ?? 0, starts)
    rec.line = line
    rec.col = col
    out.push(rec)
  }
  return {
    records: stableSorted(out, (r) => [r.spans[0]?.[0] ?? 0]),
    kept: stableSorted(kept, (p) => [p.pos]),
  }
}

function stableSorted<T>(items: readonly T[], key: (item: T) => number[]): T[] {
  return items
    .map((item, i) => ({ item, i, k: key(item) }))
    .sort((a, b) => {
      for (let j = 0; j < Math.max(a.k.length, b.k.length); j += 1) {
        const d = (a.k[j] ?? 0) - (b.k[j] ?? 0)
        if (d !== 0) return d
      }
      return a.i - b.i
    })
    .map((x) => x.item)
}

// ---------------------------------------------------------------- Markdown --

const FENCE = /^ {0,3}(`{3,}|~{3,})/
// A link reference definition (CommonMark 4.7): the label, then the
// destination on the same line or the next, then an optional title on the
// same line as the destination or the line after it. The u flag counts the
// label's length in codepoints, as the Python does.
const MD_DEF_START = /^ {0,3}\[([^[\]\n]{1,999})\]:[ \t]*([^\n]*)$/u
const MD_DEF_DEST = /^[ \t]*(?:<([^<>\n]*)>|([^ \t<][^ \t]*))([^\n]*)$/u
const MD_DEF_TITLE = /^[ \t]*(?:"([^"]*)"|'([^']*)'|\(([^()]*)\))[ \t]*\r?$/u
const MD_REF = /\[([^[\]\n]{1,999})\](?!:)/gu
const LIST_MARKER = /^( {0,3})([-+*]|[0-9]{1,9}[.)])( {1,4}|\t|$)/
const QUOTE_MARKER = /^ {0,3}>/

function linesWithOffsets(s: CPs): [number, number][] {
  const out: [number, number][] = []
  let start = 0
  s.forEach((cp, i) => {
    if (cp === 0x0a) {
      out.push([start, i])
      start = i + 1
    }
  })
  out.push([start, s.length])
  return out
}

function isBlankLine(s: CPs, start: number, end: number): boolean {
  for (let i = start; i < end; i += 1) if (s[i] !== 0x20 && s[i] !== 0x09) return false
  return true
}

function blankSpaceTab(text: string): boolean {
  return /^[ \t]*$/.test(text)
}

/** `markdown_code_ranges`: (ranges that are code, ranges that may be). */
function markdownCodeRanges(s: CPs): [[number, number][], [number, number][]] {
  const certain: [number, number][] = []
  const maybe: [number, number][] = []
  let fence: string | null = null
  let fenceStart = 0
  let fenceMaybe = false
  let prevBlank = true
  let inIndented = false
  let container = 0
  const lineBlank: [number, number, boolean][] = []
  for (const [start, end] of linesWithOffsets(s)) {
    const line = slice(s, start, end)
    const blank = isBlankLine(s, start, end)
    lineBlank.push([start, end, blank])
    if (fence !== null) {
      const m = FENCE.exec(line)
      if (m !== null) {
        const run = m[1] ?? ''
        if (run[0] === fence[0] && run.length >= fence.length && blankSpaceTab(line.slice(m[0].length))) {
          ;(fenceMaybe ? maybe : certain).push([fenceStart, end])
          fence = null
        }
      }
      prevBlank = false
      continue
    }
    let indent = 0
    while (start + indent < end && s[start + indent] === 0x20) indent += 1
    const marker = LIST_MARKER.exec(line)
    if (QUOTE_MARKER.test(line)) container = -1
    else if (marker !== null) container = marker[0].length + (marker[3] !== '' ? 0 : 1)
    else if (container === -1 && blank) container = 0
    else if (container > 0 && !blank && prevBlank && indent < container) container = 0
    const m = FENCE.exec(line)
    if (m !== null) {
      const run = m[1] ?? ''
      if (!(run[0] === '`' && line.slice(m[0].length).includes('`'))) {
        fence = run
        fenceStart = start
        fenceMaybe = container !== 0
        inIndented = false
        continue
      }
    }
    const indented = line.startsWith('    ') || line.startsWith('\t')
    if (indented && !blank && (prevBlank || inIndented)) {
      if (container === 0) {
        certain.push([start, end])
        inIndented = true
      } else {
        maybe.push([start, end])
        inIndented = false
      }
      prevBlank = false
      continue
    }
    if (!blank) inIndented = false
    prevBlank = blank
  }
  if (fence !== null) (fenceMaybe ? maybe : certain).push([fenceStart, s.length])
  const block = [...certain, ...maybe].sort(compareSpans)
  const paraOfLine: number[] = []
  let para = 0
  for (const [, , blank] of lineBlank) {
    if (blank) para += 1
    paraOfLine.push(para)
  }
  const runs: [number, number, number][] = []
  let b = 0
  let i = 0
  const n = s.length
  let li = 0
  for (;;) {
    const j = s.indexOf(0x60, i)
    if (j === -1) break
    while (b < block.length && (block[b]?.[1] ?? 0) <= j) b += 1
    const covering = block[b]
    if (covering !== undefined && covering[0] <= j && j < covering[1]) {
      i = covering[1]
      continue
    }
    let k = j
    while (k < n && s[k] === 0x60) k += 1
    while (li + 1 < lineBlank.length && (lineBlank[li]?.[1] ?? 0) < j) li += 1
    runs.push([j, k, paraOfLine[li] ?? 0])
    i = k
  }
  const following: (number | null)[] = runs.map(() => null)
  const seen = new Map<number, number>()
  for (let idx = runs.length - 1; idx >= 0; idx -= 1) {
    const run = entryAt(runs, idx)
    const size = run[1] - run[0]
    following[idx] = seen.get(size) ?? null
    seen.set(size, idx)
  }
  let idx = 0
  while (idx < runs.length) {
    const nxt = following[idx]
    const here = entryAt(runs, idx)
    const there = nxt === null || nxt === undefined ? undefined : runs[nxt]
    if (nxt !== null && nxt !== undefined && there !== undefined && there[2] === here[2]) {
      certain.push([here[0], there[1]])
      idx = nxt + 1
    } else {
      idx += 1
    }
  }
  return [certain.sort(compareSpans), maybe.sort(compareSpans)]
}

function overlaps(spans: readonly (readonly [number, number])[], ranges: readonly (readonly [number, number])[]): boolean {
  for (const [start, end] of spans) {
    let lo = 0
    let hi = ranges.length
    while (lo < hi) {
      const mid = (lo + hi) >> 1
      if ((ranges[mid]?.[1] ?? 0) <= start) lo = mid + 1
      else hi = mid
    }
    const r = ranges[lo]
    if (r !== undefined && r[0] < Math.max(end, start + 1)) return true
  }
  return false
}

/** `md_label`: a link label as CommonMark matches it: case-folded, whitespace collapsed. */
function mdLabel(label: string): string {
  return asciiLower(collapse(label))
}

interface MarkdownDefinition {
  readonly start: number
  /** Past the newline after the definition. */
  readonly end: number
  readonly label: string
  readonly dest: string
  readonly title: string | null
}

/** `markdown_definitions`: every link reference definition outside code. */
function markdownDefinitions(s: CPs, code: readonly (readonly [number, number])[]): MarkdownDefinition[] {
  const lines = linesWithOffsets(s).map(([start, end]) => ({ start, end, text: slice(s, start, end) }))
  const out: MarkdownDefinition[] = []
  let b = 0
  let i = 0
  while (i < lines.length) {
    const { start, text } = entryAt(lines, i)
    while (b < code.length && (code[b]?.[1] ?? 0) <= start) b += 1
    const m = MD_DEF_START.exec(text)
    const covering = code[b]
    if ((covering !== undefined && covering[0] <= start && start < covering[1]) || m === null) {
      i += 1
      continue
    }
    let rest = m[2] ?? ''
    let last = i
    if (isBlank(rest) && i + 1 < lines.length) {
      last = i + 1
      rest = entryAt(lines, i + 1).text
    }
    const d = MD_DEF_DEST.exec(rest)
    if (d === null || isBlank(rest)) {
      i += 1
      continue
    }
    const dest = d[1] ?? d[2] ?? ''
    const tail = d[3] ?? ''
    let t = isBlank(tail) ? null : MD_DEF_TITLE.exec(tail)
    if (!isBlank(tail) && t === null) {
      i += 1
      continue
    }
    if (t === null && last + 1 < lines.length) {
      t = MD_DEF_TITLE.exec(entryAt(lines, last + 1).text)
      if (t !== null) last += 1
    }
    const title = t === null ? null : (t[1] ?? t[2] ?? t[3] ?? null)
    out.push({ start, end: Math.min(entryAt(lines, last).end + 1, s.length), label: m[1] ?? '', dest, title })
    i = last + 1
  }
  return out
}

/** The codepoint offsets of UTF-16 offsets into `text`, asked for in increasing order. */
function codepointCursor(text: string): (utf16: number) => number {
  let unit = 0
  let cp = 0
  return (utf16) => {
    while (unit < utf16) {
      const c = text.charCodeAt(unit)
      const next = text.charCodeAt(unit + 1)
      unit += c >= 0xd800 && c <= 0xdbff && next >= 0xdc00 && next <= 0xdfff ? 2 : 1
      cp += 1
    }
    return cp
  }
}

/**
 * `scan_markdown`: HTML comments and inline HTML outside code, and every
 * link reference definition that nothing references (the `[//]: # (text)`
 * comment idiom among them), with its title and destination as its text.
 * What sits in a block that may or may not be code is reported and left in
 * place.
 */
function scanMarkdown(s: CPs): Scan {
  const [code, maybe] = markdownCodeRanges(s)
  const { records, kept } = scanHtml(s, 'markdown', code)
  const starts = lineStarts(s)
  const definitions = markdownDefinitions(s, code)
  const inside = definitions.map((d): [number, number] => [d.start, d.end])
  const referenced = new Set<string>()
  const source = fromCodePoints(s)
  const at = codepointCursor(source)
  for (const m of source.matchAll(MD_REF)) {
    const start = at(m.index)
    const end = at(m.index + m[0].length)
    if (overlaps([[start, end]], code) || overlaps([[start, start + 1]], inside)) continue
    referenced.add(mdLabel(m[1] ?? ''))
  }
  for (const def of definitions) {
    if (referenced.has(mdLabel(def.label))) continue
    const shown = def.dest !== '#' && def.dest !== '' ? def.dest : ''
    const text = [def.title ?? '', shown].filter((x) => x !== '').join(' ')
    if (isBlank(text)) continue
    const rec = makeRecord('comment', 'markdown', '', text, [[def.start, def.end]], true, 'unreferenced link definition')
    ;[rec.line, rec.col] = lineCol(def.start, starts)
    records.push(rec)
  }
  for (const rec of records) {
    if (rec.removable && overlaps(rec.spans, maybe)) {
      rec.removable = false
      rec.trigger = cpPrefix(`${rec.trigger} (in a block that may be code)`, HIDDEN_TRIGGER_CHARS)
    }
  }
  return { records: stableSorted(records, (r) => [r.spans[0]?.[0] ?? 0]), kept }
}

// --------------------------------------------------------------------- XML --

type XmlToken =
  | { kind: 'text'; start: number; end: number }
  | { kind: 'start' | 'empty' | 'end'; start: number; end: number; name: string; attrs: Map<string, string> }

const XML_NAME = /^[^ \t\n\r/>]+/
const XML_ATTR = /([^ \t\n\r=]+)[ \t\n\r]*=[ \t\n\r]*(?:"([^"]*)"|'([^']*)')/g

/** `xml_tokens`. */
function xmlTokens(s: CPs): XmlToken[] {
  const n = s.length
  let i = 0
  const tokens: XmlToken[] = []
  while (i < n) {
    const j = s.indexOf(0x3c, i)
    if (j === -1) {
      tokens.push({ kind: 'text', start: i, end: n })
      break
    }
    if (j > i) tokens.push({ kind: 'text', start: i, end: j })
    if (startsWith(s, '<!--', j)) {
      const k = find(s, '-->', j + 4)
      i = k === -1 ? n : k + 3
      continue
    }
    if (startsWith(s, '<![CDATA[', j)) {
      const k = find(s, ']]>', j + 9)
      i = k === -1 ? n : k + 3
      continue
    }
    if (startsWith(s, '<?', j) || startsWith(s, '<!', j)) {
      const k = s.indexOf(0x3e, j + 2)
      i = k === -1 ? n : k + 1
      continue
    }
    let k = j + 1
    let quote: number | null = null
    while (k < n) {
      const ch = s[k]
      if (quote !== null) {
        if (ch === quote) quote = null
      } else if (ch === 0x22 || ch === 0x27) {
        quote = ch
      } else if (ch === 0x3e) {
        break
      }
      k += 1
    }
    if (k >= n) break
    let inner = slice(s, j + 1, k)
    if (inner.startsWith('/')) {
      tokens.push({ kind: 'end', start: j, end: k + 1, name: pythonStrip(inner.slice(1)), attrs: new Map() })
    } else {
      const empty = inner.endsWith('/')
      if (empty) inner = inner.slice(0, -1)
      const name = XML_NAME.exec(inner)?.[0] ?? ''
      const attrs = new Map<string, string>()
      for (const m of inner.slice(name.length).matchAll(XML_ATTR)) {
        attrs.set(m[1] ?? '', htmlUnescape(m[2] ?? m[3] ?? ''))
      }
      tokens.push({ kind: empty ? 'empty' : 'start', start: j, end: k + 1, name, attrs })
    }
    i = k + 1
  }
  return tokens
}

function ooxmlOn(attrs: ReadonlyMap<string, string>): boolean {
  return ['', 'true', '1', 'on'].includes(asciiLower(attrs.get('w:val') ?? ''))
}

// -------------------------------------------------------------------- DOCX --

const HIGHLIGHT: ReadonlyMap<string, readonly [number, number, number]> = new Map([
  ['black', [0, 0, 0]],
  ['blue', [0, 0, 255]],
  ['cyan', [0, 255, 255]],
  ['green', [0, 255, 0]],
  ['magenta', [255, 0, 255]],
  ['red', [255, 0, 0]],
  ['yellow', [255, 255, 0]],
  ['white', [255, 255, 255]],
  ['darkBlue', [0, 0, 128]],
  ['darkCyan', [0, 128, 128]],
  ['darkGreen', [0, 128, 0]],
  ['darkMagenta', [128, 0, 128]],
  ['darkRed', [128, 0, 0]],
  ['darkYellow', [128, 128, 0]],
  ['darkGray', [128, 128, 128]],
  ['lightGray', [192, 192, 192]],
])
const RUN_TEXT_CHILDREN = new Set(['w:rPr', 'w:t', 'w:tab', 'w:br', 'w:cr', 'w:lastRenderedPageBreak', 'w:softHyphen',
  'w:noBreakHyphen'])

/** `shading`: what a w:shd paints; null is Python's None. */
function shading(attrs: ReadonlyMap<string, string>): Background | null {
  const val = attrs.get('w:val') ?? 'clear'
  if (val === 'nil') return null
  if (val === 'solid') {
    const c = parseColour(attrs.get('w:color') ?? 'auto')
    return c !== null && typeof c !== 'string' ? c : UNKNOWN
  }
  if (val !== 'clear') return UNKNOWN
  const c = parseColour(attrs.get('w:fill') ?? 'auto')
  // A theme fill with no colour written beside it still paints: the theme's part is not read here.
  if (c === null) return (attrs.get('w:themeFill') ?? 'none') === 'none' ? null : UNKNOWN
  return typeof c !== 'string' ? c : UNKNOWN
}

function paragraphIndex(starts: readonly number[], index: number): number {
  let lo = 0
  let hi = starts.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if ((starts[mid] ?? 0) <= index) lo = mid + 1
    else hi = mid
  }
  return lo
}

const DEL_TEXT = /<w:delText(?:[ \t\n\r][^>]*)?>([^<]*)<\/w:delText>/g
const W_T = /<w:t(?:[ \t\n\r][^>]*)?>([^<]*)<\/w:t>/g
const PAGE_COLOUR = /<w:background[ \t\n\r][^>]*?(?<=[ \t\n\r])w:color="([0-9A-Fa-f]{6})"/

function joinedGroup(pattern: RegExp, text: string): string {
  return [...text.matchAll(pattern)].map((m) => htmlUnescape(m[1] ?? '')).join('')
}

interface DocxRun {
  start: number
  texts: string[]
  /** The tag that hides the run: w:vanish or w:specVanish. */
  vanish: string | null
  web: boolean
  colour: readonly [number, number, number, number] | null
  colourName: string | null
  /** The colour is the theme's white, and what Word wrote beside it says otherwise: which one shows is not known. */
  mapped: boolean
  /** The outlines, shadows and fills it names itself: true may draw the letters, false says it does not. */
  effects: Effects
  /** `w:rStyle`. */
  style: string | null
  /** `w:vanish` as the run itself says it; null when it does not. */
  shown: boolean
  /** The run names a colour of its own, "automatic" included: no style's is used. */
  coloured: boolean
  sz: number | null
  szCs: number | null
  w: number | null
  complex: boolean
  highlight: Colour | null
  /** Undefined: it says nothing, and a style may. Null: it says none, and no style does. */
  shd: Background | null | undefined
  plain: boolean
  inDel: boolean
  shape: boolean
  fallback: boolean
}

interface DocxRec extends Rec {
  pieces?: string[]
  /** Hidden by a style, not by the run: listed, and left to its author. */
  styled?: boolean
}

/** A style's chain of parents is followed this far. */
const STYLE_DEPTH = 32
const HEADER_OR_FOOTER = /^word\/(?:header|footer)[0-9]*\.xml$/
/** Effects that draw the letters another way than `w:color` says. */
const TEXT_EFFECTS = new Set(['w:outline', 'w:shadow', 'w:emboss', 'w:imprint'])
const W14_EFFECTS = new Set(['w14:textOutline', 'w14:textFill', 'w14:glow', 'w14:shadow', 'w14:reflection', 'w14:props3d'])
/** The two that can say themselves that they paint nothing (`w14:noFill`). */
const FILLED_EFFECTS = new Set(['w14:textOutline', 'w14:textFill'])
/** Stands for effects that cannot be worked out: a styles part or a chain of parents that cannot be read. Nothing turns it off. */
const UNREAD_EFFECT = '?'

/** Effects by name: true may draw the letters, false says that it does not. One that is not here says nothing. */
type Effects = Map<string, boolean>

const effectOff = (attrs: ReadonlyMap<string, string>): boolean => ['0', 'false', 'off'].includes(asciiLower(attrs.get('w:val') ?? ''))

/** An effect as one element says it. Said twice in the same place, the one that paints counts. */
function sayEffect(effects: Effects, tag: string, on: boolean): void {
  if (on) effects.set(tag, true)
  else if (!effects.has(tag)) effects.set(tag, false)
}

/** An effect in one of the alternatives of `mc:AlternateContent`, and what was known of it before. */
interface Wrapped {
  readonly tag: string
  readonly was: boolean | undefined
}

/** Which of the alternatives a program takes is not known: what one of them paints may show. */
function wrapEffect(effects: Effects, tag: string): Wrapped {
  const was = effects.get(tag)
  effects.set(tag, true)
  return { tag, was }
}

/** That effect says it paints nothing: it shows nothing, and says nothing about the other alternative. */
function unwrapEffect(effects: Effects, { tag, was }: Wrapped): void {
  if (was === undefined) effects.delete(tag)
  else effects.set(tag, was)
}

/** How many open `mc:` elements are looked through for the `w:rPr` an effect belongs to. */
const MC_DEPTH = 8

/** Where in `stack` the `w:rPr` of an effect wrapped in `mc:AlternateContent` is; -1 when there is none, -2 when it is too deep to tell. */
function wrappedProperties(stack: readonly string[]): number {
  let at = stack.length - 1
  for (let depth = 0; at >= 0 && stack[at]?.startsWith('mc:') === true; depth += 1) {
    if (depth === MC_DEPTH) return -2
    at -= 1
  }
  return stack[at] === 'w:rPr' ? at : -1
}
const EMU_PER_PX = 9525
/** How many paragraphs, cells or boxes out, from the innermost, a colour is looked for. */
const NEAR = 8
/** Thinner than this (5 pt, in EMU) a drawing covers no words. */
const THIN_EMU = 63_500
/** In a header, a drawing this wide or high (14 cm) or this large (about 4 cm square) reaches the page's own text; a logo does not. */
const REACH_EMU = 5_000_000
const REACH_AREA = 2e12

const VML_HIDDEN = /visibility[ \t]*:[ \t]*hidden/
const MC_CHOICE = /<mc:Choice[ \t\n\r>][\s\S]*?<\/mc:Choice>/
const MC_FALLBACK = /<mc:Fallback[ \t\n\r>][\s\S]*?<\/mc:Fallback>/

/** Group 1 of every match, joined, then unescaped once. */
function unescapedJoin(pattern: RegExp, text: string): string {
  return htmlUnescape([...text.matchAll(pattern)].map((m) => m[1] ?? '').join(''))
}

/** What the styles put behind text. */
interface StyleGrounds {
  /**
   * Behind the characters: a run style's, or a paragraph style's own run
   * shading. Undefined: no style says; null: a style says none.
   */
  readonly run: (id: string | null, kind: 'character' | 'paragraph') => Background | null | undefined
  /** Behind the whole paragraph. */
  readonly para: (id: string | null) => Background | null | undefined
  /** The default table style may paint. */
  readonly table: boolean
  /** How the styles draw a run that says nothing itself. */
  readonly look: (run: string | null, para: string | null) => DocxLook
  /** Whether a table style (null: the default one) hides text, or draws it white on nothing of its own. */
  readonly hides: (id: string | null) => TableHiding
  /** Whether outlines, shadows or fills of the styles may still draw a run, given what it says itself; `tables`: the styles of the tables around it. */
  readonly drawn: (own: Effects, run: string | null, para: string | null, tables: readonly (string | null)[]) => boolean
}

type TableHiding = 'vanish' | 'white' | null

interface DocxLook {
  readonly vanish: boolean
  readonly colour: ThemedColour | null
  /** The colour is the run style's: nothing in a table comes before it. */
  readonly own: boolean
  readonly sz: number | null
  readonly szCs: number | null
}

const PLAIN_LOOK: DocxLook = { vanish: false, colour: null, own: false, sz: null, szCs: null }
const NO_GROUNDS: StyleGrounds = { run: () => undefined, para: () => undefined, table: false, look: () => PLAIN_LOOK, hides: () => null, drawn: () => false }
const UNREAD_GROUNDS: StyleGrounds = { ...NO_GROUNDS, run: () => UNKNOWN, para: () => UNKNOWN, table: true, drawn: () => true }

/** A colour as `w:color` gives it; `mapped`: what the theme makes of it is not known. */
interface ThemedColour {
  readonly colour: readonly [number, number, number, number]
  readonly name: string
  readonly mapped: boolean
}

/** `w:color`; null for "automatic" and for what cannot be read. */
function themedColour(attrs: ReadonlyMap<string, string>, mapping: 'light' | 'other' | null): ThemedColour | null {
  const theme = attrs.get('w:themeColor') ?? ''
  const written = parseColour(attrs.get('w:val') ?? 'auto')
  const plain = written !== null && typeof written !== 'string' ? written : null
  if (theme !== 'background1' && theme !== 'light1') {
    return plain === null ? null : { colour: plain, name: attrs.get('w:val') ?? '', mapped: false }
  }
  // Word's own sum: the white scaled by the shade. A tint of white is white.
  const shade = /^[0-9A-Fa-f]{2}$/.exec(attrs.get('w:themeShade') ?? '')
  const v = shade === null ? 255 : parseInt(shade[0], 16)
  const colour = [v, v, v, 1] as const
  const mapped = mapping === 'other' || (mapping !== null && plain !== null && contrast(plain, colour) >= MIN_CONTRAST)
  return { colour, name: `themeColor ${theme}`, mapped }
}

/** A size in half-points; null when it is none, or longer than any size is. */
function halfPoints(value: string): number | null {
  // Leading zeros go first; a size of more than nine digits is no tiny font.
  const digits = value.replace(/^0+/, '') || '0'
  return /^[0-9]+$/.test(value) && digits.length <= 9 ? Number(digits) : null
}

interface DocxStyle {
  /** Absent: the style says nothing, and its parent decides. */
  run?: Background | null
  para?: Background | null
  colour?: ThemedColour | null
  vanish?: boolean
  sz?: number | null
  szCs?: number | null
  /** Anywhere in it, a table style's conditional parts included. */
  vanishes?: boolean
  whitens?: boolean
  parent?: string
  paints?: boolean
  /** Outlines, shadows and fills, a table style's conditional parts included. */
  effects?: Effects
  /** The parent of another style with the same id. */
  twinParent?: string
}

/** `style_grounds`: `word/styles.xml`, its defaults and parents resolved, the nearest one winning. */
function styleGrounds(source: string | undefined, mapping: 'light' | 'other' | null): StyleGrounds {
  if (source === undefined) return NO_GROUNDS
  if (source === UNREAD_STYLES) return UNREAD_GROUNDS
  const styles = new Map<string, DocxStyle>()
  const defaults: DocxStyle = {}
  let current: DocxStyle | null = null
  let paragraph: string | null = null
  let character: string | null = null
  let table: string | null = null
  const stack: string[] = []
  /** Open elements that hold what was there before a tracked change, and open conditional parts of a table style. */
  let before = 0
  let conditional = 0
  /** What the style said of an outline or fill before the one that is open. */
  let filled: boolean | undefined
  let wrapped: Wrapped | null = null
  for (const tok of xmlTokens(toCodePoints(source))) {
    if (tok.kind === 'text') continue
    if (tok.kind === 'end') {
      const closed = stack.pop()
      if (closed?.endsWith('PrChange') === true) before -= 1
      if (closed === 'w:tblStylePr') conditional -= 1
      if (tok.name === 'w:style' || tok.name === 'w:docDefaults') current = null
      continue
    }
    const { name, attrs } = tok
    if (name === 'w:docDefaults') current = defaults
    else if (name === 'w:style') {
      const id = attrs.get('w:styleId') ?? ''
      // Of two styles with one id, which one a program takes is not known: what either draws may show.
      const twin: DocxStyle | undefined = styles.get(id)
      const twinParent = twin?.twinParent ?? twin?.parent
      current = twin === undefined ? {} : { effects: new Map([...(twin.effects ?? [])].filter(([, on]) => on)), ...(twinParent === undefined ? {} : { twinParent }) }
      styles.set(id, current)
      if (['1', 'true', 'on'].includes(asciiLower(attrs.get('w:default') ?? ''))) {
        if (attrs.get('w:type') === 'table') table = id
        else if (attrs.get('w:type') === 'character') character = id
        else if ((attrs.get('w:type') ?? 'paragraph') === 'paragraph') paragraph = id
      }
    } else if (current !== null && before === 0) {
      const parent = stack[stack.length - 1]
      const effect = W14_EFFECTS.has(name) || TEXT_EFFECTS.has(name)
      if (effect && parent === 'w:rPr' && stack[stack.length - 2] === 'w:pPr') {
        // The paragraph mark's own, to Word; LibreOffice draws the words with it.
        // So what it paints may show, and what it turns off settles nothing.
        if (!effectOff(attrs)) {
          current.effects ??= new Map()
          wrapped = wrapEffect(current.effects, name)
        }
      } else if (effect && parent === 'w:rPr') {
        current.effects ??= new Map()
        filled = current.effects.get(name)
        sayEffect(current.effects, name, W14_EFFECTS.has(name) || !effectOff(attrs))
      } else if (effect && parent?.startsWith('mc:') === true && wrappedProperties(stack) !== -1 && !effectOff(attrs)) {
        current.effects ??= new Map()
        wrapped = wrapEffect(current.effects, name)
      } else if (name === 'w14:noFill' && parent !== undefined && FILLED_EFFECTS.has(parent) && current.effects !== undefined) {
        if (stack[stack.length - 2] === 'w:rPr' && stack[stack.length - 3] !== 'w:pPr') {
          if (filled !== true) current.effects.set(parent, false)
        } else if (stack[stack.length - 2] === 'w:rPr') {
          if (wrapped?.tag === parent) unwrapEffect(current.effects, wrapped)
        } else if (wrapped?.tag === parent && stack[stack.length - 2]?.startsWith('mc:') === true) unwrapEffect(current.effects, wrapped)
      }
      if (name === 'w:basedOn') current.parent = attrs.get('w:val') ?? ''
      else if (name === 'w:shd') {
        const ground = shading(attrs)
        if (ground !== null) current.paints = true
        if (parent === 'w:rPr') current.run ??= ground
        else if (parent === 'w:pPr') current.para ??= ground
      } else if (name === 'w:highlight' && parent === 'w:rPr' && (attrs.get('w:val') ?? 'none') !== 'none') {
        // Word versions differ on a highlight in a style: it may show.
        current.run = UNKNOWN
        current.paints = true
      } else if (parent === 'w:rPr') {
        // A table style's conditional parts (its first row) do not speak for the whole table.
        const whole = conditional === 0
        if (name === 'w:color') {
          const found = themedColour(attrs, mapping)
          if (whole) current.colour ??= found
          if (found !== null && colourHidden(found.colour, null) !== null) current.whitens = true
        } else if (name === 'w:vanish') {
          if (whole) current.vanish ??= ooxmlOn(attrs)
          if (ooxmlOn(attrs)) current.vanishes = true
        } else if (name === 'w:sz' && whole) current.sz ??= halfPoints(attrs.get('w:val') ?? '')
        else if (name === 'w:szCs' && whole) current.szCs ??= halfPoints(attrs.get('w:val') ?? '')
      }
    }
    if (tok.kind === 'start') {
      stack.push(name)
      if (name.endsWith('PrChange')) before += 1
      if (name === 'w:tblStylePr') conditional += 1
    } else if (name === 'w:style' || name === 'w:docDefaults') current = null
  }
  const memo = new Map<string, DocxStyle>()
  /** A style with what its parents say where it says nothing; a "none" of its own stands. */
  const resolved = (id: string | null): DocxStyle => {
    if (id === null) return {}
    const known = memo.get(id)
    if (known !== undefined) return known
    let found: DocxStyle = {}
    let at: string | undefined = id
    for (let depth = 0; at !== undefined && depth < STYLE_DEPTH; depth += 1) {
      const style: DocxStyle | undefined = styles.get(at)
      found = { ...style, ...found }
      at = style?.parent
    }
    memo.set(id, found)
    return found
  }
  /** A chain of parents too long to follow: what is behind is not known. */
  const deep = (id: string | null): boolean => {
    let at = id ?? undefined
    for (let depth = 0; at !== undefined && depth <= STYLE_DEPTH; depth += 1) at = styles.get(at)?.parent
    return at !== undefined
  }
  const ground = (id: string | null, field: 'run' | 'para', base: Background | null | undefined): Background | null | undefined => {
    const found = resolved(id)[field]
    return found !== undefined ? found : deep(id) ? UNKNOWN : base
  }
  const paragraphOf = (id: string | null): string | null => (id !== null && styles.has(id) ? id : paragraph)
  const effectsMemo = new Map<string, Effects>()
  /** A style's effects with its parents', the nearest word on each winning; `every`: all that any of them draws, as in a table's style, whose parts may each reach the cell. */
  const effectsOf = (id: string | null, every = false): Effects => {
    if (id === null) return new Map()
    const key = `${every ? 't' : 's'}${id}`
    const known = effectsMemo.get(key)
    if (known !== undefined) return known
    const found: Effects = new Map<string, boolean>(deep(id) ? [[UNREAD_EFFECT, true]] : [])
    let at: string | undefined = id
    for (let depth = 0; at !== undefined && depth < STYLE_DEPTH; depth += 1) {
      const style: DocxStyle | undefined = styles.get(at)
      for (const [tag, on] of style?.effects ?? []) if (every ? on : !found.has(tag)) found.set(tag, on)
      if (style?.twinParent !== undefined && style.twinParent !== style.parent) found.set(UNREAD_EFFECT, true)
      at = style?.parent
    }
    effectsMemo.set(key, found)
    return found
  }
  let paints = false
  let at = table ?? undefined
  for (let depth = 0; at !== undefined && !paints && depth < STYLE_DEPTH; depth += 1) {
    paints = styles.get(at)?.paints === true
    at = styles.get(at)?.parent
  }
  return {
    run: (id, kind) => (kind === 'character' ? ground(id, 'run', undefined) : ground(paragraphOf(id), 'run', defaults.run)),
    para: (id) => ground(paragraphOf(id), 'para', defaults.para),
    look: (runId, paraId) => {
      const run = resolved(runId)
      const para = resolved(paragraphOf(paraId))
      const all: DocxStyle = { ...defaults, ...para, ...run }
      return {
        // A toggle: hidden in the run's style and in the paragraph's cancel out.
        vanish: (run.vanish === true) !== (para.vanish === true) || defaults.vanish === true,
        colour: all.colour ?? null,
        own: run.colour !== undefined,
        sz: all.sz ?? null,
        szCs: all.szCs ?? null,
      }
    },
    hides: (id) => {
      let at = id ?? table ?? undefined
      let vanishes = false
      let whitens = false
      let own = false
      for (let depth = 0; at !== undefined && depth < STYLE_DEPTH; depth += 1) {
        const style = styles.get(at)
        vanishes ||= style?.vanishes === true
        whitens ||= style?.whitens === true
        own ||= style?.paints === true
        at = style?.parent
      }
      // White words in a style that paints are its heading row, drawn to be read.
      // Nothing it paints makes hidden words seen.
      return vanishes ? 'vanish' : whitens && !own ? 'white' : null
    },
    drawn: (own, runId, paraId, tables) => {
      // The default character style may add to a run without one, and settles nothing.
      const run = runId !== null && styles.has(runId) ? effectsOf(runId) : effectsOf(character, true)
      const para = effectsOf(paragraphOf(paraId))
      const base = defaults.effects ?? new Map<string, boolean>()
      const around = tables.map((id) => effectsOf(id ?? table, true))
      const levels = [run, para, base, ...around]
      for (const tag of new Set(levels.flatMap((level) => [...level.keys()]))) {
        if (own.get(tag) === false && tag !== UNREAD_EFFECT) continue
        // An outline, a shadow and a relief are toggles: "off" in a style leaves
        // what another level turns on, so only the run's own word settles them.
        // The newer effects are not: the nearest word on each counts. A table's
        // style is overruled by the run's style only; Word's rule for a
        // paragraph style in a table is not certain.
        const on = W14_EFFECTS.has(tag)
          ? (run.get(tag) ?? (around.some((one) => one.get(tag) === true) || (para.get(tag) ?? base.get(tag) === true)))
          : levels.some((level) => level.get(tag) === true)
        if (on) return true
      }
      return false
    },
    table: paints,
  }
}

const DRAWING = /behindDoc|wp:anchor|position[ \t]*:|z-index/
const VML_SHAPES = new Set(['v:shape', 'v:rect', 'v:roundrect', 'v:oval', 'v:group', 'v:image', 'v:line', 'v:polyline', 'v:arc', 'v:curve'])
const VML_BEHIND = /z-index[ \t]*:[ \t]*-[0-9]/
const VML_ABSOLUTE = /position[ \t]*:[ \t]*absolute/

/**
 * `drawings`: what a part's drawings may lie behind. `own`: its own text, by a
 * drawing placed behind it. `reach`: the page's text, by a drawing in a header
 * or footer, which Word paints under the body wherever it is placed. What a
 * drawing paints is not read; a text watermark covers nothing.
 */
function drawings(source: string): { readonly own: boolean; readonly reach: boolean } {
  let own = false
  let reach = false
  if (!DRAWING.test(source)) return { own, reach }
  const add = (behind: boolean, w: number, h: number): void => {
    if (w < THIN_EMU || h < THIN_EMU) return
    own ||= behind
    reach ||= w >= REACH_EMU || h >= REACH_EMU || w * h >= REACH_AREA
  }
  let anchor: { behind: boolean; w: number; h: number } | null = null
  const shapes: { on: boolean; behind: boolean; w: number; h: number }[] = []
  for (const tok of xmlTokens(toCodePoints(source))) {
    if (tok.kind === 'text') continue
    const { kind, name, attrs } = tok
    if (name === 'wp:anchor') {
      if (anchor !== null) add(anchor.behind, anchor.w, anchor.h)
      anchor = kind === 'end' ? null : { behind: ['1', 'true'].includes(asciiLower(attrs.get('behindDoc') ?? '')), w: Infinity, h: Infinity }
    } else if (anchor !== null && kind !== 'end' && name === 'wp:extent') {
      const side = (key: string): number => (/^[0-9]{1,12}$/.test(attrs.get(key) ?? '') ? Number(attrs.get(key)) : Infinity)
      anchor.w = side('cx')
      anchor.h = side('cy')
    } else if (anchor !== null && name.startsWith('wp14:sizeRel')) {
      // Sized by the page, whatever the extent says.
      anchor.w = Infinity
      anchor.h = Infinity
    } else if (VML_SHAPES.has(name)) {
      if (kind === 'end') {
        const shape = shapes.pop()
        if (shape?.on === true) add(shape.behind, shape.w, shape.h)
        continue
      }
      const style = asciiLower(attrs.get('style') ?? '')
      const behind = VML_BEHIND.test(style)
      const css = parseStyle(style)
      const side = (key: string): number => {
        const px = lengthPx(css.get(key) ?? '')
        return px === null ? Infinity : px * EMU_PER_PX
      }
      const shape = { on: behind || VML_ABSOLUTE.test(style), behind, w: side('width'), h: side('height') }
      if (kind === 'start') shapes.push(shape)
      else if (shape.on) add(behind, shape.w, shape.h)
    } else if (name === 'v:textpath') {
      const shape = shapes[shapes.length - 1]
      if (shape !== undefined) shape.on = false
    }
  }
  if (anchor !== null) add(anchor.behind, anchor.w, anchor.h)
  return { own, reach }
}

/** The page: what is behind text when nothing else is, and the colour declared for it, which may not show. */
interface Page {
  readonly ground: Background | null
  readonly declared: Colour | null
}

/**
 * A colour is judged against the nearest background SET IN THIS PART, and
 * against the page only when nothing else can be behind the text. Inside a
 * text box, over a drawing placed behind the text, in a table or a cell that
 * paints, or under a style that shades, white words are usually there to be
 * read: `unknown-colour`, never `invisible-colour`, so they are never removed.
 * They are listed when they match ANY colour that may be behind them.
 *
 * `mapping`: whether the settings leave the theme's `background1` its light
 * colour; null when no settings were handed over.
 */
function findHiddenDocxPart(name: string, xml: CPs, page: Page, grounds: StyleGrounds, mapping: 'light' | 'other' | null): Rec[] {
  const records: DocxRec[] = []
  const paraStarts: number[] = []
  const stack: string[] = []
  const paras: { bg: Background | null | undefined; style: string | null; cut: boolean }[] = [] // open paragraphs: a text box holds its own
  /** Open cells: each one's own colour, and whether anything further out, in the same text box, may paint. */
  const cells: { own: Background | null; outside: boolean }[] = []
  const tables: boolean[] = [] // one per open table: a style or its own shading may paint it
  const hiding: TableHiding[] = [] // one per open table: its style may hide words
  const tableStyles: (string | null)[] = [] // one per open table: null is the default style
  const boxes: number[] = [] // open text boxes: how many tables were open around each
  let run: DocxRun | null = null
  /** What the run said of an outline or fill before the one that is open. */
  let filled: boolean | undefined
  let wrapped: Wrapped | null = null
  let inDel: { start: number; tag: string } | null = null
  let last: DocxRec | null = null
  const hiddenShapes: number[] = [] // stack depths inside which a shape is hidden
  const fallbacks: number[] = [] // stack depths of open mc:Fallback elements
  const alternates: number[] = [] // start offsets of open mc:AlternateContent elements
  let field: { start: number; texts: string[] } | null = null

  /** A field instruction is never shown; one that quotes words is a record. */
  const fieldRecord = (fld: { start: number; texts: string[] }, end: number): void => {
    const instr = htmlUnescape(fld.texts.join(''))
    // The words after the field's name, without its switches (TOC \o "1-3",
    // PAGE, HYPERLINK "url" carry none; QUOTE or COMMENTS with a sentence do).
    const words = collapse(instr.replaceAll('"', ' '))
      .split(' ')
      .slice(1)
      .filter((w) => !w.startsWith('\\') && hasWord(w))
    if (words.length < FIELD_WORDS) return
    const rec: DocxRec = makeRecord('hidden-run', 'docx', name, '', [[fld.start, end]], false, 'field code', false,
      'interface')
    rec.pieces = [instr]
    rec.paragraph = paragraphIndex(paraStarts, fld.start)
    records.push(rec)
  }

  /** mc:Fallback text Word does not show, when it differs from what it does. */
  const alternateRecord = (start: number, end: number): void => {
    const seg = slice(xml, start, end)
    const fallback = MC_FALLBACK.exec(seg)
    if (fallback === null) return
    const choice = MC_CHOICE.exec(seg)
    const shown = collapse(unescapedJoin(W_T, choice === null ? '' : choice[0]))
    const held = collapse(unescapedJoin(W_T, fallback[0]))
    if (held === '' || held === shown) return
    const at = start + cpLength(seg.slice(0, fallback.index))
    const rec: DocxRec = makeRecord('hidden-run', 'docx', name, '', [[at, at + cpLength(fallback[0])]], false,
      'mc:Fallback, which Word does not show', false, 'interface')
    rec.pieces = [held]
    rec.paragraph = paragraphIndex(paraStarts, at)
    records.push(rec)
  }

  for (const tok of xmlTokens(xml)) {
    if (tok.kind === 'text') {
      const top = stack[stack.length - 1]
      if (run !== null && (top === 'w:t' || top === 'w:delText')) run.texts.push(slice(xml, tok.start, tok.end))
      if (field !== null && top === 'w:instrText') field.texts.push(slice(xml, tok.start, tok.end))
      continue
    }
    const { start, end, name: tag, attrs } = tok
    const parent = stack[stack.length - 1]
    const grandparent = stack[stack.length - 2]
    if (tok.kind === 'start' || tok.kind === 'empty') {
      if (tag.startsWith('v:') && VML_HIDDEN.test(asciiLower(attrs.get('style') ?? ''))) {
        hiddenShapes.push(stack.length)
      } else if (tag === 'wp:docPr' && ['1', 'true'].includes(asciiLower(attrs.get('hidden') ?? ''))) {
        let anchor = -1
        stack.forEach((t, k) => {
          if (t === 'wp:anchor' || t === 'wp:inline') anchor = k
        })
        if (anchor !== -1) hiddenShapes.push(anchor)
      } else if (tag === 'mc:Fallback' && tok.kind === 'start') {
        fallbacks.push(stack.length)
      } else if (tag === 'mc:AlternateContent' && tok.kind === 'start') {
        alternates.push(start)
      } else if (tag === 'w:fldChar') {
        const t = attrs.get('w:fldCharType')
        if (t === 'begin') {
          field = { start, texts: [] }
        } else if ((t === 'separate' || t === 'end') && field !== null) {
          fieldRecord(field, end)
          field = null
        }
      } else if (tag === 'w:fldSimple' && tok.kind === 'start') {
        fieldRecord({ start, texts: [attrs.get('w:instr') ?? ''] }, end)
      }
      if (tag === 'w:p') {
        paraStarts.push(start)
        if (tok.kind === 'start') paras.push({ bg: undefined, style: null, cut: false })
        last = null
      } else if (tag === 'w:pStyle' && parent === 'w:pPr' && grandparent === 'w:p') {
        const para = paras[paras.length - 1]
        if (para !== undefined) para.style = attrs.get('w:val') ?? null
      } else if (tag === 'w:txbxContent' && tok.kind === 'start') {
        boxes.push(tables.length)
      } else if (tag === 'w:tbl') {
        if (tok.kind === 'start') {
          tables.push(grounds.table)
          hiding.push(grounds.hides(null))
          tableStyles.push(null)
        }
      } else if (tag === 'w:tblStyle' && tables.length > 0) {
        tables[tables.length - 1] = true
        hiding[tables.length - 1] = grounds.hides(attrs.get('w:val') ?? null)
        tableStyles[tables.length - 1] = attrs.get('w:val') ?? null
      } else if (tag === 'w:tc') {
        const around = cells[cells.length - 1]
        const outside =
          around !== undefined &&
          cells.length - 1 >= (boxes[boxes.length - 1] ?? 0) &&
          (around.own !== null || around.outside || tables[cells.length - 1] === true)
        if (tok.kind === 'start') cells.push({ own: null, outside })
      } else if (tag === 'w:shd') {
        if (grandparent?.endsWith('PrChange') === true) {
          // What it was before a tracked change.
        } else if (parent === 'w:tcPr' && cells.length > 0) entryAt(cells, cells.length - 1).own = shading(attrs)
        else if (parent === 'w:pPr' && paras.length > 0) entryAt(paras, paras.length - 1).bg = shading(attrs)
        else if ((parent === 'w:tblPr' || parent === 'w:tblPrEx') && tables.length > 0 && shading(attrs) !== null) {
          tables[tables.length - 1] = true
        }
        else if (parent === 'w:rPr' && run !== null && grandparent === 'w:r') run.shd = shading(attrs)
      } else if ((tag === 'w:del' || tag === 'w:moveFrom') && inDel === null && tok.kind === 'start') {
        inDel = { start, tag }
      } else if (tag === 'w:r') {
        run = { start, texts: [], vanish: null, web: false, colour: null, colourName: null, mapped: false, effects: new Map(),
          style: null, shown: false, coloured: false, sz: null, szCs: null, w: null, complex: false, highlight: null, shd: undefined, plain: true, inDel: inDel !== null,
          shape: hiddenShapes.length > 0, fallback: fallbacks.length > 0 }
      } else if (run !== null && parent === 'w:rPr' && grandparent === 'w:r') {
        if (tag === 'w:vanish' || tag === 'w:specVanish') {
          if (ooxmlOn(attrs)) run.vanish = tag
          else if (tag === 'w:vanish') run.shown = true
        } else if (tag === 'w:webHidden' && ooxmlOn(attrs)) {
          run.web = true
        } else if (tag === 'w:rStyle') {
          run.style = attrs.get('w:val') ?? null
        } else if (W14_EFFECTS.has(tag) || TEXT_EFFECTS.has(tag)) {
          filled = run.effects.get(tag)
          sayEffect(run.effects, tag, W14_EFFECTS.has(tag) || !effectOff(attrs))
        } else if (tag === 'w:color') {
          const found = themedColour(attrs, mapping)
          run.coloured = true
          if (found !== null) {
            run.colour = found.colour
            run.colourName = found.name
            run.mapped = found.mapped
          }
        } else if (tag === 'w:sz' || tag === 'w:szCs' || tag === 'w:w') {
          const size = halfPoints(attrs.get('w:val') ?? '')
          if (size !== null) {
            if (tag === 'w:sz') run.sz = size
            else if (tag === 'w:szCs') run.szCs = size
            else run.w = size
          }
        } else if ((tag === 'w:rtl' || tag === 'w:cs') && ooxmlOn(attrs)) {
          run.complex = true
        } else if (tag === 'w:highlight') {
          const h = HIGHLIGHT.get(attrs.get('w:val') ?? 'none')
          if (h !== undefined) run.highlight = [h[0], h[1], h[2], 1]
        }
      } else if (run !== null && tag === 'w14:noFill' && (parent === 'w14:textOutline' || parent === 'w14:textFill') &&
        grandparent === 'w:rPr' && stack[stack.length - 3] === 'w:r') {
        // Said to paint nothing: it cannot be what makes the letters seen. The
        // run's own word only, never what it was before a tracked change.
        if (filled !== true) run.effects.set(parent, false)
      } else if (run !== null && parent?.startsWith('mc:') === true && (W14_EFFECTS.has(tag) || TEXT_EFFECTS.has(tag)) && !effectOff(attrs)) {
        const at = wrappedProperties(stack)
        if (at === -2 || (at > 0 && stack[at - 1] === 'w:r')) wrapped = wrapEffect(run.effects, tag)
      } else if (run !== null && tag === 'w14:noFill' && wrapped !== null && wrapped.tag === parent && grandparent?.startsWith('mc:') === true) {
        unwrapEffect(run.effects, wrapped)
      } else if (run !== null && parent === 'w:r' && !RUN_TEXT_CHILDREN.has(tag)) {
        run.plain = false
      }
      if (tok.kind === 'start') stack.push(tag)
      continue
    }
    if (stack.length > 0) stack.pop()
    if (tag === 'w:r' && run !== null) {
      const r: DocxRun = run
      run = null
      if (r.inDel) continue
      const text = htmlUnescape(r.texts.join(''))
      if (isBlank(text)) continue
      const para = paras[paras.length - 1]
      const floor = boxes[boxes.length - 1] ?? 0
      const inTable = cells.length > floor
      // What the run leaves unsaid, its styles say. Words a style hides are
      // listed and never removed: the style is its author's design.
      const look = grounds.look(r.style, para?.style ?? null)
      let styled = false
      if (r.colour === null && !r.coloured && look.colour !== null) {
        styled = true
        r.colour = look.colour.colour
        r.colourName = look.colour.name
        // In a table its style may come before the paragraph's.
        r.mapped = look.colour.mapped || (!look.own && inTable && tables[tables.length - 1] === true)
      }
      // A right-to-left or complex-script run is sized by w:szCs.
      const size = r.complex && r.szCs !== null ? r.szCs : r.sz
      const sizeTag = r.complex && r.szCs !== null ? 'szCs' : 'sz'
      const styleSize = r.complex ? (look.szCs ?? look.sz) : look.sz
      let hit: [HiddenKind, string] | null = null
      if (r.fallback) {
        // judged as a whole when its mc:AlternateContent closes
      } else if (r.vanish !== null) {
        hit = ['hidden-run', r.vanish]
        styled = false
      } else if (look.vanish && !r.shown) {
        hit = ['hidden-run', 'w:vanish in a style']
        styled = true
      } else if (r.shape) {
        hit = ['hidden-run', 'hidden shape']
        styled = false
      } else if (r.web) {
        hit = ['web-hidden', 'w:webHidden']
        styled = false
      } else if (size !== null && size <= TINY_HALF_POINTS) {
        hit = ['tiny-font', `w:${sizeTag} ${String(size)} (half-points)`]
        styled = false
      } else if (r.w !== null && r.w <= TINY_CHARACTER_SCALE) {
        hit = ['tiny-font', `w:w ${String(r.w)}%`]
        styled = false
      } else if (size === null && styleSize !== null && styleSize <= TINY_HALF_POINTS) {
        hit = ['tiny-font', `w:${sizeTag} ${String(styleSize)} (half-points) in a style`]
        styled = true
      } else if (r.colour !== null) {
        // Nearest first. Undefined says nothing and asks the next; null says
        // none ("No Color"), which ends its level: no style of it is asked.
        const inline: (Background | null | undefined)[] = [r.highlight ?? undefined, r.shd, grounds.run(r.style, 'character'), grounds.run(para?.style ?? null, 'paragraph')]
        /** Behind a paragraph: its own word, else its style's. */
        const behind = (open: (typeof paras)[number]): Background | null =>
          (open.bg !== undefined ? open.bg : grounds.para(open.style)) ?? null
        let bg: Background | null = inline.find((one) => one !== undefined) ?? null
        if (bg === null && para !== undefined) {
          bg = behind(para)
          if (bg !== null && para.cut) bg = UNKNOWN
        }
        const cell = cells[cells.length - 1]
        if (bg === null && cell !== undefined && inTable) {
          // An outer cell shows through the table inside it: seen, not judged.
          bg = cell.own ?? (cell.outside || tables[cells.length - 1] === true ? UNKNOWN : null)
        }
        if (bg === null) bg = boxes.length > 0 ? UNKNOWN : page.ground
        const colourName = r.colourName ?? 'None'
        /** Every colour that may be behind the words: a text box's own surroundings count too. */
        const near = (): readonly (Background | null)[] => {
          const colours: (Background | null)[] = [page.declared]
          for (const open of paras.slice(-NEAR)) {
            const one: Background | null = behind(open)
            colours.push(one)
          }
          for (const open of cells.slice(-NEAR)) colours.push(open.own)
          return colours
        }
        const judged = colourHidden(r.colour, bg)
        if (judged !== null && ([...r.effects.values()].includes(true) || grounds.drawn(r.effects, r.style, para?.style ?? null, tableStyles.slice(-NEAR)))) {
          hit = ['unknown-colour', `w:color ${colourName}, drawn with a text effect`]
        } else if (judged !== null && r.mapped) {
          hit = ['unknown-colour', `w:color ${colourName}, which the theme may map to another colour`]
        } else if (judged !== null) {
          hit = ['invisible-colour', judged[0].replace(hex3(r.colour), () => colourName)]
        } else if (bg === UNKNOWN && mayBeLost(r.colour, near())) {
          // The words may be lost on what a style, a pattern or a drawing puts
          // behind them, or read well: neither is known on what is seen here.
          hit = ['unknown-colour', `w:color ${colourName} on a background this module cannot see`]
        }
      }
      const table = inTable ? (hiding[tables.length - 1] ?? null) : null
      if (hit === null && ((table === 'vanish' && !r.shown) || (table === 'white' && r.colour === null && !r.coloured))) {
        // The table's style hides words or draws them white somewhere: which cells is not worked out.
        hit = ['unknown-style', 'w:tblStyle, which may hide it']
      }
      if (hit === null) {
        last = null
        continue
      }
      const removable = r.plain && !styled && !HIDDEN_UNJUDGED_KINDS.has(hit[0])
      if (last !== null && last.kind === hit[0] && last.styled === styled) {
        last.spans.push([r.start, end])
        last.pieces?.push(text)
        last.removable = last.removable && removable
      } else {
        const rec: DocxRec = makeRecord(hit[0], 'docx', name, '', [[r.start, end]], removable, hit[1])
        rec.pieces = [text]
        rec.styled = styled
        rec.paragraph = paragraphIndex(paraStarts, r.start)
        records.push(rec)
        last = rec
      }
    } else if (inDel !== null && tag === inDel.tag && !stack.includes(tag)) {
      const delStart = inDel.start
      const held = inDel.tag
      inDel = null
      const text = joinedGroup(held === 'w:del' ? DEL_TEXT : W_T, slice(xml, delStart, end))
      if (isBlank(text)) continue
      if (last !== null && last.kind === 'tracked-deletion') {
        last.spans.push([delStart, end])
        last.pieces?.push(text)
      } else {
        const rec: DocxRec = makeRecord('tracked-deletion', 'docx', name, '', [[delStart, end]], true, held)
        rec.pieces = [text]
        rec.paragraph = paragraphIndex(paraStarts, delStart)
        records.push(rec)
        last = rec
      }
    } else if (tag === 'w:p') {
      paras.pop()
      // Words after a text box, in the paragraph that holds it: its shading is seen, not judged.
      const outer = paras[paras.length - 1]
      if (outer !== undefined) outer.cut = true
      last = null
    } else if (tag === 'w:txbxContent') {
      boxes.pop()
    } else if (tag === 'w:tc' && cells.length > 0) {
      cells.pop()
    } else if (tag === 'w:tbl' && tables.length > 0) {
      tables.pop()
      hiding.pop()
      tableStyles.pop()
    } else if (tag === 'mc:Fallback' && fallbacks.length > 0) {
      fallbacks.pop()
    } else if (tag === 'mc:AlternateContent' && alternates.length > 0) {
      alternateRecord(alternates.pop() ?? 0, end)
    }
    while (hiddenShapes.length > 0 && (hiddenShapes[hiddenShapes.length - 1] ?? 0) >= stack.length) hiddenShapes.pop()
  }
  return records.map((rec) => {
    setText(rec, collapse((rec.pieces ?? []).join('')))
    const { pieces: _pieces, styled: _styled, ...plain } = rec
    return plain
  })
}

/** A page background whose colour is not written: the theme's alone, or a drawn one. */
const PAGE_UNREAD = /<v:background[ \t\n\r/>]|<w:background(?=[ \t\n\r])(?![^<>]*[ \t\n\r]w:color="[0-9A-Fa-f]{6}")[^<>]*w:themeColor=/
const PAGE_SHOWN = /<w:displayBackgroundShape(?![^<>]*w:val="(?:0|false|off)")[ \t\n\r/>]/
const MAPPED_LIGHT = /<w:clrSchemeMapping[ \t\n\r](?![^<>]*w:bg1="(?!light1")[^"]*")/

function docxPageColour(document: string): Colour | null {
  const m = PAGE_COLOUR.exec(document)
  return m === null ? null : parseColour(m[1] ?? '')
}

/** `comment_elements`: [start, end, id] of every top-level w:comment. */
function commentElements(xml: CPs): [number, number, string][] {
  const out: [number, number, string][] = []
  let depth = 0
  let openAt = 0
  let cid = ''
  for (const tok of xmlTokens(xml)) {
    if (tok.kind === 'start' && tok.name === 'w:comment') {
      if (depth === 0) {
        openAt = tok.start
        cid = tok.attrs.get('w:id') ?? ''
      }
      depth += 1
    } else if (tok.kind === 'end' && tok.name === 'w:comment' && depth > 0) {
      depth -= 1
      if (depth === 0) out.push([openAt, tok.end, cid])
    }
  }
  return out
}

function findDocxComments(xml: CPs, name = 'word/comments.xml'): Rec[] {
  const records: Rec[] = []
  for (const [start, end, cid] of commentElements(xml)) {
    const text = joinedGroup(W_T, slice(xml, start, end))
    if (isBlank(text)) continue
    records.push(makeRecord('comment', 'docx', name, text, [[start, end]], true, `w:comment ${cid}`))
  }
  return records
}

function commentIdsOf(parts: HiddenParts, records: readonly Rec[]): Set<string> {
  const starts = new Map<number, string>()
  for (const [start, , cid] of commentElements(toCodePoints(parts['word/comments.xml'] ?? ''))) starts.set(start, cid)
  const ids = new Set<string>()
  for (const rec of records) {
    if (rec.part !== 'word/comments.xml') continue
    const cid = starts.get(rec.spans[0]?.[0] ?? -1)
    if (cid !== undefined) ids.add(cid)
  }
  return ids
}

function byCodepoint(a: string, b: string): number {
  const ca = toCodePoints(a)
  const cb = toCodePoints(b)
  for (let i = 0; i < Math.min(ca.length, cb.length); i += 1) {
    const d = (ca[i] ?? 0) - (cb[i] ?? 0)
    if (d !== 0) return d
  }
  return ca.length - cb.length
}

function docxPartOrder(parts: HiddenParts): string[] {
  return Object.keys(parts)
    .filter((n) => HIDDEN_DOCX_PARTS.test(n) || HIDDEN_STRAY_COMMENTS.test(n))
    .sort((a, b) => {
      const rank = (n: string): number => (HIDDEN_STRAY_COMMENTS.test(n) ? 2 : n === 'word/comments.xml' ? 1 : 0)
      const ka = [a !== 'word/document.xml' ? 1 : 0, rank(a)]
      const kb = [b !== 'word/document.xml' ? 1 : 0, rank(b)]
      return (ka[0] ?? 0) - (kb[0] ?? 0) || (ka[1] ?? 0) - (kb[1] ?? 0) || byCodepoint(a, b)
    })
}

function findHiddenDocxRecs(parts: HiddenParts): Rec[] {
  let records: Rec[] = []
  const names = Object.keys(parts).sort(byCodepoint)
  const document = parts['word/document.xml'] ?? ''
  const settings = parts['word/settings.xml']
  const declared = docxPageColour(document)
  let paper: Background | null = declared
  // A theme colour with none written beside it, or a picture or gradient.
  if (PAGE_UNREAD.test(document)) paper = UNKNOWN
  // Word shows the page colour only when the settings say so; web layout always does.
  else if (declared !== null && settings !== undefined && !PAGE_SHOWN.test(settings) && colourHidden(declared, null) === null) paper = UNKNOWN
  const mapping = settings === undefined ? null : MAPPED_LIGHT.test(settings) || !settings.includes('w:clrSchemeMapping') ? 'light' : 'other'
  const grounds = styleGrounds(parts['word/styles.xml'], mapping)
  const drawn = new Map(names.filter((n) => HIDDEN_DOCX_PARTS.test(n)).map((n) => [n, drawings(parts[n] ?? '')]))
  const covered = [...drawn].some(([n, found]) => HEADER_OR_FOOTER.test(n) && found.reach)
  for (const name of names) {
    const xml = toCodePoints(parts[name] ?? '')
    const page: Page = { ground: covered || drawn.get(name)?.own === true ? UNKNOWN : paper, declared }
    // A stray comments part makes comment removal unsafe (below), so its
    // comments are listed and never removed.
    if (name === 'word/comments.xml' || HIDDEN_STRAY_COMMENTS.test(name)) {
      records = records.concat(findDocxComments(xml, name))
    } else if (HIDDEN_DOCX_PARTS.test(name)) {
      records = records.concat(findHiddenDocxPart(name, xml, page, grounds, mapping))
    }
  }
  const order = new Map(docxPartOrder(parts).map((n, i) => [n, i]))
  records = stableSorted(records, (r) => [order.get(r.part) ?? 99, r.spans[0]?.[0] ?? 0])
  const comments = records.filter((r) => r.kind === 'comment')
  if (comments.length > 0 && !commentRemovalIsSafe(parts, commentIdsOf(parts, comments))) {
    for (const rec of comments) rec.removable = false
  }
  return records
}

const KNOWN_COMMENT_PARTS = new Set(['word/comments.xml', 'word/commentsExtended.xml', 'word/commentsIds.xml',
  'word/commentsExtensible.xml'])

function localName(name: string): string {
  const colon = name.lastIndexOf(':')
  return colon === -1 ? name : name.slice(colon + 1)
}

function localAttr(attrs: ReadonlyMap<string, string>, name: string): string | undefined {
  for (const [key, value] of attrs) if (localName(key) === name) return value
  return undefined
}

function commentParagraphIds(xml: CPs, ids: ReadonlySet<string> | null): Set<string> {
  const out = new Set<string>()
  for (const [start, end, cid] of commentElements(xml)) {
    if (ids !== null && !ids.has(cid)) continue
    for (const tok of xmlTokens(xml.slice(start, end))) {
      if ((tok.kind === 'start' || tok.kind === 'empty') && tok.name === 'w:p') {
        const pid = localAttr(tok.attrs, 'paraId')
        if (pid !== undefined && pid !== '') out.add(pid.toUpperCase())
      }
    }
  }
  return out
}

function entrySpans(
  xml: CPs,
  element: string,
  keep: (attrs: ReadonlyMap<string, string>) => boolean,
): [number, number, ReadonlyMap<string, string>, boolean][] {
  const out: [number, number, ReadonlyMap<string, string>, boolean][] = []
  let depth = 0
  let openAt = 0
  let openAttrs: ReadonlyMap<string, string> = new Map()
  for (const tok of xmlTokens(xml)) {
    if (tok.kind === 'text' || localName(tok.name) !== element) continue
    if (tok.kind === 'empty' && depth === 0) {
      out.push([tok.start, tok.end, tok.attrs, keep(tok.attrs)])
    } else if (tok.kind === 'start') {
      if (depth === 0) {
        openAt = tok.start
        openAttrs = tok.attrs
      }
      depth += 1
    } else if (tok.kind === 'end' && depth > 0) {
      depth -= 1
      if (depth === 0) out.push([openAt, tok.end, openAttrs, keep(openAttrs)])
    }
  }
  return out
}

function commentAnchorSpans(xml: CPs, ids: ReadonlySet<string>): [number, number][] {
  const spans: [number, number][] = []
  let runStart: number | null = null
  let depth = 0
  let refs: [number, number][] = []
  let other = false
  for (const tok of xmlTokens(xml)) {
    if (tok.kind === 'text') continue
    const { kind, start, end, name: tag, attrs } = tok
    const id = attrs.get('w:id')
    if ((tag === 'w:commentRangeStart' || tag === 'w:commentRangeEnd') && kind === 'empty') {
      if (id !== undefined && ids.has(id)) spans.push([start, end])
    } else if (tag === 'w:r' && kind === 'start') {
      runStart = start
      depth = 0
      refs = []
      other = false
    } else if (tag === 'w:r' && kind === 'end' && runStart !== null) {
      if (refs.length > 0 && !other) spans.push([runStart, end])
      else spans.push(...refs)
      runStart = null
    } else if (runStart !== null) {
      if (kind === 'start') depth += 1
      const atTop = depth === (kind === 'start' ? 1 : 0)
      if (tag === 'w:commentReference' && kind === 'empty' && depth === 0) {
        if (id !== undefined && ids.has(id)) refs.push([start, end])
        else other = true
      } else if (tag !== 'w:rPr' && atTop && (kind === 'start' || kind === 'empty')) {
        other = true
      }
      if (kind === 'end') depth -= 1
    } else if (tag === 'w:commentReference' && kind === 'empty' && id !== undefined && ids.has(id)) {
      spans.push([start, end])
    }
  }
  return spans
}

/**
 * `comment_removal_spans`: the spans, per part, that remove the given Word
 * comments everywhere they are referenced. Spans index the parts as given;
 * the caller merges them with every other deletion in the same part and
 * cuts once, since cutting one list and then another would index the second
 * into text the first already moved.
 */
function commentRemovalSpans(parts: HiddenParts, ids: ReadonlySet<string>): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>()
  const comments = toCodePoints(parts['word/comments.xml'] ?? '')
  const paraIds = commentParagraphIds(comments, ids)
  const spans = commentElements(comments)
    .filter(([, , cid]) => ids.has(cid))
    .map(([s, e]): [number, number] => [s, e])
  if (spans.length > 0) out.set('word/comments.xml', spans)
  for (const [name, xml] of Object.entries(parts)) {
    if (!HIDDEN_DOCX_PARTS.test(name) || name === 'word/comments.xml') continue
    const anchors = commentAnchorSpans(toCodePoints(xml), ids)
    if (anchors.length > 0) out.set(name, anchors)
  }
  let durable = new Set<string>()
  const idsPart = parts['word/commentsIds.xml']
  if (idsPart !== undefined) {
    const entries = entrySpans(toCodePoints(idsPart), 'commentId',
      (a) => !paraIds.has((localAttr(a, 'paraId') ?? '').toUpperCase()))
    durable = new Set(entries.filter((e) => !e[3]).map((e) => (localAttr(e[2], 'durableId') ?? '').toUpperCase()))
    const gone = entries.filter((e) => !e[3]).map((e): [number, number] => [e[0], e[1]])
    if (gone.length > 0) out.set('word/commentsIds.xml', gone)
  }
  const extended = parts['word/commentsExtended.xml']
  if (extended !== undefined) {
    const gone = entrySpans(toCodePoints(extended), 'commentEx',
      (a) => !paraIds.has((localAttr(a, 'paraId') ?? '').toUpperCase()))
      .filter((e) => !e[3])
      .map((e): [number, number] => [e[0], e[1]])
    if (gone.length > 0) out.set('word/commentsExtended.xml', gone)
  }
  const extensible = parts['word/commentsExtensible.xml']
  if (extensible !== undefined && durable.size > 0) {
    const gone = entrySpans(toCodePoints(extensible), 'commentExtensible',
      (a) => !durable.has((localAttr(a, 'durableId') ?? '').toUpperCase()))
      .filter((e) => !e[3])
      .map((e): [number, number] => [e[0], e[1]])
    if (gone.length > 0) out.set('word/commentsExtensible.xml', gone)
  }
  return out
}

/** `plan_comment_removal`: the parts that remove the given Word comments and nothing else. */
function planCommentRemoval(parts: HiddenParts, ids: ReadonlySet<string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, spans] of commentRemovalSpans(parts, ids)) {
    out[name] = deleteSpans(toCodePoints(parts[name] ?? ''), mergeSpans(spans))
  }
  return out
}

/**
 * `cut_parts`: each part's merged spans cut once. A changed part that would
 * not be well-formed refuses the whole removal: nothing is returned to be
 * written.
 */
function cutParts(parts: HiddenParts, byPart: ReadonlyMap<string, readonly (readonly [number, number])[]>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of [...byPart.keys()].sort(byCodepoint)) {
    if (!Object.hasOwn(parts, name)) continue
    const xml = parts[name] ?? ''
    const next = deleteSpans(toCodePoints(xml), mergeSpans(byPart.get(name) ?? []))
    if (next === xml) continue
    if (!wellFormed(next)) throw new HiddenRemovalRefused(`removing it would leave ${name} not well-formed XML`)
    out[name] = next
  }
  return out
}

function wellFormed(xml: string): boolean {
  const stack: string[] = []
  for (const tok of xmlTokens(toCodePoints(xml))) {
    if (tok.kind === 'start') stack.push(tok.name)
    else if (tok.kind === 'end' && stack.pop() !== tok.name) return false
  }
  return stack.length === 0
}

interface CommentLinks {
  cids: Set<string>
  pids: Set<string>
  refs: Set<string | undefined>
  ext: Set<string>
  idPids: Set<string>
  idDurable: Set<string>
  extensible: Set<string>
}

function commentLinks(parts: HiddenParts): CommentLinks {
  const comments = toCodePoints(parts['word/comments.xml'] ?? '')
  const links: CommentLinks = {
    cids: new Set(commentElements(comments).map((c) => c[2])),
    pids: commentParagraphIds(comments, null),
    refs: new Set(),
    ext: new Set(),
    idPids: new Set(),
    idDurable: new Set(),
    extensible: new Set(),
  }
  for (const [name, xml] of Object.entries(parts)) {
    if (!HIDDEN_DOCX_PARTS.test(name) || name === 'word/comments.xml') continue
    for (const tok of xmlTokens(toCodePoints(xml))) {
      if (tok.kind !== 'text' && ['w:commentRangeStart', 'w:commentRangeEnd', 'w:commentReference'].includes(tok.name)) {
        links.refs.add(tok.attrs.get('w:id'))
      }
    }
  }
  for (const [, , a] of entrySpans(toCodePoints(parts['word/commentsExtended.xml'] ?? ''), 'commentEx', () => true)) {
    links.ext.add((localAttr(a, 'paraId') ?? '').toUpperCase())
    const parent = localAttr(a, 'paraIdParent')
    if (parent !== undefined && parent !== '') links.ext.add(parent.toUpperCase())
  }
  for (const [, , a] of entrySpans(toCodePoints(parts['word/commentsIds.xml'] ?? ''), 'commentId', () => true)) {
    links.idPids.add((localAttr(a, 'paraId') ?? '').toUpperCase())
    links.idDurable.add((localAttr(a, 'durableId') ?? '').toUpperCase())
  }
  for (const [, , a] of entrySpans(toCodePoints(parts['word/commentsExtensible.xml'] ?? ''), 'commentExtensible', () => true)) {
    links.extensible.add((localAttr(a, 'durableId') ?? '').toUpperCase())
  }
  return links
}

function minus<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): Set<T> {
  return new Set([...a].filter((x) => !b.has(x)))
}

function commentRemovalIsSafe(parts: HiddenParts, ids: ReadonlySet<string>): boolean {
  if (Object.keys(parts).some((n) => HIDDEN_COMMENT_PART.test(n) && !KNOWN_COMMENT_PARTS.has(n))) return false
  const changed = planCommentRemoval(parts, ids)
  const after = { ...parts, ...changed }
  if (!Object.values(changed).every(wellFormed)) return false
  const b = commentLinks(parts)
  const a = commentLinks(after)
  if ([...a.cids].some((c) => ids.has(c))) return false
  const expected = minus(b.cids, ids)
  if (a.cids.size !== expected.size || [...a.cids].some((c) => !expected.has(c))) return false
  const asOptional = (set: ReadonlySet<string>): Set<string | undefined> => new Set<string | undefined>(set)
  if (minus(minus(a.refs, asOptional(a.cids)), minus(b.refs, asOptional(b.cids))).size > 0) return false
  if (minus(minus(a.ext, a.pids), minus(b.ext, b.pids)).size > 0) return false
  if (minus(minus(a.idPids, a.pids), minus(b.idPids, b.pids)).size > 0) return false
  if (minus(minus(a.extensible, a.idDurable), minus(b.extensible, b.idDurable)).size > 0) return false
  const left = new Set(commentElements(toCodePoints(after['word/comments.xml'] ?? '')).map((c) => c[2]))
  return ![...left].some((c) => ids.has(c))
}

function removeHiddenDocxRecs(parts: HiddenParts, records: readonly Rec[]): Record<string, string> {
  const byPart = new Map<string, [number, number][]>()
  for (const rec of records) {
    if (!rec.removable || rec.kind === 'comment') continue
    const list = byPart.get(rec.part) ?? []
    for (const span of rec.spans) list.push(span)
    byPart.set(rec.part, list)
  }
  const ids = commentIdsOf(parts, records.filter((r) => r.removable && r.kind === 'comment'))
  if (ids.size > 0) {
    for (const [name, spans] of commentRemovalSpans(parts, ids)) {
      const list = byPart.get(name) ?? []
      for (const span of spans) list.push(span)
      byPart.set(name, list)
    }
  }
  return cutParts(parts, byPart)
}

// --------------------------------------------------------------------- ODT --

function odtLengthPt(value: string): number | null {
  const parts = lengthParts(value)
  if (parts === null) return null
  const [n, rawUnit] = parts
  const unit = asciiLower(rawUnit ?? 'pt')
  if (unit === '%') return n === 0 ? (n * 12) / 100 : null
  const per = PX_PER.get(unit)
  return per === undefined ? null : finite((n * per * 3) / 4)
}

interface OdtStyle {
  displayNone?: true
  colour?: Colour
  colourName?: string
  hasBg?: true
  bg?: Background | null
  parent?: string
  family?: string
  /** "Automatic" colour, said outright: no parent's is used. */
  automatic?: true
  /** Letters drawn with an outline, a shadow or a relief. */
  effect?: true
  /** A drawing in this style lies behind the text. */
  behind?: true
  size?: [number, string]
}

/** A style, a family's default, a page's layout: each kept under a name of its own kind. */
const ODT_STYLE = new Set(['style:style', 'style:default-style', 'style:page-layout'])
/** The property elements whose `fo:background-color` lies behind text. */
const ODT_PAINTED = new Set(['style:text-properties', 'style:paragraph-properties', 'style:table-cell-properties',
  'style:table-row-properties', 'style:table-column-properties', 'style:table-properties', 'style:section-properties',
  'style:graphic-properties', 'style:page-layout-properties'])

function odtStyles(xml: CPs): Map<string, OdtStyle> {
  const styles = new Map<string, OdtStyle>()
  let current: OdtStyle | null = null
  for (const tok of xmlTokens(xml)) {
    if (tok.kind === 'text') continue
    if ((tok.kind === 'start' || tok.kind === 'empty') && ODT_STYLE.has(tok.name)) {
      const st: OdtStyle = {}
      const parent = tok.attrs.get('style:parent-style-name')
      if (parent !== undefined) st.parent = parent
      const family = tok.attrs.get('style:family')
      if (family !== undefined) st.family = family
      const name = tok.attrs.get('style:name') ?? ''
      styles.set(tok.name === 'style:style' ? name : tok.name === 'style:default-style' ? `default ${family ?? ''}` : `page ${name}`, st)
      current = tok.kind === 'empty' ? null : st
    } else if (tok.kind === 'end' && ODT_STYLE.has(tok.name)) {
      current = null
    } else if (
      current !== null &&
      (tok.kind === 'start' || tok.kind === 'empty') &&
      ODT_PAINTED.has(tok.name)
    ) {
      const a = tok.attrs
      if (tok.name === 'style:text-properties') {
        const display = asciiLower(a.get('text:display') ?? '')
        if (display === 'none' || display === 'true') current.displayNone = true
        const raw = a.get('fo:color')
        if ((a.get('style:use-window-font-color') ?? '') === 'true') current.automatic = true
        if ((a.get('style:use-window-font-color') ?? '') !== 'true' && raw !== undefined) {
          const c = parseColour(raw)
          if (c !== null) {
            current.colour = c
            current.colourName = raw
          }
        }
        // The smallest of the Latin, Asian and complex-script sizes, and a
        // character scale of a few percent, all read as a font size.
        for (const attr of ['fo:font-size', 'style:font-size-asian', 'style:font-size-complex']) {
          const size = a.get(attr)
          if (size === undefined) continue
          const pt = odtLengthPt(size)
          if (pt !== null && (current.size === undefined || pt < current.size[0])) current.size = [pt, `${attr} ${size}`]
        }
        const scale = pythonStrip(a.get('style:text-scale') ?? '')
        const percent = scale.endsWith('%') ? cssNumber(scale.slice(0, -1)) : null
        if (percent !== null && percent <= TINY_CHARACTER_SCALE) current.size = [0, `style:text-scale ${scale}`]
      }
      const bgRaw = a.get('fo:background-color')
      if (bgRaw !== undefined) {
        const c = parseColour(bgRaw)
        if (c !== null) {
          current.hasBg = true
          current.bg = typeof c === 'string' ? UNKNOWN : (c[3] ?? 1) >= 0.5 ? c : null
        }
      }
      const fill = a.get('draw:fill')
      if (fill !== undefined && fill !== 'none') {
        const c = fill === 'solid' && !a.has('draw:opacity') ? parseColour(a.get('draw:fill-color') ?? '') : null
        current.hasBg = true
        current.bg = c !== null && typeof c !== 'string' ? c : UNKNOWN
      }
      if (a.get('style:run-through') === 'background') current.behind = true
      if (
        a.get('style:text-outline') === 'true' ||
        !['none', undefined].includes(a.get('fo:text-shadow')) ||
        !['none', undefined].includes(a.get('style:font-relief'))
      ) {
        current.effect = true
      }
    } else if (current !== null && tok.kind !== 'end' && tok.name === 'style:background-image' && tok.attrs.size > 0) {
      current.hasBg = true
      current.bg = UNKNOWN
    }
  }
  return styles
}

const ODT_STYLED = new Set(['text:p', 'text:h', 'text:span', 'text:a'])
const ODT_BOXES: ReadonlyMap<string, string> = new Map([
  ['table:table', 'table'],
  ['table:table-row', 'table-row'],
  ['table:table-cell', 'table-cell'],
  ['text:section', 'section'],
])

interface OdtNode {
  name: string
  start: number
  plain: boolean
  colour: Colour | null
  colourName: string | null
  bg: Background | null
  /** The colours that may be behind it, the nearest last. */
  near: readonly Background[]
  effect: boolean
  /** The colour, or the size, is a named style's. */
  styledColour: boolean
  styledSize: boolean
  size: [number, string] | null
  colourOwner: number | null
  sizeOwner: number | null
  whole: OdtRec | null
}

interface OdtRec extends Rec {
  pieces?: string[]
  fallback?: string
  owner?: number | null
}

interface OdtSpecial {
  comment: boolean
  start: number
  texts: string[]
  depth: number
  name: string
  inInfo: number
  deletion: boolean
}

function findHiddenOdtRecs(parts: HiddenParts): Rec[] {
  const source = parts['content.xml']
  if (source === undefined) return []
  const xml = toCodePoints(source)
  const styles = odtStyles(xml)
  const other = parts['styles.xml'] ?? ''
  const unread = other === UNREAD_STYLES
  const otherXml = toCodePoints(other)
  const named = odtStyles(otherXml)
  const lookUp = (name: string): OdtStyle | undefined => styles.get(name) ?? named.get(name)
  /** What a style puts behind its text: its own word, a parent's, the family's default. Undefined: nothing says. */
  const groundOf = (st: OdtStyle | undefined, family: string): Background | null | undefined => {
    let at = st
    for (let depth = 0; at !== undefined && depth < STYLE_DEPTH; depth += 1) {
      if (at.hasBg === true) return at.bg ?? null
      at = at.parent === undefined ? undefined : (named.get(at.parent) ?? styles.get(at.parent))
    }
    return unread ? UNKNOWN : lookUp(`default ${family}`)?.bg
  }
  /** A style's letters: its own word over its parents', over the family's default. */
  const drawnBy = (st: OdtStyle, family: string): OdtStyle => {
    const chain: OdtStyle[] = []
    let at: OdtStyle | undefined = st
    for (let depth = 0; at !== undefined && depth < STYLE_DEPTH; depth += 1) {
      chain.push(at)
      at = at.parent === undefined ? undefined : lookUp(at.parent)
    }
    const base = lookUp(`default ${family}`)
    if (base !== undefined) chain.push(base)
    const out: OdtStyle = {}
    for (const one of chain) {
      if (out.colour === undefined && out.automatic === undefined) {
        if (one.automatic === true) out.automatic = true
        else if (one.colour !== undefined) {
          out.colour = one.colour
          if (one.colourName !== undefined) out.colourName = one.colourName
        }
      }
      if (out.size === undefined && one.size !== undefined) out.size = one.size
      if (one.effect === true) out.effect = true
      if (one.displayNone === true) out.displayNone = true
    }
    return out
  }
  const paint = (node: OdtNode, ground: Background | null | undefined): void => {
    // "transparent" shows what is behind it.
    if (ground === undefined || ground === null) return
    node.bg = ground
    if (ground !== UNKNOWN) node.near = [...node.near.slice(1 - NEAR), ground]
  }
  /** A drawing placed behind the text, in the body or on the master page. */
  const behindText = (tokens: readonly XmlToken[]): boolean =>
    tokens.some((tok) => {
      if (tok.kind === 'text' || !tok.name.startsWith('draw:')) return false
      let at = lookUp(tok.attrs.get('draw:style-name') ?? '')
      for (let depth = 0; at !== undefined && depth < STYLE_DEPTH; depth += 1) {
        if (at.behind === true) return true
        at = at.parent === undefined ? undefined : lookUp(at.parent)
      }
      return false
    })
  const tokens = xmlTokens(xml)
  // A page colour, whichever of the pages it is on, and a drawing behind the text.
  const papers: Background[] = [...styles, ...named].flatMap(([name, st]) => (name.startsWith('page ') && st.hasBg === true && st.bg != null ? [st.bg] : []))
  const paper: Pick<OdtNode, 'bg' | 'near'> = {
    bg: unread || papers.some((c) => c === UNKNOWN || colourHidden(c, null) === null) || behindText(tokens) || behindText(xmlTokens(otherXml)) ? UNKNOWN : null,
    near: papers.slice(0, NEAR),
  }
  const records: OdtRec[] = []
  let paraCount = 0
  const stack: OdtNode[] = []
  let special: OdtSpecial | null = null
  let whole: OdtRec | null = null
  let current: OdtRec | null = null
  const plainNode = (name: string): OdtNode => ({ name, start: 0, plain: true, colour: null, colourName: null, ...paper,
    effect: false, styledColour: false, styledSize: false, size: null, colourOwner: null, sizeOwner: null, whole: null })
  for (const tok of tokens) {
    if (tok.kind === 'text') {
      if (special !== null) {
        const top = stack[stack.length - 1]?.name ?? ''
        if (top !== 'dc:creator' && top !== 'dc:date' && special.inInfo === 0) special.texts.push(slice(xml, tok.start, tok.end))
        continue
      }
      const top = stack[stack.length - 1]
      if (top === undefined) continue
      const raw = slice(xml, tok.start, tok.end)
      if (whole !== null) {
        whole.pieces?.push(raw)
        continue
      }
      if (isBlank(raw)) continue
      let hit: [HiddenKind, string, number | null] | null = null
      if (top.size !== null && top.size[0] <= TINY_FONT_PT) {
        hit = ['tiny-font', top.size[1], top.sizeOwner]
      } else if (top.colour !== null) {
        if (colourHidden(top.colour, top.bg) !== null) {
          hit = top.effect
            ? ['unknown-colour', `fo:color ${top.colourName ?? ''}, drawn with a text effect`, top.colourOwner]
            : ['invisible-colour', `fo:color ${top.colourName ?? ''}`, top.colourOwner]
        } else if (typeof top.colour === 'string') {
          hit = ['unknown-colour', `fo:color ${top.colourName ?? ''} cannot be judged`, top.colourOwner]
        } else if (top.bg === UNKNOWN && mayBeLost(top.colour, top.near)) {
          hit = ['unknown-colour', `fo:color ${top.colourName ?? ''} on a background this module cannot see`, top.colourOwner]
        }
      }
      if (hit === null) {
        current = null
        continue
      }
      if (current !== null && current.kind === hit[0] && current.owner === hit[2]) {
        current.spans.push([tok.start, tok.end])
        current.pieces?.push(raw)
      } else {
        const rec: OdtRec = makeRecord(hit[0], 'odt', 'content.xml', '', [[tok.start, tok.end]],
          hit[0] === 'tiny-font' ? !top.styledSize : hit[0] !== 'unknown-colour' && !top.styledColour, hit[1])
        rec.pieces = [raw]
        rec.owner = hit[2]
        rec.paragraph = paraCount === 0 ? null : paraCount
        records.push(rec)
        current = rec
      }
      continue
    }
    const { kind, start, end, name: tag, attrs } = tok
    if (kind === 'start' || kind === 'empty') {
      if ((tag === 'text:p' || tag === 'text:h') && special === null) paraCount += 1
      if (special !== null) {
        if (tag === 'office:change-info') special.inInfo += kind === 'start' ? 1 : 0
        else if (tag === 'text:s') special.texts.push(' ')
        if (kind === 'start') stack.push(plainNode(tag))
        continue
      }
      if (tag === 'office:annotation' && kind === 'start') {
        special = { comment: true, start, texts: [], depth: stack.length, name: attrs.get('office:name') ?? '', inInfo: 0, deletion: false }
        stack.push(plainNode(tag))
        current = null
        continue
      }
      if (tag === 'text:changed-region' && kind === 'start') {
        special = { comment: false, start, texts: [], depth: stack.length, name: attrs.get('text:id') ?? '', inInfo: 0, deletion: false }
        stack.push(plainNode(tag))
        current = null
        continue
      }
      const parent = stack[stack.length - 1]
      const node: OdtNode = { name: tag, start, plain: false, colour: null, colourName: null, ...paper, effect: false,
        styledColour: false, styledSize: false, size: null, colourOwner: null, sizeOwner: null, whole: null }
      if (parent !== undefined && !parent.plain) {
        node.colour = parent.colour
        node.colourName = parent.colourName
        node.bg = parent.bg
        node.near = parent.near
        node.effect = parent.effect
        node.styledColour = parent.styledColour
        node.styledSize = parent.styledSize
        node.size = parent.size
        node.colourOwner = parent.colourOwner
        node.sizeOwner = parent.sizeOwner
      }
      // A drawing, and a table, row or cell that paints: what is behind the words is not judged here.
      if (tag.startsWith('draw:')) node.bg = UNKNOWN
      const family = ODT_BOXES.get(tag)
      if (family !== undefined) {
        const name = attrs.get(tag === 'text:section' ? 'text:style-name' : 'table:style-name')
        const st = name === undefined ? undefined : lookUp(name)
        paint(node, name !== undefined && st === undefined ? UNKNOWN : groundOf(st, family))
      }
      if (tag === 'table:table-column') {
        // A column's colour lies behind the cells that have none; which cells is not worked out.
        for (const key of ['table:style-name', 'table:default-cell-style-name']) {
          const st = lookUp(attrs.get(key) ?? '')
          const ground = st === undefined ? undefined : groundOf(st, 'table-column')
          if (ground === undefined || ground === null) continue
          for (let k = stack.length - 1; k >= 0; k -= 1) {
            const table = entryAt(stack, k)
            if (table.bg === null || table.bg !== UNKNOWN) {
              paint(table, ground)
              table.bg = UNKNOWN
            }
            if (table.name === 'table:table') break
          }
        }
      }
      if (ODT_STYLED.has(tag)) {
        const name = attrs.get('text:style-name') ?? ''
        const family = tag === 'text:p' || tag === 'text:h' ? 'paragraph' : 'text'
        const st: OdtStyle = lookUp(name) ?? {}
        // What the element's own style says is its writer's doing. What a named
        // style behind it says is listed too, and never removed: `styled`.
        const own = styles.get(name) ?? {}
        const all = drawnBy(st, family)
        if (all.colour !== undefined || all.automatic === true) {
          node.colour = all.colour ?? null
          node.colourName = all.colourName ?? null
          node.colourOwner = start
          node.styledColour = own.colour === undefined
          node.effect = false
        }
        if (all.effect === true) node.effect = true
        paint(node, groundOf(st, family))
        if (all.size !== undefined) {
          node.size = all.size
          node.sizeOwner = start
          node.styledSize = own.size === undefined
        }
        if (all.displayNone === true && whole === null) {
          const rec: OdtRec = makeRecord('hidden-run', 'odt', 'content.xml', '', [[start, end]], own.displayNone === true,
            `text:display="none" (${attrs.get('text:style-name') ?? 'None'})`)
          rec.pieces = []
          rec.paragraph = paraCount === 0 ? null : paraCount
          records.push(rec)
          node.whole = rec
          whole = rec
          current = null
        }
      }
      const display = asciiLower(attrs.get('text:display') ?? '')
      if (tag === 'text:section' && whole === null && (display === 'none' || display === 'condition')) {
        const hidden = display === 'none'
        const rec: OdtRec = makeRecord('hidden-run', 'odt', 'content.xml', '', [[start, end]], hidden,
          `text:section text:display="${display}"`, false, hidden ? 'deceptive' : 'interface')
        rec.pieces = []
        rec.paragraph = paraCount + 1
        records.push(rec)
        node.whole = rec
        whole = rec
        current = null
      }
      if (tag === 'text:hidden-paragraph' && whole === null && asciiLower(attrs.get('text:is-hidden') ?? '') === 'true') {
        // The paragraph it sits in is hidden: from the paragraph's start.
        let host: OdtNode | null = null
        for (let k = stack.length - 1; k >= 0 && host === null; k -= 1) {
          const e = entryAt(stack, k)
          if (e.name === 'text:p' || e.name === 'text:h') host = e
        }
        if (host !== null) {
          const rec: OdtRec = makeRecord('hidden-run', 'odt', 'content.xml', '', [[host.start, end]], true,
            'text:hidden-paragraph')
          rec.pieces = []
          rec.paragraph = paraCount === 0 ? null : paraCount
          records.push(rec)
          host.whole = rec
          whole = rec
          current = null
        }
      }
      if (tag === 'text:hidden-text' && whole === null && asciiLower(attrs.get('text:is-hidden') ?? '') === 'true') {
        const rec: OdtRec = makeRecord('hidden-run', 'odt', 'content.xml', '', [[start, end]], true, 'text:hidden-text')
        rec.pieces = []
        rec.fallback = attrs.get('text:string-value') ?? ''
        rec.paragraph = paraCount === 0 ? null : paraCount
        records.push(rec)
        if (kind === 'start') {
          node.whole = rec
          whole = rec
        }
        current = null
      }
      if (tag === 'text:s' && whole !== null) whole.pieces?.push(' ')
      if (kind === 'start') stack.push(node)
      continue
    }
    const node = stack.pop()
    if (special !== null) {
      if (tag === 'office:change-info') special.inInfo = Math.max(0, special.inInfo - 1)
      if (tag === 'text:deletion') special.deletion = true
      if (stack.length === special.depth) {
        const text = special.texts.join('')
        if (special.comment) {
          if (!isBlank(text)) {
            const rec: OdtRec = makeRecord('comment', 'odt', 'content.xml', htmlUnescape(text), [[special.start, end]], true,
              pythonStrip(`office:annotation ${special.name}`))
            rec.paragraph = paraCount === 0 ? null : paraCount
            records.push(rec)
          }
        } else if (special.deletion && !isBlank(text)) {
          records.push(makeRecord('tracked-deletion', 'odt', 'content.xml', htmlUnescape(text), [[special.start, end]], true,
            pythonStrip(`text:changed-region ${special.name}`)))
        }
        special = null
      }
      continue
    }
    if (node !== undefined && node.whole !== null && node.whole === whole) {
      whole.spans = [[node.start, end]]
      whole = null
    }
    if (tag === 'text:p' || tag === 'text:h') current = null
  }
  const out: Rec[] = []
  for (const rec of records) {
    if (rec.pieces !== undefined) {
      let text = collapse(htmlUnescape(rec.pieces.join('')))
      if (text === '') text = collapse(rec.fallback ?? '')
      if (text === '') continue
      setText(rec, text)
    }
    const { pieces: _p, fallback: _f, owner: _o, ...plain } = rec
    out.push(plain)
  }
  return stableSorted(out, (r) => [r.spans[0]?.[0] ?? 0])
}

function removeHiddenOdtRecs(parts: HiddenParts, records: readonly Rec[]): Record<string, string> {
  const source = parts['content.xml']
  if (source === undefined) return {}
  const xml = toCodePoints(source)
  const spans: [number, number][] = []
  const tokens = xmlTokens(xml)
  const opened = new Map<number, ReadonlyMap<string, string>>()
  for (const tok of tokens) {
    if (tok.kind === 'start' && (tok.name === 'office:annotation' || tok.name === 'text:changed-region')) {
      opened.set(tok.start, tok.attrs)
    }
  }
  const names = new Set<string>()
  const changes = new Set<string>()
  for (const rec of records) {
    if (!rec.removable) continue
    for (const span of rec.spans) spans.push(span)
    const attrs = opened.get(rec.spans[0]?.[0] ?? -1)
    const name = attrs?.get('office:name')
    const id = attrs?.get('text:id')
    if (rec.kind === 'comment' && name !== undefined) names.add(name)
    if (rec.kind === 'tracked-deletion' && id !== undefined) changes.add(id)
  }
  if (names.size > 0 || changes.size > 0) {
    for (const tok of tokens) {
      if (tok.kind !== 'empty') continue
      const name = tok.attrs.get('office:name')
      const change = tok.attrs.get('text:change-id')
      if (tok.name === 'office:annotation-end' && name !== undefined && names.has(name)) spans.push([tok.start, tok.end])
      else if (tok.name === 'text:change' && change !== undefined && changes.has(change)) spans.push([tok.start, tok.end])
    }
  }
  return cutParts(parts, new Map(spans.length > 0 ? [['content.xml', spans]] : []))
}

// ------------------------------------------------------------------- entry --

/** `find_hidden_html`: every hidden-content record of an HTML source, such as a clipboard text/html flavour. */
export function findHiddenHtml(source: string): HiddenRecord[] {
  return finish(scanHtml(toCodePoints(source), 'html', []).records)
}

/** `find_hidden_markdown`. */
export function findHiddenMarkdown(source: string): HiddenRecord[] {
  return finish(scanMarkdown(toCodePoints(source)).records)
}

/** `find_hidden_docx`: the parts are {@link HIDDEN_DOCX_PARTS} and every `word/comments*.xml`. */
export function findHiddenDocx(parts: HiddenParts): HiddenRecord[] {
  return finish(findHiddenDocxRecs(parts))
}

/** `find_hidden_odt`: the part is `content.xml`. */
export function findHiddenOdt(parts: HiddenParts): HiddenRecord[] {
  return finish(findHiddenOdtRecs(parts))
}

function scanText(format: 'html' | 'markdown', cps: CPs): Scan {
  return format === 'html' ? scanHtml(cps, 'html', []) : scanMarkdown(cps)
}

/**
 * `kept_text`: the text a reader keeps in an HTML or Markdown source (every
 * readable text node and the text of every record removal leaves, without
 * whitespace) and the source's records.
 */
function keptText(format: 'html' | 'markdown', source: string): [string, Rec[]] {
  const cps = toCodePoints(source)
  const { records, kept } = scanText(format, cps)
  const spans: [number, number][] = []
  for (const rec of records) if (rec.removable) for (const span of rec.spans) spans.push(span)
  const gone = mergeSpans(spans)
  const pieces: string[] = []
  let g = 0
  for (const { pos: start, raw } of kept) {
    const end = start + cpLength(raw)
    while (g < gone.length && entryAt(gone, g)[1] <= start) g += 1
    let at = start
    for (let k = g; k < gone.length && entryAt(gone, k)[0] < end; k += 1) {
      const [s, e] = entryAt(gone, k)
      pieces.push(slice(cps, at, Math.max(at, s)))
      at = Math.max(at, e)
    }
    pieces.push(at < end ? slice(cps, at, end) : '')
  }
  // Compared without whitespace: removing a hidden element can join or split
  // the whitespace around it, which hides and reveals nothing.
  return [pySplit(htmlUnescape(pieces.join(''))).join(''), records]
}

/** The text a reader keeps in an HTML or Markdown source, without whitespace: removal must leave it unchanged. */
export function hiddenKeptText(format: 'html' | 'markdown', source: string): string {
  return keptText(format, source)[0]
}

/**
 * `remove_hidden_text`: removal runs to a fixpoint, since deleting a record
 * can expose another (an end tag that closed an element goes with it), for
 * at most {@link REMOVAL_ROUNDS} passes. The text a reader keeps must then
 * be what it was: a removal that would hide, move into a hidden element, or
 * delete readable text is refused, never written.
 */
function removeFromText(format: 'html' | 'markdown', source: string, found: readonly Rec[] | null): string {
  const [before, first] = keptText(format, source)
  let records: readonly Rec[] = found ?? first
  let out = source
  for (let round = 0; round < REMOVAL_ROUNDS; round += 1) {
    const spans: [number, number][] = []
    for (const rec of records) if (rec.removable) for (const span of rec.spans) spans.push(span)
    if (spans.length === 0) return out
    out = deleteSpans(toCodePoints(out), mergeSpans(spans))
    const [after, next] = keptText(format, out)
    if (after !== before) throw new HiddenRemovalRefused('removing it would change the text a reader sees')
    records = next
  }
  if (records.some((r) => r.removable)) {
    throw new HiddenRemovalRefused(`text is still hidden after ${String(REMOVAL_ROUNDS)} passes`)
  }
  return out
}

/** `find_hidden` for a string format. */
export function findHiddenText(format: 'html' | 'markdown', source: string): HiddenRecord[] {
  return finish(scanText(format, toCodePoints(source)).records)
}

/** `find_hidden` for a package format. */
export function findHiddenParts(format: 'docx' | 'odt', parts: HiddenParts): HiddenRecord[] {
  return finish(format === 'docx' ? findHiddenDocxRecs(parts) : findHiddenOdtRecs(parts))
}

/**
 * `remove_hidden` for a string format: the source with every removable
 * record deleted. Throws {@link HiddenRemovalRefused} when removal would
 * change the text a reader keeps or leave text hidden.
 */
export function removeHiddenText(format: 'html' | 'markdown', source: string): string {
  return removeFromText(format, source, null)
}

/**
 * `remove_hidden` for a package format: only the parts removal changed.
 * Throws {@link HiddenRemovalRefused} when a changed part would not be
 * well-formed XML.
 */
export function removeHiddenParts(format: 'docx' | 'odt', parts: HiddenParts): Record<string, string> {
  return format === 'docx'
    ? removeHiddenDocxRecs(parts, findHiddenDocxRecs(parts))
    : removeHiddenOdtRecs(parts, findHiddenOdtRecs(parts))
}

/** `verify_hidden` for a string format: remove, then look again. */
export function verifyHiddenText(format: 'html' | 'markdown', source: string): HiddenVerification<string> {
  const records = scanText(format, toCodePoints(source)).records
  let output: string
  try {
    output = removeFromText(format, source, records)
  } catch (refusal) {
    if (!(refusal instanceof HiddenRemovalRefused)) throw refusal
    return { output: source, removed: 0, remaining: finish(records), refused: refusal.message }
  }
  return {
    output,
    removed: records.filter((r) => r.removable).length,
    remaining: findHiddenText(format, output),
    refused: null,
  }
}

/** `verify_hidden` for a package format: remove, then look again; the output merges the untouched parts. */
export function verifyHiddenParts(format: 'docx' | 'odt', parts: HiddenParts): HiddenVerification<Record<string, string>> {
  const records = format === 'docx' ? findHiddenDocxRecs(parts) : findHiddenOdtRecs(parts)
  let changed: Record<string, string>
  try {
    changed = format === 'docx' ? removeHiddenDocxRecs(parts, records) : removeHiddenOdtRecs(parts, records)
  } catch (refusal) {
    if (!(refusal instanceof HiddenRemovalRefused)) throw refusal
    return { output: { ...parts }, removed: 0, remaining: finish(records), refused: refusal.message }
  }
  const output = { ...parts, ...changed }
  return {
    output,
    removed: records.filter((r) => r.removable).length,
    remaining: findHiddenParts(format, output),
    refused: null,
  }
}
