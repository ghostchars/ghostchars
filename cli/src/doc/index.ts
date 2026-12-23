/**
 * `dist/doc.js`: the zip reader and the three document formats, in a bundle the
 * text path never loads.
 *
 * WHY A SEPARATE ENTRY POINT. `clean` is the command an agent and a CI walk call
 * hundreds of times, and it must not pay to parse a zip reader, an inflater and
 * three XML passes for a file that is a Markdown page. `src/commands/clean.ts`
 * reaches this module through a dynamic import, and only after an extension has
 * already matched, so a plain-text run never opens this file at all.
 *
 * WHY IT RETURNS DATA AND NEVER PRINTS. `src/io.ts` owns both streams, and a
 * second copy of it would live in this bundle with its own private stdout
 * handle: in MCP mode the copy would not have been repointed at stderr, and one
 * document report would land in the middle of a JSON-RPC session. So nothing
 * here writes, reads a file, or sets an exit code. It takes bytes or a string,
 * and hands back numbers, findings and lines for the caller to print.
 *
 * WHY FAILURES COME BACK AS A VALUE. `readZip` throws `ZipFormatError` for a
 * broken archive and `ZipLimitError` for a hostile one, and the caller has to
 * tell them apart because the distinction is what says whether the file is
 * broken or dangerous. An `instanceof` check cannot cross a bundle boundary:
 * `dist/main.js` deliberately does not contain the zip module, so it does not
 * have the classes to compare against. The two are named here, where the
 * classes are real, and travel as a string in a result object.
 */
import { find } from '@ghostchars/engine'
import { findHiddenParts, findHiddenText, HiddenRemovalRefused, removeHiddenParts } from '@ghostchars/engine/hidden'
import type { CleanOptions, Finding, HiddenParts, HiddenRecord } from '@ghostchars/engine'
import { cleanDocxEntries, docxLayout, hiddenSideParts, inspectDocxEntries, PackageUnreadError } from '@ghostchars/engine/docx'
import type { DocumentExtras, DocxReport } from '@ghostchars/engine/docx'
import { cleanHtml, htmlText, inspectHtml, UNREAD_STYLES } from '@ghostchars/engine/html'
import type { HtmlReport } from '@ghostchars/engine/html'
import { cleanOdtEntries, inspectOdtEntries, odtLayout } from '@ghostchars/engine/odt'
import type { OdtReport } from '@ghostchars/engine/odt'
import { ZipFormatError, ZipLimitError, decodeXmlPart, encodeXmlPart, readZip } from '@ghostchars/engine/zip'
import type { PartEncoding, UnreadablePart, ZipEntry } from '@ghostchars/engine/zip'

import type { HiddenScan } from '../hidden.js'

import { namedAll } from '../names.js'
import * as strings from '../strings.js'

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

/** The two zip-backed formats. `.html` is a string and needs no archive. */
export type PackageKind = 'docx' | 'odt'

/** Every format `clean` and `inspect` treat as a document rather than as text. */
export type DocKind = PackageKind | 'html'

export type { DocumentExtras }

/**
 * What one document inspection produces.
 *
 * `report` carries the format's own findings under `clean_file.py`'s snake_case
 * field names, so a payload printed by `inspect --json` diffs cleanly against
 * `golden.json`'s `documents[].inspect`. `reportLines` is the same data already
 * rendered, because the label for each field and the order they print in belong
 * with the format that produced them, not with the command that prints them.
 */
export interface DocumentInspection {
  /** The document's visible text, concatenated across its body parts. */
  readonly text: string
  /** Character findings in that text, positions relative to it. */
  readonly findings: readonly Finding[]
  /** Body part names, in package order. Empty for HTML, which has one body. */
  readonly textParts: readonly string[]
  readonly report: Readonly<Record<string, unknown>>
  readonly reportLines: readonly string[]
  /**
   * Parts that could not be read, with why. Their text is missing from `text`,
   * so the inspection must not read as clean: the caller says so and exits 2.
   */
  readonly unreadableParts: readonly UnreadablePart[]
  /**
   * Text hidden by formatting, as the engine's hidden-content detector reports
   * it, or why the parts could not be read. Never an empty list for a file
   * that was not looked at.
   */
  readonly hidden: HiddenScan
}

/** What one package clean produces. `text` is the document text BEFORE cleaning. */
export interface PackageCleanOutcome {
  readonly bytes: Uint8Array
  readonly changedNodes: number
  readonly changedParts: readonly string[]
  readonly text: string
  /** Text hidden by formatting in the package as it was read. */
  readonly hiddenFound: HiddenScan
  /**
   * Set when text hidden by formatting was asked to go: how many records were
   * removed, and every record the detector still finds in the written package.
   */
  readonly hidden: HiddenRemoval | null
}

/** What `--hidden-content` did to one document. A refusal fails the clean instead. */
export interface HiddenRemoval {
  readonly removed: number
  readonly left: readonly HiddenRecord[]
  readonly refused: null
}

/**
 * Broken versus hostile versus unreadable. The caller words a different
 * sentence for each. `unreadable-part`: a part the clean had to rewrite (or,
 * under `--hidden-content`, had to read) is in an encoding it does not read
 * or is not valid in the one it declares, so nothing is written.
 * `package-unread`: the package has no main part or names a part twice, so
 * what Word or an ODF reader would show cannot be known. `hidden-refused`: the
 * removal asked for would leave a part ill-formed or change the text a reader
 * keeps, so nothing is written.
 */
export type PackageFailure =
  | 'expands-too-far'
  | 'bad-package'
  | 'unreadable-part'
  | 'hidden-unchecked'
  | 'package-unread'
  | 'hidden-refused'

export interface PackageOk<T> {
  readonly ok: true
  readonly value: T
}

export interface PackageBad {
  readonly ok: false
  readonly failure: PackageFailure
  /** For the two unreadable failures: which part and why, in words. */
  readonly reason?: string
}

export type PackageResult<T> = PackageOk<T> | PackageBad

// ---------------------------------------------------------------------------
// reports
// ---------------------------------------------------------------------------

/** Metadata entries as an ordered object, which is the shape the JSON wants. */
function metadataRecord(
  entries: readonly { readonly field: string; readonly value: string }[],
): Record<string, string> {
  const out: Record<string, string> = {}
  for (const entry of entries) out[entry.field] = entry.value
  return out
}

/**
 * The nonzero count rows, in the order `clean_file.py` prints them.
 *
 * The label table lives in `src/strings.ts` keyed by the TypeScript field name,
 * so the words are gated by the repository's own hygiene check and this module
 * only decides which rows are worth a line.
 */
function countLines(
  labels: readonly (readonly [string, string])[],
  counts: Readonly<Record<string, number>>,
): string[] {
  const lines: string[] = []
  for (const [key, label] of labels) {
    const count = counts[key] ?? 0
    if (count !== 0) lines.push(strings.documentCount(count, label))
  }
  return lines
}

function metadataLines(
  metadata: readonly { readonly field: string; readonly value: string }[],
  width: number,
): string[] {
  if (metadata.length === 0) return []
  const lines = [strings.DOCUMENT_METADATA_HEADING]
  for (const entry of metadata) {
    lines.push(strings.documentMetadataRow(entry.field, entry.value, width))
  }
  return lines
}

function docxReportLines(report: DocxReport): string[] {
  const lines = [strings.DOCUMENT_SECTION]
  lines.push(
    ...countLines(strings.DOCX_REPORT_LABELS, {
      hiddenRuns: report.hiddenRuns,
      whiteTextRuns: report.whiteTextRuns,
      tinyTextRuns: report.tinyTextRuns,
      trackedInsertions: report.trackedInsertions,
      trackedDeletions: report.trackedDeletions,
      comments: report.comments,
      rsids: report.rsids,
      media: report.media,
      embeddings: report.embeddings,
    }),
  )
  if (report.macros) lines.push(strings.DOCUMENT_MACROS)
  if (report.customProps) lines.push(strings.DOCUMENT_CUSTOM_PROPS)
  lines.push(...metadataLines(report.metadata, strings.DOCX_METADATA_WIDTH))
  // One or two rsids across a whole document is the fingerprint of a paste, so
  // the note prints exactly there and nowhere else.
  if (report.rsids > 0 && report.rsids <= 2) lines.push(strings.DOCX_RSID_NOTE)
  return lines
}

function docxReportRecord(report: DocxReport): Record<string, unknown> {
  return {
    hidden_runs: report.hiddenRuns,
    white_text_runs: report.whiteTextRuns,
    tiny_text_runs: report.tinyTextRuns,
    tracked_ins: report.trackedInsertions,
    tracked_del: report.trackedDeletions,
    comments: report.comments,
    rsids: report.rsids,
    metadata: metadataRecord(report.metadata),
    custom_props: report.customProps,
    macros: report.macros,
    media: report.media,
    embeddings: report.embeddings,
  }
}

function odtReportLines(report: OdtReport): string[] {
  const lines = [strings.DOCUMENT_SECTION]
  lines.push(
    ...countLines(strings.ODT_REPORT_LABELS, {
      trackedChanges: report.trackedChanges,
      annotations: report.annotations,
      hiddenTextStyles: report.hiddenTextStyles,
      userDefined: report.userDefined,
    }),
  )
  lines.push(...metadataLines(report.metadata, strings.ODT_METADATA_WIDTH))
  return lines
}

function odtReportRecord(report: OdtReport): Record<string, unknown> {
  return {
    tracked_changes: report.trackedChanges,
    annotations: report.annotations,
    hidden_text_styles: report.hiddenTextStyles,
    metadata: metadataRecord(report.metadata),
    user_defined: report.userDefined,
  }
}

function htmlReportLines(report: HtmlReport): string[] {
  const lines = [strings.DOCUMENT_SECTION]
  lines.push(
    ...countLines(strings.HTML_REPORT_LABELS, {
      comments: report.comments,
      hiddenElements: report.hiddenElements,
      attributeHits: report.attributeHits,
    }),
  )
  const generator = report.generator
  if (generator !== null && generator !== '') lines.push(strings.documentGenerator(generator))
  return lines
}

function htmlReportRecord(report: HtmlReport): Record<string, unknown> {
  return {
    comments: report.comments,
    hidden_elements: report.hiddenElements,
    generator: report.generator,
    attr_hits: report.attributeHits,
  }
}

// ---------------------------------------------------------------------------
// text hidden by formatting
// ---------------------------------------------------------------------------

/**
 * The parts the detector reads, keyed by the canonical names it knows (the
 * main part is word/document.xml wherever the package keeps it), with the
 * package name of each and the encoding it is stored in. Every comments part,
 * referenced or not, is included: an unreferenced one makes comment removal
 * unsafe, and the detector can only say so if it sees it.
 */
interface DecodedParts {
  readonly parts: HiddenParts
  /** Canonical name to package name. */
  readonly real: ReadonlyMap<string, string>
  /** Package name to encoding. */
  readonly encodings: ReadonlyMap<string, PartEncoding>
}

/** Canonical names of a {@link docxLayout} or {@link odtLayout}, by package name. */
function rolesOf(kind: PackageKind, entries: readonly ZipEntry[]): ReadonlyMap<string, string> {
  if (kind === 'docx') return docxLayout(entries).roles
  return new Map([[odtLayout(entries).content, 'content.xml']])
}

/**
 * The parts the detector reads, each decoded by the encoding it is stored in,
 * strictly. One that cannot be read makes the whole file "not checked", with
 * the part and the reason, because reading it as garbage would report nothing.
 * A styles part that cannot be read does not: words a style may draw are then
 * listed and kept, and the scan says that it is not complete, so the gate
 * does not pass the file.
 */
function hiddenParts(kind: PackageKind, entries: readonly ZipEntry[]): DecodedParts | { readonly reason: string } {
  const roles = rolesOf(kind, entries)
  const parts: Record<string, string> = {}
  const real = new Map<string, string>()
  const encodings = new Map<string, PartEncoding>()
  for (const entry of entries) {
    const canonical = roles.get(entry.name)
    if (canonical === undefined) continue
    const decoded = decodeXmlPart(entry.data)
    if (!decoded.ok) return { reason: `${entry.name} ${decoded.reason}` }
    parts[canonical] = decoded.text
    real.set(canonical, entry.name)
    encodings.set(entry.name, decoded.encoding)
  }
  // The styles and settings too, or white words on a dark style would look hidden.
  Object.assign(parts, hiddenSideParts(kind, entries))
  return { parts, real, encodings }
}

/** The records of decoded parts, each named by its package part. */
function recordsIn(kind: PackageKind, decoded: DecodedParts): readonly HiddenRecord[] {
  return findHiddenParts(kind, decoded.parts).map((record) => {
    const name = decoded.real.get(record.part)
    return name === undefined ? record : { ...record, part: name }
  })
}

function scanOf(kind: PackageKind, entries: readonly ZipEntry[], decoded = hiddenParts(kind, entries)): HiddenScan {
  if ('reason' in decoded) return { checked: false, reason: decoded.reason }
  const records = recordsIn(kind, decoded)
  return Object.values(decoded.parts).includes(UNREAD_STYLES) ? { checked: true, records, stylesUnread: true } : { checked: true, records }
}

/**
 * Remove the removable records; the entries with the changed parts written
 * back in the encoding each was stored in. Throws HiddenRemovalRefused when a
 * changed part would not be well-formed XML.
 */
function withoutHidden(
  kind: PackageKind,
  entries: readonly ZipEntry[],
  decoded: DecodedParts,
  found: readonly HiddenRecord[],
): { readonly entries: readonly ZipEntry[]; readonly removed: number } {
  const removed = found.filter((record) => record.removable).length
  if (removed === 0) return { entries, removed }
  const changed = removeHiddenParts(kind, decoded.parts)
  const byReal = new Map<string, string>()
  for (const [canonical, xml] of Object.entries(changed)) byReal.set(decoded.real.get(canonical) ?? canonical, xml)
  return {
    entries: entries.map((entry) => {
      const xml = byReal.get(entry.name)
      const encoding = decoded.encodings.get(entry.name)
      return xml === undefined || encoding === undefined
        ? entry
        : { ...entry, data: encodeXmlPart(xml, encoding) }
    }),
    removed,
  }
}

// ---------------------------------------------------------------------------
// packages
// ---------------------------------------------------------------------------

/**
 * The one place a zip failure is classified.
 *
 * Everything the reader can refuse is refused here, including an inflate that
 * runs past the ceiling halfway through a large archive, which is why the whole
 * operation and not only `readZip` sits inside the try.
 */
async function attempt<T>(work: () => Promise<T>): Promise<PackageResult<T>> {
  try {
    return { ok: true, value: await work() }
  } catch (error) {
    if (error instanceof ZipLimitError) return { ok: false, failure: 'expands-too-far' }
    if (error instanceof PackageUnreadError) return { ok: false, failure: 'package-unread', reason: error.reason }
    if (error instanceof ZipFormatError) return { ok: false, failure: 'bad-package' }
    if (error instanceof HiddenRemovalRefused) return { ok: false, failure: 'hidden-refused', reason: error.message }
    throw error
  }
}

/** Read a package and report what is hiding in it. Reads only. */
export async function inspectPackage(
  kind: PackageKind,
  bytes: Uint8Array,
): Promise<PackageResult<DocumentInspection>> {
  return await attempt(async () => {
    const entries = await readZip(bytes)
    if (kind === 'docx') {
      const inspection = inspectDocxEntries(entries)
      return {
        text: inspection.text,
        // `namedAll` here and below for the same reason it is applied to the
        // MCP clean result: the engine builds these findings with its own name
        // table, which has no name for a look-alike letter. Renaming at the one
        // boundary where a document inspection is built means no caller can
        // print the `U+XXXX` placeholder by forgetting to ask.
        findings: namedAll(inspection.findings),
        textParts: inspection.textParts,
        unreadableParts: inspection.unreadableParts,
        report: docxReportRecord(inspection.report),
        reportLines: docxReportLines(inspection.report),
        hidden: scanOf(kind, entries),
      }
    }
    const inspection = inspectOdtEntries(entries)
    return {
      text: inspection.text,
      findings: namedAll(inspection.findings),
      textParts: inspection.textParts,
      unreadableParts: inspection.unreadableParts,
      report: odtReportRecord(inspection.report),
      reportLines: odtReportLines(inspection.report),
      hidden: scanOf(kind, entries),
    }
  })
}

/**
 * Clean a package.
 *
 * The archive is read ONCE and both passes run over the same entry list: the
 * inspection is what supplies the document text a `-c` delta and a `--json`
 * summary are computed from, and re-reading the zip to get it would double the
 * inflate cost of every document clean.
 *
 * With `removeHidden`, text hidden by formatting goes first, as in
 * `clean_file.py --hidden-content`, and the character clean runs over what is
 * left. The written package is then read back and looked at again, so the
 * records reported as left are the ones in the file on disk.
 *
 * Nothing is produced when a part could not be read: under `removeHidden` a
 * part the detector reads, and always a part the clean has to rewrite. A file
 * that claims to be clean must have been read.
 */
export async function cleanPackage(
  kind: PackageKind,
  bytes: Uint8Array,
  options: CleanOptions,
  extras: DocumentExtras,
  removeHidden = false,
): Promise<PackageResult<PackageCleanOutcome>> {
  const outcome = await attempt(async (): Promise<PackageResult<PackageCleanOutcome>> => {
    const read = await readZip(bytes)
    const inspection = kind === 'docx' ? inspectDocxEntries(read) : inspectOdtEntries(read)
    const decoded = hiddenParts(kind, read)
    const found = scanOf(kind, read, decoded)
    let stripped: { readonly entries: readonly ZipEntry[]; readonly removed: number } = { entries: read, removed: 0 }
    if (removeHidden) {
      if ('reason' in decoded) return { ok: false, failure: 'hidden-unchecked', reason: decoded.reason }
      stripped = withoutHidden(kind, read, decoded, found.checked ? found.records : [])
    }
    const entries = stripped.entries
    const cleaned =
      kind === 'docx'
        ? await cleanDocxEntries(entries, options, extras)
        : await cleanOdtEntries(entries, options, extras)
    const unreadable = cleaned.unreadableParts[0]
    if (unreadable !== undefined) {
      return { ok: false, failure: 'unreadable-part', reason: `${unreadable.part} ${unreadable.reason}` }
    }
    const changedParts = [...cleaned.changedParts]
    for (const entry of entries) {
      if (read.includes(entry) || changedParts.includes(entry.name)) continue
      changedParts.push(entry.name)
    }
    let hidden: HiddenRemoval | null = null
    if (removeHidden) {
      const after = scanOf(kind, await readZip(cleaned.bytes))
      hidden = { removed: stripped.removed, left: after.checked ? after.records : [], refused: null }
    }
    return {
      ok: true,
      value: {
        bytes: cleaned.bytes,
        changedNodes: cleaned.changedNodes,
        changedParts,
        text: inspection.text,
        hiddenFound: found,
        hidden,
      },
    }
  })
  return outcome.ok ? outcome.value : outcome
}

// ---------------------------------------------------------------------------
// HTML
// ---------------------------------------------------------------------------

/**
 * Report what is hiding in an HTML page.
 *
 * The findings are located in the page's VISIBLE text, not in its source, so a
 * line and column here index the concatenated text nodes the way the document
 * report does everywhere else. That is the same string `cleanPage` rewrites.
 */
export function inspectPage(source: string): DocumentInspection {
  const text = htmlText(source)
  const report = inspectHtml(source)
  return {
    text,
    findings: namedAll(find(text)),
    textParts: [],
    unreadableParts: [],
    report: htmlReportRecord(report),
    reportLines: htmlReportLines(report),
    hidden: { checked: true, records: findHiddenText('html', source) },
  }
}

/**
 * Clean an HTML page structurally: text nodes only.
 *
 * Tags, comments, scripts and styles pass through untouched. This differs
 * from the Python reference: `strip_invisible.py` would clean the markup too.
 * `--as text` restores that behaviour for anyone who wants it.
 */
export function cleanPage(source: string, options: CleanOptions): string {
  return cleanHtml(source, options)
}
