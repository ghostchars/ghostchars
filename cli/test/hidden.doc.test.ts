/**
 * Text hidden by formatting in documents: the document module against the
 * reference.
 *
 * `tests/fixtures/hidden.json` records what `hidden_content.py` finds in the
 * three document fixtures, which `tools/gen_golden.py` builds with the same
 * builders as `golden.json`'s documents. The package inspection here must hand
 * back exactly those records, and a clean with the switch on must remove every
 * removable one and look again at the package it wrote.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { cleanPackage, inspectPackage, inspectPage } from '../src/doc/index.js'
import type { PackageKind } from '../src/doc/index.js'
import { recordsOf } from '../src/hidden.js'
import { optionsForBar } from '../src/options.js'

import { golden } from './helpers/golden.js'

const CASES = z.object({
  cases: z.array(
    z.object({ id: z.string(), records: z.array(z.record(z.string(), z.unknown())) }),
  ),
})

const hidden = CASES.parse(
  JSON.parse(readFileSync(fileURLToPath(new URL('../../tests/fixtures/hidden.json', import.meta.url)), 'utf8')),
)

function expected(id: string): unknown {
  const found = hidden.cases.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`no hidden-content case ${id}`)
  return found.records
}

function documentFixture(id: string): { bytes?: Buffer; source?: string } {
  const found = golden.documents.find((document) => document.id === id)
  if (found === undefined) throw new Error(`no document fixture ${id}`)
  return {
    ...(found.bytesB64 === undefined ? {} : { bytes: Buffer.from(found.bytesB64, 'base64') }),
    ...(found.source === undefined ? {} : { source: found.source }),
  }
}

const PACKAGES: readonly (readonly [string, PackageKind, string])[] = [
  ['docx-essay', 'docx', 'fixture-docx-essay'],
  ['odt-doc', 'odt', 'fixture-odt-doc'],
]

const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value))

describe('documents: text hidden by formatting', () => {
  it.each(PACKAGES)('%s: the inspection carries the reference records', async (id, kind, hiddenId) => {
    const { bytes } = documentFixture(id)
    if (bytes === undefined) throw new Error(`${id} has no bytes`)
    const inspected = await inspectPackage(kind, bytes)
    if (!inspected.ok) throw new Error(`${id} did not inspect`)
    expect(plain(recordsOf(inspected.value.hidden))).toEqual(expected(hiddenId))
    expect(inspected.value.hidden.checked).toBe(true)
  })

  it('html-page: the page inspection carries the reference records', () => {
    const { source } = documentFixture('html-page')
    if (source === undefined) throw new Error('html-page has no source')
    expect(plain(recordsOf(inspectPage(source).hidden))).toEqual(expected('fixture-html-page'))
  })

  it.each(PACKAGES)('%s: a clean with the switch removes every removable record', async (id, kind) => {
    const { bytes } = documentFixture(id)
    if (bytes === undefined) throw new Error(`${id} has no bytes`)
    const before = await inspectPackage(kind, bytes)
    if (!before.ok) throw new Error(`${id} did not inspect`)
    const removable = recordsOf(before.value.hidden).filter((record) => record.removable).length
    expect(removable).toBeGreaterThan(0)

    const options = optionsForBar('default')
    const cleaned = await cleanPackage(kind, bytes, options, { metadata: false, rsids: false }, true)
    if (!cleaned.ok) throw new Error(`${id} did not clean`)
    expect(cleaned.value.hidden?.removed).toBe(removable)
    expect(cleaned.value.hidden?.left.every((record) => !record.removable)).toBe(true)

    const after = await inspectPackage(kind, cleaned.value.bytes)
    if (!after.ok) throw new Error(`${id} did not inspect after the clean`)
    expect(plain(recordsOf(after.value.hidden))).toEqual(plain(cleaned.value.hidden?.left))
  })

  it.each(PACKAGES)('%s: without the switch nothing hidden is touched', async (id, kind) => {
    const { bytes } = documentFixture(id)
    if (bytes === undefined) throw new Error(`${id} has no bytes`)
    const options = optionsForBar('default')
    const cleaned = await cleanPackage(kind, bytes, options, { metadata: false, rsids: false })
    if (!cleaned.ok) throw new Error(`${id} did not clean`)
    expect(cleaned.value.hidden).toBeNull()
    const before = await inspectPackage(kind, bytes)
    const after = await inspectPackage(kind, cleaned.value.bytes)
    if (!before.ok || !after.ok) throw new Error(`${id} did not inspect`)
    expect(recordsOf(after.value.hidden).length).toBe(recordsOf(before.value.hidden).length)
  })
})
