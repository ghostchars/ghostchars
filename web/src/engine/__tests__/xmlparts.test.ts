/**
 * XML parts in every encoding a part may use: the engine against
 * `clean_file.py`'s `decode_xml_part`.
 *
 * `tests/fixtures/xml-parts.json` is written by `tools/gen_golden.py` from the
 * reference: raw part bytes with what they decode to (or why they cannot be
 * read), and docx packages whose document.xml is UTF-16, UTF-8 with a byte
 * order mark, or unreadable. A UTF-16 part read as UTF-8 is garbage and every
 * check over it reports nothing, so this is the test that the engine reads
 * each part by what it is, writes it back the same way, and names a part it
 * cannot read instead of passing it as clean.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { cleanDocxEntries, docxLayout, inspectDocxEntries, PackageUnreadError } from '../docx'
import { findHiddenParts } from '../hidden'
import { odtLayout } from '../odt'
import { DEFAULT_OPTIONS } from '../index'
import { decodeXmlPart, encodeXmlPart, readZip, ZipFormatError } from '../zip'

const DECODED = z.union([
  z.object({ text: z.string(), encoding: z.enum(['UTF-8', 'UTF-16LE', 'UTF-16BE']), bom: z.string() }),
  z.object({ reason: z.string() }),
])

const FIXTURE = z.object({
  decode: z.array(z.intersection(z.object({ id: z.string(), bytesB64: z.string() }), DECODED)),
  documents: z.array(
    z.object({
      id: z.string(),
      bytesB64: z.string(),
      text: z.string(),
      findings: z.array(z.tuple([z.number(), z.number(), z.number(), z.string(), z.string()])),
      unreadable: z.array(z.tuple([z.string(), z.string()])),
      hidden: z.union([
        z.object({ checked: z.literal(true), records: z.array(z.record(z.string(), z.unknown())) }),
        z.object({ checked: z.literal(false), reason: z.string() }),
      ]),
      cleaned: z.union([
        z.object({ error: z.string() }),
        z.object({ changedNodes: z.number(), document: DECODED }),
      ]),
    }),
  ),
})

const fixture = FIXTURE.parse(
  JSON.parse(readFileSync(fileURLToPath(new URL('../../../../tests/fixtures/xml-parts.json', import.meta.url)), 'utf8')),
)

const bytesOf = (b64: string): Uint8Array => new Uint8Array(Buffer.from(b64, 'base64'))
const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')

function decodedJson(bytes: Uint8Array): unknown {
  const decoded = decodeXmlPart(bytes)
  if (!decoded.ok) return { reason: decoded.reason }
  return { text: decoded.text, encoding: decoded.encoding.name, bom: hex(decoded.encoding.bom) }
}

describe('decodeXmlPart matches the reference', () => {
  it.each(fixture.decode.map((entry) => [entry.id, entry] as const))('%s', (_id, entry) => {
    const { id: _ignored, bytesB64, ...want } = entry
    const bytes = bytesOf(bytesB64)
    expect(decodedJson(bytes)).toEqual(want)
    const decoded = decodeXmlPart(bytes)
    if (decoded.ok) expect(hex(encodeXmlPart(decoded.text, decoded.encoding))).toBe(hex(bytes))
  })
})

describe('docx packages whose parts are not plain UTF-8', () => {
  it.each(fixture.documents.map((entry) => [entry.id, entry] as const))('%s', async (_id, entry) => {
    const entries = await readZip(bytesOf(entry.bytesB64))
    const inspection = inspectDocxEntries(entries)
    expect(inspection.text).toBe(entry.text)
    expect(inspection.findings.map((f) => [f.line, f.col, f.cp, f.kind, f.flag])).toEqual(entry.findings)
    // An unreadable part is named, never read as empty text and reported clean.
    expect(inspection.unreadableParts.map((part) => [part.part, part.reason])).toEqual(entry.unreadable)

    const parts: Record<string, string> = {}
    let unreadable: string | null = null
    for (const part of entries) {
      if (part.name !== 'word/document.xml') continue
      const decoded = decodeXmlPart(part.data)
      if (decoded.ok) parts[part.name] = decoded.text
      else unreadable = `${part.name} ${decoded.reason}`
    }
    if (entry.hidden.checked) {
      expect(JSON.parse(JSON.stringify(findHiddenParts('docx', parts)))).toEqual(entry.hidden.records)
    } else {
      expect(unreadable).toBe(entry.hidden.reason)
    }

    const cleaned = await cleanDocxEntries(entries, DEFAULT_OPTIONS, { metadata: false, rsids: false })
    if ('error' in entry.cleaned) {
      const first = cleaned.unreadableParts[0]
      expect(first === undefined ? null : `${first.part} ${first.reason}`).toBe(entry.cleaned.error)
      return
    }
    expect(cleaned.unreadableParts).toEqual([])
    expect(cleaned.changedNodes).toBe(entry.cleaned.changedNodes)
    const written = (await readZip(cleaned.bytes)).find((part) => part.name === 'word/document.xml')
    expect(written === undefined ? null : decodedJson(written.data)).toEqual(entry.cleaned.document)
  })
})

const PACKAGES = z.object({
  packages: z.array(
    z.object({
      id: z.string(),
      format: z.enum(['docx', 'odt']),
      bytesB64: z.string(),
      refused: z.string().nullable(),
      textParts: z.array(z.string()).optional(),
      roles: z.record(z.string(), z.string()).optional(),
      text: z.string().optional(),
      findings: z.array(z.tuple([z.number(), z.number(), z.number(), z.string(), z.string()])).optional(),
      hidden: z.array(z.record(z.string(), z.unknown())).optional(),
    }),
  ),
})

const packages = PACKAGES.parse(
  JSON.parse(readFileSync(fileURLToPath(new URL('../../../../tests/fixtures/xml-parts.json', import.meta.url)), 'utf8')),
).packages

describe('packages laid out by their relationships, or refused', () => {
  it.each(packages.filter((entry) => entry.format === 'odt').map((entry) => [entry.id, entry] as const))(
    '%s',
    async (_id, entry) => {
      const entries = await readZip(bytesOf(entry.bytesB64))
      if (entry.refused !== null) {
        expect(() => odtLayout(entries)).toThrow(new PackageUnreadError(entry.refused))
        return
      }
      const layout = odtLayout(entries)
      expect([layout.content]).toEqual(entry.textParts)
      expect({ [layout.content]: 'content.xml' }).toEqual(entry.roles)
      const content = entries.find((part) => part.name === layout.content)
      const decoded = decodeXmlPart(content?.data ?? new Uint8Array())
      const records = findHiddenParts('odt', { 'content.xml': decoded.ok ? decoded.text : '' })
      expect(JSON.parse(JSON.stringify(records))).toEqual(entry.hidden)
    },
  )

  it.each(packages.filter((entry) => entry.format === 'docx').map((entry) => [entry.id, entry] as const))('%s', async (_id, entry) => {
    const bytes = bytesOf(entry.bytesB64)
    if (entry.refused !== null) {
      // The reference words every refusal; the zip reader refuses encrypted
      // and unknown-method entries before the layout runs, in its own words.
      let refusal: unknown = null
      try {
        docxLayout(await readZip(bytes))
      } catch (error) {
        refusal = error
      }
      expect(refusal).toBeInstanceOf(ZipFormatError)
      if (refusal instanceof PackageUnreadError) expect(refusal.reason).toBe(entry.refused)
      return
    }
    const entries = await readZip(bytes)
    const layout = docxLayout(entries)
    expect(layout.text).toEqual(entry.textParts)
    expect(Object.fromEntries(layout.roles)).toEqual(entry.roles)
    const inspection = inspectDocxEntries(entries)
    expect(inspection.text).toBe(entry.text)
    expect(inspection.findings.map((f) => [f.line, f.col, f.cp, f.kind, f.flag])).toEqual(entry.findings)
    const parts: Record<string, string> = {}
    for (const part of entries) {
      const canonical = layout.roles.get(part.name)
      const decoded = decodeXmlPart(part.data)
      if (canonical !== undefined && decoded.ok) parts[canonical] = decoded.text
    }
    const back = new Map([...layout.roles].map(([real, canonical]) => [canonical, real]))
    const records = findHiddenParts('docx', parts).map((record) => ({
      ...record,
      part: back.get(record.part) ?? record.part,
    }))
    expect(JSON.parse(JSON.stringify(records))).toEqual(entry.hidden)
  })
})
