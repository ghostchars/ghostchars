/**
 * Markdown marks across the command line, through the BUILT binary.
 *
 * The rules under test:
 *
 * - `clean` leaves Markdown marks alone at every bar but max; `--markdown`
 *   removes them at any bar, `--no-markdown` keeps them at max, and the two
 *   together are a usage error.
 * - At max, a `.md`, `.mdx` or `.markdown` file keeps its marks and the command
 *   says so in one line on stderr; `--markdown` on such a file is honoured.
 *   Standard input and every other extension get the pass.
 * - Documents never get the pass: `--markdown` on a `.docx`, `.odt` or `.html`
 *   says so on stderr and leaves the exit code as it was, which is how this
 *   package treats a limit it cannot work past on a document.
 * - `inspect` and `report` name the marks in a section of their own, on
 *   stderr, so stdout stays the reference report; `--json` carries them in a
 *   `markdown` block. Neither the marks nor the section change an exit code,
 *   and `check` never fails a file for them.
 * - The MCP clean tool takes `markdown`, off unless set, at every bar.
 *
 * Python parity: `clean --max` and `clean --markdown` are `strip_invisible.py`
 * with the same flag, byte for byte, and both are the character clean followed
 * by `markdown_marks.py`. `--max --no-markdown` is the twelve character options
 * of `--max` spelled out, which the Python script cleans without the pass.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { MAX_OPTIONS } from '@ghostchars/engine'

import { UsageError } from '../src/exit.js'
import { isMarkdownPath, markdownWanted, readMarkdownChoice, switchesFor } from '../src/markdown.js'
import { createServer } from '../src/mcp/server.js'
import { markdownCountsText } from '../src/strings.js'
import { sanitizeText } from '../src/proxy/sanitize.js'
import { golden } from './helpers/golden.js'
import { MARKDOWN_MARKS, STRIP_INVISIBLE, requirePython, runPythonScript } from './helpers/python.js'
import { requireBuild, runCli } from './helpers/run.js'

/** A chat answer copied as plain text, with one U+200B ZERO WIDTH SPACE in it. */
const CHAT = '## Plan\n\n**Bold** and *soft* with `code`.\n\n* one\n* two\nend\u200B\n'

/** What the Markdown pass leaves of {@link CHAT} after the default clean. */
const CHAT_WORDS = 'Plan\n\nBold and soft with code.\n\n- one\n- two\nend\n'

/** {@link CHAT} with only the hidden character gone. */
const CHAT_CLEANED = '## Plan\n\n**Bold** and *soft* with `code`.\n\n* one\n* two\nend\n'

/** Marks and nothing hidden: the most common paste. */
const MARKS_ONLY = '**Bold** and `code`.\n'

let root = ''

function place(name: string, contents: string | Uint8Array): string {
  const dir = mkdtempSync(join(root, 'case-'))
  const path = join(dir, name)
  writeFileSync(path, contents)
  return path
}

function packageBytes(id: string): Buffer {
  const found = golden.documents.find((document) => document.id === id)
  if (found?.bytesB64 === undefined) throw new Error(`no package fixture ${id}`)
  return Buffer.from(found.bytesB64, 'base64')
}

const RECORD = z.record(z.string(), z.unknown())

function json(text: string): Record<string, unknown> {
  return RECORD.parse(JSON.parse(text))
}

/** The first result of a `clean --json` or `inspect --json` envelope. */
function firstResult(text: string): Record<string, unknown> {
  const results = z.array(RECORD).parse(json(text)['results'])
  const first = results[0]
  if (first === undefined) throw new Error('no results')
  return first
}

function markdownOf(result: Record<string, unknown>): Record<string, unknown> {
  return RECORD.parse(result['markdown'])
}

beforeAll(() => {
  requireBuild()
  requirePython()
  root = mkdtempSync(join(tmpdir(), 'ghostchars-markdown-'))
})

afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// the rule, in process
// ---------------------------------------------------------------------------

/** A flag reader over a fixed set of booleans, as the parser would hand them over. */
function flags(...given: string[]): { bool(name: string): boolean; string(name: string): string | undefined } {
  return { bool: (name) => given.includes(name), string: () => undefined }
}

describe('the Markdown switch, in process', () => {
  it('is on with --markdown at any bar, and at max unless --no-markdown', () => {
    expect(readMarkdownChoice(flags(), 'default')).toEqual({ explicit: false, atMax: false })
    expect(readMarkdownChoice(flags(), 'text')).toEqual({ explicit: false, atMax: false })
    expect(readMarkdownChoice(flags('--markdown'), 'strict')).toEqual({ explicit: true, atMax: false })
    expect(readMarkdownChoice(flags(), 'max')).toEqual({ explicit: false, atMax: true })
    expect(readMarkdownChoice(flags('--max'), 'default')).toEqual({ explicit: false, atMax: true })
    expect(readMarkdownChoice(flags('--max', '--no-markdown'), 'default')).toEqual({ explicit: false, atMax: false })
    expect(markdownWanted(readMarkdownChoice(flags('--no-markdown'), 'max'))).toBe(false)
  })

  it('refuses --markdown with --no-markdown', () => {
    expect(() => readMarkdownChoice(flags('--markdown', '--no-markdown'), 'default')).toThrow(UsageError)
  })

  it('hands the engine the file name, and asks for Markdown files only by name', () => {
    expect(switchesFor({ explicit: false, atMax: true }, 'a.md')).toEqual({
      markdown: true,
      fileName: 'a.md',
      markdownFiles: false,
    })
    expect(switchesFor({ explicit: true, atMax: false }, null)).toEqual({
      markdown: true,
      fileName: undefined,
      markdownFiles: true,
    })
  })

  it('knows a Markdown file by its extension, in any case, and standard input is none', () => {
    for (const path of ['a.md', 'b.MDX', 'docs/c.markdown']) expect(isMarkdownPath(path)).toBe(true)
    for (const path of ['a.txt', 'md', 'a.md.txt']) expect(isMarkdownPath(path)).toBe(false)
    expect(isMarkdownPath(null)).toBe(false)
  })

  it('words the counts most first, in plain words, leaving out kinds with none', () => {
    expect(markdownCountsText({ strong: 2, code: 4, heading: 0, bullet: 2 })).toBe(
      'code backticks 4, bullet 2, bold 2',
    )
  })
})

// ---------------------------------------------------------------------------
// clean: which inputs get the pass
// ---------------------------------------------------------------------------

describe('clean on standard input', () => {
  it('keeps the marks at the default bar, and says nothing about them', () => {
    const result = runCli(['clean'], { input: CHAT })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(CHAT_CLEANED)
    expect(result.stderr).toBe('')
  })

  it('keeps them at the strict and text bars', () => {
    for (const bar of ['strict', 'text']) {
      expect(runCli(['clean', '--bar', bar], { input: CHAT }).stdout).toBe(CHAT_CLEANED)
    }
  })

  it('removes them with --markdown, after the clean, at any bar', () => {
    for (const args of [[], ['--bar', 'strict'], ['--bar', 'text']]) {
      const result = runCli(['clean', '--markdown', ...args], { input: CHAT })
      expect(result.code).toBe(0)
      expect(result.stdout).toBe(CHAT_WORDS)
      expect(result.stderr).toBe('')
    }
  })

  it('removes them at the max bar, spelled either way', () => {
    expect(runCli(['clean', '--max'], { input: MARKS_ONLY }).stdout).toBe('Bold and code.\n')
    expect(runCli(['clean', '--bar', 'max'], { input: MARKS_ONLY }).stdout).toBe('Bold and code.\n')
  })

  it('keeps them at the max bar with --no-markdown', () => {
    expect(runCli(['clean', '--max', '--no-markdown'], { input: MARKS_ONLY }).stdout).toBe(MARKS_ONLY)
    expect(runCli(['clean', '--bar', 'max', '--no-markdown'], { input: MARKS_ONLY }).stdout).toBe(MARKS_ONLY)
  })

  it('gets the pass at max whatever --stdin-name says, because standard input has no extension', () => {
    const result = runCli(['clean', '--max', '--stdin-name', 'notes.md'], { input: MARKS_ONLY })
    expect(result.stdout).toBe('Bold and code.\n')
  })

  it('refuses --markdown with --no-markdown, before reading anything', () => {
    const result = runCli(['clean', '--markdown', '--no-markdown'], { input: MARKS_ONLY })
    expect(result.code).toBe(2)
    expect(result.stdout).toBe('')
    expect(result.stderr).toContain('--markdown and --no-markdown cannot be combined')
  })

  it('makes --check exit 1 when only marks would go, and 0 when nothing would', () => {
    expect(runCli(['clean', '--check', '--markdown'], { input: MARKS_ONLY }).code).toBe(1)
    expect(runCli(['clean', '--check'], { input: MARKS_ONLY }).code).toBe(0)
    expect(runCli(['clean', '--check', '--markdown'], { input: 'Plain words.\n' }).code).toBe(0)
  })

  it('counts the removed marks in the -c delta', () => {
    const result = runCli(['clean', '-c', '--markdown'], { input: MARKS_ONLY })
    expect(result.stderr).toContain('6')
  })
})

describe('clean at max, by file extension', () => {
  it('keeps a Markdown file whole and says so in one line', () => {
    for (const name of ['notes.md', 'page.mdx', 'guide.markdown', 'SHOUT.MD']) {
      const path = place(name, CHAT)
      const result = runCli(['clean', '--max', '-i', path])
      expect(result.code).toBe(0)
      // The hidden character still goes; the marks stay.
      expect(readFileSync(path, 'utf8')).toBe(CHAT_CLEANED)
      const lines = result.stderr.trimEnd().split('\n')
      expect(lines).toHaveLength(1)
      expect(lines[0]).toContain(path)
      expect(lines[0]).toBe(`${path}: a Markdown file, so the max bar keeps its Markdown marks. Add --markdown to remove them.`)
      expect(lines[0]).toContain('--markdown')
    }
  })

  it('says it for a Markdown file with no marks in it too, as strip_invisible.py --max does', () => {
    const path = place('plain.md', 'Just words.\n')
    const result = runCli(['clean', '--max', '-i', path])
    expect(result.code).toBe(0)
    expect(result.stderr.trimEnd().split('\n')).toHaveLength(1)
  })

  it('honours --markdown on a Markdown file: the user asked', () => {
    const path = place('notes.md', CHAT)
    const result = runCli(['clean', '--max', '--markdown', '-i', path])
    expect(result.code).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe(CHAT_WORDS)
    expect(result.stderr).toBe('')
    const plain = place('other.md', CHAT)
    runCli(['clean', '--markdown', '-i', plain])
    expect(readFileSync(plain, 'utf8')).toBe(CHAT_WORDS)
  })

  it('cleans every other extension at max', () => {
    for (const name of ['answer.txt', 'reply', 'chat.log']) {
      const path = place(name, CHAT)
      const result = runCli(['clean', '--bar', 'max', '-i', path])
      expect(result.code).toBe(0)
      expect(readFileSync(path, 'utf8')).toBe(CHAT_WORDS)
      expect(result.stderr).toBe('')
    }
  })

  it('treats the extension as the rule even under --as text', () => {
    const path = place('notes.md', MARKS_ONLY)
    runCli(['clean', '--max', '--as', 'text', '-i', path])
    expect(readFileSync(path, 'utf8')).toBe(MARKS_ONLY)
  })

  it('leaves the marks alone with --no-markdown, and says nothing', () => {
    const path = place('notes.md', MARKS_ONLY)
    const result = runCli(['clean', '--max', '--no-markdown', '-i', path])
    expect(readFileSync(path, 'utf8')).toBe(MARKS_ONLY)
    expect(result.stderr).toBe('')
  })
})

describe('clean --json', () => {
  it('says the run asked for the pass in the envelope', () => {
    expect(json(runCli(['clean', '--json'], { input: CHAT }).stdout)['markdown']).toBe(false)
    expect(json(runCli(['clean', '--json', '--markdown'], { input: CHAT }).stdout)['markdown']).toBe(true)
    expect(json(runCli(['clean', '--json', '--max'], { input: CHAT }).stdout)['markdown']).toBe(true)
    expect(json(runCli(['clean', '--json', '--max', '--no-markdown'], { input: CHAT }).stdout)['markdown']).toBe(false)
  })

  it('counts the marks left in the output when the pass is off', () => {
    const result = firstResult(runCli(['clean', '--json'], { input: CHAT }).stdout)
    const markdown = markdownOf(result)
    expect(markdown['applied']).toBe(false)
    expect(markdown['skipped']).toBeUndefined()
    expect(markdown['total']).toBe(9)
    expect(RECORD.parse(markdown['counts'])['strong']).toBe(2)
    expect(result['text']).toBe(CHAT_CLEANED)
  })

  it('counts the marks removed when it ran', () => {
    const result = firstResult(runCli(['clean', '--json', '--markdown'], { input: CHAT }).stdout)
    const markdown = markdownOf(result)
    expect(markdown['applied']).toBe(true)
    expect(markdown['total']).toBe(9)
    expect(Object.keys(RECORD.parse(markdown['counts']))).toHaveLength(13)
    expect(result['text']).toBe(CHAT_WORDS)
  })

  it('names the Markdown-file rule, and prints no stderr line under --json', () => {
    const path = place('notes.md', CHAT)
    const run = runCli(['clean', '--json', '--max', '-i', path])
    expect(run.stderr).toBe('')
    const markdown = markdownOf(firstResult(run.stdout))
    expect(markdown['applied']).toBe(false)
    expect(markdown['skipped']).toBe('markdown-file')
    expect(markdown['total']).toBe(9)
  })
})

describe('clean on a document', () => {
  const DOCUMENTS: readonly (readonly [string, string])[] = [
    ['essay.docx', 'docx-essay'],
    ['doc.odt', 'odt-doc'],
  ]
  for (const [name, id] of DOCUMENTS) {
    it(`says --markdown does not apply to ${name} and exits as it would without it`, () => {
      const without = runCli(['clean', place(name, packageBytes(id))])
      const path = place(name, packageBytes(id))
      const result = runCli(['clean', '--markdown', path])
      expect(result.code).toBe(without.code)
      expect(result.stderr).toContain(`${path}: --markdown removes Markdown marks from plain text only`)
      // One line more than the same clean without the flag, and nothing else changed.
      expect(result.stderr.split('\n').length).toBe(without.stderr.split('\n').length + 1)
    })

    it(`carries skipped: document for ${name} under --json`, () => {
      const result = runCli(['clean', '--json', '--markdown', place(name, packageBytes(id))])
      expect(markdownOf(firstResult(result.stdout))).toEqual({ applied: false, skipped: 'document' })
    })

    it(`says nothing about ${name} at max without --markdown`, () => {
      const result = runCli(['clean', '--max', place(name, packageBytes(id))])
      expect(result.stderr).not.toContain('Markdown')
    })
  }

  it('treats an HTML page as a document too', () => {
    const path = place('page.html', '<p>**Bold** text</p>\n')
    const result = runCli(['clean', '--markdown', '-i', path])
    expect(result.code).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe('<p>**Bold** text</p>\n')
    expect(result.stderr).toContain('plain text only')
  })

  it('gives a document no markdown block when nothing asked for the pass', () => {
    const result = runCli(['clean', '--json', place('essay.docx', packageBytes('docx-essay'))])
    expect(firstResult(result.stdout)['markdown']).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// inspect, report, check
// ---------------------------------------------------------------------------

describe('inspect', () => {
  it('names the marks on stderr, leaves stdout to the reference report, and exits 0', () => {
    const result = runCli(['inspect'], { input: MARKS_ONLY })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(runCli(['inspect'], { input: 'Bold and code.\n' }).stdout)
    const lines = result.stderr.trimEnd().split('\n')
    expect(lines).toEqual([
      '<stdin>: 4 Markdown marks (bold 2, code backticks 2). They are visible formatting, not hidden characters: clean --markdown removes the marks and keeps the words.',
    ])
  })

  it('keeps the exit code of the hidden characters alone', () => {
    expect(runCli(['inspect'], { input: CHAT }).code).toBe(1)
    expect(runCli(['inspect'], { input: 'Plain words.\n' }).code).toBe(0)
  })

  it('words a Markdown file as its formatting', () => {
    const path = place('notes.md', MARKS_ONLY)
    const result = runCli(['inspect', path])
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('This is a Markdown file, so they are its formatting.')
  })

  it('carries a markdown block apart from the findings under --json', () => {
    const run = runCli(['inspect', '--json'], { input: CHAT })
    expect(run.code).toBe(1)
    expect(run.stderr).toBe('')
    const envelope = json(run.stdout)
    expect(RECORD.parse(envelope['summary'])['markdownMarks']).toBe(9)
    const result = firstResult(run.stdout)
    expect(result['total']).toBe(1)
    const markdown = markdownOf(result)
    expect(markdown['total']).toBe(9)
    expect(markdown['findingsTruncated']).toBe(false)
    const findings = z.array(RECORD).parse(markdown['findings'])
    expect(findings[0]).toEqual({ kind: 'heading', line: 1, column: 1, length: 3, replacement: '' })
  })

  it('caps the Markdown findings at --limit and says so', () => {
    const markdown = markdownOf(firstResult(runCli(['inspect', '--json', '--limit', '2'], { input: CHAT }).stdout))
    expect(z.array(RECORD).parse(markdown['findings'])).toHaveLength(2)
    expect(markdown['findingsTruncated']).toBe(true)
    expect(markdown['total']).toBe(9)
  })

  it('has no markdown block for a document', () => {
    const result = firstResult(runCli(['inspect', '--json', place('essay.docx', packageBytes('docx-essay'))]).stdout)
    expect(result['markdown']).toBeUndefined()
  })

  it('says nothing about a text with no marks', () => {
    expect(runCli(['inspect'], { input: 'Plain words.\n' }).stderr).toBe('')
  })
})

describe('report', () => {
  it('names the marks on stderr and never as an observation', () => {
    const result = runCli(['report'], { input: MARKS_ONLY })
    expect(result.code).toBe(0)
    expect(result.stdout).not.toContain('Markdown mark')
    expect(result.stderr).toContain('<stdin>: 4 Markdown marks (bold 2, code backticks 2).')
  })

  it('carries the counts as the last key of --json', () => {
    const report = json(runCli(['report', '--json'], { input: MARKS_ONLY }).stdout)
    const keys = Object.keys(report)
    expect(keys[keys.length - 1]).toBe('markdown')
    expect(RECORD.parse(report['markdown'])['total']).toBe(4)
  })
})

describe('check', () => {
  it('does not fail a tree of Markdown files for their marks', () => {
    const dir = mkdtempSync(join(root, 'tree-'))
    writeFileSync(join(dir, 'README.md'), '# Title\n\n**Bold**, `code`, [a link](https://example.com).\n')
    writeFileSync(join(dir, 'notes.txt'), MARKS_ONLY)
    for (const bar of ['default', 'strict', 'text']) {
      const result = runCli(['check', '--no-git', '--no-config', '--bar', bar, dir])
      expect(result.code).toBe(0)
    }
  })

  it('does not accept --markdown', () => {
    expect(runCli(['check', '--markdown']).code).toBe(2)
  })
})

describe('help', () => {
  it('documents --markdown and --no-markdown for clean', () => {
    const help = runCli(['clean', '--help']).stdout
    expect(help).toContain('--markdown')
    expect(help).toContain('--no-markdown')
    expect(help).toContain('.md, .mdx and .markdown')
  })
})

// ---------------------------------------------------------------------------
// Python parity
// ---------------------------------------------------------------------------

describe('Python parity', () => {
  const INPUTS = [CHAT, MARKS_ONLY, '> quoted *text*\n\n---\n\n```\nkept **as is**\n```\n', 'no marks\n']

  /** The twelve character options of --max, spelled out: Python's max without its Markdown pass. */
  const MAX_CHARACTER_FLAGS = [
    '-a', '-s', '-n', '--bidi', '--controls', '--pua', '--punct',
    '--confusables', '--nfkc', '--gutters', '--trailing', '--collapse',
  ]

  it('clean --max is strip_invisible.py --max, which runs the Markdown pass too', () => {
    for (const input of INPUTS) {
      const expected = runPythonScript(STRIP_INVISIBLE, ['--max'], input).stdout
      expect(runCli(['clean', '--max'], { input }).stdoutBytes.equals(expected)).toBe(true)
    }
  })

  it('clean --max is strip_invisible.py --max, then markdown_marks.py', () => {
    for (const input of INPUTS) {
      const cleaned = runPythonScript(STRIP_INVISIBLE, MAX_CHARACTER_FLAGS, input).stdout
      const expected = runPythonScript(MARKDOWN_MARKS, [], cleaned).stdout
      expect(runCli(['clean', '--max'], { input }).stdoutBytes.equals(expected)).toBe(true)
    }
  })

  it('clean --max --no-markdown is the twelve character options alone', () => {
    for (const input of INPUTS) {
      const expected = runPythonScript(STRIP_INVISIBLE, MAX_CHARACTER_FLAGS, input).stdout
      expect(runCli(['clean', '--max', '--no-markdown'], { input }).stdoutBytes.equals(expected)).toBe(true)
    }
  })

  it('clean --markdown is strip_invisible.py --markdown', () => {
    for (const input of INPUTS) {
      const expected = runPythonScript(STRIP_INVISIBLE, ['--markdown'], input).stdout
      expect(runCli(['clean', '--markdown'], { input }).stdoutBytes.equals(expected)).toBe(true)
    }
  })

  it('a .md file at --max is left as strip_invisible.py --max -i leaves it', () => {
    const ours = place('notes.md', CHAT)
    const theirs = place('notes.md', CHAT)
    runCli(['clean', '--max', '-i', ours])
    runPythonScript(STRIP_INVISIBLE, ['--max', '-i', theirs])
    expect(readFileSync(ours, 'utf8')).toBe(readFileSync(theirs, 'utf8'))
  })
})

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

const TOOL_RESULT = z.object({
  content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
  structuredContent: RECORD,
})

async function cleanTool(args: Record<string, unknown>): Promise<z.infer<typeof TOOL_RESULT>> {
  const { server } = createServer({ name: 'ghostchars', allowWrite: false, toolPrefix: '', root: process.cwd() })
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const client = new Client({ name: 'ghostchars-tests', version: '1.0.0' })
  await server.server.connect(serverTransport)
  await client.connect(clientTransport)
  await client.listTools()
  try {
    return TOOL_RESULT.parse(await client.callTool({ name: 'clean_text', arguments: args }))
  } finally {
    await client.close()
    await server.close()
  }
}

describe('the MCP clean tool', () => {
  it('keeps the marks unless markdown is set, even at max, and says so quietly', async () => {
    for (const bar of ['default', 'max']) {
      const result = await cleanTool({ text: MARKS_ONLY, bar })
      expect(result.structuredContent['changed']).toBe(false)
      expect(result.structuredContent['markdown']).toMatchObject({ applied: false, total: 4 })
      expect(result.content[0]?.text).toContain('Set markdown to true to remove them')
    }
  })

  it('removes them when markdown is true', async () => {
    const result = await cleanTool({ text: CHAT, markdown: true })
    expect(result.structuredContent['cleaned']).toBe(CHAT_WORDS)
    expect(result.structuredContent['markdown']).toMatchObject({ applied: true, total: 9 })
    expect(result.content[1]?.text).toBe(CHAT_WORDS)
  })

  it('never runs the pass on html', async () => {
    const result = await cleanTool({ text: '<p>**Bold**</p>', markdown: true, format: 'html' })
    expect(result.structuredContent['changed']).toBe(false)
    expect(result.structuredContent['markdown']).toMatchObject({ applied: false })
  })

  it('leaves Markdown to the proxy, which never strips it', () => {
    const text = '**Bold** and `code`'
    expect(sanitizeText(text, { options: { ...MAX_OPTIONS }, reportOnly: false }, true).text).toBe(text)
  })
})
