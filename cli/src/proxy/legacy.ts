/**
 * The density backstop: the proxy's glue rule before the engine judged glue
 * by place, kept in addition to it.
 *
 * WHY IT STAYS. The engine's `strict` judges letter-bound glue by where each
 * script puts it and how many a word holds, which keeps ordinary Persian whole
 * at any length. That is the right trade for a person's text. An MCP server
 * has no reason to send Persian with a half-space in every word, so the proxy
 * also removes glue the old rule called dense: all letter-bound glue of a
 * script once there are {@link DENSITY_MIN} or more and more than one per
 * {@link DENSITY_LETTERS} letters of that script, over the string, over every
 * stretch of {@link DENSITY_WINDOW} of its letters, and across all glue
 * scripts together. The union is never weaker than either rule, and
 * `test/mcp.proxy.test.ts` proves on fuzzed input that it removes everything
 * the old policy removed.
 *
 * WHAT IT JUDGES. The glue the classifier bound when the previous character
 * it compared against was the last one that is not glue, whether or not the
 * clean deletes it, which is how the engine judged before it walked the text
 * as the clean does; and only a joiner with a LETTER on both sides, as then.
 * The letters are read with this runtime's Unicode data rather than the
 * engine's tables, which only ever moves a borderline count, and the engine's
 * own rule runs beside this one.
 */
import { classify, validFlagTagIndices } from '@ghostchars/engine'
import type { ScanHit } from '@ghostchars/engine'

/** Fewer letter-bound glue characters than this are never dense. */
export const DENSITY_MIN = 3

/** More than one letter-bound glue character per this many letters of its script is dense. */
export const DENSITY_LETTERS = 8

/** Script letters in one stretch of a long string. */
export const DENSITY_WINDOW = 64

/** The blocks whose letters bind glue, each with its script. */
const GLUE_SCRIPT_BLOCKS: readonly (readonly [number, number, string])[] = [
  [0x0600, 0x08ff, 'arabic'],
  [0x0900, 0x0dff, 'indic'],
  [0x0f00, 0x109f, 'south-asian'],
  [0x1100, 0x11ff, 'hangul'],
  [0x1780, 0x17ff, 'khmer'],
  [0x1800, 0x18af, 'mongolian'],
  [0x3130, 0x318f, 'hangul'],
  [0xac00, 0xd7af, 'hangul'],
  [0xfb50, 0xfdff, 'arabic'],
  [0xfe70, 0xfeff, 'arabic'],
  [0x13000, 0x1345f, 'egyptian'],
  [0x1bc00, 0x1bc9f, 'duployan'],
]

const LETTER = /^\p{L}$/u

/** The script of a letter that binds glue, or null for any other character. */
function glueScript(cp: number | undefined): string | null {
  if (cp === undefined || !LETTER.test(String.fromCodePoint(cp))) return null
  for (const [lo, hi, script] of GLUE_SCRIPT_BLOCKS) if (cp >= lo && cp <= hi) return script
  return null
}

const ZWNJ = 0x200c
const ZWJ = 0x200d

function isSelectorOrTag(cp: number): boolean {
  return (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xe0100 && cp <= 0xe01ef) || (cp >= 0xe0000 && cp <= 0xe007f)
}

/** No look-alike is ever judged here, so no word needs the mixed-script pass. */
const NO_MIXED: readonly boolean[] = []

/**
 * The letter-bound glue as the classifier judged it before: bound against the
 * last character that is not glue, deleted or not.
 */
export function legacyLetterGlue(cps: readonly number[], hits: Iterable<ScanHit>): number[] {
  const glue = new Set<number>()
  for (const hit of hits) if (hit.kind === 'glue') glue.add(hit.index)
  const flagTags = validFlagTagIndices(cps)
  const out: number[] = []
  let prevKept: number | null = null
  cps.forEach((cp, i) => {
    if (glue.has(i) && !isSelectorOrTag(cp)) {
      const hit = classify(cps, i, prevKept, flagTags, NO_MIXED)
      if (hit !== null && hit.flag === '-a') {
        const joiner = cp === ZWJ || cp === ZWNJ
        if (!joiner || (glueScript(cps[i - 1]) !== null && glueScript(cps[i + 1]) !== null)) out.push(i)
      }
    }
    if (!glue.has(i)) prevKept = cp
  })
  return out
}

function tooDense(glue: number, letters: number): boolean {
  return glue >= DENSITY_MIN && glue * DENSITY_LETTERS > letters
}

/**
 * The letter-bound glue that is too dense, judged per script, over the whole
 * string, over every window of {@link DENSITY_WINDOW} letters of a script,
 * and across all glue scripts together. Linear: each window pointer only
 * moves forward.
 */
export function denseGlue(cps: readonly number[], letterGlue: readonly number[]): number[] {
  const letters = new Map<string, number[]>()
  cps.forEach((cp, i) => {
    const script = glueScript(cp)
    if (script === null) return
    const list = letters.get(script)
    if (list === undefined) letters.set(script, [i])
    else list.push(i)
  })
  const glue = new Map<string, number[]>()
  for (const index of letterGlue) {
    const script = glueScript(cps[index - 1]) ?? glueScript(cps[index + 1]) ?? ''
    const list = glue.get(script)
    if (list === undefined) glue.set(script, [index])
    else list.push(index)
  }
  const allLetters = [...letters.values()].reduce((sum, own) => sum + own.length, 0)
  if (tooDense(letterGlue.length, allLetters)) return [...letterGlue]
  const dense: number[] = []
  for (const [script, marks] of glue) {
    const own = letters.get(script) ?? []
    if (tooDense(marks.length, own.length)) {
      dense.push(...marks)
      continue
    }
    if (own.length <= DENSITY_WINDOW) continue
    let lo = 0
    let hi = 0
    let marked = -1
    for (let k = 0; k + DENSITY_WINDOW <= own.length; k += 1) {
      const first = own[k] ?? 0
      const last = own[k + DENSITY_WINDOW - 1] ?? 0
      while (lo < marks.length && (marks[lo] ?? 0) < first) lo += 1
      while (hi < marks.length && (marks[hi] ?? 0) <= last) hi += 1
      if (!tooDense(hi - lo, DENSITY_WINDOW)) continue
      for (let m = Math.max(lo, marked + 1); m < hi; m += 1) dense.push(marks[m] ?? 0)
      marked = Math.max(marked, hi - 1)
    }
  }
  return dense
}
