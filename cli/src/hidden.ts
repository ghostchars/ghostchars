/**
 * Text hidden by formatting: the engine's hidden-content records, as this
 * package reports them.
 *
 * The engine (`findHiddenText`, `findHiddenParts`) judges only what is written
 * inline: style attributes, `hidden`, `<font color>`, Word run, paragraph and
 * cell properties, ODF automatic styles, and in part what a Word or ODF named
 * style says. HTML stylesheets and classes are out of its reach, so an empty
 * result is never worded as
 * "nothing hidden": it is `strings.HIDDEN_NONE_FOUND`.
 *
 * A RECORD HOLDS TEXT AN ATTACKER WROTE. `text` is the hidden words and
 * `trigger` quotes the document's own style values, so every field printed on
 * a terminal goes through the engine's `escapeMessage` and a length cap, the
 * same pass a decoded payload gets. The JSON surface needs no such pass:
 * `JSON.stringify` escapes every control character.
 *
 * FOUR TIERS, NEVER MIXED. `deceptive` records (styling whose only plausible
 * purpose is to keep words out of sight, and interface text that reads like
 * an instruction to a model) are listed one by one with their words, their
 * reason and their place, and are what a warning counts. `interface` records
 * (tabs, tooltips, screen-reader labels, collapsed sections, comments,
 * tracked deletions) are hidden on purpose by nearly every page: listed with
 * their words under their own line, never warned on. `structural` ones
 * (bullets, numbers, clipboard markers, preheader filler) are one folded
 * count. The "could not judge" kinds are a quiet line of their own: a copy
 * from a dark-themed site produces `light-text-unknown-page` routinely, and it
 * is not hidden text, only text whose page colour the engine cannot see.
 *
 * WHAT COUNTS AGAINST A FILE. Only when the user opts in (`--hidden-content` on
 * `inspect` and `check`), and only deceptive records. Comments count only with
 * `--hidden-comments`, because nearly every HTML and Markdown file has one
 * with words in it, and a report that changed exit codes on upgrade would
 * break every script that relied on the old ones. `--hidden-interface` counts
 * every interface record with words (comments among them), for a pipeline
 * that hands documents to a model and wants to read every hidden word first;
 * the could-not-judge kinds never count, since they are not hidden text.
 */
import { findHiddenText, HIDDEN_UNJUDGED_KINDS, verifyHiddenText } from '@ghostchars/engine/hidden'
import type { HiddenKind, HiddenRecord } from '@ghostchars/engine'

import { escapeMessage } from './payloads.js'
import * as strings from './strings.js'

// ---------------------------------------------------------------------------
// vocabulary
// ---------------------------------------------------------------------------

/** The formats the detector reads. Plain text has no formatting to hide behind. */
export type HiddenFormat = 'html' | 'markdown' | 'docx' | 'odt'

/**
 * What the detector made of one input: its records, or the reason it could not
 * look (a package part in an encoding it does not read). The second is never
 * reported as an empty result.
 */
export type HiddenScan =
  | {
      readonly checked: true
      readonly records: readonly HiddenRecord[]
      /** The styles are there and could not be read: what they hide or draw is not known, so the check is not complete. */
      readonly stylesUnread?: boolean
    }
  | { readonly checked: false; readonly reason: string }

/** Whether a hidden-content flag counts records against a file, and which. */
export type HiddenRule = 'off' | 'on' | 'with-comments' | 'with-interface'

/**
 * Which records a warning counts: deceptive ones always, interface comments
 * too under `--hidden-comments`, every interface record under
 * `--hidden-interface`.
 */
export type HiddenScope = 'deceptive' | 'comments' | 'interface'

/** The kinds that mean "could not judge", never "hidden": the engine's list. */
export const UNJUDGED_KINDS: ReadonlySet<HiddenKind> = new Set<HiddenKind>(HIDDEN_UNJUDGED_KINDS)

const MARKDOWN_EXTENSIONS: ReadonlySet<string> = new Set(['.md', '.markdown', '.mdown', '.mkd'])
const HTML_EXTENSIONS: ReadonlySet<string> = new Set(['.html', '.htm', '.xhtml'])

/**
 * The string format a path's extension names, or null.
 *
 * Only the two text formats: a `.docx` or `.odt` file reaches the detector
 * through the document module, which already knows its kind.
 */
export function textFormatOf(path: string | null): 'html' | 'markdown' | null {
  if (path === null) return null
  const slash = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  const dot = path.lastIndexOf('.')
  if (dot <= slash + 1) return null
  const ext = path.slice(dot).toLowerCase()
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
  if (HTML_EXTENSIONS.has(ext)) return 'html'
  return null
}

/**
 * The rule the flags ask for. `--hidden-comments` or `--hidden-interface`
 * alone implies the rule; `--hidden-interface` implies `--hidden-comments`.
 */
export function hiddenRuleOf(content: boolean, comments: boolean, interfaceText = false): HiddenRule {
  if (interfaceText) return 'with-interface'
  if (comments) return 'with-comments'
  return content ? 'on' : 'off'
}

/** The three hidden-content switches as flags or tool arguments give them. */
export interface HiddenFlags {
  readonly content: boolean
  readonly comments: boolean
  readonly interfaceText: boolean
}

/** The rule the flags and a gate config ask for together: a switch is on when either sets it. */
export function gateRuleOf(
  flags: HiddenFlags,
  config: { readonly hiddenContent: boolean; readonly hiddenComments: boolean; readonly hiddenInterface: boolean },
): HiddenRule {
  return hiddenRuleOf(
    flags.content || config.hiddenContent,
    flags.comments || config.hiddenComments,
    flags.interfaceText || config.hiddenInterface,
  )
}

/** The records a rule's warning counts. */
export function scopeOf(rule: HiddenRule): HiddenScope {
  return rule === 'with-interface' ? 'interface' : rule === 'with-comments' ? 'comments' : 'deceptive'
}

/**
 * A record a warning counts: a `deceptive` one, whose styling has no purpose
 * but to keep text out of a reader's sight (escalated interface text among
 * them); under `--hidden-comments` an `interface` comment with words; under
 * `--hidden-interface` every `interface` record (a record of that class has
 * words). Never a could-not-judge record that was not escalated.
 */
export function warns(record: HiddenRecord, scope: HiddenScope = 'deceptive'): boolean {
  // A could-not-judge record is deceptive only when escalated, and then it warns.
  if (record.class === 'deceptive') return true
  if (UNJUDGED_KINDS.has(record.kind) || record.class !== 'interface') return false
  return scope === 'interface' || (scope === 'comments' && record.kind === 'comment')
}

/** A record the rule counts against a file. */
export function countsAgainst(record: HiddenRecord, rule: HiddenRule): boolean {
  return rule !== 'off' && warns(record, scopeOf(rule))
}

/** Every record in an HTML or Markdown text. */
export function hiddenInText(format: 'html' | 'markdown', text: string): readonly HiddenRecord[] {
  return findHiddenText(format, text)
}

// ---------------------------------------------------------------------------
// JSON
// ---------------------------------------------------------------------------

/**
 * The `hiddenContent` block of a result. Records are the engine's, untouched.
 * `checked: false` carries the reason and no record list at all, so a reader
 * cannot take a file that was never looked at for one with nothing in it.
 */
export type HiddenContentJson =
  | {
      readonly format: HiddenFormat
      readonly checked: true
      readonly deceptive: number
      readonly interface: number
      readonly structural: number
      readonly unjudged: number
      /** Characters of interface text in all (each record's full length). */
      readonly interfaceChars: number
      /** The records a warning counts under the rule in force. */
      readonly warned: number
      readonly records: readonly HiddenRecord[]
      /** Present when the document's styles could not be read: the check is not complete. */
      readonly stylesUnread?: true
      /** Present when the input was cleaned with `--hidden-content`. */
      readonly removed?: number
      /** Present with `removed`: what a second look at the output still finds. */
      readonly left?: readonly HiddenRecord[]
      /** Present when removal was asked for and refused: why, and nothing was changed. */
      readonly refused?: string
    }
  | { readonly format: HiddenFormat; readonly checked: false; readonly reason: string }

interface Tally {
  readonly deceptive: number
  readonly interface: number
  readonly structural: number
  readonly unjudged: number
  readonly interfaceChars: number
}

/** A record of the quiet interface list: interface class, and not could-not-judge. */
function isQuiet(record: HiddenRecord): boolean {
  return record.class === 'interface' && !UNJUDGED_KINDS.has(record.kind)
}

function tallyOf(records: readonly HiddenRecord[]): Tally {
  let deceptive = 0
  let quiet = 0
  let structural = 0
  let unjudged = 0
  let interfaceChars = 0
  for (const record of records) {
    if (record.class === 'deceptive') deceptive += 1
    else if (UNJUDGED_KINDS.has(record.kind)) unjudged += 1
    else if (record.class === 'interface') {
      quiet += 1
      interfaceChars += record.length
    } else structural += 1
  }
  return { deceptive, interface: quiet, structural, unjudged, interfaceChars }
}

export function hiddenContentJson(
  format: HiddenFormat,
  scan: HiddenScan,
  removal?: HiddenRemoval,
  scope: HiddenScope = 'deceptive',
): HiddenContentJson {
  if (!scan.checked) return { format, checked: false, reason: scan.reason }
  const base = {
    format,
    checked: true as const,
    ...tallyOf(scan.records),
    warned: suspiciousCount(scan.records, scope),
    records: scan.records,
    ...(scan.stylesUnread === true ? { stylesUnread: true as const } : {}),
  }
  if (removal === undefined) return base
  return removal.refused === null
    ? { ...base, removed: removal.removed, left: removal.left }
    : { ...base, removed: 0, left: scan.records, refused: removal.refused }
}

/** A string input's scan: the detector always reads a string. */
export function scanOfText(format: 'html' | 'markdown', text: string): HiddenScan {
  return { checked: true, records: findHiddenText(format, text) }
}

/** What `--hidden-content` did: removed, what a second look found, or why it refused. */
export interface HiddenRemoval {
  readonly removed: number
  readonly left: readonly HiddenRecord[]
  readonly refused: string | null
}

/**
 * Remove an HTML or Markdown input's removable records, or say why not: the
 * engine refuses a removal that would change the text a reader keeps, and
 * then nothing is changed.
 */
export function removeFromText(
  format: 'html' | 'markdown',
  source: string,
): { readonly text: string; readonly removal: HiddenRemoval } {
  const verified = verifyHiddenText(format, source)
  return {
    text: verified.output,
    removal: { removed: verified.removed, left: verified.remaining, refused: verified.refused },
  }
}

/** The records of a scan, for counting; empty when it could not look. */
export function recordsOf(scan: HiddenScan): readonly HiddenRecord[] {
  return scan.checked ? scan.records : []
}

// ---------------------------------------------------------------------------
// human lines
// ---------------------------------------------------------------------------

/**
 * A field from a document, safe for a terminal: `strings.forTerminal`, the one
 * escaper, under the name this module's callers use. Hidden words, triggers,
 * part names and reasons go through it; the string builders put every path
 * through it themselves. MCP content blocks too: the model reads them, and an
 * escape sequence is no more data there than on a terminal.
 */
export function shownField(text: string, limit: number): string {
  return strings.forTerminal(text, limit)
}

/** Where a record sits: `line:col` in a text, or the part and paragraph in a package. */
export function placeOf(record: HiddenRecord): string {
  if (record.line !== null && record.col !== null) return strings.hiddenPlaceLine(record.line, record.col)
  const part = shownField(record.part, 80)
  return record.paragraph === null ? part : strings.hiddenPlacePart(part, record.paragraph)
}

/** The hidden words of a record, escaped; the engine already capped them at 160. */
export function hiddenWords(record: HiddenRecord): string {
  const words = escapeMessage(record.text)
  return record.length > [...record.text].length ? strings.hiddenCut(words, record.length) : words
}

/**
 * The section: heading, lead sentence, each deceptive record with its words,
 * the interface records under their own line, the folded structural count, the
 * quiet could-not-judge lines, and a warning verdict when deceptive text is in
 * the file. With no record at all the
 * section is the heading and the truthful empty sentence.
 */
export function hiddenLines(
  label: string,
  scan: HiddenScan,
  scope: HiddenScope = 'deceptive',
  indent = '  ',
): string[] {
  const lines = [strings.hiddenHeading(label)]
  if (!scan.checked) {
    lines.push(`${indent}${strings.hiddenUnchecked(shownField(scan.reason, 300))}`)
    return lines
  }
  if (scan.stylesUnread === true) lines.push(`${indent}${strings.HIDDEN_STYLES_UNREAD}`)
  const records = scan.records
  const tally = tallyOf(records)
  const recordLines = (record: HiddenRecord, pad: string): string[] => [
    pad +
      strings.hiddenRecordLine(
        placeOf(record),
        strings.HIDDEN_REASONS[record.kind],
        shownField(record.trigger, 120),
        record.removable,
        record.escalated,
      ),
    `${pad}  ${hiddenWords(record)}`,
  ]
  const deceptive = records.filter((record) => record.class === 'deceptive')
  const quiet = records.filter(isQuiet)
  if (deceptive.length + quiet.length > 0) lines.push(`${indent}${strings.HIDDEN_LEAD}`)
  for (const record of deceptive) lines.push(...recordLines(record, indent))
  // Interface and review text under its own line: tabs, tooltips, screen-reader
  // labels, comments and tracked deletions are hidden on purpose and nearly
  // every page has some, so they are shown with their words but not warned on.
  if (quiet.length > 0) {
    lines.push(`${indent}${strings.hiddenInterfaceHead(quiet.length)}`)
    // Its size first: a page that keeps thousands of characters out of sight
    // is worth reading before it goes to a model, whatever each piece says.
    lines.push(`${indent}  ${strings.hiddenInterfaceSize(quiet.length, tally.interfaceChars)}`)
    if (tally.interfaceChars >= strings.HIDDEN_INTERFACE_LOT_CHARS) {
      lines.push(`${indent}  ${strings.HIDDEN_INTERFACE_LOT}`)
    }
    for (const record of quiet) lines.push(...recordLines(record, `${indent}  `))
  }
  if (tally.structural > 0) lines.push(`${indent}${strings.hiddenStructural(tally.structural)}`)
  const unjudged = new Map<HiddenKind, number>()
  for (const record of records) {
    if (UNJUDGED_KINDS.has(record.kind) && record.class !== 'deceptive') {
      unjudged.set(record.kind, (unjudged.get(record.kind) ?? 0) + 1)
    }
  }
  for (const [kind, count] of unjudged) {
    lines.push(`${indent}${strings.hiddenUnjudged(count, strings.HIDDEN_REASONS[kind])}`)
  }
  const warned = suspiciousCount(records, scope)
  if (warned > 0) lines.push(strings.hiddenWarning(label, warned))
  else if (quiet.length > 0) lines.push(`${indent}${strings.hiddenInterfaceOnly(quiet.length)}`)
  else if (tally.structural === 0) lines.push(`${indent}${strings.HIDDEN_NONE_FOUND}`)
  return lines
}

/**
 * After a removal: how many records went, and each one left in place with its
 * reason. `dryRun` words it as what a clean would do (`clean --check`).
 */
export function removalLines(
  label: string,
  removed: number,
  left: readonly HiddenRecord[],
  indent = '  ',
  dryRun = false,
): string[] {
  const lines = [
    dryRun ? strings.hiddenWouldRemove(label, removed, left.length) : strings.hiddenRemoved(label, removed, left.length),
  ]
  for (const record of left) {
    lines.push(
      indent +
        strings.hiddenLeftLine(
          placeOf(record),
          strings.HIDDEN_REASONS[record.kind],
          shownField(record.trigger, 120),
        ),
    )
  }
  return lines
}

/** The records a warning counts, the ones a clean without the switch names. */
export function suspiciousCount(records: readonly HiddenRecord[], scope: HiddenScope = 'deceptive'): number {
  return records.filter((record) => warns(record, scope)).length
}
