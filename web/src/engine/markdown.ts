/**
 * `markdown_marks.py`: find, and optionally remove, the Markdown marks in
 * plain text. The module docstring of `markdown_marks.py` is the spec; this
 * port follows it rule for rule, over codepoints, and
 * `__tests__/markdown.test.ts` replays every fixture the reference wrote.
 *
 * Its own entry, `@ghostchars/engine/markdown` (`@/engine/markdown` on the
 * site), as `hidden` is. The barrel re-exports its types only.
 *
 * Removing marks changes visible characters, so it is a pass of its own that
 * `clean()` never calls. Surfaces run it through `cleanWithMarkdown()` when its
 * switch is on, and the Maximum level turns the switch on (`MARKDOWN_BY_LEVEL`);
 * Standard and Strict leave it to an individual switch. A file named `.md`,
 * `.mdx` or `.markdown` keeps its syntax unless the pass is asked for by name.
 * When both run, the existing clean goes first and `cleanWithMarkdown()` is
 * the one place that composes them.
 */
import { toCodePoints } from './classify'
import { clean } from './clean'
import { MARKDOWN_CJK, MARKDOWN_PUNCTUATION, MARKDOWN_WHITESPACE } from './markdown-classes'
import type { CleanOptions, CleanResult } from './types'

export const MARKDOWN_KINDS = [
  'heading',
  'rule',
  'fence',
  'quote',
  'bullet',
  'strong',
  'emphasis',
  'strike',
  'code',
  'link',
  'image',
  'autolink',
  'escape',
] as const

export type MarkdownKind = (typeof MARKDOWN_KINDS)[number]

/** One mark: the characters it covers in the input and what they become. */
export interface MarkdownFinding {
  readonly kind: MarkdownKind
  /** 1-based, lines split on LF. */
  readonly line: number
  /** 1-based, in codepoints. */
  readonly column: number
  /** Codepoints covered in the input, a removed line's ending included. */
  readonly length: number
  /** `''` (removed), `'-'` (a bullet), or the `' (url)'` ending a link. */
  readonly replacement: string
}

export interface MarkdownReport {
  readonly findings: readonly MarkdownFinding[]
  /** Every kind in MARKDOWN_KINDS, with its number of findings. */
  readonly counts: Readonly<Record<MarkdownKind, number>>
}

export interface MarkdownResult extends MarkdownReport {
  /** The input without its Markdown marks. */
  readonly text: string
}

/** The characters whose escaping backslash is removed. */
export const MARKDOWN_ESCAPABLE = '*_`#~<>'

const cp = (ch: string): number => ch.codePointAt(0) ?? 0
const TAB = 0x09
const LF = 0x0a
const CR = 0x0d
const SPACE = 0x20
const BANG = cp('!')
const HASH = cp('#')
const LPAREN = cp('(')
const RPAREN = cp(')')
const STAR = cp('*')
const PLUS = cp('+')
const DASH = cp('-')
const DOT = cp('.')
const COLON = cp(':')
const LT = cp('<')
const EQUALS = cp('=')
const GT = cp('>')
const LBRACKET = cp('[')
const BACKSLASH = cp('\\')
const RBRACKET = cp(']')
const UNDERSCORE = cp('_')
const BACKTICK = cp('`')
const PIPE = cp('|')
const TILDE = cp('~')
const DQUOTE = cp('"')
const SQUOTE = cp("'")

const setOf = (chars: string): ReadonlySet<number> => new Set(toCodePoints(chars))
const ESCAPABLE = setOf(MARKDOWN_ESCAPABLE)
const ASCII_PUNCTUATION = setOf('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~')
const URL_TRAILING = setOf('?!.,:*_~\'"')
const URL_STOP = setOf('<>[]`')
const URL_BEFORE = setOf('*_~(["\'')
const WHITESPACE: ReadonlySet<number> = new Set(MARKDOWN_WHITESPACE)

/** An element of a codepoint or index array; -1 past either end, which no rule reads. */
function at(arr: ArrayLike<number>, i: number): number {
  return arr[i] ?? -1
}

function inRanges(c: number, ranges: readonly (readonly [number, number])[]): boolean {
  let lo = 0
  let hi = ranges.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    const range = ranges[mid]
    if (range === undefined) return false
    const [a, b] = range
    if (c < a) hi = mid - 1
    else if (c > b) lo = mid + 1
    else return true
  }
  return false
}

export function isMarkdownWhitespace(c: number): boolean {
  return WHITESPACE.has(c)
}

export function isMarkdownPunctuation(c: number): boolean {
  return inRanges(c, MARKDOWN_PUNCTUATION)
}

export function isMarkdownCjk(c: number): boolean {
  return inRanges(c, MARKDOWN_CJK)
}

const isAsciiLetter = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)
const isAsciiDigit = (c: number): boolean => c >= 0x30 && c <= 0x39
const isAsciiAlnum = (c: number): boolean => isAsciiLetter(c) || isAsciiDigit(c)
const isBlank = (c: number): boolean => c === SPACE || c === TAB

function fromCodePoints(cps: readonly number[], start = 0, end = cps.length): string {
  let out = ''
  for (let i = start; i < end; i += 4096) {
    out += String.fromCodePoint(...cps.slice(i, Math.min(end, i + 4096)))
  }
  return out
}

function sameRun(s: readonly number[], a: number, b: number, other: readonly number[], c: number, d: number): boolean {
  if (b - a !== d - c) return false
  for (let k = 0; k < b - a; k++) if (at(s, a + k) !== at(other, c + k)) return false
  return true
}

function contains(s: readonly number[], start: number, end: number, ch: number): boolean {
  for (let i = start; i < end; i++) if (at(s, i) === ch) return true
  return false
}

function startsWith(s: readonly number[], prefix: readonly number[], i: number, hi: number): boolean {
  if (i + prefix.length > hi) return false
  for (let k = 0; k < prefix.length; k++) if (at(s, i + k) !== prefix[k]) return false
  return true
}

const HTTPS = toCodePoints('https://')
const HTTP = toCodePoints('http://')
const WWW = toCodePoints('www.')

/** [start, start + length, replacement, kind] */
type Edit = [number, number, string, MarkdownKind]

// ------------------------------------------------------------------ lines ----

type Line = readonly [start: number, bodyEnd: number, lineEnd: number]

const NO_LINE: Line = [0, 0, 0]

function lineAt(lines: readonly Line[], k: number): Line {
  return lines[k] ?? NO_LINE
}

function splitLines(s: readonly number[]): Line[] {
  const out: Line[] = []
  const n = s.length
  let i = 0
  for (;;) {
    let nl = i
    while (nl < n && at(s, nl) !== LF) nl++
    if (nl >= n) {
      out.push([i, n, n])
      return out
    }
    const bodyEnd = nl > i && at(s, nl - 1) === CR ? nl - 1 : nl
    out.push([i, bodyEnd, nl + 1])
    i = nl + 1
    if (i === n) return out
  }
}

function skipSpaces(s: readonly number[], i: number, end: number, limit: number): number {
  let n = 0
  while (i < end && at(s, i) === SPACE && n < limit) {
    i++
    n++
  }
  return i
}

function skipBlanks(s: readonly number[], i: number, end: number): number {
  while (i < end && isBlank(at(s, i))) i++
  return i
}

function quoteMarkers(
  s: readonly number[],
  i: number,
  end: number,
  limit: number,
): { markers: [number, number][]; rest: number } {
  const markers: [number, number][] = []
  while (markers.length < limit) {
    let j = skipSpaces(s, i, end, 3)
    if (j < end && at(s, j) === GT) {
      j++
      if (j < end && at(s, j) === SPACE) j++
      markers.push([i, j])
      i = j
    } else break
  }
  return { markers, rest: i }
}

function fenceOpen(s: readonly number[], i: number, end: number): [number, number] | null {
  const j = skipBlanks(s, i, end)
  if (j >= end || (at(s, j) !== BACKTICK && at(s, j) !== TILDE)) return null
  const ch = at(s, j)
  let k = j
  while (k < end && at(s, k) === ch) k++
  if (k - j < 3) return null
  if (ch === BACKTICK && contains(s, k, end, BACKTICK)) return null
  return [ch, k - j]
}

function fenceClose(s: readonly number[], i: number, end: number, ch: number, length: number): boolean {
  const j = skipBlanks(s, i, end)
  let k = j
  while (k < end && at(s, k) === ch) k++
  return k - j >= length && skipBlanks(s, k, end) === end
}

function setext(s: readonly number[], i: number, end: number): boolean {
  const j = skipSpaces(s, i, end, 3)
  if (j >= end || (at(s, j) !== EQUALS && at(s, j) !== DASH)) return false
  const ch = at(s, j)
  let k = j
  while (k < end && at(s, k) === ch) k++
  return k - j >= 3 && skipBlanks(s, k, end) === end
}

function thematic(s: readonly number[], i: number, end: number): boolean {
  let j = skipSpaces(s, i, end, 3)
  if (j >= end || (at(s, j) !== DASH && at(s, j) !== STAR && at(s, j) !== UNDERSCORE)) return false
  const ch = at(s, j)
  let count = 0
  for (; j < end; j++) {
    if (at(s, j) === ch) count++
    else if (!isBlank(at(s, j))) return false
  }
  return count >= 3
}

/** [bullet index or -1, is a list item] */
function listMarker(s: readonly number[], i: number, end: number): [number, boolean] {
  const j = skipBlanks(s, i, end)
  if (j < end && (at(s, j) === DASH || at(s, j) === STAR || at(s, j) === PLUS) && j + 1 < end && isBlank(at(s, j + 1))) {
    return [at(s, j) !== DASH ? j : -1, true]
  }
  let k = j
  while (k < end && k - j < 9 && isAsciiDigit(at(s, k))) k++
  if (k > j && k < end && (at(s, k) === DOT || at(s, k) === RPAREN) && (k + 1 === end || isBlank(at(s, k + 1)))) {
    return [-1, true]
  }
  return [-1, false]
}

function delimiterRow(s: readonly number[], i: number, end: number): boolean {
  i = skipBlanks(s, i, end)
  while (end > i && isBlank(at(s, end - 1))) end--
  if (i >= end || !contains(s, i, end, PIPE)) return false
  if (at(s, i) === PIPE) i++
  if (end > i && at(s, end - 1) === PIPE) end--
  if (i >= end) return false
  let cellStart = i
  for (let k = i; k <= end; k++) {
    if (k < end && at(s, k) !== PIPE) continue
    let a = skipBlanks(s, cellStart, k)
    let b = k
    while (b > a && isBlank(at(s, b - 1))) b--
    if (a < b && at(s, a) === COLON) a++
    if (b > a && at(s, b - 1) === COLON) b--
    if (a >= b) return false
    for (let m = a; m < b; m++) if (at(s, m) !== DASH) return false
    cellStart = k + 1
  }
  return true
}

/** [end of the opening marker, start of the closing sequence or end] */
function atx(s: readonly number[], p: number, end: number): [number, number] | null {
  const j = skipSpaces(s, p, end, 3)
  let h = j
  while (h < end && at(s, h) === HASH) h++
  if (h - j < 1 || h - j > 6 || (h < end && !isBlank(at(s, h)))) return null
  const c = skipBlanks(s, h, end)
  let e = end
  while (e > c && isBlank(at(s, e - 1))) e--
  let m = e
  while (m > c && at(s, m - 1) === HASH) m--
  if (m < e && (m === c || isBlank(at(s, m - 1)))) {
    while (m > c && isBlank(at(s, m - 1))) m--
    return [c, m]
  }
  return [c, end]
}

// ----------------------------------------------------------------- inline ----

interface Delim {
  readonly ch: number
  readonly start: number
  readonly length: number
  count: number
  readonly canOpen: boolean
  readonly canClose: boolean
  leftUsed: number
  rightUsed: number
  readonly id: number
  prev: Delim | null
  next: Delim | null
}

interface LinkTables {
  readonly next: ReadonlyMap<number, Int32Array>
  readonly nonblank: Int32Array
  readonly runEnd: Int32Array
  readonly drop: Int32Array
}

const NEXT_CHARS = [LT, GT, DQUOTE, SQUOTE, RPAREN]

/** The inline rules over s[lo, hi), one line whose body is s[ls, le). */
class Inline {
  private tail: Delim | null = null
  private nextId = 0
  private backticks: Map<number, { starts: number[]; k: number }> | null = null
  private linkTables: LinkTables | null = null

  constructor(
    private readonly s: readonly number[],
    private readonly lo: number,
    private readonly hi: number,
    private readonly ls: number,
    private readonly le: number,
    private readonly edits: Edit[],
  ) {}

  private push(d: Delim): void {
    d.prev = this.tail
    if (this.tail !== null) this.tail.next = d
    this.tail = d
  }

  private unlink(d: Delim): void {
    if (d.prev !== null) d.prev.next = d.next
    if (d.next !== null) d.next.prev = d.prev
    if (this.tail === d) this.tail = d.prev
    d.prev = null
    d.next = null
  }

  /** CommonMark's process emphasis over the delimiters with id > bottom. */
  private emphasis(bottom: number): void {
    let closer = this.tail
    if (closer === null || closer.id <= bottom) return
    while (closer.prev !== null && closer.prev.id > bottom) closer = closer.prev
    const openersBottom = new Map<string, number>()
    let cur: Delim | null = closer
    while (cur !== null) {
      const c: Delim = cur
      if (!c.canClose) {
        cur = c.next
        continue
      }
      const key = `${c.ch}:${c.length % 3}:${c.canOpen ? 1 : 0}`
      const floor = Math.max(bottom, openersBottom.get(key) ?? bottom)
      let opener = c.prev
      let found = false
      while (opener !== null && opener.id > floor) {
        if (opener.ch === c.ch && opener.canOpen) {
          if (c.ch === TILDE) found = true
          else if (
            !(
              (opener.canClose || c.canOpen) &&
              (opener.length + c.length) % 3 === 0 &&
              !(opener.length % 3 === 0 && c.length % 3 === 0)
            )
          ) {
            found = true
          }
          if (found) break
        }
        opener = opener.prev
      }
      if (found && opener !== null) {
        let use: number
        let kind: MarkdownKind
        if (c.ch === TILDE) {
          use = 2
          kind = 'strike'
        } else if (opener.count >= 2 && c.count >= 2) {
          use = 2
          kind = 'strong'
        } else {
          use = 1
          kind = 'emphasis'
        }
        const oEnd = opener.start + opener.length - opener.rightUsed
        this.edits.push([oEnd - use, oEnd, '', kind])
        opener.rightUsed += use
        const cStart = c.start + c.leftUsed
        this.edits.push([cStart, cStart + use, '', kind])
        c.leftUsed += use
        opener.count -= use
        c.count -= use
        let d = opener.next
        while (d !== null && d !== c) {
          const nxt: Delim | null = d.next
          this.unlink(d)
          d = nxt
        }
        if (opener.count === 0) this.unlink(opener)
        if (c.count === 0) {
          cur = c.next
          this.unlink(c)
        }
      } else {
        openersBottom.set(key, c.prev !== null ? c.prev.id : bottom)
        cur = c.next
        if (!c.canOpen) this.unlink(c)
      }
    }
    while (this.tail !== null && this.tail.id > bottom) this.unlink(this.tail)
  }

  private before(i: number): number {
    return i > this.ls ? at(this.s, i - 1) : -1
  }

  private after(j: number): number {
    return j < this.le ? at(this.s, j) : -1
  }

  private flanking(ch: number, i: number, j: number): [boolean, boolean] {
    const before = this.before(i)
    const after = this.after(j)
    const wsB = before < 0 || isMarkdownWhitespace(before)
    const wsA = after < 0 || isMarkdownWhitespace(after)
    const pB = !wsB && isMarkdownPunctuation(before)
    const pA = !wsA && isMarkdownPunctuation(after)
    const cjkB = !wsB && isMarkdownCjk(before)
    const cjkA = !wsA && isMarkdownCjk(after)
    const left = !wsA && (!pA || wsB || pB || cjkB)
    const right = !wsB && (!pB || wsA || pA || cjkA)
    if (ch === UNDERSCORE) return [left && (!right || pB || cjkB), right && (!left || pA || cjkA)]
    if (
      ch === STAR &&
      before >= 0 &&
      after >= 0 &&
      isAsciiAlnum(before) &&
      isAsciiAlnum(after) &&
      (j - i === 1 || isAsciiDigit(before) || isAsciiDigit(after))
    ) {
      return [false, false]
    }
    return [left, right]
  }

  private closerRun(length: number, after: number): number {
    if (this.backticks === null) {
      const runs = new Map<number, { starts: number[]; k: number }>()
      const { s, hi } = this
      let i = this.lo
      while (i < hi) {
        if (at(s, i) === BACKTICK) {
          let j = i
          while (j < hi && at(s, j) === BACKTICK) j++
          let entry = runs.get(j - i)
          if (entry === undefined) {
            entry = { starts: [], k: 0 }
            runs.set(j - i, entry)
          }
          entry.starts.push(i)
          i = j
        } else i++
      }
      this.backticks = runs
    }
    const entry = this.backticks.get(length)
    if (entry === undefined) return -1
    while (entry.k < entry.starts.length && at(entry.starts, entry.k) < after) entry.k++
    return entry.k < entry.starts.length ? at(entry.starts, entry.k) : -1
  }

  private tables(): LinkTables {
    if (this.linkTables !== null) return this.linkTables
    const { s, lo, hi } = this
    const n = hi - lo
    const next = new Map<number, Int32Array>()
    for (const c of NEXT_CHARS) next.set(c, new Int32Array(n + 1).fill(hi))
    const nonblank = new Int32Array(n + 1).fill(hi)
    const runEnd = new Int32Array(n + 1).fill(hi)
    const drop = new Int32Array(n + 1).fill(hi)
    for (let k = n - 1; k >= 0; k--) {
      const c = at(s, lo + k)
      for (const [key, arr] of next) arr[k] = c === key ? lo + k : at(arr, k + 1)
      const stop = isBlank(c) || c < 0x20 || c === 0x7f
      nonblank[k] = isBlank(c) ? at(nonblank, k + 1) : lo + k
      runEnd[k] = stop ? lo + k : at(runEnd, k + 1)
    }
    const depth = new Int32Array(n + 1)
    let k = 0
    while (k < n) {
      if (at(runEnd, k) === lo + k) {
        k++
        continue
      }
      const start = k
      let d = 0
      while (k < n && at(runEnd, k) !== lo + k) {
        depth[k] = d
        const c = at(s, lo + k)
        d += c === LPAREN ? 1 : c === RPAREN ? -1 : 0
        k++
      }
      const nearest = new Map<number, number>()
      for (let m = k - 1; m >= start; m--) {
        if (at(s, lo + m) === RPAREN) nearest.set(at(depth, m) - 1, lo + m)
        drop[m] = nearest.get(at(depth, m) - 1) ?? lo + k
      }
    }
    this.linkTables = { next, nonblank, runEnd, drop }
    return this.linkTables
  }

  private nextOf(t: LinkTables, ch: number, i: number): number {
    const arr = t.next.get(ch)
    return arr === undefined ? this.hi : at(arr, i - this.lo)
  }

  /** `(destination "title")` after the `]` at p: [destination start, end, after `)`]. */
  private linkTail(p: number): [number, number, number] | null {
    const { s, lo, hi } = this
    if (p + 1 >= hi || at(s, p + 1) !== LPAREN) return null
    const t = this.tables()
    let i = at(t.nonblank, p + 2 - lo)
    if (i >= hi) return null
    if (at(s, i) === RPAREN) return [i, i, i + 1]
    let destStart: number
    let destEnd: number
    let j: number
    if (at(s, i) === LT) {
      const gt = this.nextOf(t, GT, i + 1)
      if (gt >= hi || this.nextOf(t, LT, i + 1) < gt) return null
      destStart = i + 1
      destEnd = gt
      j = gt + 1
    } else {
      j = Math.min(at(t.drop, i - lo), at(t.runEnd, i - lo))
      if (j === i) return null
      destStart = i
      destEnd = j
    }
    if (j < hi && at(s, j) === RPAREN) return [destStart, destEnd, j + 1]
    if (j >= hi || !isBlank(at(s, j))) return null
    j = at(t.nonblank, j - lo)
    if (j >= hi) return null
    if (at(s, j) === DQUOTE || at(s, j) === SQUOTE || at(s, j) === LPAREN) {
      const close = this.nextOf(t, at(s, j) === LPAREN ? RPAREN : at(s, j), j + 1)
      if (close >= hi) return null
      j = at(t.nonblank, close + 1 - lo)
      if (j >= hi) return null
    }
    i = j
    return at(s, i) === RPAREN ? [destStart, destEnd, i + 1] : null
  }

  private urlEnd(i: number): number {
    const { s, hi } = this
    let k: number
    if (startsWith(s, HTTPS, i, hi)) k = i + HTTPS.length
    else if (startsWith(s, HTTP, i, hi)) k = i + HTTP.length
    else if (startsWith(s, WWW, i, hi)) k = i + WWW.length
    else return -1
    if (k >= hi || !isAsciiAlnum(at(s, k))) return -1
    const before = this.before(i)
    if (before >= 0 && !isMarkdownWhitespace(before) && !URL_BEFORE.has(before)) return -1
    let j = k
    while (j < hi && !isMarkdownWhitespace(at(s, j)) && !URL_STOP.has(at(s, j))) j++
    let opens = 0
    let closes = 0
    for (let m = i; m < j; m++) {
      if (at(s, m) === LPAREN) opens++
      else if (at(s, m) === RPAREN) closes++
    }
    while (j > k) {
      const c = at(s, j - 1)
      if (URL_TRAILING.has(c)) j--
      else if (c === RPAREN && closes > opens) {
        closes--
        j--
      } else break
    }
    return j
  }

  private bottom(): number {
    return this.tail !== null ? this.tail.id : -1
  }

  /** An autolink (recorded) or an HTML tag at the `<` at i: the index after its `>`, else 0. */
  private angle(i: number): number {
    const { s, hi } = this
    let j = i + 1
    if (j < hi && isAsciiLetter(at(s, j))) {
      let k = j + 1
      while (k < hi && k - j < 32 && (isAsciiAlnum(at(s, k)) || at(s, k) === PLUS || at(s, k) === DOT || at(s, k) === DASH)) k++
      if (k < hi && at(s, k) === COLON && k - j >= 2) {
        let m = k + 1
        while (m < hi && at(s, m) !== SPACE && at(s, m) !== LT && at(s, m) !== GT && at(s, m) >= 0x20 && at(s, m) !== 0x7f) m++
        if (m < hi && at(s, m) === GT) {
          this.edits.push([i, i + 1, '', 'autolink'])
          this.edits.push([m, m + 1, '', 'autolink'])
          return m + 1
        }
      }
    }
    if (j < hi && at(s, j) === cp('/')) j++
    if (j < hi && isAsciiLetter(at(s, j))) {
      let m = j + 1
      while (m < hi && at(s, m) !== LT && at(s, m) !== GT) m++
      if (m < hi && at(s, m) === GT) return m + 1
    }
    return 0
  }

  run(): void {
    const { s, hi } = this
    // [pos, image, delimiter bottom id]
    const brackets: [number, boolean, number][] = []
    let linkFloor = 0
    let i = this.lo
    while (i < hi) {
      const c = at(s, i)
      if (c === BACKSLASH) {
        if (i + 1 < hi && ASCII_PUNCTUATION.has(at(s, i + 1))) {
          if (ESCAPABLE.has(at(s, i + 1))) this.edits.push([i, i + 1, '', 'escape'])
          i += 2
        } else i++
        continue
      }
      if (c === BACKTICK) {
        let j = i
        while (j < hi && at(s, j) === BACKTICK) j++
        const k = j - i
        const close = this.closerRun(k, j)
        if (close < 0) {
          i = j
          continue
        }
        let a = j
        let b = close
        if (b - a >= 2 && at(s, a) === SPACE && at(s, b - 1) === SPACE) {
          let allSpaces = true
          for (let m = a; m < b; m++) if (at(s, m) !== SPACE) allSpaces = false
          if (!allSpaces) {
            a++
            b--
          }
        }
        this.edits.push([i, a, '', 'code'])
        this.edits.push([b, close + k, '', 'code'])
        i = close + k
        continue
      }
      if (c === LT) {
        const end = this.angle(i)
        i = end > 0 ? end : i + 1
        continue
      }
      if (c === STAR || c === UNDERSCORE || c === TILDE) {
        let j = i
        while (j < hi && at(s, j) === c) j++
        if (c !== TILDE || j - i === 2) {
          const [canOpen, canClose] = this.flanking(c, i, j)
          if (canOpen || canClose) {
            this.push({
              ch: c,
              start: i,
              length: j - i,
              count: j - i,
              canOpen,
              canClose,
              leftUsed: 0,
              rightUsed: 0,
              id: this.nextId++,
              prev: null,
              next: null,
            })
          }
        }
        i = j
        continue
      }
      if (c === BANG && i + 1 < hi && at(s, i + 1) === LBRACKET) {
        brackets.push([i, true, this.bottom()])
        i += 2
        continue
      }
      if (c === LBRACKET) {
        brackets.push([i, false, this.bottom()])
        i++
        continue
      }
      if (c === RBRACKET) {
        const top = brackets.at(-1)
        if (top === undefined) {
          i++
          continue
        }
        const [pos, image, bottom] = top
        if (!image && brackets.length - 1 < linkFloor) {
          brackets.pop()
          linkFloor = Math.min(linkFloor, brackets.length)
          i++
          continue
        }
        const tail = this.linkTail(i)
        brackets.pop()
        linkFloor = Math.min(linkFloor, brackets.length)
        if (tail === null) {
          i++
          continue
        }
        const [destStart, destEnd, end] = tail
        this.emphasis(bottom)
        const textStart = pos + (image ? 2 : 1)
        const kind: MarkdownKind = image ? 'image' : 'link'
        let suffix: string
        if (destEnd === destStart || sameRun(s, textStart, i, s, destStart, destEnd)) suffix = ''
        else if (textStart === i) suffix = fromCodePoints(s, destStart, destEnd)
        else suffix = ` (${fromCodePoints(s, destStart, destEnd)})`
        this.edits.push([pos, textStart, '', kind])
        this.edits.push([i, end, suffix, kind])
        if (!image) linkFloor = brackets.length
        i = end
        continue
      }
      if (c === cp('h') || c === cp('w')) {
        const end = this.urlEnd(i)
        if (end > 0) {
          i = end
          continue
        }
      }
      i++
    }
    this.emphasis(-1)
  }
}

// ----------------------------------------------------------------- blocks ----

function collectEdits(s: readonly number[]): Edit[] {
  const lines = splitLines(s)
  const edits: Edit[] = []
  const removed = new Array<boolean>(lines.length).fill(false)
  // [line index, kind, also remove the next line]
  const whole: [number, MarkdownKind, boolean][] = []
  let fence: [number, number, number] | null = null // [char, length, quote depth]
  let inTable = false
  let prevTextDepth = -1
  let k = 0
  const quoteEdits = (markers: [number, number][]): Edit[] => markers.map(([a, b]) => [a, b, '', 'quote'])
  while (k < lines.length) {
    const [start, bend] = lineAt(lines, k)
    if (fence !== null) {
      const { markers, rest } = quoteMarkers(s, start, bend, fence[2])
      if (markers.length === fence[2]) {
        if (fenceClose(s, rest, bend, fence[0], fence[1])) {
          removed[k] = true
          whole.push([k, 'fence', false])
          fence = null
        } else {
          edits.push(...quoteEdits(markers))
        }
        k++
        continue
      }
      fence = null
    }
    if (inTable) {
      if (contains(s, start, bend, PIPE) && skipBlanks(s, start, bend) < bend) {
        k++
        continue
      }
      inTable = false
    }
    const quoted = quoteMarkers(s, start, bend, Infinity)
    let p = quoted.rest
    const depth = quoted.markers.length
    const quotes = quoteEdits(quoted.markers)
    if (skipBlanks(s, p, bend) === bend) {
      edits.push(...quotes)
      prevTextDepth = -1
      k++
      continue
    }
    if (
      depth === 0 &&
      contains(s, start, bend, PIPE) &&
      k + 1 < lines.length &&
      delimiterRow(s, lineAt(lines, k + 1)[0], lineAt(lines, k + 1)[1])
    ) {
      inTable = true
      prevTextDepth = -1
      k++
      continue
    }
    const opened = fenceOpen(s, p, bend)
    if (opened !== null) {
      fence = [opened[0], opened[1], depth]
      removed[k] = true
      whole.push([k, 'fence', false])
      prevTextDepth = -1
      k++
      continue
    }
    if (prevTextDepth === depth && setext(s, p, bend)) {
      removed[k] = true
      whole.push([k, 'heading', false])
      prevTextDepth = -1
      k++
      continue
    }
    if (thematic(s, p, bend)) {
      removed[k] = true
      const collapse =
        k + 1 < lines.length &&
        lineAt(lines, k + 1)[0] === lineAt(lines, k + 1)[1] &&
        (k === 0 || lineAt(lines, k - 1)[0] === lineAt(lines, k - 1)[1])
      if (collapse) removed[k + 1] = true
      whole.push([k, 'rule', collapse])
      prevTextDepth = -1
      k += collapse ? 2 : 1
      continue
    }
    // A heading's text, and the text after a quote marker inside it, is read
    // again as the start of a line.
    const prefix: Edit[] = [...quotes]
    let hi = bend
    let headed = false
    for (;;) {
      const heading = atx(s, p, hi)
      if (heading !== null) {
        const [openEnd, contentEnd] = heading
        prefix.push([p, openEnd, '', 'heading'])
        if (contentEnd < hi) prefix.push([contentEnd, hi, '', 'heading'])
        p = openEnd
        hi = contentEnd
        headed = true
        continue
      }
      const inner = quoteMarkers(s, p, hi, Infinity)
      if (headed && inner.markers.length > 0) {
        prefix.push(...quoteEdits(inner.markers))
        p = inner.rest
        continue
      }
      break
    }
    if (headed && thematic(s, p, hi)) {
      removed[k] = true
      whole.push([k, 'rule', false])
      prevTextDepth = -1
      k++
      continue
    }
    edits.push(...prefix)
    const [bullet, isItem] = listMarker(s, p, hi)
    if (bullet >= 0) {
      edits.push([bullet, bullet + 1, '-', 'bullet'])
      new Inline(s, bullet + 1, hi, start, bend, edits).run()
    } else {
      new Inline(s, p, hi, start, bend, edits).run()
    }
    prevTextDepth = isItem || headed ? -1 : depth
    k++
  }
  const last = lines.length - 1
  for (const [idx, kind, collapse] of whole) {
    let start = lineAt(lines, idx)[0]
    const endIdx = collapse ? idx + 1 : idx
    const stop = lineAt(lines, endIdx)[2]
    if (endIdx === last && lineAt(lines, endIdx)[1] === lineAt(lines, endIdx)[2] && idx > 0 && !removed[idx - 1]) {
      start = lineAt(lines, idx - 1)[1]
    }
    edits.push([start, stop, '', kind])
  }
  edits.sort((a, b) => a[0] - b[0] || a[1] - b[1])
  return edits
}

function report(s: readonly number[], edits: readonly Edit[]): MarkdownReport {
  const counts: Record<MarkdownKind, number> = {
    heading: 0,
    rule: 0,
    fence: 0,
    quote: 0,
    bullet: 0,
    strong: 0,
    emphasis: 0,
    strike: 0,
    code: 0,
    link: 0,
    image: 0,
    autolink: 0,
    escape: 0,
  }
  const findings: MarkdownFinding[] = []
  // Edits are in text order, so one forward walk places every start.
  let line = 1
  let lineStart = 0
  let pos = 0
  for (const [a, b, replacement, kind] of edits) {
    for (; pos < a; pos++) {
      if (at(s, pos) === LF) {
        line++
        lineStart = pos + 1
      }
    }
    findings.push({ kind, line, column: a - lineStart + 1, length: b - a, replacement })
    counts[kind]++
  }
  return { findings, counts }
}

/** Every Markdown mark in text. Changes nothing. */
export function findMarkdown(text: string): MarkdownReport {
  const s = toCodePoints(text)
  return report(s, collectEdits(s))
}

/** text without its Markdown marks, with the findings of findMarkdown(). */
export function stripMarkdown(text: string): MarkdownResult {
  const s = toCodePoints(text)
  const edits = collectEdits(s)
  let out = ''
  let pos = 0
  for (const [a, b, replacement] of edits) {
    out += fromCodePoints(s, pos, a) + replacement
    pos = b
  }
  out += fromCodePoints(s, pos, s.length)
  return { text: out, ...report(s, edits) }
}

/** The cleaning levels, as the surfaces name them. */
export const CLEAN_LEVELS = ['standard', 'strict', 'maximum'] as const
export type CleanLevel = (typeof CLEAN_LEVELS)[number]

/**
 * Whether each level runs the Markdown pass: Maximum does; Standard and
 * Strict do not, where it is an individual switch. The character options of
 * Maximum stay `MAX_OPTIONS`, which does not include the pass, so
 * `clean(text, MAX_OPTIONS)` is Maximum without it.
 */
export const MARKDOWN_BY_LEVEL: Readonly<Record<CleanLevel, boolean>> = {
  standard: false,
  strict: false,
  maximum: true,
}

/** A file whose name ends in one of these, in any case, keeps its Markdown syntax. */
export const MARKDOWN_FILE_SUFFIXES = ['.md', '.mdx', '.markdown'] as const

export function isMarkdownFileName(name: string | undefined): boolean {
  if (name === undefined) return false
  const lower = name.toLowerCase()
  return MARKDOWN_FILE_SUFFIXES.some((suffix) => lower.endsWith(suffix))
}

/** What cleanWithMarkdown() did: ran the pass, had it off, or kept a Markdown file's syntax. */
export const MARKDOWN_PASSES = ['ran', 'off', 'kept-markdown-file'] as const
export type MarkdownPass = (typeof MARKDOWN_PASSES)[number]

export interface MarkdownSwitches {
  /** Whether the pass is on: `MARKDOWN_BY_LEVEL[level]`, or the individual switch. Default true. */
  readonly markdown?: boolean
  /** The file the text came from, if any. */
  readonly fileName?: string | undefined
  /** Also strip a file whose name says it is Markdown; only for a pass asked for by name. */
  readonly markdownFiles?: boolean
}

export interface CleanWithMarkdownResult {
  /** The final text. */
  readonly text: string
  /** The character clean; `clean.text` is the text before the pass. */
  readonly clean: CleanResult
  /** The pass over `clean.text` (positions in it), or null when it did not run. */
  readonly markdown: MarkdownResult | null
  /** `kept-markdown-file`: the pass was on and the file's syntax was kept; tell the person. */
  readonly markdownPass: MarkdownPass
}

/**
 * The existing clean, then stripMarkdown() of its output when the pass is on:
 * the one place the two passes are composed.
 */
export function cleanWithMarkdown(
  text: string,
  options: Partial<CleanOptions> = {},
  switches: MarkdownSwitches = {},
): CleanWithMarkdownResult {
  const cleaned = clean(text, options)
  if (switches.markdown === false) {
    return { text: cleaned.text, clean: cleaned, markdown: null, markdownPass: 'off' }
  }
  if (isMarkdownFileName(switches.fileName) && switches.markdownFiles !== true) {
    return { text: cleaned.text, clean: cleaned, markdown: null, markdownPass: 'kept-markdown-file' }
  }
  const markdown = stripMarkdown(cleaned.text)
  return { text: markdown.text, clean: cleaned, markdown, markdownPass: 'ran' }
}
