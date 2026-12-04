/**
 * The proxy policy exactly as it stood before strict judged glue by place:
 * the engine's old `strict.ts` (density rule, letter-only joiners, the old
 * selector rule) over the classifier's old judgement (`prevKept` advanced on
 * every character that is not glue), and the old `policyDrops`.
 *
 * It exists for one test: on fuzzed input, everything this removed, the
 * shipped proxy policy still removes. It is a frozen copy, not a second
 * implementation to keep in step.
 */
import { classify, mixedScriptWords, validFlagTagIndices } from '../../../web/src/engine/classify'
import type { ScanHit } from '../../../web/src/engine/find'
import {
  BLACK_FLAG,
  EMOJI_PRESENTATION_RANGES,
  EMOJI_TEXT_DEFAULT_RANGES,
  GLUE_SCRIPT_LETTER_RANGES,
  TAG_CHAR_RANGES,
  TAG_END,
  VS_EMOJI_RANGES,
  VS_SUPPLEMENT_RANGES,
  VS_TEXT_RANGES,
  ZWJ,
  ZWNJ,
  inRanges,
  isGlue,
} from '../../../web/src/engine/tables'

type StrictCategory = 'tag-sequence' | 'variation-selector' | 'bidi-mark' | 'glue-density'

const DENSITY_MIN = 3
const DENSITY_LETTERS = 8
const DENSITY_WINDOW = 64

/** The old scan: every character that is not glue advanced `prevKept`, kept or not. */
function scan(cps: readonly number[]): ScanHit[] {
  const flagTags = validFlagTagIndices(cps)
  const mixed = mixedScriptWords(cps)
  const hits: ScanHit[] = []
  let prevKept: number | null = null
  cps.forEach((cp, i) => {
    const hit = classify(cps, i, prevKept, flagTags, mixed)
    if (hit !== null) hits.push({ index: i, line: 0, col: 0, cp, kind: hit.kind, flag: hit.flag, replacement: hit.replacement })
    if (!isGlue(cp)) prevKept = cp
  })
  return hits
}

/** The subdivision flags on Unicode's list of recommended emoji, as tag letters. */
const RGI_SUBDIVISIONS: ReadonlySet<string> = new Set(['gbeng', 'gbsct', 'gbwls'])

/**
 * `GLUE_SCRIPT_BLOCKS`: the blocks whose letters bind glue, each with its
 * script. The classifier's joining scripts, Hangul, Egyptian hieroglyphs and
 * Duployan.
 */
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

/** `glue_script(cp)`: the script of a letter that binds glue, or null. */
function glueScript(cp: number | undefined): string | null {
  if (cp === undefined || !inRanges(cp, GLUE_SCRIPT_LETTER_RANGES)) return null
  for (const [lo, hi, script] of GLUE_SCRIPT_BLOCKS) if (cp >= lo && cp <= hi) return script
  return null
}

function isVariationSelector(cp: number): boolean {
  return inRanges(cp, VS_EMOJI_RANGES) || inRanges(cp, VS_TEXT_RANGES) || inRanges(cp, VS_SUPPLEMENT_RANGES)
}

function isTag(cp: number): boolean {
  return inRanges(cp, TAG_CHAR_RANGES)
}

/** `changes_presentation`: whether VS16 (or VS15) after `base` changes how it is drawn. */
function changesPresentation(selector: number, base: number | undefined): boolean {
  if (base === undefined) return false
  return inRanges(base, selector === 0xfe0f ? EMOJI_TEXT_DEFAULT_RANGES : EMOJI_PRESENTATION_RANGES)
}

/** `rgi_flag_tags`: the indices of the tag characters that spell a recommended subdivision flag. */
function rgiFlagTags(cps: readonly number[]): ReadonlySet<number> {
  const kept = new Set<number>()
  let i = 0
  while (i < cps.length) {
    if (cps[i] !== BLACK_FLAG) {
      i += 1
      continue
    }
    let j = i + 1
    let spelled = ''
    while (j < cps.length && (cps[j] ?? 0) >= 0xe0020 && (cps[j] ?? 0) <= 0xe007e) {
      spelled += String.fromCharCode((cps[j] ?? 0) - 0xe0000)
      j += 1
    }
    if (cps[j] === TAG_END && RGI_SUBDIVISIONS.has(spelled)) {
      for (let k = i + 1; k <= j; k += 1) kept.add(k)
      i = j + 1
    } else {
      i += 1
    }
  }
  return kept
}

/**
 * Glue the classifier binds to a letter rather than to an emoji: a joiner with
 * a letter on both sides, or any other bound glue that is neither a variation
 * selector nor a tag character.
 */
function isLetterGlue(cps: readonly number[], hit: ScanHit): boolean {
  if (hit.kind !== 'glue' || hit.flag !== '-a') return false
  const cp = hit.cp
  if (isVariationSelector(cp) || isTag(cp)) return false
  if (cp === ZWJ || cp === ZWNJ) return glueScript(cps[hit.index - 1]) !== null && glueScript(cps[hit.index + 1]) !== null
  return true
}

/** What `strict` removes outright, and the letter-bound glue it judges by density. */
interface StrictCandidates {
  /** Tag characters, variation selectors and bidi marks that go whatever the rest of the text holds. */
  readonly fixed: ReadonlyMap<number, Exclude<StrictCategory, 'glue-density'>>
  /** The codepoint indices, in order, of the glue bound to letters. */
  readonly letterGlue: readonly number[]
}

/**
 * `strict_candidates()`. `hits` is `scan(cps)` when the caller already has
 * it; the proxy passes its own to judge an exact field by a cap instead of by
 * density.
 */
function strictCandidates(cps: readonly number[], hits: Iterable<ScanHit> = scan(cps)): StrictCandidates {
  const flags = rgiFlagTags(cps)
  const fixed = new Map<number, Exclude<StrictCategory, 'glue-density'>>()
  const letterGlue: number[] = []
  for (const hit of hits) {
    const cp = hit.cp
    if (isTag(cp)) {
      if (!flags.has(hit.index)) fixed.set(hit.index, 'tag-sequence')
    } else if (isVariationSelector(cp)) {
      const bound = hit.kind === 'glue' && hit.flag === '-a'
      const kept = inRanges(cp, VS_EMOJI_RANGES) && bound && changesPresentation(cp, cps[hit.index - 1])
      if (!kept) fixed.set(hit.index, 'variation-selector')
    } else if (hit.kind === 'bidi-mark') {
      fixed.set(hit.index, 'bidi-mark')
    } else if (isLetterGlue(cps, hit)) {
      letterGlue.push(hit.index)
    }
  }
  return { fixed, letterGlue }
}

/** Whether `glue` characters among `letters` letters of their script are too many. */
function tooDense(glue: number, letters: number): boolean {
  return glue >= DENSITY_MIN && glue * DENSITY_LETTERS > letters
}

/** Append to the list under `key`, creating it. */
function push(map: Map<string, number[]>, key: string, value: number): void {
  const list = map.get(key)
  if (list === undefined) map.set(key, [value])
  else list.push(value)
}

/**
 * `dense_glue()`: the letter-bound glue that is too dense, judged per script,
 * so letters of another script never dilute it. All of a script's glue goes
 * when it is too dense against all of that script's letters; a script with
 * more than {@link DENSITY_WINDOW} letters is also read through every window
 * of {@link DENSITY_WINDOW} of its letters, and the glue inside a window that
 * is too dense goes. Glue whose neighbours belong to no glue script is judged
 * against no letters at all. All the glue together is judged against all the
 * letters of every glue script as well, so a train split across scripts goes
 * too. Linear: each window pointer only moves forward.
 */
function denseGlue(cps: readonly number[], letterGlue: readonly number[]): number[] {
  const letters = new Map<string, number[]>()
  cps.forEach((cp, i) => {
    const script = glueScript(cp)
    if (script !== null) push(letters, script, i)
  })
  const glue = new Map<string, number[]>()
  for (const index of letterGlue) {
    push(glue, glueScript(cps[index - 1]) ?? glueScript(cps[index + 1]) ?? '', index)
  }
  const allLetters = [...letters.values()].reduce((sum, own) => sum + own.length, 0)
  if (tooDense(letterGlue.length, allLetters)) return [...letterGlue]
  const dense: number[] = []
  for (const [script, marks] of glue) {
    const own = letters.get(script) ?? []
    if (tooDense(marks.length, own.length)) {
      for (const index of marks) dense.push(index)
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

/**
 * `strip_invisible.strict_drops()`: every character `strict` removes, by
 * codepoint index, in index order. Every index is a finding (glue or a bidi
 * mark). `hits` is `scan(cps)` when the caller already has it.
 */
function strictDrops(cps: readonly number[], hits: Iterable<ScanHit> = scan(cps)): Map<number, StrictCategory> {
  const ordered = [...hits]
  const { fixed, letterGlue } = strictCandidates(cps, ordered)
  const dense = new Set(denseGlue(cps, letterGlue))
  const out = new Map<number, StrictCategory>()
  for (const hit of ordered) {
    const category = fixed.get(hit.index)
    if (category !== undefined) out.set(hit.index, category)
    else if (dense.has(hit.index)) out.set(hit.index, 'glue-density')
  }
  return out
}


/** The old `policyDrops`: prose is the old strict, an exact field the old cap. */
export function oldPolicyDrops(cps: readonly number[], exact: boolean): ReadonlySet<number> {
  const hits = scan(cps)
  if (!exact) return new Set(strictDrops(cps, hits).keys())
  const { fixed, letterGlue } = strictCandidates(cps, hits)
  const drops = new Set(fixed.keys())
  if (letterGlue.length > 2) for (const index of letterGlue) drops.add(index)
  return drops
}
