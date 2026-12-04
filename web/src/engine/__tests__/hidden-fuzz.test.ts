/**
 * The removal fuzz as a gate: generated Word documents with comments beside
 * other records, HTML and Markdown, from tests/fixtures/hidden-fuzz.json.
 *
 * The reference wrote that file only after checking every output it holds:
 * each Word part well-formed by expat, no removable record left, the text a
 * reader keeps unchanged. Matching its refusal, counts and output digest
 * case by case holds this port to the same gate, and the kept-text check is
 * repeated here with this port's own model.
 */
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { findHiddenParts, findHiddenText, hiddenKeptText, verifyHiddenParts, verifyHiddenText } from '../hidden'

const FIXTURE = z.object({
  meta: z.object({ counts: z.record(z.string(), z.number()) }),
  cases: z.array(
    z.object({
      id: z.string(),
      format: z.enum(['docx', 'html', 'markdown']),
      data: z.union([z.string(), z.record(z.string(), z.string())]),
      records: z.number(),
      refused: z.string().nullable(),
      removed: z.number(),
      remaining: z.number(),
      outputSha256: z.string(),
    }),
  ),
})

const fixture = FIXTURE.parse(
  JSON.parse(readFileSync(fileURLToPath(new URL('../../../../tests/fixtures/hidden-fuzz.json', import.meta.url)), 'utf8')),
)

function digest(output: string | Readonly<Record<string, string>>): string {
  const hash = createHash('sha256')
  if (typeof output === 'string') return hash.update(output, 'utf8').digest('hex')
  for (const name of Object.keys(output).sort()) {
    hash.update(name, 'utf8').update('\u0000').update(output[name] ?? '', 'utf8').update('\u0000')
  }
  return hash.digest('hex')
}

const squeeze = (text: string): string => text.replace(/\s+/gu, '')

describe('removal never damages a generated document', () => {
  it('holds every case the reference wrote', () => {
    expect(fixture.cases.length).toBe(Object.values(fixture.meta.counts).reduce((a, b) => a + b, 0))
  })

  it.each(['docx', 'html', 'markdown'] as const)('%s: same refusal, counts and output as the reference', (format) => {
    const mismatched: string[] = []
    for (const entry of fixture.cases.filter((c) => c.format === format)) {
      const data = entry.data
      const text = typeof data === 'string' && format !== 'docx' ? { format, data } : null
      const parts = typeof data === 'string' ? null : data
      const records = text !== null ? findHiddenText(text.format, text.data) : findHiddenParts('docx', parts ?? {})
      const verified = text !== null ? verifyHiddenText(text.format, text.data) : verifyHiddenParts('docx', parts ?? {})
      const same =
        records.length === entry.records &&
        verified.refused === entry.refused &&
        verified.removed === entry.removed &&
        verified.remaining.length === entry.remaining &&
        (entry.refused !== null || !verified.remaining.some((record) => record.removable)) &&
        digest(verified.output) === entry.outputSha256
      if (!same) mismatched.push(entry.id)
      if (text !== null && entry.refused === null && typeof verified.output === 'string') {
        if (squeeze(hiddenKeptText(text.format, text.data)) !== squeeze(hiddenKeptText(text.format, verified.output))) {
          mismatched.push(`${entry.id} (kept text)`)
        }
      }
    }
    expect(mismatched).toEqual([])
  })
})
