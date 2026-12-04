/**
 * `strip_invisible.find()`: every suspicious codepoint, in order, located.
 *
 * The Python returns `(line, col, cp, kind, flag)` tuples; the golden fixtures
 * record exactly those five fields, and {@link scan} reproduces them. `find()`
 * adds the two things a UI needs and a CLI does not: the Unicode name, and the
 * {@link Action} the *current* option set would take: with no options on, which
 * is what the reveal-only view shows.
 *
 * `find` is flag-independent by construction: it judges every character as
 * the DEFAULT clean does ({@link walkHits} with nothing but `default` on), so
 * the same text always yields the same findings, a property the fixtures rely
 * on (findings are recorded once per fixture, `cleaned` once per combo), and a
 * finding agrees with the default clean about glue a deleted character sits
 * in front of.
 */
import { classify, lastCodePoint, mixedScriptWords, toCodePoints, validFlagTagIndices } from './classify'
import { isGlue } from './tables'
import { nameOf } from './unicode-names'
import type { Action, Finding, Flag, Kind } from './types'

const LINE_FEED = 0x0a

/** The raw five-tuple the Python's `find()` yields, plus the codepoint index. */
export interface ScanHit {
  readonly index: number
  readonly line: number
  readonly col: number
  readonly cp: number
  readonly kind: Kind
  readonly flag: Flag
  readonly replacement: string
}

/** The flag set a bare `find()` runs under: nothing but the always-on pseudo-flag. */
export const DEFAULT_ENABLED_FLAGS: ReadonlySet<Flag> = new Set<Flag>(['default'])

/**
 * `strip_invisible.walk_hits()`: every finding, classified exactly as the
 * clean under `enabled` walks the text.
 *
 * The classifier judges some glue against the previous KEPT character: a
 * Mongolian selector binds to the letter before it even with a deleted
 * character in between. A character the clean deletes never becomes
 * `prevKept`, a replaced one leaves its replacement's last codepoint, and a
 * kept one advances it unless it is glue. `--gutters` is never acted on here,
 * as in the clean: its pre-pass already ran. With `strict`, every bidi mark is
 * deleted. {@link scan} is this walk under the default clean.
 *
 * Line and column are 1-based and counted in **codepoints**, exactly like the
 * CLI's `--show` output: an astral emoji advances the column by one, not two.
 */
export function walkHits(cps: readonly number[], enabled: ReadonlySet<Flag> = DEFAULT_ENABLED_FLAGS, strict = false): ScanHit[] {
  const flagTags = validFlagTagIndices(cps)
  const mixed = mixedScriptWords(cps)
  const hits: ScanHit[] = []
  let prevKept: number | null = null
  let line = 1
  let col = 1
  for (let i = 0; i < cps.length; i += 1) {
    const cp = cps[i]
    if (cp === undefined) continue
    const hit = classify(cps, i, prevKept, flagTags, mixed)
    let kept = true
    if (hit !== null) {
      hits.push({ index: i, line, col, cp, kind: hit.kind, flag: hit.flag, replacement: hit.replacement })
      if (hit.flag !== '--gutters' && enabled.has(hit.flag)) {
        kept = false
        if (hit.replacement !== '') prevKept = lastCodePoint(hit.replacement) ?? prevKept
      } else if (strict && hit.kind === 'bidi-mark') {
        kept = false
      }
    }
    if (kept && !isGlue(cp)) prevKept = cp
    if (cp === LINE_FEED) {
      line += 1
      col = 1
    } else {
      col += 1
    }
  }
  return hits
}

/** Every finding as the default clean judges it: {@link walkHits} under `default` alone. */
export function scan(cps: readonly number[]): ScanHit[] {
  return walkHits(cps)
}

/**
 * What the enabled options do about a finding.
 *
 * Flag on: the character is substituted, or deleted when the replacement is
 * empty. Flag off: glue and bidi marks that were judged load-bearing get their
 * own tile, because "we found this and deliberately left it" is a different
 * statement from "this needs a flag you have not turned on".
 *
 * `strict`: what `strictDrops` names for the same text. With `--strict`
 * enabled, a finding at one of those indices is `removed` whatever its own
 * flag: `--strict` judges the whole text, so no finding is classified under it.
 */
export function actionFor(hit: ScanHit, enabled: ReadonlySet<Flag>, strict?: ReadonlyMap<number, unknown>): Action {
  if (enabled.has(hit.flag)) return hit.replacement === '' ? 'removed' : 'replaced'
  if (enabled.has('--strict') && strict?.has(hit.index) === true) return 'removed'
  if (hit.kind === 'glue' && hit.flag === '-a') return 'kept-load-bearing'
  if (hit.kind === 'bidi-mark' && hit.flag === '--bidi') return 'kept-load-bearing'
  return 'found-not-targeted'
}

/**
 * Turn a raw hit into the public {@link Finding}, given the enabled flag set
 * and, under `--strict`, what `strictDrops` names (see {@link actionFor}).
 */
export function toFinding(hit: ScanHit, enabled: ReadonlySet<Flag>, strict?: ReadonlyMap<number, unknown>): Finding {
  const base = {
    index: hit.index,
    line: hit.line,
    col: hit.col,
    cp: hit.cp,
    name: nameOf(hit.cp),
    kind: hit.kind,
    flag: hit.flag,
    action: actionFor(hit, enabled, strict),
  }
  // `replacement` is omitted rather than set to `''` for deletions:
  // `exactOptionalPropertyTypes` makes the difference observable, and
  // "there is a replacement" is exactly the question the findings table asks.
  return hit.replacement === '' ? base : { ...base, replacement: hit.replacement }
}

/**
 * Every suspicious codepoint in `text`, with actions derived under the default
 * option set (nothing enabled but `default`).
 */
export function find(text: string): Finding[] {
  return scan(toCodePoints(text)).map((hit) => toFinding(hit, DEFAULT_ENABLED_FLAGS))
}
