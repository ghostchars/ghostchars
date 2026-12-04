/**
 * `clean`: the command everything else is measured against.
 *
 * THE TEXT FLOW IS `strip_invisible.py`'s `main()` LINE FOR LINE. Read, clean
 * with the bare-string contract, compare, then take exactly one of three
 * branches: `--check` writes nothing ever, `-i` rewrites only a file that
 * actually changed, and everything else writes the whole cleaned text to
 * stdout. The `-c` delta is counted in CODEPOINTS, because Python's `len()`
 * counts codepoints and JavaScript's `.length` counts UTF-16 units, and a pin
 * copied from one tool has to mean the same thing in the other.
 *
 * WHY THE DOCUMENT BRANCH IS A LAZY IMPORT. `.docx`, `.odt` and `.html` are
 * handled by `dist/doc.js`, which carries a zip reader, an inflater and three
 * XML passes. A Markdown file must not pay to parse any of it, so the extension
 * is matched first and the module is read from disk only after that.
 *
 * WHY `--verify` DECODES THE OUTPUT, NOT THE PLAN. A plan says which options
 * remove the payloads it found in the input; it cannot see a record the clean
 * itself might create in a visible channel. Decoding what was actually
 * written is the only answer to "is anything still readable", so that is what
 * the verified line and exit 4 rest on. For a document it is the written
 * document, read back.
 *
 * MARKDOWN MARKS ARE A PLAIN-TEXT PASS. `--markdown`, or the max bar, runs the
 * engine's `cleanWithMarkdown` in place of the bare clean, so the marks go
 * after everything else. The max bar leaves a `.md`, `.mdx` or `.markdown` file
 * alone and says so; documents never get the pass. `src/markdown.ts` holds the
 * rule.
 *
 * WHY AN UNRECOGNIZED EXTENSION IS PLAIN TEXT. `clean_file.py` errors with
 * `unsupported type`; one command here covers both reference tools, so anything
 * that is not one of the four document extensions is text. This differs from
 * the Python reference. `--as text` forces that treatment for a document
 * extension too.
 */
import { readFileSync } from 'node:fs'
import { extname } from 'node:path'

import { clean, cleanText, removalPlan, summarize } from '@ghostchars/engine'
import type { CleanOptionKey, CleanOptions, Finding } from '@ghostchars/engine'
import { cleanWithMarkdown } from '@ghostchars/engine/markdown'
import type { MarkdownPass, MarkdownReport } from '@ghostchars/engine/markdown'

import type { ParsedCommand } from '../args.js'
import type {
  DocKind,
  DocumentExtras,
  DocumentInspection,
  PackageBad,
  PackageCleanOutcome,
  PackageKind,
  PackageResult,
} from '../doc/index.js'
import {
  EXIT_FINDINGS,
  EXIT_OK,
  EXIT_STILL_READABLE,
  EXIT_USAGE,
  ExitAccumulator,
  UsageError,
  worst,
} from '../exit.js'
import type { ExitCode } from '../exit.js'
import {
  hiddenContentJson,
  hiddenInText,
  hiddenRuleOf,
  removalLines,
  removeFromText,
  scopeOf,
  shownField,
  suspiciousCount,
  textFormatOf,
  type HiddenContentJson,
  type HiddenFormat,
  type HiddenRemoval,
  type HiddenScan,
  type HiddenScope,
} from '../hidden.js'
import {
  decodeUtf8,
  errLine,
  errnoOf,
  fileErrorMessage,
  out,
  readStdin,
  writeAtomic,
  writeAtomicBytes,
} from '../io.js'
import type {
  CleanMarkdownJson,
  CleanResultJson,
  CleanSummaryTotals,
  ResultError,
  ResultErrorKind,
  VerifiedJson,
} from '../json.js'
import { baseEnvelope, serializeJson } from '../json.js'
import {
  markdownCounts,
  markdownWanted,
  marksIn,
  readMarkdownChoice,
  switchesFor,
  type MarkdownChoice,
} from '../markdown.js'
import {
  flagsFor,
  optionNames,
  planKeys,
  readBar,
  readCleanOptions,
  withKeys,
} from '../options.js'
import { nothingReadable, payloadsIn, payloadsJson, planJson, planLines, verifiedSentence } from '../payloads.js'
import type { Bar } from '../options.js'
import { cpLength, rewriteSites } from '../positions.js'
import * as strings from '../strings.js'

// ---------------------------------------------------------------------------
// the document bundle
// ---------------------------------------------------------------------------

/**
 * The four functions `dist/doc.js` exports, as this module needs to see them.
 *
 * The shape is checked at load time rather than trusted, because a dynamic
 * import of a URL is typed `any` and this package bans both `any` and `as`. The
 * predicate below is the one place the boundary is crossed, and a bundle that
 * does not answer to all four names fails loudly instead of throwing
 * `undefined is not a function` three frames later.
 */
export interface DocModule {
  inspectPackage(
    kind: PackageKind,
    bytes: Uint8Array,
  ): Promise<PackageResult<DocumentInspection>>
  cleanPackage(
    kind: PackageKind,
    bytes: Uint8Array,
    options: CleanOptions,
    extras: DocumentExtras,
    removeHidden?: boolean,
  ): Promise<PackageResult<PackageCleanOutcome>>
  inspectPage(source: string): DocumentInspection
  cleanPage(source: string, options: CleanOptions): string
}

function isDocModule(value: unknown): value is DocModule {
  if (typeof value !== 'object' || value === null) return false
  return (
    'inspectPackage' in value &&
    typeof value.inspectPackage === 'function' &&
    'cleanPackage' in value &&
    typeof value.cleanPackage === 'function' &&
    'inspectPage' in value &&
    typeof value.inspectPage === 'function' &&
    'cleanPage' in value &&
    typeof value.cleanPage === 'function'
  )
}

let cachedDocModule: DocModule | undefined

/**
 * Load `dist/doc.js`, once per process.
 *
 * `import.meta.url` is `dist/main.js` in the shipped bundle and this file's own
 * URL under vitest, and `./doc.js` resolves next to it in both. The natural home
 * for this loader would be a `src/doc/load.ts`, but the entry-point list in
 * `scripts/build.mjs` names only `src/doc/index.ts`, and importing that module
 * from here by value would pull the whole zip reader back into `dist/main.js`,
 * which is the one thing the split exists to prevent. So it lives here, and
 * `src/commands/inspect.ts` imports it.
 */
export async function loadDocModule(): Promise<DocModule> {
  if (cachedDocModule !== undefined) return cachedDocModule
  const specifier = new URL('./doc.js', import.meta.url).href
  const loaded: unknown = await import(specifier)
  if (!isDocModule(loaded)) {
    throw new Error(`${specifier} is not the ghostchars document bundle`)
  }
  cachedDocModule = loaded
  return loaded
}

const DOC_EXTENSIONS: Readonly<Record<string, DocKind>> = {
  '.docx': 'docx',
  '.odt': 'odt',
  '.html': 'html',
  '.htm': 'html',
}

/** Which treatment a path gets. Decided once, from the extension, case-folded. */
export function kindOf(path: string | null, forceText: boolean): DocKind | 'text' {
  if (path === null || forceText) return 'text'
  return DOC_EXTENSIONS[extname(path).toLowerCase()] ?? 'text'
}

/** `essay.docx` becomes `essay.clean.docx`, exactly as `clean_file.py` does. */
export function siblingCleanPath(path: string): string {
  const ext = extname(path)
  return `${path.slice(0, path.length - ext.length)}.clean${ext}`
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

interface Settings {
  readonly bar: Bar
  readonly options: CleanOptions
  readonly inPlace: boolean
  readonly count: boolean
  readonly check: boolean
  readonly json: boolean
  readonly label: string
  readonly forceText: boolean
  readonly output: string | undefined
  readonly extras: DocumentExtras
  /** Decode the cleaned text and report it. On under `--remove-messages` too. */
  readonly verify: boolean
  readonly removeMessages: boolean
  /** Remove text hidden by formatting first. Off unless asked; no bar turns it on. */
  readonly hiddenContent: boolean
  /** Which hidden records the "left in" warning counts: `--hidden-interface` widens it. */
  readonly hiddenScope: HiddenScope
  /** `--markdown`, `--no-markdown` and the max bar: which inputs get the Markdown pass. */
  readonly markdown: MarkdownChoice
}

function readSettings(parsed: ParsedCommand): Settings {
  const values = parsed.values
  const bar = readBar(values)
  const mode = values.string('--as') ?? 'auto'
  if (mode !== 'auto' && mode !== 'text') throw new UsageError(strings.errBadAs(mode))
  return {
    bar,
    options: readCleanOptions(values, bar),
    inPlace: values.bool('--in-place'),
    count: values.bool('--count'),
    check: values.bool('--check'),
    json: values.bool('--json'),
    label: values.string('--stdin-name') ?? strings.STDIN_LABEL,
    forceText: mode === 'text',
    output: values.string('--output'),
    extras: { metadata: values.bool('--metadata'), rsids: values.bool('--rsids') },
    verify: values.bool('--verify') || values.bool('--remove-messages'),
    removeMessages: values.bool('--remove-messages'),
    hiddenContent: values.bool('--hidden-content'),
    hiddenScope: scopeOf(hiddenRuleOf(false, false, values.bool('--hidden-interface'))),
    markdown: readMarkdownChoice(values, bar),
  }
}

// ---------------------------------------------------------------------------
// text hidden by formatting
// ---------------------------------------------------------------------------

/**
 * Say on stderr what happened to text hidden by formatting, and return the
 * JSON block. With the switch: how many pieces went (under `--check`, would
 * go) and each one left in place with its reason. Without it: a one-line note
 * naming the file when suspicious hidden text is still in it, so a clean
 * never reads as an all-clear for a file that still hides words from its
 * reader.
 */
function reportHidden(
  label: string,
  format: HiddenFormat,
  found: HiddenScan,
  removal: HiddenRemoval | undefined,
  settings: Settings,
): HiddenContentJson {
  if (!settings.json) {
    if (!found.checked) {
      errLine(`${shownField(label, 1000)}: ${strings.hiddenUnchecked(shownField(found.reason, 300))}`)
    } else if (removal !== undefined) {
      for (const line of removalLines(label, removal.removed, removal.left, '  ', settings.check)) errLine(line)
    } else {
      const suspicious = suspiciousCount(found.records, settings.hiddenScope)
      if (suspicious > 0) errLine(strings.hiddenNotRemoved(label, suspicious))
    }
  }
  return hiddenContentJson(format, found, removal, settings.hiddenScope)
}

/**
 * A string input with its removable hidden records gone, or the refusal: the
 * engine refuses a removal that would change the text a reader keeps, and then
 * the clean writes nothing and exits 2, as `clean_file.py` does. Under
 * `--check` the same removal runs in memory and the refusal is worded as what
 * a clean would do, with the same exit code.
 */
function withoutHiddenText(
  label: string,
  format: 'html' | 'markdown',
  source: string,
  dryRun: boolean,
): { readonly text: string; readonly removed: number } | { readonly refusal: Outcome } {
  const done = removeFromText(format, source)
  const refused = done.removal.refused
  if (refused === null) return { text: done.text, removed: done.removal.removed }
  const reason = shownField(refused, 300)
  const whole = dryRun ? strings.errHiddenWouldRefuse(label, reason) : strings.errHiddenRefused(label, reason)
  errLine(whole)
  return { refusal: failure(label, 'hidden-refused', withoutPath(shownField(label, 1000), whole)) }
}

// ---------------------------------------------------------------------------
// --remove-messages and --verify
// ---------------------------------------------------------------------------

/** The options one input is cleaned under, and what `--remove-messages` added. */
interface InputOptions {
  readonly options: CleanOptions
  readonly added: readonly CleanOptionKey[]
}

/**
 * The resolved options, plus, under `--remove-messages`, the union of the
 * plan's keys for THIS input. Each input gets its own plan: two files need
 * not hide their messages the same way, and turning on a switch for one must
 * not rewrite the other.
 */
function optionsForInput(label: string, text: string, settings: Settings): InputOptions {
  if (!settings.removeMessages) return { options: settings.options, added: [] }
  // Planned whatever the input decodes to: a clean can make a message the
  // input did not hold, and the plan names what removes that too.
  const added = planKeys(removalPlan(text, settings.options))
  if (added.length > 0 && !settings.json) {
    errLine(strings.removeMessagesTurnedOn(label, flagsFor(added)))
  }
  return { options: withKeys(settings.options, added), added }
}

/** What `--verify` decided about one input. */
interface Verified {
  readonly code: ExitCode
  readonly json: VerifiedJson
}

/**
 * Decode the cleaned text, print the verified line, and when a message is
 * still readable, the plan for the input under the options it was cleaned
 * with: which flags would remove what is left, or that none would.
 */
function verifyInput(
  label: string,
  input: string,
  cleaned: string,
  options: CleanOptions,
  settings: Settings,
  document = false,
): Verified | undefined {
  if (!settings.verify) return undefined
  const remaining = payloadsIn(cleaned)
  const readable = !nothingReadable(remaining)
  const plan = readable ? removalPlan(input, options) : []
  if (!settings.json) {
    errLine(strings.verifyLine(label, verifiedSentence(remaining)))
    if (document) errLine(strings.documentLineSchemesLine(label))
    for (const line of planLines(label, input, plan, () => cleanText(input, options))) errLine(line)
  }
  return {
    code: readable ? EXIT_STILL_READABLE : EXIT_OK,
    json: {
      nothingReadable: !readable,
      remaining: payloadsJson(cleaned, remaining),
      removalPlan: planJson(input, plan, () => cleanText(input, options)),
    },
  }
}

/** An input's exit code, made worse by what verify found. */
function withVerified(code: ExitCode, verified: Verified | undefined): ExitCode {
  return verified === undefined ? code : worst(code, verified.code)
}

// ---------------------------------------------------------------------------
// Markdown marks
// ---------------------------------------------------------------------------

/** A plain-text input cleaned, with what the Markdown pass did and removed. */
interface Cleaned {
  readonly text: string
  readonly pass: MarkdownPass
  readonly removed: MarkdownReport | null
}

/**
 * The clean, then the Markdown pass when this input gets it. The engine's
 * `cleanWithMarkdown` composes the two and applies the Markdown-file rule;
 * when the run did not ask for the pass at all this is the bare clean,
 * unchanged, without the findings `cleanWithMarkdown` would build.
 */
function cleanPlain(text: string, options: CleanOptions, path: string | null, settings: Settings): Cleaned {
  if (!markdownWanted(settings.markdown)) {
    return { text: cleanText(text, options), pass: 'off', removed: null }
  }
  const both = cleanWithMarkdown(text, options, switchesFor(settings.markdown, path))
  return { text: both.text, pass: both.markdownPass, removed: both.markdown }
}

/**
 * Say on stderr that a Markdown file kept its marks at the max bar, and
 * return the JSON block, computed only when something reads it.
 */
function markdownOutcome(label: string, cleaned: Cleaned, settings: Settings): () => CleanMarkdownJson {
  const left = (): MarkdownReport => marksIn(cleaned.text)
  if (cleaned.pass === 'kept-markdown-file' && !settings.json) errLine(strings.markdownKeptLine(label))
  return () =>
    cleaned.removed !== null
      ? { applied: true, ...markdownCounts(cleaned.removed) }
      : {
          applied: false,
          ...(cleaned.pass === 'kept-markdown-file' ? { skipped: 'markdown-file' } : {}),
          ...markdownCounts(left()),
        }
}

/**
 * A document never gets the pass. When `--markdown` asked for it, say so on
 * stderr, as the limit of `--verify` on a document is said, and leave the
 * exit code alone. The JSON block is there whenever the run asked.
 */
function markdownForDocument(label: string, settings: Settings): { markdown?: CleanMarkdownJson } {
  if (!markdownWanted(settings.markdown)) return {}
  if (settings.markdown.explicit && !settings.json) errLine(strings.markdownDocumentLine(label))
  return { markdown: { applied: false, skipped: 'document' } }
}

// ---------------------------------------------------------------------------
// one input
// ---------------------------------------------------------------------------

interface Outcome {
  readonly code: ExitCode
  readonly result: CleanResultJson
}

/**
 * The message without its `{path}: ` prefix.
 *
 * `src/strings.ts` owns every sentence and spells each of these with the path
 * already attached, which is right for stderr and wrong for a JSON field that
 * already has a `path` key beside it. Trimming the prefix here keeps one copy
 * of the words rather than a second, drifting one in this module.
 */
function withoutPath(path: string, whole: string): string {
  return whole.startsWith(`${path}: `) ? whole.slice(path.length + 2) : whole
}

function failure(path: string, kind: ResultErrorKind, message: string): Outcome {
  return { code: EXIT_USAGE, result: { path, ok: false, error: { kind, message } } }
}

/** Read a file as bytes, printing the diagnostic and classifying the failure. */
export function readInputBytes(
  path: string,
): { ok: true; bytes: Buffer } | { ok: false; error: ResultError } {
  try {
    return { ok: true, bytes: readFileSync(path) }
  } catch (error) {
    const message = strings.errnoMessage(errnoOf(error))
    errLine(strings.errFile(path, message))
    return { ok: false, error: { kind: 'unreadable', message } }
  }
}

/**
 * Read a file as text.
 *
 * This is `io.readTextFile` with the failure kept rather than collapsed into
 * `null`: the two ways a read can fail mean different things to a caller, and
 * `--json` has a field that says which one happened. The stderr output is the
 * same in both, because it comes from the same two strings.
 */
export function readInputText(
  path: string,
): { ok: true; text: string } | { ok: false; error: ResultError } {
  const read = readInputBytes(path)
  if (!read.ok) return read
  const text = decodeUtf8(read.bytes)
  if (text === null) {
    const whole = strings.errNotUtf8(path)
    errLine(whole)
    return { ok: false, error: { kind: 'not-utf8', message: withoutPath(path, whole) } }
  }
  return { ok: true, text }
}

/**
 * One result, built as cheaply as the run allows.
 *
 * WITHOUT `--json` NOTHING BELOW IS PRINTED, so nothing below is computed. That
 * matters: `clean` is the command a CI walk calls over hundreds of files, and
 * the summary needs a second full scan of the text that the bare-string clean
 * never had to do. The batched golden replay cleans 134 files per spawn and
 * would pay for it 134 times.
 */
function resultFor(
  path: string,
  changed: boolean,
  written: boolean,
  text: string,
  cleanedText: () => string,
  settings: Settings,
  includeText: boolean,
  input: InputOptions,
  verified: Verified | undefined,
): CleanResultJson {
  if (!settings.json) return { path, ok: true, changed, written }
  const options = input.options
  const cleaned = cleanedText()
  const findings: readonly Finding[] = clean(text, options).findings
  // Uncapped on purpose here, unlike the MCP tool: this payload already carries
  // the whole cleaned text, it goes to one caller's stdout rather than into a
  // shared server's response, and `clean` has no `--limit`.
  const sites = options.punct ? rewriteSites(text, options).sites : undefined
  return {
    path,
    ok: true,
    changed,
    written,
    summary: summarize(findings),
    charsDelta: cpLength(text) - cpLength(cleaned),
    ...(sites === undefined ? {} : { rewriteSites: sites }),
    ...(settings.removeMessages ? { optionsAdded: [...input.added] } : {}),
    ...(verified === undefined ? {} : { verified: verified.json }),
    ...(includeText ? { text: cleaned } : {}),
  }
}

/**
 * Plain text, from stdin or from a file.
 *
 * The order of the three branches is the reference CLI's own, and so is the
 * rule that `-c` prints its line AFTER the write and only when `--check` is off:
 * under `--check` the reference prints `would change` instead, and only when
 * something would.
 */
async function handleText(path: string | null, settings: Settings): Promise<Outcome> {
  const label = path ?? settings.label
  let text: string
  if (path === null) {
    text = await readStdin(settings.label)
  } else {
    const read = readInputText(path)
    if (!read.ok) return { code: EXIT_USAGE, result: { path: label, ok: false, error: read.error } }
    text = read.text
  }

  const input = optionsForInput(label, text, settings)
  // Markdown and HTML read as text (`.md` always is) carry formatting, so the
  // hidden-content pass runs on them; `--as text` says the file is plain text.
  const format = settings.forceText ? null : textFormatOf(path)
  const found = format === null ? [] : hiddenInText(format, text)
  const stripped =
    format !== null && settings.hiddenContent
      ? withoutHiddenText(label, format, text, settings.check)
      : { text, removed: 0 }
  if ('refusal' in stripped) return stripped.refusal
  const done = cleanPlain(stripped.text, input.options, path, settings)
  const cleaned = done.text
  const changed = cleaned !== text
  const provide = (): string => cleaned
  const markdownJson = markdownOutcome(label, done, settings)
  const hiddenJson = (): { hiddenContent?: HiddenContentJson } =>
    format === null
      ? {}
      : {
          hiddenContent: reportHidden(
            label,
            format,
            { checked: true, records: found },
            settings.hiddenContent
              ? { removed: stripped.removed, left: hiddenInText(format, cleaned), refused: null }
              : undefined,
            settings,
          ),
        }
  // Under `--json` only: without it nothing reads the block, so the marks left
  // in the output are never counted.
  const extraJson = (): { hiddenContent?: HiddenContentJson; markdown?: CleanMarkdownJson } =>
    settings.json ? { ...hiddenJson(), markdown: markdownJson() } : hiddenJson()

  if (settings.check) {
    if (changed && settings.count && !settings.json) errLine(strings.wouldChangeLine(label))
    const verified = verifyInput(label, text, cleaned, input.options, settings)
    return {
      code: withVerified(changed ? EXIT_FINDINGS : EXIT_OK, verified),
      result: {
        ...resultFor(label, changed, false, text, provide, settings, false, input, verified),
        ...extraJson(),
      },
    }
  }

  let written = false
  const destination = settings.inPlace && path !== null ? path : settings.output
  if (destination !== undefined) {
    // Under `-i` an unchanged file is never opened, so its mtime and inode
    // survive. A named `-o` destination is always written: the caller asked for
    // that file to exist.
    if (changed || !settings.inPlace) {
      try {
        writeAtomic(destination, cleaned)
        written = true
      } catch (error) {
        const message = strings.errnoMessage(errnoOf(error))
        errLine(fileErrorMessage(destination, error))
        return failure(label, 'unwritable', message)
      }
    }
  } else if (!settings.json) {
    out(cleaned)
  }

  if (settings.count && !settings.json) {
    errLine(strings.countLine(label, cpLength(text) - cpLength(cleaned)))
  }
  const verified = verifyInput(label, text, cleaned, input.options, settings)

  return {
    code: withVerified(EXIT_OK, verified),
    result: {
      ...resultFor(label, changed, written, text, provide, settings, !written, input, verified),
      ...extraJson(),
    },
  }
}

/** Where a cleaned document goes when it is not being rewritten in place. */
function destinationFor(path: string, settings: Settings): string {
  if (settings.inPlace) return path
  return settings.output ?? siblingCleanPath(path)
}

/**
 * Broken versus hostile, kept apart because the distinction is the only part a
 * person can act on: one says the file came from somewhere bad, the other says
 * do not open it at all.
 */
export function reportPackageFailure(path: string, kind: PackageKind, failed: PackageBad): ResultError {
  // The reason names a part from the archive and what was wrong with it, both
  // written by whoever made the file: escaped and capped before the terminal.
  const shown = shownField(path, 1000)
  const reason = shownField(failed.reason ?? '', 300)
  const whole =
    failed.failure === 'expands-too-far'
      ? strings.errExpandsTooFar(path)
      : failed.failure === 'unreadable-part'
        ? strings.errUnreadablePart(path, reason)
        : failed.failure === 'hidden-unchecked'
          ? strings.errHiddenUnchecked(path, reason)
          : failed.failure === 'package-unread'
            ? strings.errPackageUnread(path, reason)
            : failed.failure === 'hidden-refused'
              ? strings.errHiddenRefused(path, reason)
              : strings.errBadPackage(path, kind)
  errLine(whole)
  return { kind: failed.failure, message: withoutPath(shown, whole) }
}

/** `.docx` and `.odt`: one archive read, then either a report or a rewrite. */
async function handlePackage(
  path: string,
  kind: PackageKind,
  settings: Settings,
): Promise<Outcome> {
  const doc = await loadDocModule()
  const read = readInputBytes(path)
  if (!read.ok) return { code: EXIT_USAGE, result: { path, ok: false, error: read.error } }

  // The document's text is needed before the clean only when there is
  // something to plan; otherwise the archive is read exactly once.
  let input: InputOptions = { options: settings.options, added: [] }
  if (settings.check || settings.removeMessages) {
    const inspected = await doc.inspectPackage(kind, read.bytes)
    if (!inspected.ok) {
      return {
        code: EXIT_USAGE,
        result: { path, ok: false, error: reportPackageFailure(path, kind, inspected) },
      }
    }
    const text = inspected.value.text
    input = optionsForInput(path, text, settings)
    const unread = inspected.value.unreadableParts[0]
    if (settings.check && unread !== undefined) {
      // A part that was not read cannot be said to need no change.
      const shown = shownField(path, 1000)
      const whole = strings.errDocumentPartUnread(
        path,
        shownField(unread.part, 80),
        shownField(unread.reason, 300),
      )
      errLine(whole)
      return failure(path, 'unreadable-part', withoutPath(shown, whole))
    }
    if (settings.check) {
      const cleaned = cleanText(text, input.options)
      const found = inspected.value.hidden
      if (settings.hiddenContent && !found.checked) {
        // Nothing would be written either: a clean that claims removal must have read the file.
        return {
          code: EXIT_USAGE,
          result: {
            path,
            ok: false,
            error: reportPackageFailure(path, kind, {
              ok: false,
              failure: 'hidden-unchecked',
              reason: found.reason,
            }),
          },
        }
      }
      // The dry run removes for real, in memory: the same removal and the
      // same well-formedness check as the clean, so a file the clean would
      // refuse is said to be refused, with the clean's exit code, never
      // "would change"; and what is left is read back from the output.
      let removal: HiddenRemoval | undefined
      if (settings.hiddenContent) {
        const trial = await doc.cleanPackage(kind, read.bytes, input.options, settings.extras, true)
        if (!trial.ok) {
          if (trial.failure !== 'hidden-refused') {
            return {
              code: EXIT_USAGE,
              result: { path, ok: false, error: reportPackageFailure(path, kind, trial) },
            }
          }
          const whole = strings.errHiddenWouldRefuse(path, shownField(trial.reason ?? '', 300))
          errLine(whole)
          return failure(path, 'hidden-refused', withoutPath(shownField(path, 1000), whole))
        }
        removal = trial.value.hidden ?? undefined
      }
      const hiddenGoes = (removal?.removed ?? 0) > 0
      // A document also changes when only its metadata or its rsids would go, and
      // neither of those shows up in the text. `clean_file.py` says the same.
      const changed =
        cleaned !== text || settings.extras.metadata || settings.extras.rsids || hiddenGoes
      if (changed && settings.count && !settings.json) errLine(strings.wouldChangeLine(path))
      const verified = verifyInput(path, text, cleaned, input.options, settings, true)
      return {
        code: withVerified(changed ? EXIT_FINDINGS : EXIT_OK, verified),
        result: {
          ...resultFor(path, changed, false, text, () => cleaned, settings, false, input, verified),
          lineSchemesRead: false,
          hiddenContent: reportHidden(path, kind, found, removal, settings),
          ...markdownForDocument(path, settings),
        },
      }
    }
  }

  const cleaned = await doc.cleanPackage(
    kind,
    read.bytes,
    input.options,
    settings.extras,
    settings.hiddenContent,
  )
  if (!cleaned.ok) {
    return {
      code: EXIT_USAGE,
      result: { path, ok: false, error: reportPackageFailure(path, kind, cleaned) },
    }
  }
  const destination = destinationFor(path, settings)
  try {
    writeAtomicBytes(destination, cleaned.value.bytes)
  } catch (error) {
    const message = strings.errnoMessage(errnoOf(error))
    errLine(fileErrorMessage(destination, error))
    return failure(path, 'unwritable', message)
  }

  if (settings.count && !settings.json) {
    const extra =
      (settings.extras.metadata ? strings.DOCUMENT_EXTRA_METADATA : '') +
      (settings.extras.rsids ? strings.DOCUMENT_EXTRA_RSIDS : '')
    errLine(strings.documentCountLine(path, cleaned.value.changedNodes, extra, destination))
  }

  const text = cleaned.value.text
  let verified: Verified | undefined
  if (settings.verify) {
    // Read back what was written: the verified line is about the document on
    // disk, not about a plain-text approximation of it.
    const written = await doc.inspectPackage(kind, cleaned.value.bytes)
    const after = written.ok ? written.value.text : cleanText(text, input.options)
    verified = verifyInput(path, text, after, input.options, settings, true)
  }
  const hiddenContent = reportHidden(
    path,
    kind,
    cleaned.value.hiddenFound,
    cleaned.value.hidden ?? undefined,
    settings,
  )
  return {
    code: withVerified(EXIT_OK, verified),
    result: {
      ...resultFor(
        path,
        cleaned.value.changedParts.length > 0,
        true,
        text,
        () => cleanText(text, input.options),
        settings,
        false,
        input,
        verified,
      ),
      lineSchemesRead: false,
      hiddenContent,
      ...markdownForDocument(path, settings),
    },
  }
}

/**
 * `.html` and `.htm`, cleaned structurally.
 *
 * The `-c` delta is measured over the whole SOURCE, not over the visible text,
 * because that is the number `clean_file.py` prints and it is the honest answer
 * to "how much did this file shrink".
 */
async function handlePage(path: string, settings: Settings): Promise<Outcome> {
  const doc = await loadDocModule()
  const read = readInputText(path)
  if (!read.ok) return { code: EXIT_USAGE, result: { path, ok: false, error: read.error } }
  const source = read.text

  // A page hides its messages in its visible text, so that is what is planned
  // for and what is decoded again afterwards, never the markup.
  const visible = settings.verify ? doc.inspectPage(source).text : ''
  const input = optionsForInput(path, visible, settings)
  // Text hidden by formatting goes before the text nodes are cleaned, as in
  // `clean_file.py --hidden-content`, and the output is looked at again.
  const found = hiddenInText('html', source)
  const stripped = settings.hiddenContent
    ? withoutHiddenText(path, 'html', source, settings.check)
    : { text: source, removed: 0 }
  if ('refusal' in stripped) return stripped.refusal
  const cleaned = doc.cleanPage(stripped.text, input.options)
  const changed = cleaned !== source
  const provide = (): string => cleaned
  const verifyPage = (): Verified | undefined =>
    verifyInput(path, visible, doc.inspectPage(cleaned).text, input.options, settings)
  const hiddenContent = (): HiddenContentJson =>
    reportHidden(
      path,
      'html',
      { checked: true, records: found },
      settings.hiddenContent
        ? { removed: stripped.removed, left: hiddenInText('html', cleaned), refused: null }
        : undefined,
      settings,
    )

  if (settings.check) {
    if (changed && settings.count && !settings.json) errLine(strings.wouldChangeLine(path))
    const verified = verifyPage()
    return {
      code: withVerified(changed ? EXIT_FINDINGS : EXIT_OK, verified),
      result: {
        ...resultFor(path, changed, false, source, provide, settings, false, input, verified),
        hiddenContent: hiddenContent(),
        ...markdownForDocument(path, settings),
      },
    }
  }

  const destination = destinationFor(path, settings)
  let written = false
  if (changed || destination !== path) {
    try {
      writeAtomic(destination, cleaned)
      written = true
    } catch (error) {
      const message = strings.errnoMessage(errnoOf(error))
      errLine(fileErrorMessage(destination, error))
      return failure(path, 'unwritable', message)
    }
  }

  if (settings.count && !settings.json) {
    errLine(strings.documentCharsLine(path, cpLength(source) - cpLength(cleaned), destination))
  }
  const verified = verifyPage()

  return {
    code: withVerified(EXIT_OK, verified),
    result: {
      ...resultFor(path, changed, written, source, provide, settings, false, input, verified),
      hiddenContent: hiddenContent(),
      ...markdownForDocument(path, settings),
    },
  }
}

// ---------------------------------------------------------------------------
// the command
// ---------------------------------------------------------------------------

function totals(results: readonly CleanResultJson[], verify: boolean): CleanSummaryTotals {
  let removed = 0
  let replaced = 0
  let keptLoadBearing = 0
  let foundNotTargeted = 0
  let filesChanged = 0
  let filesUnchanged = 0
  let filesSkipped = 0
  let filesStillReadable = 0
  for (const result of results) {
    if (!result.ok) {
      filesSkipped += 1
      continue
    }
    const summary = result.summary
    if (summary !== undefined) {
      removed += summary.removed
      replaced += summary.replaced
      keptLoadBearing += summary.keptLoadBearing
      foundNotTargeted += summary.foundNotTargeted
    }
    if (result.changed === true) filesChanged += 1
    else filesUnchanged += 1
    if (result.verified?.nothingReadable === false) filesStillReadable += 1
  }
  return {
    removed,
    replaced,
    keptLoadBearing,
    foundNotTargeted,
    filesChanged,
    filesUnchanged,
    filesSkipped,
    ...(verify ? { filesStillReadable } : {}),
  }
}

export async function run(parsed: ParsedCommand): Promise<number> {
  const settings = readSettings(parsed)
  const paths = parsed.positionals

  // Every usage error is raised before a single byte is read, so a command that
  // cannot possibly work never half-rewrites a tree first.
  if (settings.inPlace && paths.length === 0) {
    throw new UsageError(strings.ERR_IN_PLACE_NEEDS_FILES)
  }
  if (settings.output !== undefined && settings.inPlace) {
    throw new UsageError(strings.ERR_OUTPUT_WITH_IN_PLACE)
  }
  if (settings.output !== undefined && paths.length > 1) {
    throw new UsageError(strings.ERR_OUTPUT_NEEDS_ONE_INPUT)
  }

  const inputs: readonly (string | null)[] = paths.length === 0 ? [null] : paths
  const exit = new ExitAccumulator()
  const results: CleanResultJson[] = []

  for (const path of inputs) {
    const kind = kindOf(path, settings.forceText)
    const outcome =
      path === null || kind === 'text'
        ? await handleText(path, settings)
        : kind === 'html'
          ? await handlePage(path, settings)
          : await handlePackage(path, kind, settings)
    exit.add(outcome.code)
    results.push(outcome.result)
  }

  const code = exit.code
  if (settings.json) {
    out(
      serializeJson({
        ...baseEnvelope('clean', code),
        bar: settings.bar,
        options: optionNames(settings.options),
        markdown: markdownWanted(settings.markdown),
        summary: totals(results, settings.verify),
        results,
      }),
    )
  }
  return code
}
