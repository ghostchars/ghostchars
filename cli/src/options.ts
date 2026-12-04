/**
 * The fourteen cleaning switches, the four bars, and the one fixed order in
 * which a command turns them into a {@link CleanOptions} object.
 *
 * WHY A BAR AT ALL. Fourteen booleans are a fine interface for a person who has
 * read the README and a terrible one for an agent, which will pick a plausible
 * subset and be quietly wrong. A bar is one word with a documented meaning:
 * `default` for characters nobody chose, `strict` for the same plus what the
 * default keeps as load-bearing when it could be carrying a message, `text`
 * for the typography of prose a person reads, `max` for everything including
 * passes that rewrite letters.
 *
 * WHY OPTIONS CAN ONLY BE TURNED ON. `strip_invisible.py` has no `--no-punct`,
 * so neither do we. Subtracting from a bar would also make the resolution order
 * observable in a way nobody could predict from the command line.
 */
import {
  CLEAN_OPTION_KEYS,
  removalPlan,
  DEFAULT_OPTIONS,
  MAX_OPTIONS,
  type CleanOptionKey,
  type CleanOptions,
  type PlanEntry,
} from '@ghostchars/engine'

import { UsageError } from './exit.js'
import * as strings from './strings.js'

export { CLEAN_OPTION_KEYS }
export type { CleanOptionKey, CleanOptions }

/**
 * How hard to clean, as one word. `strict` sits right after `default` because
 * it is the default plus one switch, and before `text` and `max`, which change
 * visible characters.
 */
export const BARS = ['default', 'strict', 'text', 'max'] as const
export type Bar = (typeof BARS)[number]

/**
 * The bars a gate may hold a file to.
 *
 * `strict` is a gate bar: every character it removes has a finding behind it,
 * so the findings-count measure and the pins mean the same thing under it.
 * `max` is deliberately absent, in the CLI and in MCP alike: it folds
 * look-alike letters and applies NFKC, which condemns legitimate Cyrillic,
 * Greek and emoji content. A gate that fails out of the box on a repository's
 * real content gets deleted by the people who installed it.
 */
export const GATE_BARS = ['default', 'strict', 'text'] as const
export type GateBar = (typeof GATE_BARS)[number]

export function isBar(value: string): value is Bar {
  return BARS.some((bar) => bar === value)
}

export function isGateBar(value: string): value is GateBar {
  return GATE_BARS.some((bar) => bar === value)
}

/** The CLI spelling of each option, identical to the Python reference CLI. */
export interface OptionFlagSpec {
  readonly key: CleanOptionKey
  readonly long: string
  readonly short?: string
}

/**
 * The fourteen, in the order `strip_invisible.py` documents them. `--help` prints
 * them in this order and `help --json` lists them in this order, so the two
 * tools describe themselves the same way.
 */
export const OPTION_FLAGS: readonly OptionFlagSpec[] = [
  { key: 'aggressive', long: '--aggressive', short: 'a' },
  { key: 'spaces', long: '--spaces', short: 's' },
  { key: 'newlines', long: '--newlines', short: 'n' },
  { key: 'bidi', long: '--bidi' },
  { key: 'controls', long: '--controls' },
  { key: 'pua', long: '--pua' },
  { key: 'punct', long: '--punct' },
  { key: 'confusables', long: '--confusables' },
  { key: 'nfc', long: '--nfc' },
  { key: 'nfkc', long: '--nfkc' },
  { key: 'gutters', long: '--gutters' },
  { key: 'trailing', long: '--trailing' },
  { key: 'collapse', long: '--collapse' },
  { key: 'strict', long: '--strict' },
]

/** `text` is exactly `-s --punct`, the bar this repository enforces on itself. */
const TEXT_BAR_KEYS: readonly CleanOptionKey[] = ['spaces', 'punct']

/**
 * The option set a bar starts from.
 *
 * `max` does not set `strict`: `--aggressive` and `--bidi` already remove
 * everything strict would, so under `max` strict is covered rather than on.
 */
export function optionsForBar(bar: Bar): CleanOptions {
  if (bar === 'max') return { ...MAX_OPTIONS }
  const options: CleanOptions = { ...DEFAULT_OPTIONS }
  if (bar === 'text') for (const key of TEXT_BAR_KEYS) options[key] = true
  if (bar === 'strict') options.strict = true
  return options
}

/** What a command read off the command line, before any of it is resolved. */
export interface OptionSelection {
  /** `--bar`, already validated. Defaults to `default` when absent. */
  readonly bar?: Bar
  /** `--max`, the alias for the twelve-option set. */
  readonly max?: boolean
  /** Every option flag the user actually typed. */
  readonly explicit: readonly CleanOptionKey[]
}

/**
 * THE RESOLUTION ORDER, fixed and documented so it is always predictable:
 *
 * 1. start from all fourteen off;
 * 2. apply the bar (`default` changes nothing, `strict` sets strict, `text`
 *    sets spaces and punct, `max` sets the twelve);
 * 3. apply `--max` if given (the same twelve; `nfc` stays off because `nfkc`
 *    supersedes it, matching Python's `apply_max()` and its `if/elif` pre-pass);
 * 4. apply each explicit boolean flag, which can only turn an option ON.
 *
 * So `--bar max --punct` is `max`, and `--bar text --collapse` is
 * `-s --punct --collapse`.
 */
export function resolveCleanOptions(selection: OptionSelection): CleanOptions {
  const options = optionsForBar(selection.bar ?? 'default')
  if (selection.max === true) {
    for (const key of CLEAN_OPTION_KEYS) if (MAX_OPTIONS[key]) options[key] = true
  }
  for (const key of selection.explicit) options[key] = true
  return options
}

/**
 * The ON option names, sorted, which is the shape `golden.json` uses for a
 * combo. A combo id and a CLI invocation then describe themselves identically.
 */
export function optionNames(options: CleanOptions): CleanOptionKey[] {
  return CLEAN_OPTION_KEYS.filter((key) => options[key]).sort()
}

/** Anything that can answer "was this flag given, and with what value". */
export interface FlagReader {
  bool(name: string): boolean
  string(name: string): string | undefined
}

/** Every option flag the user typed, in {@link OPTION_FLAGS} order. */
export function explicitOptionKeys(values: FlagReader): CleanOptionKey[] {
  return OPTION_FLAGS.filter((spec) => values.bool(spec.long)).map((spec) => spec.key)
}

/** `--bar` for `clean`, `inspect` and `report`: all three bars are legal. */
export function readBar(values: FlagReader, fallback: Bar = 'default'): Bar {
  const raw = values.string('--bar')
  if (raw === undefined) return fallback
  if (!isBar(raw)) throw new UsageError(strings.errBadBar(raw))
  return raw
}

/** `--bar` for `check`: `default` and `text` only, and the message says why. */
export function readGateBar(values: FlagReader, fallback: GateBar = 'default'): GateBar {
  const raw = values.string('--bar')
  if (raw === undefined) return fallback
  if (!isGateBar(raw)) throw new UsageError(strings.errBadGateBar(raw))
  return raw
}

/** The whole option resolution for a text command, in one call. */
export function readCleanOptions(values: FlagReader, bar: Bar): CleanOptions {
  return resolveCleanOptions({
    bar,
    max: values.bool('--max'),
    explicit: explicitOptionKeys(values),
  })
}

/** The CLI spelling of each option key, `--collapse` for `collapse`. */
export function flagsFor(keys: readonly CleanOptionKey[]): string[] {
  return keys.map((key) => OPTION_FLAGS.find((spec) => spec.key === key)?.long ?? `--${key}`)
}

/**
 * The removal plan for a text, or nothing at all when it cannot have one.
 *
 * `removalPlan` starts with a clean and a decode of the whole text even when
 * nothing is hidden in it. A text with no payload and no finding (no
 * character a clean could touch, so nothing it could leave and nothing it
 * could make a message of) skips that: `reasons` is what the caller already
 * counted, payloads and findings together.
 */
export function planFor(text: string, options: CleanOptions, reasons: number): PlanEntry[] {
  return reasons === 0 ? [] : removalPlan(text, options)
}

/**
 * The options a plan turns on, as one set in {@link CLEAN_OPTION_KEYS} order:
 * the union of every entry's keys. Entries without keys add nothing.
 */
export function planKeys(plan: readonly PlanEntry[]): CleanOptionKey[] {
  const wanted = new Set<CleanOptionKey>()
  for (const entry of plan) for (const key of entry.keys ?? []) wanted.add(key)
  return CLEAN_OPTION_KEYS.filter((key) => wanted.has(key))
}

/** `options` with `keys` turned on as well. Options can still only be turned on. */
export function withKeys(options: CleanOptions, keys: readonly CleanOptionKey[]): CleanOptions {
  const next: CleanOptions = { ...options }
  for (const key of keys) next[key] = true
  return next
}
