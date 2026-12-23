import { clean, type CleanOptions, find, type Finding } from '@/engine'

import {
  blankTags,
  cleanXmlTextNodes,
  xmlTextNodes,
  htmlUnescape,
  pythonStrip,
  tagText,
  UNREAD_STYLES,
} from './html'
import {
  decodeXmlPart,
  encodeXmlPart,
  readXmlPartText,
  readZip,
  writeZip,
  ZipFormatError,
  type UnreadablePart,
  type ZipEntry,
} from './zip'

/**
 * DOCX: the port of `clean_file.py`'s Word path.
 *
 * A .docx is a ZIP of XML parts. The cleaner rewrites the text of `<w:t>` nodes
 * in the body parts and nothing else: attributes, styles, relationships and
 * numbering are left byte-identical, because the point is to remove hidden
 * characters, not to re-author the document.
 *
 * The INSPECTION is the other half, and the more interesting one. A Word file
 * hides things the text cleaner deliberately will not touch: runs marked
 * `w:vanish`, white-on-white or 2-point text, tracked changes, reviewer
 * comments, the per-editing-session `rsid` fingerprint, and the authoring
 * metadata in `docProps`. Those are REPORTED, never silently removed: deleting
 * a hidden run changes what the document says, and that stays a human decision.
 * The two things that are pure fingerprint (authoring metadata and rsids) can
 * be removed on request, which is what `--metadata` and `--rsids` do.
 */

// ---------------------------------------------------------------------------
// Patterns (each one a direct port; the Python name is in the comment)
// ---------------------------------------------------------------------------

/** `W_T_RE`: one `<w:t>` text node: open tag, text, close tag. */
const W_T_RE = /(<w:t(?:\s[^>]*)?>)([^<]*)(<\/w:t>)/g


/** `RSID_ATTR_RE`: a single revision-save-id attribute anywhere in a part. */
const RSID_ATTR_RE = /\s+w:rsid(?:R|RPr|RDefault|Del|P|Sect|Tr)?="[0-9A-Fa-f]{8}"/g

/** `RSIDS_BLOCK_RE`: the `<w:rsids>` table in `settings.xml`. */
const RSIDS_BLOCK_RE = /<w:rsids>[\s\S]*?<\/w:rsids>|<w:rsids\/>/g

/** `VANISH_RE`: a run marked hidden. Reported only. */
const VANISH_RE = /<w:vanish(?:\s+w:val="(?:true|1|on)")?\s*\/>/g

/** `WHITE_RE`: a run coloured pure white. */
const WHITE_RE = /<w:color\s+w:val="(?:FFFFFF|ffffff)"[^>]*\/>/g

/** `TINY_RE`: run size in half-points; ≤ 4 means ≤ 2 pt. */
const TINY_RE = /<w:sz\s+w:val="([0-9]+)"/g

/** `<w:rsid w:val="...">` rows inside `settings.xml`. */
const SETTINGS_RSID_RE = /<w:rsid\s+w:val="([0-9A-Fa-f]{8})"/g

const PART_DOCUMENT = 'word/document.xml'
const PART_COMMENTS = 'word/comments.xml'

/**
 * `CORE_FIELDS` / `APP_FIELDS`: the authoring fields `--metadata` blanks, in
 * report order. A typed tuple rather than loose strings: the union below is
 * what makes a metadata row in the UI impossible to mistype.
 */
export const DOCX_CORE_FIELDS = [
  'dc:creator',
  'cp:lastModifiedBy',
  'cp:revision',
  'dcterms:created',
  'dcterms:modified',
  'cp:lastPrinted',
  'dc:description',
  'cp:keywords',
  'cp:category',
  'cp:contentStatus',
] as const

export const DOCX_APP_FIELDS = [
  'Application',
  'AppVersion',
  'Company',
  'Manager',
  'TotalTime',
  'Template',
  'HyperlinkBase',
  'DocSecurity',
] as const

export type DocxMetadataField =
  | (typeof DOCX_CORE_FIELDS)[number]
  | (typeof DOCX_APP_FIELDS)[number]

/** One populated authoring field. Absent fields are simply not in the list. */
export interface DocxMetadataEntry {
  readonly field: DocxMetadataField
  readonly value: string
}

// ---------------------------------------------------------------------------
// Report
// ---------------------------------------------------------------------------

/**
 * What `--show` prints for a .docx, as data. Field names are the TypeScript
 * spelling of `inspect_docx`'s dict keys; `docx.test.ts` maps between the two
 * through one explicit table, so the parity check covers every field by name.
 */
export interface DocxReport {
  /** Runs marked `w:vanish`: present in the file, invisible on screen. */
  readonly hiddenRuns: number
  /** Runs coloured `FFFFFF`: invisible on a white page, copyable, searchable. */
  readonly whiteTextRuns: number
  /** Runs at 2 pt or smaller. */
  readonly tinyTextRuns: number
  readonly trackedInsertions: number
  readonly trackedDeletions: number
  readonly comments: number
  /**
   * Distinct editing-session ids. Word stamps one per save session, so a
    * document with 1 to 2 across the whole body was pasted in in one go rather than
   * typed over days.
   */
  readonly rsids: number
  readonly metadata: readonly DocxMetadataEntry[]
  /** A `docProps/custom.xml` part exists (arbitrary author-defined fields). */
  readonly customProps: boolean
  /** A `vbaProject` part exists: the document carries macros. */
  readonly macros: boolean
  readonly media: number
  readonly embeddings: number
}

/** Extra removals that are not character cleaning. */
export interface DocumentExtras {
  /** Blank the authoring metadata and drop `custom.xml`. */
  readonly metadata: boolean
  /** DOCX only: strip the per-session rsid fingerprint. */
  readonly rsids: boolean
}

/** Everything an inspection pass learns about one package. */
export interface DocxInspection {
  /** The document's visible text, concatenated across body parts. */
  readonly text: string
  /** The same text, node by node: the clean judges each one alone. */
  readonly nodes: readonly string[]
  /** Character findings in that text, positions relative to it. */
  readonly findings: readonly Finding[]
  /**
   * Parts that could not be read, with why. Their text is not in `text`, so a
   * caller must report the document as not checked, never as clean.
   */
  readonly unreadableParts: readonly UnreadablePart[]
  readonly report: DocxReport
  /** Body parts in package order: what `text` was concatenated from. */
  readonly textParts: readonly string[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function partIndex(entries: readonly ZipEntry[]): Map<string, ZipEntry> {
  const index = new Map<string, ZipEntry>()
  for (const entry of entries) index.set(entry.name, entry)
  return index
}

function partText(entries: Map<string, ZipEntry>, name: string, unreadable: UnreadablePart[]): string {
  const entry = entries.get(name)
  return entry === undefined ? '' : readXmlPartText(name, entry.data, unreadable)
}

function countMatches(text: string, pattern: RegExp): number {
  let n = 0
  for (const _match of text.matchAll(pattern)) n += 1
  return n
}

function countOccurrences(text: string, needle: string): number {
  let n = 0
  let from = 0
  for (;;) {
    const at = text.indexOf(needle, from)
    if (at < 0) return n
    n += 1
    from = at + needle.length
  }
}

function collectMetadata(core: string, app: string): readonly DocxMetadataEntry[] {
  const out: DocxMetadataEntry[] = []
  for (const field of DOCX_CORE_FIELDS) {
    const value = tagText(core, field)
    if (value !== null && value !== '') out.push({ field, value })
  }
  for (const field of DOCX_APP_FIELDS) {
    const value = tagText(app, field)
    if (value !== null && value !== '') out.push({ field, value })
  }
  return out
}

/** The body parts of the package, in package order. */
export function docxTextParts(entries: readonly ZipEntry[]): readonly string[] {
  return docxLayout(entries).text
}

// ---------------------------------------------------------------------------
// Package layout: `clean_file.py`'s docx_layout and odt_layout
// ---------------------------------------------------------------------------

/**
 * A package this module cannot lay out: no main part, a part named twice
 * (after lower-casing), relationships that cannot be read. A ZipFormatError,
 * so a caller that only knows those still refuses the file; the message is the
 * reason in words.
 */
export class PackageUnreadError extends ZipFormatError {
  constructor(readonly reason: string) {
    super(reason)
    this.name = 'PackageUnreadError'
  }
}

/**
 * Where a Word package keeps what is read. Word finds parts through their
 * relationships and OPC names are case-insensitive, so a main part at
 * word/main.xml or Word/Document.xml is the document. `roles` maps each
 * package name to the canonical name the hidden-content detector knows.
 */
export interface DocxLayout {
  readonly roles: ReadonlyMap<string, string>
  /** Body part names, in package order. */
  readonly text: readonly string[]
  readonly settings: string | null
  /** The styles parts the main part names and the package holds. Word knows one. */
  readonly styles: readonly string[]
  readonly core: string | null
  readonly app: string | null
  readonly custom: string | null
}

const DOCX_SIDE_PARTS: ReadonlyMap<string, string> = new Map([
  ['commentsExtended', 'word/commentsExtended.xml'],
  ['commentsIds', 'word/commentsIds.xml'],
  ['commentsExtensible', 'word/commentsExtensible.xml'],
])
/** `DOCX_SINGLE_ROLES`: a main part names at most one part of each. */
const DOCX_SINGLE_ROLES: ReadonlyMap<string, string> = new Map([
  ['footnotes', 'word/footnotes.xml'],
  ['endnotes', 'word/endnotes.xml'],
  ['comments', 'word/comments.xml'],
  ['glossaryDocument', 'word/glossary/document.xml'],
  ...DOCX_SIDE_PARTS,
])
/** `ALT_CHUNK_REASON`: a package importing a chunk this module does not read is refused. */
const ALT_CHUNK_REASON =
  'it imports content from another file inside the package (altChunk), which Ghostchars does not read'
/** `DOCX_SCANNED_TYPES`: relationships whose part must be in the package. */
const DOCX_SCANNED_TYPES: ReadonlySet<string> = new Set(['header', 'footer', ...DOCX_SINGLE_ROLES.keys()])
const DOCX_CONVENTIONAL =
  /^word\/(document|header[0-9]*|footer[0-9]*|footnotes|endnotes|comments|commentsextended|commentsids|commentsextensible|glossary\/document)\.xml$/
/** `DOCX_ALIAS_STEM`. */
const DOCX_ALIAS_STEM = /^(word\/(?:document|header|footer|footnotes|endnotes|glossary\/document))[0-9]*\.xml$/
const STRAY_COMMENTS = /^word\/comments[^/]*\.xml$/
const URI_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/
const XML_NAME = /^[^ \t\n\r/>]+/
const XML_ATTR = /([^ \t\n\r=]+)[ \t\n\r]*=[ \t\n\r]*(?:"([^"]*)"|'([^']*)')/g
const HEX = /^[0-9A-Fa-f]{2}$/

/** A start, empty or end tag of `hidden_content.xml_tokens`; text is not kept. */
export interface XmlTag {
  readonly kind: 'start' | 'empty' | 'end'
  readonly name: string
  readonly attrs: ReadonlyMap<string, string>
}

/**
 * The tags of `hidden_content.xml_tokens`, linear and quote-aware: comments,
 * processing instructions, CDATA and doctype skipped, attribute values
 * unescaped, a repeated attribute's last value kept.
 */
export function xmlTags(source: string): XmlTag[] {
  const n = source.length
  const tags: XmlTag[] = []
  let i = 0
  while (i < n) {
    const j = source.indexOf('<', i)
    if (j === -1) break
    if (source.startsWith('<!--', j)) {
      const k = source.indexOf('-->', j + 4)
      i = k === -1 ? n : k + 3
      continue
    }
    if (source.startsWith('<![CDATA[', j)) {
      const k = source.indexOf(']]>', j + 9)
      i = k === -1 ? n : k + 3
      continue
    }
    if (source.startsWith('<?', j) || source.startsWith('<!', j)) {
      const k = source.indexOf('>', j + 2)
      i = k === -1 ? n : k + 1
      continue
    }
    let k = j + 1
    let quote = ''
    for (; k < n; k++) {
      const ch = source[k]
      if (quote !== '') {
        if (ch === quote) quote = ''
      } else if (ch === '"' || ch === "'") {
        quote = ch
      } else if (ch === '>') {
        break
      }
    }
    if (k >= n) break
    let inner = source.slice(j + 1, k)
    if (inner.startsWith('/')) {
      tags.push({ kind: 'end', name: pythonStrip(inner.slice(1)), attrs: new Map() })
    } else {
      const empty = inner.endsWith('/')
      if (empty) inner = inner.slice(0, -1)
      const name = XML_NAME.exec(inner)?.[0] ?? ''
      const attrs = new Map<string, string>()
      for (const m of inner.slice(name.length).matchAll(XML_ATTR)) {
        attrs.set(m[1] ?? '', htmlUnescape(m[2] ?? m[3] ?? ''))
      }
      tags.push({ kind: empty ? 'empty' : 'start', name, attrs })
    }
    i = k + 1
  }
  return tags
}

/** `hidden_content.local`: a name without its prefix. */
export function localName(name: string): string {
  return name.slice(name.lastIndexOf(':') + 1)
}

/** `hidden_content.local_attr`. */
function localAttr(attrs: ReadonlyMap<string, string>, name: string): string | null {
  for (const [key, value] of attrs) if (localName(key) === name) return value
  return null
}

/**
 * `percent_decode`: every %XX decoded as UTF-8 bytes, or null when the bytes
 * are not UTF-8. A % not followed by two hex digits stays as it is.
 */
export function percentDecode(text: string): string | null {
  if (!text.includes('%')) return text
  const bytes: number[] = []
  const encoder = new TextEncoder()
  const chars = [...text]
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i] ?? ''
    if (ch === '%' && i + 2 < chars.length && HEX.test((chars[i + 1] ?? '') + (chars[i + 2] ?? ''))) {
      bytes.push(Number.parseInt((chars[i + 1] ?? '') + (chars[i + 2] ?? ''), 16))
      i += 2
      continue
    }
    const cp = ch.codePointAt(0) ?? 0
    // A lone surrogate is no UTF-8: Python's strict decode refuses it too.
    if (cp >= 0xd800 && cp <= 0xdfff) return null
    bytes.push(...encoder.encode(ch))
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(new Uint8Array(bytes))
  } catch {
    return null
  }
}

/**
 * `part_key`: what a package name is compared by, read as a URI reference
 * from the root by {@link resolveTarget}, the one decoder; a name that does
 * not decode is compared lower-cased as it is.
 */
export function partKey(name: string): string {
  return resolveTarget('', name) ?? name.toLowerCase()
}

/**
 * `resolve_target`: the part key a relationship target names, read as a URI
 * reference from the directory `base` (a part key): a leading / is the
 * package root, ./ and ../ resolve (never above the root), each segment is
 * percent-decoded; null when a segment does not decode or decodes to a slash.
 */
export function resolveTarget(base: string, target: string): string | null {
  let rest = target.split('#', 1)[0] ?? ''
  rest = rest.split('?', 1)[0] ?? ''
  let segments: string[]
  if (rest.startsWith('/')) {
    segments = []
    rest = rest.slice(1)
  } else {
    segments = base.split('/').filter((segment) => segment !== '')
  }
  for (const raw of rest.split('/')) {
    const segment = percentDecode(raw)
    if (segment === null || segment.includes('/')) return null
    if (segment === '' || segment === '.') continue
    if (segment === '..') {
      segments.pop()
      continue
    }
    segments.push(segment)
  }
  return segments.join('/').toLowerCase()
}

/** `package_entries`: part key to entry, refusing a name given twice. */
export function packageEntries(entries: readonly ZipEntry[]): Map<string, ZipEntry> {
  const names = new Map<string, ZipEntry>()
  for (const entry of entries) {
    const key = partKey(entry.name)
    if (names.has(key)) throw new PackageUnreadError(`names the part ${entry.name} twice`)
    names.set(key, entry)
  }
  return names
}

function dirname(path: string): string {
  const at = path.lastIndexOf('/')
  return at === -1 ? '' : path.slice(0, at)
}

/**
 * `relationships`: [(type, target key)] of a part ('' for the package). The
 * key is null when the target names no part; external targets and absolute
 * URIs are left out.
 */
function relationships(names: ReadonlyMap<string, ZipEntry>, source: string): [string, string | null][] {
  const base = dirname(partKey(source))
  const dir = dirname(source)
  const leaf = source.slice(source.lastIndexOf('/') + 1)
  const relsName = source === '' ? '_rels/.rels' : `${dir === '' ? '' : `${dir}/`}_rels/${leaf}.rels`
  const entry = names.get(partKey(relsName))
  if (entry === undefined) return []
  const decoded = decodeXmlPart(entry.data)
  if (!decoded.ok) throw new PackageUnreadError(`${entry.name} ${decoded.reason}`)
  const out: [string, string | null][] = []
  for (const tag of xmlTags(decoded.text)) {
    if (tag.kind === 'end' || localName(tag.name) !== 'Relationship') continue
    const target = tag.attrs.get('Target')
    if (
      target === undefined ||
      tag.attrs.get('TargetMode') === 'External' ||
      URI_SCHEME.test(target) ||
      target.startsWith('//')
    ) {
      continue
    }
    const type = tag.attrs.get('Type') ?? ''
    out.push([type.slice(type.lastIndexOf('/') + 1), resolveTarget(base, target)])
  }
  return out
}

/**
 * `docx_layout`. Throws PackageUnreadError when there is no main part, when
 * the main part a relationship names is missing, or when a single-instance
 * role names two parts. Every other part is judged under a canonical name of
 * its own: a conventionally named part beside the related one under the next
 * free number of its stem, a stray comments part as
 * word/comments-unreferenced-N.xml.
 */
export function docxLayout(entries: readonly ZipEntry[]): DocxLayout {
  const names = packageEntries(entries)
  const realOf = (key: string | null): string | null => (key === null ? null : (names.get(key)?.name ?? null))
  const root = relationships(names, '')
  const office = root.filter(([type]) => type === 'officeDocument').map(([, target]) => target)
  if (office.some((target) => realOf(target) === null)) {
    throw new PackageUnreadError('the main document part its relationships name is not in the package')
  }
  const mains = [...new Set(office.map((target) => realOf(target) ?? ''))]
  if (mains.length > 1) {
    throw new PackageUnreadError(`names two main document parts, ${mains[0] ?? ''} and ${mains[1] ?? ''}`)
  }
  // A package without the relationship is read at the conventional name too:
  // reading a part Word might not is safe, missing one it reads is not.
  const main = mains[0] ?? realOf('word/document.xml')
  if (main === null) throw new PackageUnreadError('has no main document part')
  const roles = new Map<string, string>([[main, 'word/document.xml']])
  const found: { settings: string | null; core: string | null; app: string | null; custom: string | null } = {
    settings: null,
    core: null,
    app: null,
    custom: null,
  }
  const counts = new Map([
    ['header', 0],
    ['footer', 0],
  ])
  const single = new Map<string, string>()
  const styles = new Set<string>()
  const mainRels = relationships(names, main)
  for (const [type, target] of mainRels) {
    const real = realOf(target)
    if (type === 'styles' && real !== null) styles.add(real)
    if (real === null && DOCX_SCANNED_TYPES.has(type)) {
      throw new PackageUnreadError(`the ${type} part its relationships name is not in the package`)
    }
    if (real === null || roles.has(real)) continue
    const count = counts.get(type)
    const role = DOCX_SINGLE_ROLES.get(type)
    if (count !== undefined) {
      counts.set(type, count + 1)
      roles.set(real, `word/${type}${String(count + 1)}.xml`)
    } else if (role !== undefined) {
      const first = single.get(type)
      if (first !== undefined) throw new PackageUnreadError(`names two ${type} parts, ${first} and ${real}`)
      single.set(type, real)
      roles.set(real, role)
    } else if (type === 'settings') {
      found.settings = real
    }
  }
  for (const [type, target] of root) {
    const key =
      type === 'core-properties' ? 'core' : type === 'extended-properties' ? 'app' : type === 'custom-properties' ? 'custom' : null
    if (key !== null && realOf(target) !== null) found[key] = realOf(target)
  }
  const taken = new Set(roles.values())
  const canonicalOf = new Map([...DOCX_SIDE_PARTS.values()].map((c) => [c.toLowerCase(), c]))
  const following = new Map<string, number>()
  for (const [key, entry] of names) {
    if (roles.has(entry.name) || !DOCX_CONVENTIONAL.test(key)) continue
    let canonical = canonicalOf.get(key) ?? key
    if (taken.has(canonical)) {
      const stem = DOCX_ALIAS_STEM.exec(canonical)?.[1]
      if (stem === undefined) continue
      let n = following.get(stem) ?? 2
      while (taken.has(`${stem}${String(n)}.xml`)) n += 1
      following.set(stem, n + 1)
      canonical = `${stem}${String(n)}.xml`
    }
    roles.set(entry.name, canonical)
    taken.add(canonical)
  }
  for (const [slot, conventional] of [
    ['settings', 'word/settings.xml'],
    ['core', 'docprops/core.xml'],
    ['app', 'docprops/app.xml'],
    ['custom', 'docprops/custom.xml'],
  ] as const) {
    if (found[slot] === null) found[slot] = realOf(conventional)
  }
  // A comments part nothing points at is still judged and cleaned, under a
  // name that also tells the detector comment removal is not safe.
  let stray = 0
  for (const [key, entry] of names) {
    if (!roles.has(entry.name) && STRAY_COMMENTS.test(key)) {
      stray += 1
      roles.set(entry.name, `word/comments-unreferenced-${String(stray)}.xml`)
    }
  }
  const side = new Set(DOCX_SIDE_PARTS.values())
  const text = entries
    .map((entry) => entry.name)
    .filter((name) => {
      const role = roles.get(name)
      return role !== undefined && !side.has(role)
    })
  for (const real of text) {
    const rels = real === main ? mainRels : relationships(names, real)
    if (rels.some(([type]) => type === 'aFChunk')) throw new PackageUnreadError(ALT_CHUNK_REASON)
  }
  return { roles, text, ...found, styles: [...styles] }
}

/**
 * `odt_layout`'s manifest check: the manifest's full-path entries read as
 * URI references; content.xml under encryption-data is a password-protected
 * document, not checked.
 */
export function odtManifestRefusal(names: ReadonlyMap<string, ZipEntry>, content: string): string | null {
  const manifest = names.get('meta-inf/manifest.xml')
  if (manifest === undefined) return null
  const decoded = decodeXmlPart(manifest.data)
  if (!decoded.ok) return `${manifest.name} ${decoded.reason}`
  let entry: string | null = null
  for (const tag of xmlTags(decoded.text)) {
    const name = localName(tag.name)
    if (name === 'file-entry') {
      const path = tag.kind === 'start' ? localAttr(tag.attrs, 'full-path') : null
      entry = path === null ? null : resolveTarget('', path)
    } else if (name === 'encryption-data' && tag.kind !== 'end' && entry === 'content.xml') {
      return `${content} is encrypted`
    }
  }
  return null
}

// ---------------------------------------------------------------------------
// Inspect
// ---------------------------------------------------------------------------

/** Port of `clean_file.inspect_docx`, plus the text pass `--show` runs first. */
export async function inspectDocx(bytes: Uint8Array): Promise<DocxInspection> {
  const entries = await readZip(bytes)
  return inspectDocxEntries(entries)
}

/** The same inspection from already-parsed entries (used by the clean path). */
export function inspectDocxEntries(entries: readonly ZipEntry[]): DocxInspection {
  const layout = docxLayout(entries)
  const parts = partIndex(entries)
  const names = entries.map((entry) => entry.name)
  const back = new Map([...layout.roles].map(([real, canonical]) => [canonical, real]))
  const unreadableParts: UnreadablePart[] = []
  const part = (name: string | null | undefined): string =>
    name === null || name === undefined ? '' : partText(parts, name, unreadableParts)
  const document = part(back.get(PART_DOCUMENT))
  const settings = part(layout.settings)
  const comments = part(back.get(PART_COMMENTS))

  const rsids = new Set<string>()
  for (const match of document.matchAll(RSID_ATTR_RE)) {
    const value = match[0].split('"')[1]
    if (value !== undefined) rsids.add(value)
  }
  for (const match of settings.matchAll(SETTINGS_RSID_RE)) {
    const value = match[1]
    if (value !== undefined) rsids.add(value)
  }

  let tinyTextRuns = 0
  for (const match of document.matchAll(TINY_RE)) {
    const halfPoints = Number.parseInt(match[1] ?? '', 10)
    if (Number.isFinite(halfPoints) && halfPoints <= 4) tinyTextRuns += 1
  }

  const textParts = layout.text
  const nodes = textParts.flatMap((name) => xmlTextNodes(partText(parts, name, unreadableParts), W_T_RE))
  const text = nodes.join('')

  return {
    text,
    nodes,
    findings: find(text),
    unreadableParts,
    textParts,
    report: {
      hiddenRuns: countMatches(document, VANISH_RE),
      whiteTextRuns: countMatches(document, WHITE_RE),
      tinyTextRuns,
      trackedInsertions: countOccurrences(document, '<w:ins '),
      trackedDeletions: countOccurrences(document, '<w:del '),
      comments: countOccurrences(comments, '<w:comment '),
      rsids: rsids.size,
      metadata: collectMetadata(part(layout.core), part(layout.app)),
      customProps: layout.custom !== null,
      macros: names.some((name) => name.startsWith('word/vbaProject')),
      media: names.filter((name) => name.startsWith('word/media/')).length,
      embeddings: names.filter((name) => name.startsWith('word/embeddings/')).length,
    },
  }
}

// ---------------------------------------------------------------------------
// Clean
// ---------------------------------------------------------------------------

/** A cleaned package plus how many text nodes actually changed. */
export interface CleanedDocument {
  readonly bytes: Uint8Array
  readonly changedNodes: number
  /** Parts rewritten, in package order: what the UI reports as "touched". */
  readonly changedParts: readonly string[]
  /**
   * Parts the clean had to rewrite but could not read (an encoding it does not
   * know, or bytes that are not valid in the one it declares). Each is left
   * byte for byte as it was, so a caller must report the document as not
   * cleaned rather than clean.
   */
  readonly unreadableParts: readonly UnreadablePart[]
}

/**
 * One part with `edit` applied to its text, in the encoding it was stored in,
 * or the part untouched and named in `unreadable` when it cannot be decoded.
 * A part is never rewritten from a guess.
 */
export function rewriteXmlPart(
  entry: ZipEntry,
  edit: (xml: string) => string,
  unreadable: UnreadablePart[],
): { readonly entry: ZipEntry; readonly changed: boolean } {
  const decoded = decodeXmlPart(entry.data)
  if (!decoded.ok) {
    unreadable.push({ part: entry.name, reason: decoded.reason })
    return { entry, changed: false }
  }
  const xml = edit(decoded.text)
  if (xml === decoded.text) return { entry, changed: false }
  return { entry: { ...entry, data: encodeXmlPart(xml, decoded.encoding) }, changed: true }
}

/**
 * Rewrite a .docx with cleaned text, optionally blanked metadata and stripped
 * rsids. Every entry keeps its position and its compression method, so the
 * output differs from the input only where something was actually cleaned.
 */
export async function cleanDocx(
  bytes: Uint8Array,
  options: Partial<CleanOptions>,
  extras: DocumentExtras,
): Promise<CleanedDocument> {
  const entries = await readZip(bytes)
  return cleanDocxEntries(entries, options, extras)
}

/** The entry-level clean, so a caller that already parsed the zip pays once. */
export async function cleanDocxEntries(
  entries: readonly ZipEntry[],
  options: Partial<CleanOptions>,
  extras: DocumentExtras,
): Promise<CleanedDocument> {
  const cleanText = (text: string): string => clean(text, options).text
  const layout = docxLayout(entries)
  const textParts = new Set(layout.text)
  const out: ZipEntry[] = []
  const changedParts: string[] = []
  const unreadableParts: UnreadablePart[] = []
  let changedNodes = 0
  const rewrite = (entry: ZipEntry, edit: (xml: string) => string): void => {
    const done = rewriteXmlPart(entry, edit, unreadableParts)
    if (done.changed) changedParts.push(entry.name)
    out.push(done.entry)
  }

  for (const entry of entries) {
    const name = entry.name
    if (textParts.has(name)) {
      rewrite(entry, (source) => {
        const pass = cleanXmlTextNodes(source, W_T_RE, cleanText)
        changedNodes += pass.changed
        return extras.rsids ? pass.xml.replace(RSID_ATTR_RE, '') : pass.xml
      })
      continue
    }
    if (name === layout.settings && extras.rsids) {
      rewrite(entry, (source) => source.replace(RSIDS_BLOCK_RE, ''))
      continue
    }
    if (name === layout.core && extras.metadata) {
      rewrite(entry, (source) => blankTags(source, DOCX_CORE_FIELDS))
      continue
    }
    if (name === layout.app && extras.metadata) {
      rewrite(entry, (source) => blankTags(source, DOCX_APP_FIELDS))
      continue
    }
    if (name === layout.custom && extras.metadata) {
      // Dropped outright. The dangling relationship and content-type override
      // are tolerated by Word: `clean_file.py` makes the same trade.
      changedParts.push(name)
      continue
    }
    out.push(entry)
  }

  return { bytes: await writeZip(out), changedNodes, changedParts, unreadableParts }
}

/**
 * What the detector of hidden text (`./hidden.ts`) needs to know what lies
 * behind the words and how they are drawn, and never cleans: the styles, and
 * Word's settings (whether the page colour shows, how the theme's colours are
 * mapped). Handed over beside the text parts. Styles are the part the document
 * names, whatever it is called; one that cannot be read, or two of them, mean
 * any style may shade the words, or draw them.
 */
export function hiddenSideParts(format: 'docx' | 'odt', entries: readonly ZipEntry[]): Record<string, string> {
  const read = (name: string): string | null => {
    const entry = entries.find((candidate) => candidate.name === name)
    const decoded = entry === undefined ? null : decodeXmlPart(entry.data)
    return decoded?.ok === true ? decoded.text : null
  }
  if (format === 'odt') {
    const entry = entries.find((candidate) => candidate.name.toLowerCase() === 'styles.xml')
    return entry === undefined ? {} : { 'styles.xml': read(entry.name) ?? UNREAD_STYLES }
  }
  const { styles, settings } = docxLayout(entries)
  const [first] = styles
  return {
    'word/settings.xml': settings === null ? '' : (read(settings) ?? ''),
    ...(first === undefined ? {} : { 'word/styles.xml': (styles.length > 1 ? null : read(first)) ?? UNREAD_STYLES }),
  }
}
