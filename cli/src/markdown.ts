/**
 * Markdown marks: when `clean` removes them, and how every command reports them.
 *
 * The marks are the asterisks, hashes, backticks and quote markers a chat
 * answer leaves in text copied as plain text. Nothing about them is hidden, so
 * they are reported in a section of their own, never among the hidden
 * characters, and they never change an exit code.
 *
 * The pass belongs to the engine: `cleanWithMarkdown` runs the ordinary clean
 * and then removes the marks from its output, and it is the only place the two
 * are composed. It also holds the Markdown-file rule. This module turns the
 * command line into the engine's switches and words the report.
 *
 * WHEN THE PASS RUNS. `--markdown` turns it on for every input. The max bar
 * (`--bar max` or `--max`) turns it on too, except for a file whose extension
 * says it is Markdown (`.md`, `.mdx`, `.markdown`): there the marks are the
 * file's own formatting, and removing them would damage it. `--no-markdown`
 * keeps the max bar from turning it on. Standard input has no extension, so it
 * gets the pass at the max bar. Documents (`.docx`, `.odt`, `.html`) never get
 * it: the pass reads plain text only.
 */
import { findMarkdown, isMarkdownFileName } from '@ghostchars/engine/markdown'
import type { MarkdownKind, MarkdownReport, MarkdownSwitches } from '@ghostchars/engine/markdown'

import { UsageError } from './exit.js'
import type { FlagReader } from './options.js'
import type { Bar } from './options.js'
import * as strings from './strings.js'

/** Whether a path names a Markdown file, by the engine's own rule (the extension, any case). */
export function isMarkdownPath(path: string | null): boolean {
  return path !== null && isMarkdownFileName(path)
}

/** What the command line asked for, before any input is looked at. */
export interface MarkdownChoice {
  /** `--markdown`: every plain-text input, Markdown files included. */
  readonly explicit: boolean
  /** The max bar without `--no-markdown`: plain text that is not a Markdown file. */
  readonly atMax: boolean
}

/** `--markdown`, `--no-markdown` and the bar, read once. The two flags together are a usage error. */
export function readMarkdownChoice(values: FlagReader, bar: Bar): MarkdownChoice {
  const explicit = values.bool('--markdown')
  const optOut = values.bool('--no-markdown')
  if (explicit && optOut) throw new UsageError(strings.ERR_MARKDOWN_BOTH)
  const max = bar === 'max' || values.bool('--max')
  return { explicit, atMax: max && !optOut }
}

/** Whether the run asked for the pass at all, for any input. */
export function markdownWanted(choice: MarkdownChoice): boolean {
  return choice.explicit || choice.atMax
}

/**
 * The switches the engine's `cleanWithMarkdown` takes for one input. The
 * engine keeps a Markdown file's marks unless the pass was asked for by name,
 * which is `--markdown`; standard input has no file name.
 */
export function switchesFor(choice: MarkdownChoice, path: string | null): MarkdownSwitches {
  return {
    markdown: markdownWanted(choice),
    fileName: path ?? undefined,
    markdownFiles: choice.explicit,
  }
}

/** The total and the count of every kind, as every JSON payload carries them. */
export interface MarkdownCountsJson {
  readonly total: number
  readonly counts: Readonly<Record<MarkdownKind, number>>
}

export function markdownCounts(report: MarkdownReport): MarkdownCountsJson {
  return { total: report.findings.length, counts: report.counts }
}

/** The marks in a text, with the counts. Changes nothing. */
export function marksIn(text: string): MarkdownReport {
  return findMarkdown(text)
}

/** The quiet line for `inspect` and `report`, or nothing when the text has no marks. */
export function markdownFoundLines(label: string, path: string | null, report: MarkdownReport): string[] {
  const total = report.findings.length
  if (total === 0) return []
  return [strings.markdownFoundLine(label, total, report.counts, isMarkdownPath(path))]
}
