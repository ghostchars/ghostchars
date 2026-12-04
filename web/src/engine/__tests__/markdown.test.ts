/**
 * Markdown marks parity: the TypeScript port against `markdown_marks.py`.
 *
 * `__fixtures__/markdown.json` is what `tools/gen_golden.py` writes from the
 * reference: for every case, documented exposure and hostile input in
 * `tests/test_markdown_marks.py`, what `strip_markdown()` returned and what a
 * second strip of that output returned, plus the character classes the
 * flanking rules use. The generator writes the same bytes to
 * `tests/fixtures/markdown.json`, which the Swift package also replays, and
 * the first test fails when the two copies differ.
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'
import { z } from 'zod'

import { clean, MAX_OPTIONS } from '../clean'
import {
  CLEAN_LEVELS,
  cleanWithMarkdown,
  findMarkdown,
  isMarkdownCjk,
  isMarkdownFileName,
  isMarkdownPunctuation,
  isMarkdownWhitespace,
  MARKDOWN_BY_LEVEL,
  MARKDOWN_ESCAPABLE,
  MARKDOWN_FILE_SUFFIXES,
  MARKDOWN_KINDS,
  MARKDOWN_PASSES,
  stripMarkdown,
} from '../markdown'
import { MARKDOWN_CJK, MARKDOWN_PUNCTUATION, MARKDOWN_WHITESPACE } from '../markdown-classes'
import * as barrel from '../index'

const FINDING = z.object({
  kind: z.enum(MARKDOWN_KINDS),
  line: z.number().int().positive(),
  column: z.number().int().positive(),
  length: z.number().int().nonnegative(),
  replacement: z.string(),
})

const RANGE = z.tuple([z.number().int(), z.number().int()])

const FIXTURE = z.object({
  levels: z.object({
    markdownByLevel: z.record(z.string(), z.boolean()),
    markdownFileSuffixes: z.array(z.string()),
    maximum: z.array(
      z.object({
        id: z.string(),
        input: z.string(),
        name: z.string().nullable(),
        markdownFiles: z.boolean(),
        clean: z.string(),
        text: z.string(),
        pass: z.enum(MARKDOWN_PASSES),
        findings: z.array(FINDING).nullable(),
        counts: z.record(z.string(), z.number().int()).nullable(),
      }),
    ),
  }),
  meta: z.object({ count: z.number().int(), punctuationUnicodeVersion: z.string() }),
  kinds: z.array(z.string()),
  classes: z.object({
    whitespace: z.array(z.number().int()),
    punctuation: z.array(RANGE),
    cjk: z.array(RANGE),
    escapable: z.string(),
  }),
  cases: z.array(
    z.object({
      id: z.string(),
      group: z.enum(['case', 'exposure', 'adversarial']),
      note: z.string(),
      input: z.string(),
      strip: z.object({
        text: z.string(),
        findings: z.array(FINDING),
        counts: z.record(z.string(), z.number().int()),
      }),
      again: z.string(),
    }),
  ),
})

const fixturePath = (rel: string): string => fileURLToPath(new URL(rel, import.meta.url))
const raw = readFileSync(fixturePath('../__fixtures__/markdown.json'), 'utf8')
const fixture = FIXTURE.parse(JSON.parse(raw))

describe('markdown fixture', () => {
  it('is the same bytes as tests/fixtures/markdown.json', () => {
    expect(raw).toBe(readFileSync(fixturePath('../../../../tests/fixtures/markdown.json'), 'utf8'))
  })

  it('has every case the generator counted', () => {
    expect(fixture.cases.length).toBe(fixture.meta.count)
    expect(fixture.cases.length).toBeGreaterThan(150)
  })

  it('lists the same kinds and escapable characters', () => {
    expect(fixture.kinds).toEqual([...MARKDOWN_KINDS])
    expect(fixture.classes.escapable).toBe([...MARKDOWN_ESCAPABLE].sort().join(''))
  })

  it('pins the same character classes', () => {
    expect([...MARKDOWN_WHITESPACE]).toEqual(fixture.classes.whitespace)
    expect(MARKDOWN_PUNCTUATION.map(([a, b]) => [a, b])).toEqual(fixture.classes.punctuation)
    expect(MARKDOWN_CJK.map(([a, b]) => [a, b])).toEqual(fixture.classes.cjk)
  })
})

describe('character classes', () => {
  it('classify the edges of every range', () => {
    for (const [a, b] of fixture.classes.punctuation) {
      expect(isMarkdownPunctuation(a) && isMarkdownPunctuation(b)).toBe(true)
      expect(isMarkdownPunctuation(a - 1) || isMarkdownPunctuation(b + 1)).toBe(false)
    }
    for (const [a, b] of fixture.classes.cjk) expect(isMarkdownCjk(a) && isMarkdownCjk(b)).toBe(true)
    for (const c of fixture.classes.whitespace) expect(isMarkdownWhitespace(c)).toBe(true)
    expect(isMarkdownWhitespace(0x200b)).toBe(false)
  })
})

describe.each(fixture.cases)('$group $id: $note', (c) => {
  it('strips as the reference does', () => {
    const got = stripMarkdown(c.input)
    expect(got.text).toBe(c.strip.text)
    expect(got.findings).toEqual(c.strip.findings)
    expect(got.counts).toEqual(c.strip.counts)
  })

  it('finds what it strips', () => {
    expect(findMarkdown(c.input)).toEqual({ findings: c.strip.findings, counts: c.strip.counts })
  })

  it('strips its own output as the reference does', () => {
    expect(stripMarkdown(c.strip.text).text).toBe(c.again)
  })
})

describe('levels and the Markdown pass', () => {
  const sample = '## Title\n\n**bold** and `code` and [a](b)\n* item'

  it('runs at Maximum only', () => {
    expect(CLEAN_LEVELS.map((level) => MARKDOWN_BY_LEVEL[level])).toEqual([false, false, true])
    expect(fixture.levels.markdownByLevel).toEqual({ ...MARKDOWN_BY_LEVEL })
    expect(fixture.levels.markdownFileSuffixes).toEqual([...MARKDOWN_FILE_SUFFIXES])
  })

  it('is never part of the character clean, so MAX_OPTIONS alone is Maximum without it', () => {
    expect(clean(sample).text).toBe(sample)
    expect(clean(sample, { strict: true }).text).toBe(sample)
    expect(clean(sample, MAX_OPTIONS).text).toBe(sample)
    const off = cleanWithMarkdown(sample, MAX_OPTIONS, { markdown: false })
    expect(off.markdownPass).toBe('off')
    expect(off.text).toBe(sample)
    expect(off.markdown).toBeNull()
  })

  it('runs after the clean, composed in one place', () => {
    const dirty = '**a\u200b** and *\u200bb*'
    const done = cleanWithMarkdown(dirty)
    expect(done.clean.text).toBe('**a** and *b*')
    expect(done.text).toBe('a and b')
    expect(done.markdown).toEqual(stripMarkdown(done.clean.text))
    expect(stripMarkdown(dirty).text).not.toBe(done.text)
  })

  it('keeps a Markdown file unless asked by name', () => {
    expect(isMarkdownFileName('a.MD')).toBe(true)
    expect(isMarkdownFileName('a.md.txt')).toBe(false)
    expect(isMarkdownFileName(undefined)).toBe(false)
    expect(cleanWithMarkdown(sample, MAX_OPTIONS, { fileName: 'notes.md' }).markdownPass).toBe('kept-markdown-file')
    expect(cleanWithMarkdown(sample, MAX_OPTIONS, { fileName: 'notes.md', markdownFiles: true }).markdownPass).toBe(
      'ran',
    )
  })

  it('is not a runtime export of the barrel', () => {
    expect('stripMarkdown' in barrel).toBe(false)
  })

  it.each(fixture.levels.maximum)('Maximum: $id', (c) => {
    const done = cleanWithMarkdown(c.input, MAX_OPTIONS, {
      markdown: MARKDOWN_BY_LEVEL.maximum,
      fileName: c.name ?? undefined,
      markdownFiles: c.markdownFiles,
    })
    expect(done.clean.text).toBe(c.clean)
    expect(done.text).toBe(c.text)
    expect(done.markdownPass).toBe(c.pass)
    expect(done.markdown?.findings ?? null).toEqual(c.findings)
    expect(done.markdown?.counts ?? null).toEqual(c.counts)
  })
})

describe('hostile input', () => {
  const units = ['*', '*a', '_a', '~~a', '[', '[a](', '![[', '`a``b', '<a', '*_[`<](', '*a **b ', '> ']
  it.each(units)('stays linear on %j repeated', (unit) => {
    const text = unit.repeat(100_000)
    const t0 = performance.now()
    stripMarkdown(text)
    // Generous, for a loaded machine: a quadratic scan takes minutes here.
    expect(performance.now() - t0).toBeLessThan(10_000)
  })
})
