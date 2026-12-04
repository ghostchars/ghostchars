/**
 * `decode_payloads.removal_plan()` and `verify_clean()`: what a clean leaves of
 * a hidden payload, decided by cleaning and decoding, never by a table alone.
 *
 * ```ts
 * removalPlan(text)                 // [{ payload, keys: ['collapse'], reason: null }]
 * removalPlan(text, { collapse: true })   // []
 * verifyClean(text).nothingReadable // false: the doubled spaces still read
 * ```
 *
 * The Python docstrings are the specification. Parity is a test:
 * `__tests__/plan.test.ts` replays the `plan` and `verify` sections of the
 * golden fixture.
 */
import { clean, cleanText, resolveOptions } from './clean'
import { decode } from './decode'
import type { Payload, PayloadScheme } from './decode'
import { CLEAN_OPTION_KEYS } from './types'
import type { CleanOptionKey, CleanOptions, CleanResult } from './types'

/**
 * Why {@link removalPlan} offers no options for a payload.
 *
 * - `canary`: a canary mark, which the text's owner put there to trace a leak.
 *   The plan never offers to remove one (see {@link removalPlan}).
 * - `no-option`: nothing in the option space removes it.
 */
export const PLAN_REASONS = ['canary', 'no-option'] as const

export type PlanReason = (typeof PLAN_REASONS)[number]

/** One payload that survives a clean, or that the clean made, and what removes it. */
export interface PlanEntry {
  /**
   * The payload as {@link decode} reports it, located in the text the caller
   * passed, or in the cleaned text when `created` is true.
   */
  readonly payload: Payload
  /**
   * The options to turn on, on top of the ones already on, in
   * {@link CLEAN_OPTION_KEYS} order; `null` when none removes it.
   */
  readonly keys: readonly CleanOptionKey[] | null
  /** Set exactly when `keys` is `null`. */
  readonly reason: PlanReason | null
  /**
   * True for a message the clean itself made, which was not in the input:
   * deleting a ZERO WIDTH SPACE between two spaces leaves a double space. Its
   * `payload` is located in the cleaned text. Always set by {@link removalPlan};
   * optional so an entry built by hand without it reads as an input payload.
   */
  readonly created?: boolean
}

/** What {@link verifyClean} returns. */
export interface VerifiedClean {
  /** The clean itself, exactly as {@link clean} returns it. */
  readonly result: CleanResult
  /** {@link decode} of the cleaned text, located in it. */
  readonly remaining: readonly Payload[]
  /** No remaining payload has a readable message. A fingerprint does not count. */
  readonly nothingReadable: boolean
}

/** Schemes whose carriers sit next to each other: a record that survives keeps its bytes. */
const RUN_SCHEMES: ReadonlySet<PayloadScheme> = new Set(['tag-ascii', 'variation-selector', 'zero-width-binary', 'canary'])

/** `SCHEME_OPTIONS`: the options tried first for a scheme, gentlest first, one set at a time. */
const SCHEME_OPTIONS: Readonly<Partial<Record<PayloadScheme, readonly (readonly CleanOptionKey[])[]>>> = {
  'tag-ascii': [['strict'], ['aggressive']],
  'variation-selector': [['strict'], ['aggressive']],
  'zero-width-binary': [['strict'], ['aggressive']],
  'bidi-mark-binary': [['strict'], ['bidi']],
  'trailing-whitespace': [['trailing']],
  'space-nbsp-binary': [['spaces'], ['nfkc']],
  'double-space-binary': [['collapse']],
  'apostrophe-binary': [['punct']],
  'normalization-binary': [['nfc'], ['nfkc']],
  homoglyph: [['confusables']],
  'kept-carriers': [['strict'], ['aggressive']],
}

/**
 * `GENTLE_ORDER`: every option from the gentlest to the most destructive. A
 * plan built from the whole option space drops options in the reverse order.
 */
export const GENTLE_ORDER: readonly CleanOptionKey[] = [
  'strict',
  'trailing',
  'collapse',
  'spaces',
  'punct',
  'nfc',
  'confusables',
  'newlines',
  'controls',
  'gutters',
  'pua',
  'bidi',
  'nfkc',
  'aggressive',
]

/**
 * How many distinct option sets one plan may clean and decode the text under,
 * the current one included. Each is one clean and one decode of the whole
 * text, so the cap keeps a plan linear in the length of the text.
 */
export const MAX_PLAN_CLEANS = 32

/** `payload_identity()`: a run scheme by its bytes, a scattered scheme by its channel. */
function identity(payload: Payload): string {
  if (RUN_SCHEMES.has(payload.scheme)) {
    return JSON.stringify([payload.scheme, payload.text, payload.hex, payload.bits])
  }
  return JSON.stringify([payload.scheme])
}

/** A set of option keys as one cache key, in {@link CLEAN_OPTION_KEYS} order. */
function setKey(keys: ReadonlySet<CleanOptionKey>): string {
  return CLEAN_OPTION_KEYS.filter((key) => keys.has(key)).join(' ')
}

/**
 * For each payload that survives a clean under `options`, what removes it.
 *
 * Returns one {@link PlanEntry} per payload {@link decode} finds in `text`
 * that it still finds, by the same identity, in the cleaned text, in decode
 * order. A payload the clean removes is not listed. A run scheme (tag
 * characters, variation selectors, a zero-width run, a canary) is matched by
 * its bytes; a scattered scheme holds at most one record per text, so any
 * record of it means its channel still carries something.
 *
 * `keys` are found by trying them: the scheme's own options first, one set at
 * a time (`strict` before `aggressive`, `spaces` before `nfkc`, `nfc` before
 * `nfkc`), and failing those every option not already on, narrowed by dropping
 * options from the most destructive down while the payload stays gone. Every
 * set returned was cleaned and decoded and the payload was gone. A set from
 * the first stage is the gentlest single option that works; one from the
 * second is irreducible (no option in it can go), not necessarily the
 * smallest. At most {@link MAX_PLAN_CLEANS} option sets are tried per call; a
 * payload whose narrowing reaches the cap keeps the larger set it had, which
 * still removes it.
 *
 * A clean can also MAKE a message the input did not hold: deleting a ZERO
 * WIDTH SPACE between two spaces leaves a double space, and a pattern of
 * those reads as text. Every record decoded from the cleaned text with a
 * readable message and an identity no input payload has follows the input's
 * own entries, with `created: true` and its payload located in the cleaned
 * text; its keys are found the same way.
 *
 * Canary marks: a canary is a mark the text's owner put there to trace a
 * leak, not a message aimed at the reader, so the plan never offers options
 * to remove one; a canary that survived would be listed with `keys: null` and
 * `reason: 'canary'`. In practice none survives: its carriers are ZERO WIDTH
 * SPACE and ZERO WIDTH NON-JOINER beside whitespace, which every clean
 * removes, so a canary is simply absent from the plan.
 */
export function removalPlan(text: string, options: Partial<CleanOptions> = {}): PlanEntry[] {
  const resolved = resolveOptions(options)
  const on = new Set(CLEAN_OPTION_KEYS.filter((key) => resolved[key]))
  const cache = new Map<string, ReadonlySet<string>>()

  const leftAfter = (extra: ReadonlySet<CleanOptionKey>): ReadonlySet<string> | null => {
    const key = setKey(extra)
    const cached = cache.get(key)
    if (cached !== undefined) return cached
    if (cache.size >= MAX_PLAN_CLEANS) return null
    const next: CleanOptions = { ...resolved }
    for (const option of extra) next[option] = true
    const left = new Set(decode(cleanText(text, next)).map(identity))
    cache.set(key, left)
    return left
  }

  const removes = (extra: ReadonlySet<CleanOptionKey>, id: string): boolean => {
    const left = leftAfter(extra)
    return left !== null && !left.has(id)
  }

  const search = (payload: Payload): ReadonlySet<CleanOptionKey> | null => {
    const id = identity(payload)
    for (const keys of SCHEME_OPTIONS[payload.scheme] ?? []) {
      const extra = new Set(keys.filter((key) => !on.has(key)))
      if (extra.size > 0 && removes(extra, id)) return extra
    }
    let extra = new Set(CLEAN_OPTION_KEYS.filter((key) => !on.has(key)))
    if (extra.size === 0 || !removes(extra, id)) return null
    for (const key of [...GENTLE_ORDER].reverse()) {
      if (!extra.has(key) || extra.size <= 1) continue
      const trial = new Set(extra)
      trial.delete(key)
      if (removes(trial, id)) extra = trial
    }
    return extra
  }

  const left = decode(cleanText(text, resolved))
  cache.set(setKey(new Set()), new Set(left.map(identity)))
  const baseline = cache.get(setKey(new Set())) ?? new Set<string>()

  const entry = (payload: Payload, created: boolean): PlanEntry => {
    if (payload.scheme === 'canary') return { payload, keys: null, reason: 'canary', created }
    const extra = search(payload)
    return extra === null
      ? { payload, keys: null, reason: 'no-option', created }
      : { payload, keys: CLEAN_OPTION_KEYS.filter((key) => extra.has(key)), reason: null, created }
  }

  const plan: PlanEntry[] = []
  const found = decode(text)
  for (const payload of found) if (baseline.has(identity(payload))) plan.push(entry(payload, false))
  const had = new Set(found.map(identity))
  for (const payload of left) {
    if (payload.confidence !== 'decoded' || had.has(identity(payload))) continue
    had.add(identity(payload))
    plan.push(entry(payload, true))
  }
  return plan
}

/**
 * Clean `text` under `options`, then decode the result.
 *
 * `remaining` is located in the cleaned text. A fingerprint (a pattern with no
 * readable message) is listed in `remaining` and leaves `nothingReadable`
 * true; a decoded record makes it false. Ordinary prose does not read as a
 * message: the visible channels yield a record only when their bits pass the
 * decoder's plausibility rules, so the double space after a sentence or a
 * curly apostrophe here and there decodes to nothing.
 */
export function verifyClean(text: string, options: Partial<CleanOptions> = {}): VerifiedClean {
  const result = clean(text, options)
  const remaining = decode(result.text)
  return { result, remaining, nothingReadable: remaining.every((payload) => payload.confidence !== 'decoded') }
}
