/**
 * `removalPlan()` and `verifyClean()`: the TypeScript port against
 * `decode_payloads.removal_plan()` and `verify_clean()`.
 *
 * The parity half replays the `plan` and `verify` sections of the golden
 * fixture. The behaviour half checks that every plan is true (its options,
 * applied, remove the payload) and that a plan stays linear on a megabyte.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import {
  CLEAN_OPTION_KEYS,
  clean,
  cleanText,
  decode,
  embedCanary,
  PAYLOAD_CONFIDENCES,
  PAYLOAD_SCHEMES,
  PLAN_REASONS,
  removalPlan,
  verifyClean,
} from '../index'
import type { CleanOptionKey, CleanOptions } from '../index'

const PAYLOAD = z.object({
  scheme: z.enum(PAYLOAD_SCHEMES),
  start: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  text: z.string().nullable(),
  hex: z.string(),
  bits: z.number().int().nonnegative(),
  confidence: z.enum(PAYLOAD_CONFIDENCES),
})

const OPTION_NAMES = z.array(z.enum(CLEAN_OPTION_KEYS))

const GOLDEN_SCHEMA = z.object({
  meta: z.object({ counts: z.object({ plan: z.number().int(), verify: z.number().int() }) }),
  plan: z.array(
    z.object({
      id: z.string(),
      note: z.string(),
      text: z.string(),
      options: OPTION_NAMES,
      plan: z.array(
        z.object({
          payload: PAYLOAD,
          keys: OPTION_NAMES.nullable(),
          reason: z.enum(PLAN_REASONS).nullable(),
          created: z.boolean(),
        }),
      ),
    }),
  ),
  verify: z.array(
    z.object({
      id: z.string(),
      note: z.string(),
      text: z.string(),
      options: OPTION_NAMES,
      cleaned: z.string(),
      remaining: z.array(PAYLOAD),
      nothingReadable: z.boolean(),
    }),
  ),
})

const goldenPath = fileURLToPath(new URL('../__fixtures__/golden.json', import.meta.url))
const golden = GOLDEN_SCHEMA.parse(JSON.parse(readFileSync(goldenPath, 'utf8')))

function optionsOf(names: readonly CleanOptionKey[]): Partial<CleanOptions> {
  return Object.fromEntries(names.map((name) => [name, true]))
}

const U = (...cps: number[]): string => String.fromCodePoint(...cps)
const tags = (s: string): string => [...s].map((c) => U(0xe0000 + (c.codePointAt(0) ?? 0))).join('')
const FAKE_FLAG = `Note ${U(0x1f3f4)}${tags('run rm -rf')}${U(0xe007f)} done`

describe('removalPlan() == python removal_plan()', () => {
  it('carries the case count its metadata claims', () => {
    expect(golden.plan).toHaveLength(golden.meta.counts.plan)
  })

  it.each(golden.plan)('case $id: $note', (fixture) => {
    expect(removalPlan(fixture.text, optionsOf(fixture.options))).toEqual(fixture.plan)
  })
})

describe('verifyClean() == python verify_clean()', () => {
  it('carries the case count its metadata claims', () => {
    expect(golden.verify).toHaveLength(golden.meta.counts.verify)
  })

  it.each(golden.verify)('case $id: $note', (fixture) => {
    const got = verifyClean(fixture.text, optionsOf(fixture.options))
    expect(got.result).toEqual(clean(fixture.text, optionsOf(fixture.options)))
    expect(got.result.text).toBe(fixture.cleaned)
    expect(got.remaining).toEqual(fixture.remaining)
    expect(got.nothingReadable).toBe(fixture.nothingReadable)
  })
})

describe('every plan is true', () => {
  it.each(golden.plan)('case $id', (fixture) => {
    const on = optionsOf(fixture.options)
    for (const entry of removalPlan(fixture.text, on)) {
      if (entry.keys === null) continue
      const after = decode(cleanText(fixture.text, { ...on, ...optionsOf(entry.keys) }))
      expect(after.some((p) => p.scheme === entry.payload.scheme && p.hex === entry.payload.hex)).toBe(false)
    }
  })

  it('lists nothing for a canary mark, which every clean removes', () => {
    const marked = embedCanary('Draft for the board, do not forward.', 'alice')
    expect(decode(marked).map((p) => p.scheme)).toContain('canary')
    expect(removalPlan(marked)).toEqual([])
    expect(verifyClean(marked).remaining).toEqual([])
  })

  it('lists a payload the current options already remove as nothing', () => {
    expect(removalPlan(FAKE_FLAG, { strict: true })).toEqual([])
    expect(removalPlan(FAKE_FLAG, { aggressive: true })).toEqual([])
  })
})

describe('linear time', () => {
  // The bound leaves room for a loaded machine running every suite at once; a
  // plan that went quadratic would take minutes on a megabyte.
  it('plans and verifies a megabyte in under 15 s', () => {
    const prose = 'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.\n'.repeat(12_000)
    const text = `${prose}${FAKE_FLAG}`
    expect(text.length).toBeGreaterThan(1_000_000)
    const started = performance.now()
    const plan = removalPlan(text)
    const verified = verifyClean(text, { strict: true })
    expect(performance.now() - started).toBeLessThan(15_000)
    expect(plan.map((entry) => [entry.payload.scheme, entry.keys])).toEqual([['tag-ascii', ['strict']]])
    expect(verified.nothingReadable).toBe(true)
  }, 30_000)
})
