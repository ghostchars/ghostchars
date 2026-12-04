/**
 * `strip_invisible.strict_drops()`: what the `strict` option removes.
 *
 * The default clean keeps a character that does real work in ordinary text: a
 * tag sequence that spells a subdivision flag, a variation selector after an
 * ideograph, a mark between Hebrew letters, a joiner between Arabic letters.
 * Each can carry one bit or one byte, so `strict` removes them wherever the
 * text gives no reason for them. The Python comment block above
 * `STRICT_CATEGORIES` and the docstring of `misplaced_glue()` are the
 * specification; in short:
 *
 *  - `tag-sequence`: every tag character outside the subdivision flags on
 *    Unicode's list of recommended emoji (England, Scotland, Wales);
 *  - `variation-selector`: every variation selector except VS16 after a base
 *    whose default presentation is text and VS15 after a base whose default
 *    is emoji, and those only when every occurrence of the base is drawn the
 *    same way ({@link selectorDrops}); on a digit, `#` or `*` only VS16 inside
 *    a keycap;
 *  - `bidi-mark`: every bidi mark;
 *  - `glue-density`: glue bound to letters that ordinary writing would not put
 *    where it stands, or puts there fewer times (see {@link misplacedGlue});
 *    the name dates from an earlier rule that counted density.
 *
 * Strict judges every character as the clean that applies it walks the text
 * ({@link walkHits}), so a second strict clean finds nothing more to remove.
 * The MCP proxy in `cli/` applies exactly this to prose, and adds its own cap
 * for exact fields through {@link strictCandidates}. Parity with the Python is
 * a test: `__tests__/strict.test.ts` replays the `strict` section of the
 * golden fixture.
 */
import { toCodePoints } from './classify'
import { DEFAULT_ENABLED_FLAGS, walkHits } from './find'
import type { ScanHit } from './find'
import {
  BLACK_FLAG,
  DUPLOYAN_CF_RANGES,
  EGYPTIAN_CF_RANGES,
  EMOJI_PRESENTATION_RANGES,
  EMOJI_TEXT_DEFAULT_RANGES,
  GLUE_SCRIPT_LETTER_RANGES,
  HANGUL_FILLER_RANGES,
  KHMER_VOWEL_RANGES,
  MONGOLIAN_FVS_RANGES,
  TAG_CHAR_RANGES,
  TAG_END,
  VS_EMOJI_RANGES,
  VS_SUPPLEMENT_RANGES,
  VS_TEXT_RANGES,
  ZWJ,
  ZWNJ,
  inRanges,
  isGlue,
  isEmojiBase,
  isLetterIn,
  joiningScript,
} from './tables'

/** Why `strict` removes a character. */
export const STRICT_CATEGORIES = ['tag-sequence', 'variation-selector', 'bidi-mark', 'glue-density'] as const

export type StrictCategory = (typeof STRICT_CATEGORIES)[number]

/** The subdivision flags on Unicode's list of recommended emoji, as tag letters. */
const RGI_SUBDIVISIONS: ReadonlySet<string> = new Set(['gbeng', 'gbsct', 'gbwls'])

/** `KEYCAP_BASES`: a selector after one of these changes nothing unless a keycap follows. */
function isKeycapBase(cp: number | undefined): boolean {
  return cp === 0x23 || cp === 0x2a || (cp !== undefined && cp >= 0x30 && cp <= 0x39)
}

/** U+20E3 COMBINING ENCLOSING KEYCAP. */
const KEYCAP = 0x20e3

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

/** `VIRAMAS`: after these, Indic, Tibetan and Myanmar writing puts a joiner to choose a conjunct form. */
const VIRAMAS: ReadonlySet<number> = new Set([
  0x094d, 0x09cd, 0x0a4d, 0x0acd, 0x0b4d, 0x0bcd, 0x0c4d, 0x0ccd, 0x0d3b, 0x0d3c, 0x0d4d, 0x0dca, 0x0f84, 0x1039,
  0x103a,
])

/** `HANGUL_LEADING`, `HANGUL_VOWELS`: the fillers' places in an old-style syllable. */
const HANGUL_LEADING: readonly (readonly [number, number])[] = [
  [0x1100, 0x115e],
  [0xa960, 0xa97c],
]
const HANGUL_VOWELS: readonly (readonly [number, number])[] = [
  [0x1161, 0x11a7],
  [0xd7b0, 0xd7c6],
]

/** The classes of letter-bound glue {@link misplacedGlue} judges. */
export type GlueClass =
  | 'arabic-zwnj'
  | 'arabic-zwj'
  | 'indic'
  | 'mongolian'
  | 'khmer'
  | 'hangul'
  | 'egyptian'
  | 'duployan'
  | 'other'

/**
 * `WORD_GLUE_MAX`: the most letter-bound glue of one class a single word holds
 * in ordinary writing. Over this, all of that word's glue of that class goes.
 * Classes without an entry are judged by position alone.
 */
export const WORD_GLUE_MAX: Readonly<Partial<Record<GlueClass, number>>> = {
  'arabic-zwnj': 3,
  'arabic-zwj': 1,
  indic: 3,
  mongolian: 2,
  khmer: 1,
  hangul: 1,
}

/**
 * `WORD_RUN_MAX`: the most consecutive words that each carry glue of one of
 * {@link WORD_RUN_CLASSES}. They are rare; a longer run is a train one word
 * at a time, and all of that class's glue in it goes. Persian is not on the
 * list: it writes a ZWNJ in word after word.
 */
export const WORD_RUN_MAX = 3

/** `WORD_RUN_CLASSES`: the glue classes {@link WORD_RUN_MAX} limits. */
export const WORD_RUN_CLASSES: readonly GlueClass[] = ['indic', 'mongolian', 'hangul', 'khmer']

/**
 * `WORD_ENDING_KINDS`: findings whose character a clean replaces with a
 * visible one or keeps. Every other finding counts as part of the word around
 * it, so deleting it never joins two words into one.
 */
const WORD_ENDING_KINDS: ReadonlySet<string> = new Set(['space', 'line-break', 'punct', 'confusable'])

/** `glue_script(cp)`: the script of a letter that binds glue, or null. */
function glueScript(cp: number | undefined): string | null {
  if (cp === undefined || !inRanges(cp, GLUE_SCRIPT_LETTER_RANGES)) return null
  for (const [lo, hi, script] of GLUE_SCRIPT_BLOCKS) if (cp >= lo && cp <= hi) return script
  return null
}

/** `is_joining_mark(cp)`: a combining mark of a joining script that is not itself glue. */
function isJoiningMark(cp: number | undefined): boolean {
  return cp !== undefined && !isGlue(cp) && joiningScript(cp) !== null && glueScript(cp) === null
}

function isVariationSelector(cp: number): boolean {
  return inRanges(cp, VS_EMOJI_RANGES) || inRanges(cp, VS_TEXT_RANGES) || inRanges(cp, VS_SUPPLEMENT_RANGES)
}

function isTag(cp: number): boolean {
  return inRanges(cp, TAG_CHAR_RANGES)
}

/** `SCRIPT_CF[cp]`: the letter block of an Egyptian or Duployan format control. */
function scriptCfBlock(cp: number | undefined): 'egyptian' | 'duployan' | null {
  if (cp === undefined) return null
  if (inRanges(cp, EGYPTIAN_CF_RANGES)) return 'egyptian'
  if (inRanges(cp, DUPLOYAN_CF_RANGES)) return 'duployan'
  return null
}

/** `changes_presentation`: whether VS16 (or VS15) after `base` changes its default presentation. */
function changesPresentation(selector: number, base: number | undefined): boolean {
  if (base === undefined) return false
  return inRanges(base, selector === 0xfe0f ? EMOJI_TEXT_DEFAULT_RANGES : EMOJI_PRESENTATION_RANGES)
}

function isEmojiSelector(cp: number | undefined): cp is number {
  return cp !== undefined && inRanges(cp, VS_EMOJI_RANGES)
}

/**
 * `selector_drops()`: the emoji presentation selectors `strict` removes.
 *
 * A selector stays only when it changes how its base is drawn and every
 * occurrence of that base character in the text has the same presentation.
 * Otherwise presence or absence, base by base, is a bit per emoji, so when
 * one base is drawn two ways all its selectors go and every occurrence falls
 * back to the default (strict only removes, so bare is the one state it can
 * make them agree on). An occurrence followed by a ZWJ and another emoji
 * belongs to an emoji ZWJ sequence and is judged with the copies of that
 * sequence, keyed on the base and the emoji after the ZWJ: a rainbow flag
 * written with and without its VS16 loses the selector from every copy, and
 * rainbow flags written one way throughout keep it whatever the plain white
 * flags beside them do.
 */
export function selectorDrops(cps: readonly number[]): Set<number> {
  const seen = new Map<string, Set<string>>()
  const occurrences = selectorOccurrences(cps)
  for (const { key, how } of occurrences) {
    const states = seen.get(key)
    if (states === undefined) seen.set(key, new Set([how]))
    else states.add(how)
  }
  const out = new Set<number>()
  for (const { key, at } of occurrences) if (at !== null && (seen.get(key)?.size ?? 0) > 1) out.add(at)
  return out
}

/** One emoji base {@link selectorDrops} judges: its key, its selector, its presentation. */
export interface SelectorOccurrence {
  /** `base`, `base ZWJ` inside a ZWJ sequence, or `base KEYCAP` for a keycap. */
  readonly key: string
  /** The selector's index, or null when there is none. */
  readonly at: number | null
  /** `emoji` or `text` when a selector changes the default, else `default`. */
  readonly how: string
}

/** `selector_occurrences()`: every emoji base {@link selectorDrops} judges, in order. */
export function selectorOccurrences(cps: readonly number[]): SelectorOccurrence[] {
  const out: SelectorOccurrence[] = []
  cps.forEach((base, j) => {
    const keycap = isKeycapBase(base)
    if (!keycap && !inRanges(base, EMOJI_TEXT_DEFAULT_RANGES) && !inRanges(base, EMOJI_PRESENTATION_RANGES)) return
    const nxt = cps[j + 1]
    let at: number | null = null
    let how = 'default'
    if (isEmojiSelector(nxt)) {
      at = j + 1
      if (changesPresentation(nxt, base)) how = nxt === 0xfe0f ? 'emoji' : 'text'
    }
    const after = (at ?? j) + 1
    if (keycap) {
      // A keycap is judged with the other keycaps of its digit: "1" with and
      // without VS16 before U+20E3 is a bit per keycap.
      if (cps[after] === KEYCAP) out.push({ key: `${base} ${KEYCAP}`, at, how })
      return
    }
    const follower = cps[after + 1]
    const inSequence = cps[after] === ZWJ && follower !== undefined && isEmojiBase(follower)
    out.push({ key: inSequence ? `${base} ${ZWJ}` : `${base}`, at, how })
  })
  return out
}

/** `is_letter_glue()` for one joiner: a ZWJ or ZWNJ between letters or marks of one joining script. */
export function isLetterJoiner(cps: readonly number[], i: number): boolean {
  const cp = cps[i]
  if (cp !== ZWJ && cp !== ZWNJ) return false
  const prev = cps[i - 1]
  const nxt = cps[i + 1]
  if (prev === undefined || nxt === undefined) return false
  const script = joiningScript(prev)
  return script !== null && script === joiningScript(nxt)
}

/** `HANGUL_LEADING`, `HANGUL_VOWELS`, for the kept-carriers fingerprint. */
export const HANGUL_FILLER_SLOTS: readonly (readonly [number, readonly (readonly [number, number])[]])[] = [
  [0x1160, HANGUL_LEADING],
  [0x115f, HANGUL_VOWELS],
]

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
 * Glue the classifier binds to a letter rather than to an emoji: a joiner
 * whose neighbours are letters or marks of one joining script (a mark counts:
 * the joiner after a vowel sign or a virama is bound too), or any other bound
 * glue that is neither a variation selector nor a tag character.
 */
function isLetterGlue(cps: readonly number[], hit: ScanHit): boolean {
  if (hit.kind !== 'glue' || hit.flag !== '-a') return false
  const cp = hit.cp
  if (isVariationSelector(cp) || isTag(cp)) return false
  if (cp === ZWJ || cp === ZWNJ) {
    const prev = cps[hit.index - 1]
    const nxt = cps[hit.index + 1]
    if (prev === undefined || nxt === undefined) return false
    const script = joiningScript(prev)
    return script !== null && script === joiningScript(nxt)
  }
  return true
}

/** What `strict` removes outright, and the letter-bound glue it judges by place and count. */
export interface StrictCandidates {
  /** Tag characters, variation selectors and bidi marks that go whatever the rest of the text holds. */
  readonly fixed: ReadonlyMap<number, Exclude<StrictCategory, 'glue-density'>>
  /** The codepoint indices, in order, of the glue bound to letters. */
  readonly letterGlue: readonly number[]
}

/** The findings `strict` judges by default: the default clean's walk, with every bidi mark deleted. */
function strictHits(cps: readonly number[]): ScanHit[] {
  return walkHits(cps, DEFAULT_ENABLED_FLAGS, true)
}

/**
 * `strict_candidates()`. `hits` are the findings as the clean judges them
 * ({@link walkHits} under the clean's options); the proxy passes its own to
 * judge an exact field by a cap.
 */
export function strictCandidates(cps: readonly number[], hits: Iterable<ScanHit> = strictHits(cps)): StrictCandidates {
  const flags = rgiFlagTags(cps)
  const mixed = selectorDrops(cps)
  const fixed = new Map<number, Exclude<StrictCategory, 'glue-density'>>()
  const letterGlue: number[] = []
  for (const hit of hits) {
    const cp = hit.cp
    if (isTag(cp)) {
      if (!flags.has(hit.index)) fixed.set(hit.index, 'tag-sequence')
    } else if (isVariationSelector(cp)) {
      const bound = hit.kind === 'glue' && hit.flag === '-a'
      const prev = cps[hit.index - 1]
      const keycapOk = !isKeycapBase(prev) || cps[hit.index + 1] === KEYCAP
      const kept =
        inRanges(cp, VS_EMOJI_RANGES) && bound && changesPresentation(cp, prev) && keycapOk && !mixed.has(hit.index)
      if (!kept) fixed.set(hit.index, 'variation-selector')
    } else if (hit.kind === 'bidi-mark') {
      fixed.set(hit.index, 'bidi-mark')
    } else if (isLetterGlue(cps, hit)) {
      letterGlue.push(hit.index)
    }
  }
  return { fixed, letterGlue }
}

/** `glue_class_name()`: the class of the letter-bound glue at `i`, which {@link WORD_GLUE_MAX} caps per word. */
function glueClassName(cps: readonly number[], i: number): GlueClass {
  const cp = cps[i] ?? 0
  if (cp === ZWJ || cp === ZWNJ) {
    const prev = cps[i - 1]
    const script = prev === undefined ? null : joiningScript(prev)
    if (script === 'arabic') return cp === ZWNJ ? 'arabic-zwnj' : 'arabic-zwj'
    if (script === 'indic' || script === 'south-asian') return 'indic'
    return script === 'khmer' ? 'khmer' : 'mongolian'
  }
  if (inRanges(cp, MONGOLIAN_FVS_RANGES)) return 'mongolian'
  if (inRanges(cp, KHMER_VOWEL_RANGES)) return 'khmer'
  if (inRanges(cp, HANGUL_FILLER_RANGES)) return 'hangul'
  const block = scriptCfBlock(cp)
  return block ?? 'other'
}

/** The base letter before `i`, stepping back over combining marks. */
function baseBefore(cps: readonly number[], i: number): number | undefined {
  let j = i - 1
  while (j >= 0 && isJoiningMark(cps[j])) j -= 1
  return j >= 0 ? cps[j] : undefined
}

function inSpans(cp: number | undefined, spans: readonly (readonly [number, number])[]): boolean {
  return cp !== undefined && spans.some(([lo, hi]) => cp >= lo && cp <= hi)
}

/**
 * `SCRIPT_CF_RUN_MAX`: the most Egyptian or Duployan format controls in a row
 * between two signs. A longer run draws nothing more and can only count.
 */
export const SCRIPT_CF_RUN_MAX = 3

/**
 * `script_cf_runs()`: for every Egyptian or Duployan format control, the
 * indices just outside its run of same-block controls, found in one pass so
 * judging every control of a long run stays linear.
 */
function scriptCfRuns(cps: readonly number[]): Map<number, readonly [number, number]> {
  const out = new Map<number, readonly [number, number]>()
  let i = 0
  while (i < cps.length) {
    const block = scriptCfBlock(cps[i])
    if (block === null) {
      i += 1
      continue
    }
    let k = i
    while (k < cps.length && scriptCfBlock(cps[k]) === block) k += 1
    const bounds = [i - 1, k] as const
    for (let j = i; j < k; j += 1) out.set(j, bounds)
    i = k
  }
  return out
}

/** `glue_in_place()`: whether the letter-bound glue at `i` stands where its script puts glue. */
function glueInPlace(cps: readonly number[], i: number, cfRuns: ReadonlyMap<number, readonly [number, number]>): boolean {
  const cp = cps[i] ?? 0
  const prev = cps[i - 1]
  const nxt = cps[i + 1]
  const block = scriptCfBlock(cp)
  if (block !== null) {
    const [j, k] = cfRuns.get(i) ?? [i - 1, i + 1]
    const before = cps[j]
    const after = cps[k]
    return (
      k - j - 1 <= SCRIPT_CF_RUN_MAX &&
      before !== undefined &&
      isLetterIn(before, block) &&
      after !== undefined &&
      isLetterIn(after, block)
    )
  }
  // Glue beside glue: doubled, or leaning on a selector or an inherent vowel
  // that may itself go. No spelling needs it.
  if ((prev !== undefined && isGlue(prev)) || (nxt !== undefined && isGlue(nxt))) return false
  const cls = glueClassName(cps, i)
  if (cls === 'arabic-zwnj' || cls === 'arabic-zwj') {
    return glueScript(baseBefore(cps, i)) === 'arabic' && glueScript(nxt) === 'arabic'
  }
  if (cls === 'indic') {
    const script = prev === undefined ? null : joiningScript(prev)
    const afterVirama = prev !== undefined && VIRAMAS.has(prev) && glueScript(nxt) === script
    const beforeVirama = cp === ZWJ && glueScript(prev) === script && nxt !== undefined && VIRAMAS.has(nxt)
    return afterVirama || beforeVirama
  }
  if (inRanges(cp, MONGOLIAN_FVS_RANGES)) return glueScript(prev) === 'mongolian'
  if (inRanges(cp, KHMER_VOWEL_RANGES)) return glueScript(baseBefore(cps, i)) === 'khmer'
  if (cp === 0x115f) return inSpans(nxt, HANGUL_VOWELS)
  if (cp === 0x1160) return inSpans(prev, HANGUL_LEADING)
  // A Khmer or Mongolian joiner between two letters or marks of its script.
  return true
}

/** The letter-bound glue of one class in one word. */
interface WordGlue {
  readonly word: number
  readonly cls: GlueClass
  readonly where: number[]
}

/**
 * `misplaced_glue()`: the letter-bound glue `strict` removes, in index order.
 *
 * Letter-bound glue is judged by what ordinary writing does with it, not by
 * how much of it there is: glue outside the place its script gives it goes
 * (read on the raw neighbours, stepping back over combining marks; glue beside
 * glue never has a place); a word holding more of one class than
 * {@link WORD_GLUE_MAX} allows loses all of it, and so do Indic joiners in
 * more than {@link WORD_RUN_MAX} consecutive words (Mongolian selectors,
 * Hangul fillers and Khmer inherent vowels too), and a word whose letters come
 * from several glue scripts loses all its glue; and Arabic script does not
 * alternate (a word holding ZWJ and ZWNJ loses both, and a text with any
 * letter-bound Arabic-script ZWNJ loses every letter-bound Arabic-script ZWJ).
 * A word is a run of letters and marks of the glue scripts, with every
 * character a clean can delete counted as part of it.
 *
 * What it leaves: a message written as the presence or absence of ZWNJ where
 * Persian puts one, or one joiner per word after a virama, reads as ordinary
 * writing to it; `aggressive` removes those, and `decode` reads any train of
 * ZWJ and ZWNJ, so verify reports one spelled in both. Linear, and idempotent
 * over the clean: each condition only tightens as glue goes.
 */
export function misplacedGlue(
  cps: readonly number[],
  letterGlue: readonly number[],
  hits: Iterable<ScanHit> = strictHits(cps),
): number[] {
  if (letterGlue.length === 0) return []
  const deletable = new Set<number>()
  for (const hit of hits) if (!WORD_ENDING_KINDS.has(hit.kind)) deletable.add(hit.index)
  // Words are numbered as if every character a clean can delete were already
  // gone: such a character neither starts a word nor ends one, so a word made
  // only of them is no word, and deleting it changes no number.
  const word: number[] = []
  const scripts = new Map<number, Set<string>>()
  let current = 0
  let inWord = false
  cps.forEach((cp, i) => {
    if (joiningScript(cp) !== null || glueScript(cp) !== null) {
      if (!inWord) current += 1
      inWord = true
    } else if (!deletable.has(i)) {
      inWord = false
    }
    word.push(inWord ? current : 0)
    const script = glueScript(cp)
    if (script !== null && inWord) {
      const seen = scripts.get(current)
      if (seen === undefined) scripts.set(current, new Set([script]))
      else seen.add(script)
    }
  })
  const cfRuns = scriptCfRuns(cps)
  const judged = new Map<number, boolean>()
  const perWord = new Map<string, WordGlue>()
  let arabicZwnj = false
  for (const index of letterGlue) {
    const cls = glueClassName(cps, index)
    const w = word[index] ?? 0
    judged.set(index, glueInPlace(cps, index, cfRuns))
    const key = `${w} ${cls}`
    const entry = perWord.get(key)
    if (entry === undefined) perWord.set(key, { word: w, cls, where: [index] })
    else entry.where.push(index)
    if (cls === 'arabic-zwnj') arabicZwnj = true
  }
  const out = new Set<number>()
  for (const { word: w, cls, where } of perWord.values()) {
    const cap = WORD_GLUE_MAX[cls]
    const overCap = cap !== undefined && where.length > cap
    const alternates =
      (cls === 'arabic-zwj' && (arabicZwnj || perWord.has(`${w} arabic-zwnj`))) ||
      (cls === 'arabic-zwnj' && perWord.has(`${w} arabic-zwj`))
    if (overCap || alternates) for (const index of where) out.add(index)
  }
  for (const cls of WORD_RUN_CLASSES) {
    const carrying = [...perWord.values()].filter((entry) => entry.cls === cls).sort((x, y) => x.word - y.word)
    let run: WordGlue[] = []
    for (const entry of [...carrying, null]) {
      const last = run[run.length - 1]
      if (last !== undefined && (entry === null || entry.word !== last.word + 1)) {
        if (run.length > WORD_RUN_MAX) for (const member of run) for (const index of member.where) out.add(index)
        run = []
      }
      if (entry !== null) run.push(entry)
    }
  }
  for (const [index, placed] of judged) {
    if (!placed || (scripts.get(word[index] ?? 0)?.size ?? 0) > 1) out.add(index)
  }
  return [...out].sort((a, b) => a - b)
}

/**
 * `strip_invisible.strict_drops()`: every character `strict` removes, by
 * codepoint index, in index order. Every index is a finding (glue or a bidi
 * mark). `hits` are the findings as the clean judges them (see
 * {@link strictCandidates}).
 */
export function strictDrops(cps: readonly number[], hits: Iterable<ScanHit> = strictHits(cps)): Map<number, StrictCategory> {
  const ordered = [...hits]
  const { fixed, letterGlue } = strictCandidates(cps, ordered)
  const misplaced = new Set(misplacedGlue(cps, letterGlue, ordered))
  const out = new Map<number, StrictCategory>()
  for (const hit of ordered) {
    const category = fixed.get(hit.index)
    if (category !== undefined) out.set(hit.index, category)
    else if (misplaced.has(hit.index)) out.set(hit.index, 'glue-density')
  }
  return out
}

/** {@link strictDrops} of a string. */
export function strictDropsOf(text: string): Map<number, StrictCategory> {
  return strictDrops(toCodePoints(text))
}
