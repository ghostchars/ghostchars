/**
 * `strict`: the TypeScript port against `strip_invisible.strict_drops()` and
 * the Python's `--strict` clean.
 *
 * The parity half replays the `strict` section of the golden fixture: the
 * attacks and the legitimate text of `tests/test_strict_plan.py`, and the drops
 * of every text fixture. The behaviour half checks what the fixture cannot:
 * finding actions under `strict`, the emoji tables against this runtime's own
 * Unicode data, and linear time on a megabyte.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { clean, cleanText, DEFAULT_OPTIONS, MAX_OPTIONS, scan, STRICT_CATEGORIES, strictDrops, toCodePoints } from '../index'
import { EMOJI_PRESENTATION_RANGES, EMOJI_TEXT_DEFAULT_RANGES, inRanges, isEmojiBase } from '../tables'

const DROPS = z.array(z.tuple([z.number().int().nonnegative(), z.enum(STRICT_CATEGORIES)]))

const GOLDEN_SCHEMA = z.object({
  meta: z.object({ counts: z.object({ strict: z.number().int() }) }),
  text: z.array(z.object({ id: z.string(), text: z.string() })),
  strict: z.object({
    cases: z.array(z.object({ id: z.string(), note: z.string(), text: z.string(), drops: DROPS, cleaned: z.string() })),
    text: z.record(z.string(), DROPS),
    fuzz: z.array(z.object({ text: z.string(), drops: DROPS, cleaned: z.string() })),
  }),
})

const goldenPath = fileURLToPath(new URL('../__fixtures__/golden.json', import.meta.url))
const golden = GOLDEN_SCHEMA.parse(JSON.parse(readFileSync(goldenPath, 'utf8')))

const U = (...cps: number[]): string => String.fromCodePoint(...cps)
const bits = (s: string): string => [...new TextEncoder().encode(s)].map((b) => b.toString(2).padStart(8, '0')).join('')
const BEH = 0x628
const arabicJoiners = (s: string): string => `${[...bits(s)].map((b) => U(BEH, b === '0' ? 0x200c : 0x200d)).join('')}${U(BEH)}`

describe('strictDrops() == python strict_drops()', () => {
  it('carries the case count its metadata claims', () => {
    expect(golden.strict.cases).toHaveLength(golden.meta.counts.strict)
    expect(Object.keys(golden.strict.text)).toHaveLength(golden.text.length)
  })

  it.each(golden.strict.cases)('case $id: $note', (fixture) => {
    expect([...strictDrops(toCodePoints(fixture.text))]).toEqual(fixture.drops)
    expect(cleanText(fixture.text, { strict: true })).toBe(fixture.cleaned)
  })

  it.each(golden.text)('text fixture $id', (fixture) => {
    expect([...strictDrops(toCodePoints(fixture.text))]).toEqual(golden.strict.text[fixture.id])
  })

  it.each(golden.strict.fuzz.map((fixture, n) => ({ ...fixture, n })))('fuzz case $n', (fixture) => {
    expect([...strictDrops(toCodePoints(fixture.text))]).toEqual(fixture.drops)
    expect(cleanText(fixture.text, { strict: true })).toBe(fixture.cleaned)
  })

  it('covers every category', () => {
    const seen = new Set(golden.strict.cases.flatMap((c) => c.drops.map(([, category]) => category)))
    expect([...seen].sort()).toEqual([...STRICT_CATEGORIES].sort())
  })
})

describe('strict in clean()', () => {
  it('is off by default and in MAX_OPTIONS, and --max still removes all of it', () => {
    expect(DEFAULT_OPTIONS.strict).toBe(false)
    expect(MAX_OPTIONS.strict).toBe(false)
    for (const fixture of golden.strict.cases) {
      expect(cleanText(cleanText(fixture.text, { strict: true }), MAX_OPTIONS)).toBe(cleanText(fixture.text, MAX_OPTIONS))
    }
  })

  it('turns a kept-load-bearing finding it removes into removed, and leaves the rest alone', () => {
    const text = `${U(0x5d0, 0x200f, 0x5d1)} ${arabicJoiners('hi')} ${U(0x2764, 0xfe0f)}`
    const plain = clean(text)
    const strict = clean(text, { strict: true })
    const drops = strictDrops(toCodePoints(text))
    expect(drops.size).toBe(17)
    for (const [i, finding] of strict.findings.entries()) {
      const before = plain.findings[i]
      expect(finding.flag).toBe(before?.flag)
      if (drops.has(finding.index)) {
        expect(before?.action).toBe('kept-load-bearing')
        expect(finding.action).toBe('removed')
      } else {
        expect(finding.action).toBe(before?.action)
      }
    }
    expect(strict.summary.removed - plain.summary.removed).toBe(17)
    expect(strict.text).toBe(`${U(0x5d0, 0x5d1)} ${U(BEH).repeat(17)} ${U(0x2764, 0xfe0f)}`)
  })

  it('accepts the hits a caller already has', () => {
    const cps = toCodePoints(arabicJoiners('hi'))
    expect(strictDrops(cps, scan(cps))).toEqual(strictDrops(cps))
  })
})

/** The characters strict judges, as `tests/test_strict_plan.py` fuzzes them. */
const FUZZ_PIECES: readonly string[] = [
  '\u{628}', '\u{64E}', '\u{200D}', '\u{200C}', '\u{200B}', '\u{200F}', '\u{200E}', ' ', '\u{915}', '\u{94D}',
  '\u{1820}', '\u{180B}', '\u{180C}', '\u{1780}', '\u{17B4}', '\u{17D2}', '\u{1100}', '\u{1161}', '\u{115F}',
  '\u{1160}', '\u{13000}', '\u{13430}', '\u{1F468}', '\u{FE0F}', '\u{FE0E}', '7', '\u{20E3}', '\u{E0061}',
  '\u{1F3F4}', '\u{E007F}', 'a', '\u{A0}', '\u{7}', '\u{2764}', '\u{6CC}', '\u{645}', '\n', '\t', '\u{2014}',
  '\u{430}', ' \u{200B} ', '\u{AD}', '\u{2060}', '\u{34F}', '\u{E0020}', '\u{180F}', '1\u{20E3}',
]

/** A small deterministic generator, so a failure names a reproducible input. */
function lcg(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state / 0x1_0000_0000
  }
}

/** Default_Ignorable_Code_Point in Unicode 16.0 (DerivedCoreProperties.txt). */
const DEFAULT_IGNORABLE: readonly (readonly [number, number])[] = [
  [0x00ad, 0x00ad], [0x034f, 0x034f], [0x061c, 0x061c], [0x115f, 0x1160], [0x17b4, 0x17b5],
  [0x180b, 0x180f], [0x200b, 0x200f], [0x202a, 0x202e], [0x2060, 0x206f], [0x3164, 0x3164],
  [0xfe00, 0xfe0f], [0xfeff, 0xfeff], [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0x1bca0, 0x1bca3],
  [0x1d173, 0x1d17a], [0xe0000, 0xe0fff],
]

describe('every default-ignorable codepoint', () => {
  it('has a finding, so a new one cannot pass every clean silently', () => {
    const missing: string[] = []
    for (const [lo, hi] of DEFAULT_IGNORABLE) {
      for (let cp = lo; cp <= hi; cp += 1) {
        if (scan(toCodePoints(`a${String.fromCodePoint(cp)}b`)).length === 0) missing.push(cp.toString(16))
      }
    }
    expect(missing).toEqual([])
  })
})

describe('strict is idempotent', () => {
  const optionSets = [
    { strict: true },
    { strict: true, controls: true },
    { strict: true, bidi: true },
    { strict: true, spaces: true, collapse: true, trailing: true },
    { strict: true, punct: true, confusables: true },
  ]
  it.each(optionSets.map((options) => ({ options, name: Object.keys(options).join('+') })))(
    'cleaning twice equals cleaning once under $name',
    ({ options }) => {
      const next = lcg(7)
      const bad: string[] = []
      for (let n = 0; n < 3000; n += 1) {
        const length = 1 + Math.floor(next() * 14)
        let text = ''
        for (let k = 0; k < length; k += 1) text += FUZZ_PIECES[Math.floor(next() * FUZZ_PIECES.length)] ?? ''
        const once = cleanText(text, options)
        if (cleanText(once, options) !== once) bad.push(JSON.stringify(text))
      }
      expect(bad.slice(0, 3)).toEqual([])
    },
  )
})

describe('the emoji presentation tables', () => {
  it("agree with this runtime's Unicode data on every emoji base Unicode 16 assigned", () => {
    // A newer runtime knows emoji Unicode 16 had not assigned; those may be
    // missing from the tables, nothing else may differ.
    const emoji = /^\p{Emoji}$/u
    const presentation = /^\p{Emoji_Presentation}$/u
    const ranges: [number, number][] = [
      [0x23, 0x39],
      [0xa9, 0xae],
      [0x2122, 0x2122],
      [0x2190, 0x27bf],
      [0x2b00, 0x2bff],
      [0x3030, 0x3299],
      [0x1f000, 0x1faff],
    ]
    for (const [lo, hi] of ranges) {
      for (let cp = lo; cp <= hi; cp += 1) {
        if (!isEmojiBase(cp)) continue
        const ch = String.fromCodePoint(cp)
        const isText = inRanges(cp, EMOJI_TEXT_DEFAULT_RANGES)
        const isPresentation = inRanges(cp, EMOJI_PRESENTATION_RANGES)
        if (isText) expect(emoji.test(ch) && !presentation.test(ch), ch).toBe(true)
        if (isPresentation) expect(presentation.test(ch), ch).toBe(true)
        if (!isText && !isPresentation) expect(presentation.test(ch) || !emoji.test(ch), ch).toBe(true)
      }
    }
  })
})

describe('linear time', () => {
  const runs: readonly (readonly [string, string])[] = [
    ['Egyptian format controls', `\u{13000}${'\u{13430}'.repeat(500_000)}\u{13001}`],
    ['Duployan format controls', `\u{1BC00}${'\u{1BCA0}'.repeat(500_000)}\u{1BC01}`],
    ['ZWJ', `\u{628}${'\u{200D}'.repeat(500_000)}\u{628}`],
    ['ZWNJ', `\u{628}${'\u{200C}'.repeat(500_000)}\u{628}`],
    ['Mongolian selectors', `\u{1820}${'\u{180B}'.repeat(500_000)}`],
    ['Khmer inherent vowels', `\u{1780}${'\u{17B4}'.repeat(500_000)}`],
    ['Hangul fillers', `\u{1100}${'\u{1160}'.repeat(500_000)}`],
    ['a 1 MB word', '\u{628}\u{628}\u{200C}'.repeat(350_000)],
  ]
  it.each(runs)('cleans a run of %s in under 8 s, glue gone', (_name, text) => {
    const started = performance.now()
    const cleaned = cleanText(text, { strict: true })
    expect(performance.now() - started).toBeLessThan(8000)
    expect(cleaned).not.toMatch(/[\u{200C}\u{200D}\u{180B}\u{17B4}\u{1160}\u{13430}\u{1BCA0}]/u)
  }, 20_000)

  it('judges and cleans a megabyte of joiner trains in under 8 s', () => {
    const persian = '\u{645}\u{6CC}\u{200C}\u{62E}\u{648}\u{627}\u{647}\u{645} \u{627}\u{6CC}\u{646} \u{6A9}\u{62A}\u{627}\u{628}\u{200C}\u{647}\u{627} '
    const text = `${persian}${arabicJoiners('hi')} `.repeat(18_500)
    expect(text.length).toBeGreaterThan(1_000_000)
    const started = performance.now()
    const drops = strictDrops(toCodePoints(text))
    const cleaned = cleanText(text, { strict: true })
    expect(performance.now() - started).toBeLessThan(8000)
    expect(drops.size).toBeGreaterThan(0)
    expect(cleaned.length).toBeLessThan(text.length)
  }, 20_000)
})
