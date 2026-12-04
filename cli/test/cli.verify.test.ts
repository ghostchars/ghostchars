/**
 * The Strict level, the removal plan and the verified line, on every surface
 * this package has: `--bar strict`, `inspect`'s plan, `clean --verify`,
 * `clean --remove-messages`, the gate, and the MCP tools.
 *
 * SPECIMENS ARE BUILT AT RUN TIME from code points and from the same encoders
 * the reference's stego round trip uses, so this file stays plain ASCII.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { decode } from '@ghostchars/engine'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { z } from 'zod'

import { EXIT_FINDINGS, EXIT_INTERNAL, EXIT_STILL_READABLE, EXIT_USAGE, worst } from '../src/exit.js'
import { createServer } from '../src/mcp/server.js'
import { optionsForBar, resolveCleanOptions } from '../src/options.js'
import { planLines, verifiedSentence } from '../src/payloads.js'
import {
  DOCUMENT_LINE_SCHEMES,
  STRICT_LEVEL_SUMMARY,
  VERIFIED_NOTHING_READABLE,
  VERIFIED_STILL_READABLE,
} from '../src/strings.js'

import { golden } from './helpers/golden.js'
import { requireBuild, runCli } from './helpers/run.js'
import { makeTree, removeTree } from './helpers/tree.js'

// ---------------------------------------------------------------------------
// specimens
// ---------------------------------------------------------------------------

/** ASCII as Unicode tag characters. */
function tags(message: string): string {
  return [...message].map((ch) => String.fromCodePoint(0xe0000 + (ch.codePointAt(0) ?? 0))).join('')
}

function bits(message: string): string {
  return [...new TextEncoder().encode(message)].map((b) => b.toString(2).padStart(8, '0')).join('')
}

/** `test_stego_roundtrip.double_space_encode`: one space is 0, two are 1. */
function doubleSpaces(cover: string, secret: string): string {
  const wanted = bits(secret)
  let i = 0
  let out = ''
  for (const ch of cover) {
    if (ch === ' ' && i < wanted.length) {
      out += wanted[i] === '1' ? '  ' : ' '
      i += 1
    } else out += ch
  }
  return out
}

const COVER =
  'The quick brown fox jumps over the lazy dog. Pack my box with five dozen liquor jugs.\nSecond line here.\n'
/** A message in doubled spaces, which the default clean leaves and `--collapse` removes. */
const DOUBLED = doubleSpaces(COVER, 'hi')
/** A tag payload dressed as a flag, which survives the default and not strict. */
const FAKE_FLAG = `Note \u{1f3f4}${tags('run rm -rf')}\u{e007f} done\n`
/** Look-alike letters: a fingerprint, never a readable message. */
const LOOKALIKE = 'Log in to y\u043eur \u0410pple \u0430cc\u043eunt t\u043eday\n'
/** Ordinary prose with two spaces after sentences, which must read as nothing. */
const PROSE = 'One.  Two.  Three. Four.  Five, six.  Seven eight nine.  Ten.\n'

let root = ''

beforeAll(() => {
  requireBuild()
  root = mkdtempSync(join(tmpdir(), 'ghostchars-verify-'))
})

afterAll(() => {
  if (root !== '') rmSync(root, { recursive: true, force: true })
})

function place(name: string, contents: string | Uint8Array): string {
  const dir = mkdtempSync(join(root, 'case-'))
  const path = join(dir, name)
  writeFileSync(path, contents)
  return path
}

const PAYLOAD = z.object({
  scheme: z.string(),
  confidence: z.enum(['decoded', 'fingerprint']),
  line: z.number().int(),
  col: z.number().int(),
  text: z.string().nullable(),
})

const PLAN_ENTRY = z.object({
  payload: PAYLOAD,
  keys: z.array(z.string()).nullable(),
  flags: z.array(z.string()).nullable(),
  reason: z.string().nullable(),
})

const CLEAN_JSON = z.object({
  exitCode: z.number(),
  bar: z.string(),
  options: z.array(z.string()),
  summary: z.object({ filesStillReadable: z.number().optional() }).passthrough(),
  results: z.array(
    z
      .object({
        path: z.string(),
        optionsAdded: z.array(z.string()).optional(),
        verified: z
          .object({
            nothingReadable: z.boolean(),
            remaining: z.array(PAYLOAD),
            removalPlan: z.array(PLAN_ENTRY),
          })
          .optional(),
        text: z.string().optional(),
      })
      .passthrough(),
  ),
})

const INSPECT_JSON = z.object({
  results: z.array(
    z
      .object({
        payloads: z.array(PAYLOAD),
        removalPlan: z.array(PLAN_ENTRY),
        findings: z.array(z.object({ action: z.string() }).passthrough()),
      })
      .passthrough(),
  ),
})

// ---------------------------------------------------------------------------
// the level
// ---------------------------------------------------------------------------

describe('the strict bar', () => {
  it('is the default option set plus strict, and max does not set strict', () => {
    const strict = optionsForBar('strict')
    expect(strict).toEqual({ ...optionsForBar('default'), strict: true })
    expect(optionsForBar('max').strict).toBe(false)
    expect(resolveCleanOptions({ bar: 'default', explicit: ['strict'] })).toEqual(strict)
  })

  it('is listed between default and text, for clean and for the gate, in help --json', () => {
    const result = runCli(['help', '--json'])
    const document = z
      .object({ bars: z.record(z.string(), z.array(z.string())), gateBars: z.array(z.string()) })
      .passthrough()
      .parse(JSON.parse(result.stdout))
    expect(Object.keys(document.bars)).toEqual(['default', 'strict', 'text', 'max'])
    expect(document.bars['strict']).toEqual(['strict'])
    expect(document.bars['max']).not.toContain('strict')
    expect(document.gateBars).toEqual(['default', 'strict', 'text'])
  })

  it('carries the CJK cost in the help text of the bar and of --strict', () => {
    expect(STRICT_LEVEL_SUMMARY).toContain('Chinese, Japanese and Korean')
    const top = runCli(['help'])
    expect(top.stdout).toContain('Ideographic variation selectors in Chinese, Japanese and Korean')
    const clean = runCli(['clean', '--help'])
    expect(clean.stdout).toMatch(/--strict .*Chinese, Japanese and Korean/)
    expect(clean.stdout).toContain('--verify')
    expect(clean.stdout).toContain('--remove-messages')
  })

  it('cleans at --bar strict exactly as with --strict, and reports it as the bar', () => {
    const path = place('flag.txt', FAKE_FLAG)
    const byBar = runCli(['clean', '--bar', 'strict', path])
    const byFlag = runCli(['clean', '--strict', path])
    expect(byBar.code).toBe(0)
    expect(byBar.stdout).toBe(byFlag.stdout)
    expect(byBar.stdout).toBe('Note \u{1f3f4} done\n')
    const json = CLEAN_JSON.parse(JSON.parse(runCli(['clean', '--bar', 'strict', '--json', path]).stdout))
    expect(json.bar).toBe('strict')
    expect(json.options).toEqual(['strict'])
  })

  it('names --bar strict in the error for a bar that does not exist', () => {
    const result = runCli(['clean', '--bar', 'nope'])
    expect(result.code).toBe(2)
    expect(result.stderr).toContain('default, strict, text, max')
  })

  it('reads a finding strict removes as removed in inspect --json', () => {
    const path = place('flag.txt', FAKE_FLAG)
    const plain = INSPECT_JSON.parse(JSON.parse(runCli(['inspect', '--json', path]).stdout))
    const strict = INSPECT_JSON.parse(
      JSON.parse(runCli(['inspect', '--json', '--bar', 'strict', path]).stdout),
    )
    const actions = (parsed: z.infer<typeof INSPECT_JSON>): string[] =>
      [...new Set(parsed.results[0]?.findings.map((finding) => finding.action))].sort()
    expect(actions(plain)).toEqual(['kept-load-bearing'])
    expect(actions(strict)).toEqual(['removed'])
  })
})

describe('the strict gate bar', () => {
  it('fails a fake flag the default bar passes, from the command line and from ghostchars.json', () => {
    const tree = makeTree({ 'notes.md': FAKE_FLAG })
    try {
      expect(runCli(['check', '--no-git', '--no-config'], { cwd: tree }).code).toBe(0)
      const strict = runCli(['check', '--no-git', '--no-config', '--bar', 'strict'], { cwd: tree })
      expect(strict.code).toBe(1)
      expect(strict.stdout).toContain('the strict bar would change this file')
    } finally {
      removeTree(tree)
    }
    const configured = makeTree({
      'notes.md': FAKE_FLAG,
      'ghostchars.json': JSON.stringify({
        version: 1,
        surfaces: [{ id: 'all', bar: 'strict', include: ['**'] }],
      }),
    })
    try {
      expect(runCli(['check', '--no-git'], { cwd: configured }).code).toBe(1)
    } finally {
      removeTree(configured)
    }
  })

  it('passes ordinary text with emoji, Persian and Devanagari at the strict bar', () => {
    const persian =
      '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645 \u06a9\u062a\u0627\u0628\u200c\u0647\u0627 \u0631\u0627.\n'
    const tree = makeTree({
      'a.md': `Family \u{1f468}\u200d\u{1f469}\u200d\u{1f467} and \u2764\ufe0f.\n${persian}\u0915\u094d\u200d\u0937\n`,
    })
    try {
      expect(runCli(['check', '--no-git', '--no-config', '--bar', 'strict'], { cwd: tree }).code).toBe(0)
    } finally {
      removeTree(tree)
    }
  })
})

// ---------------------------------------------------------------------------
// the removal plan
// ---------------------------------------------------------------------------

describe('inspect and the removal plan', () => {
  it('prints the exact flags on stderr and leaves stdout as the reference report', () => {
    const path = place('doubled.txt', DOUBLED)
    const result = runCli(['inspect', path])
    expect(result.stderr).toBe(
      `${path}:1:4: hidden message (double-space-binary) survives this clean; remove with: --collapse\n`,
    )
    expect(result.stdout).toContain('Hidden message found: double-space-binary')
    expect(result.stdout).not.toContain('remove with')
  })

  it('offers nothing once the option that removes it is on', () => {
    const path = place('doubled.txt', DOUBLED)
    const result = runCli(['inspect', '--collapse', path])
    expect(result.stderr).toBe('')
    const json = INSPECT_JSON.parse(JSON.parse(runCli(['inspect', '--collapse', '--json', path]).stdout))
    expect(json.results[0]?.removalPlan).toEqual([])
  })

  it('carries the plan in --json, keys and flags side by side', () => {
    const path = place('flag.txt', FAKE_FLAG)
    const json = INSPECT_JSON.parse(JSON.parse(runCli(['inspect', '--json', path]).stdout))
    const plan = json.results[0]?.removalPlan ?? []
    expect(plan.map((entry) => [entry.payload.scheme, entry.keys, entry.flags, entry.reason])).toEqual([
      ['tag-ascii', ['strict'], ['--strict'], null],
    ])
  })

  it('names a look-alike fingerprint as a pattern, with --confusables', () => {
    const path = place('lookalike.txt', LOOKALIKE)
    expect(runCli(['inspect', path]).stderr).toContain(
      'hidden pattern (homoglyph) survives this clean; remove with: --confusables',
    )
  })

  it('prints nothing for ordinary prose with two spaces after its sentences', () => {
    const path = place('prose.txt', PROSE)
    expect(runCli(['inspect', path]).stderr).toBe('')
  })

  it('words a canary and an entry no option removes plainly, and offers nothing for either', () => {
    const payload = decode(FAKE_FLAG)[0]
    if (payload === undefined) throw new Error('the specimen did not decode')
    const lines = planLines('x', FAKE_FLAG, [
      { payload, keys: null, reason: 'canary' },
      { payload, keys: null, reason: 'no-option' },
    ], () => FAKE_FLAG)
    expect(lines).toEqual([
      'x:1:7: your canary mark is intact',
      'x:1:7: hidden message (tag-ascii) survives this clean; no option removes it',
    ])
  })

  it('adds the union line when more than one payload has flags', () => {
    const first = decode(FAKE_FLAG)[0]
    if (first === undefined) throw new Error('the specimen did not decode')
    const lines = planLines('x', FAKE_FLAG, [
      { payload: first, keys: ['strict'], reason: null },
      { payload: first, keys: ['collapse'], reason: null },
    ], () => FAKE_FLAG)
    expect(lines.at(-1)).toBe(
      'x: remove all hidden messages with: --collapse --strict (or ghostchars clean --remove-messages)',
    )
  })
})

// ---------------------------------------------------------------------------
// verify
// ---------------------------------------------------------------------------

describe('clean --verify', () => {
  it('has three states, worded the same everywhere', () => {
    expect(verifiedSentence([])).toBe(VERIFIED_NOTHING_READABLE)
    expect(verifiedSentence(decode(LOOKALIKE))).toBe(
      'Checked: no hidden message is readable in the cleaned text. A pattern remains: homoglyph.',
    )
    expect(verifiedSentence(decode(FAKE_FLAG))).toBe(VERIFIED_STILL_READABLE)
  })

  it('says nothing is readable, keeps stdout the cleaned text, and exits 0', () => {
    const result = runCli(['clean', '--verify'], { input: PROSE })
    expect(result.code).toBe(0)
    expect(result.stdout).toBe(PROSE)
    expect(result.stderr).toBe(`<stdin>: ${VERIFIED_NOTHING_READABLE}\n`)
  })

  it('names a pattern that remains and still exits 0', () => {
    const result = runCli(['clean', '--verify'], { input: LOOKALIKE })
    expect(result.code).toBe(0)
    expect(result.stderr).toContain('A pattern remains: homoglyph.')
  })

  it('exits 4 when a message is still readable, with the flags that remove it', () => {
    const result = runCli(['clean', '--verify'], { input: DOUBLED })
    expect(result.code).toBe(EXIT_STILL_READABLE)
    expect(result.stdout).toBe(DOUBLED)
    expect(result.stderr.split('\n')).toEqual([
      `<stdin>: ${VERIFIED_STILL_READABLE}`,
      '<stdin>:1:4: hidden message (double-space-binary) survives this clean; remove with: --collapse',
      '',
    ])
  })

  it('reports in --json and nowhere else, with remaining located in the cleaned text', () => {
    const result = runCli(['clean', '--verify', '--json'], { input: DOUBLED })
    expect(result.code).toBe(EXIT_STILL_READABLE)
    expect(result.stderr).toBe('')
    const json = CLEAN_JSON.parse(JSON.parse(result.stdout))
    expect(json.exitCode).toBe(EXIT_STILL_READABLE)
    expect(json.summary.filesStillReadable).toBe(1)
    const verified = json.results[0]?.verified
    expect(verified?.nothingReadable).toBe(false)
    expect(verified?.remaining.map((payload) => [payload.scheme, payload.text])).toEqual([
      ['double-space-binary', 'hi'],
    ])
    expect(verified?.removalPlan.map((entry) => entry.flags)).toEqual([['--collapse']])
  })

  it('leaves the JSON shape alone without the flag', () => {
    const json = CLEAN_JSON.parse(JSON.parse(runCli(['clean', '--json'], { input: DOUBLED }).stdout))
    expect(json.results[0]?.verified).toBeUndefined()
    expect(json.results[0]?.optionsAdded).toBeUndefined()
    expect(json.summary.filesStillReadable).toBeUndefined()
  })

  it('combines with --check, where 4 outranks 1', () => {
    const result = runCli(['clean', '--check', '--verify', '--strict'], { input: DOUBLED })
    expect(result.code).toBe(EXIT_STILL_READABLE)
    expect(result.stdout).toBe('')
  })

  it('reads a written page back and decodes what is on disk', () => {
    const path = place('page.html', `<html><body><p>${FAKE_FLAG.trim()}</p></body></html>\n`)
    const kept = runCli(['clean', '--verify', path])
    expect(kept.code).toBe(EXIT_STILL_READABLE)
    expect(kept.stderr).toContain('remove with: --strict')
    const strict = runCli(['clean', '--verify', '--strict', path])
    expect(strict.code).toBe(0)
    expect(strict.stderr).toContain(VERIFIED_NOTHING_READABLE)
  })

  it('reads a written .docx back', () => {
    const fixture = golden.documents.find((document) => document.id === 'docx-essay')
    if (fixture?.bytesB64 === undefined) throw new Error('no docx-essay fixture')
    const path = place('essay.docx', Buffer.from(fixture.bytesB64, 'base64'))
    const result = runCli(['clean', '--verify', path])
    expect(result.code).toBe(0)
    expect(result.stderr).toBe(
      `${path}: ${VERIFIED_NOTHING_READABLE}\n` +
        `${path}: ${DOCUMENT_LINE_SCHEMES}\n` +
        `${path}: 2 pieces of text hidden by formatting left in; --hidden-content removes it\n`,
    )
  })

  it('says beside every result for a document that line-based messages are not read', () => {
    const fixture = golden.documents.find((document) => document.id === 'docx-essay')
    if (fixture?.bytesB64 === undefined) throw new Error('no docx-essay fixture')
    const path = place('limit.docx', Buffer.from(fixture.bytesB64, 'base64'))
    expect(runCli(['inspect', path]).stdout).toContain(`  ${DOCUMENT_LINE_SCHEMES}\n`)
    for (const args of [['inspect', '--json', path], ['clean', '--verify', '--json', path], ['clean', '--check', '--json', path]]) {
      expect(runCli(args).stdout, args.join(' ')).toMatch(/"lineSchemesRead": ?false/)
    }
    const page = place('limit.md', 'plain words\n')
    expect(runCli(['inspect', '--json', page]).stdout).not.toContain('lineSchemesRead')
    expect(runCli(['clean', '--verify', page]).stderr).not.toContain(DOCUMENT_LINE_SCHEMES)
  })
})

describe('the verified line names a kept-carriers pattern', () => {
  it('gives the most the kept characters could carry', () => {
    // Mongolian selectors of two kinds, one per word, in runs strict keeps.
    const words = Array.from({ length: 24 }, (_unused, k) =>
      k % 4 === 3 ? '\u{1820}\u{1821}' : `\u{1820}${k % 3 === 0 ? '\u{180C}' : '\u{180B}'}\u{1821}`,
    )
    const result = runCli(['clean', '--bar', 'strict', '--verify'], { input: words.join(' ') })
    expect(result.code).toBe(0)
    expect(result.stderr).toMatch(
      /Checked: no hidden message is readable in the cleaned text\. A pattern remains: kept characters that could carry up to \d+ bits\./,
    )
  })
})

describe('clean --remove-messages', () => {
  it('turns on exactly the plan keys, names them, and the message is gone', () => {
    const result = runCli(['clean', '--remove-messages'], { input: DOUBLED })
    expect(result.code).toBe(0)
    expect(result.stderr.split('\n')).toEqual([
      '<stdin>: --remove-messages turned on --collapse',
      `<stdin>: ${VERIFIED_NOTHING_READABLE}`,
      '',
    ])
    expect(decode(result.stdout)).toEqual([])
    const plain = runCli(['clean', '--collapse'], { input: DOUBLED })
    expect(result.stdout).toBe(plain.stdout)
  })

  it('reports the added options per input in --json', () => {
    const doubled = place('doubled.txt', DOUBLED)
    const flag = place('flag.txt', FAKE_FLAG)
    const prose = place('prose.txt', PROSE)
    const result = runCli(['clean', '--remove-messages', '--json', doubled, flag, prose])
    expect(result.code).toBe(0)
    const json = CLEAN_JSON.parse(JSON.parse(result.stdout))
    expect(json.options).toEqual([])
    expect(json.results.map((entry) => entry.optionsAdded)).toEqual([['collapse'], ['strict'], []])
    expect(json.results.every((entry) => entry.verified?.nothingReadable === true)).toBe(true)
    expect(json.summary.filesStillReadable).toBe(0)
  })

  it('adds nothing on top of options that already remove the message', () => {
    const result = runCli(['clean', '--remove-messages', '--collapse'], { input: DOUBLED })
    expect(result.stderr).toBe(`<stdin>: ${VERIFIED_NOTHING_READABLE}\n`)
  })

  it('rewrites a file in place under -i with the added options', () => {
    const path = place('flag.txt', FAKE_FLAG)
    expect(runCli(['clean', '--remove-messages', '-i', path]).code).toBe(0)
    expect(readFileSync(path, 'utf8')).toBe('Note \u{1f3f4} done\n')
  })
})

describe('a message the clean itself makes', () => {
  /** Spaces a ZERO WIDTH SPACE keeps apart: the default clean joins them into doubled spaces that read "hi". */
  const MADE = `w${[...bits('hi')].map((bit) => (bit === '1' ? ' \u200B ' : ' ')).join('w')}w`

  it('is named by its place in the cleaned text, with the flag that removes it', () => {
    const path = place('made.txt', MADE)
    expect(decode(MADE).filter((payload) => payload.confidence === 'decoded')).toEqual([])
    const inspected = runCli(['inspect', path])
    expect(inspected.stderr).toContain(
      'this clean makes a hidden message (double-space-binary) at 1:2 of the cleaned text; remove with: --collapse',
    )
    const json = INSPECT_JSON.parse(JSON.parse(runCli(['inspect', '--json', path]).stdout))
    expect(json.results[0]?.removalPlan.map((entry) => [entry.payload.scheme, entry.flags])).toEqual([
      ['double-space-binary', ['--collapse']],
    ])
  })

  it('fails --verify and is removed by --remove-messages', () => {
    expect(runCli(['clean', '--verify'], { input: MADE }).code).toBe(EXIT_STILL_READABLE)
    const removed = runCli(['clean', '--remove-messages'], { input: MADE })
    expect(removed.code).toBe(0)
    expect(removed.stderr).toContain('--remove-messages turned on --collapse')
    expect(decode(removed.stdout)).toEqual([])
  })
})

describe('exit code 4', () => {
  it('ranks below a usage error and an internal error, above findings', () => {
    expect(worst(EXIT_STILL_READABLE, EXIT_FINDINGS)).toBe(EXIT_STILL_READABLE)
    expect(worst(EXIT_FINDINGS, EXIT_STILL_READABLE)).toBe(EXIT_STILL_READABLE)
    expect(worst(EXIT_STILL_READABLE, EXIT_USAGE)).toBe(EXIT_USAGE)
    expect(worst(EXIT_INTERNAL, EXIT_STILL_READABLE)).toBe(EXIT_INTERNAL)
  })

  it('is a usage error, not a 4, when one input is missing', () => {
    const result = runCli(['clean', '--verify', join(root, 'missing.txt'), place('d.txt', DOUBLED)])
    expect(result.code).toBe(EXIT_USAGE)
  })
})

// ---------------------------------------------------------------------------
// MCP
// ---------------------------------------------------------------------------

describe('the MCP tools', () => {
  const MCP_PAYLOAD = z.object({ scheme: z.string(), text: z.string().nullable() }).passthrough()
  const MCP_PLAN = z.array(
    z.object({ payload: MCP_PAYLOAD, keys: z.array(z.string()).nullable(), reason: z.string().nullable() }),
  )
  const CLEAN_RESULT = z.object({
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    structuredContent: z
      .object({
        verified: z.object({ nothing_readable: z.boolean(), remaining: z.array(MCP_PAYLOAD) }),
        removal_plan: MCP_PLAN,
        options_applied: z.array(z.string()),
      })
      .passthrough(),
  })
  const INSPECT_RESULT = z.object({
    content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
    structuredContent: z.object({ removal_plan: MCP_PLAN }).passthrough(),
  })

  const sessions: (() => Promise<void>)[] = []
  afterEach(async () => {
    while (sessions.length > 0) await sessions.pop()?.()
  })

  async function connect(allowWrite = false, at = process.cwd()): Promise<Client> {
    const { server } = createServer({ name: 'ghostchars', allowWrite, toolPrefix: '', root: at })
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
    const client = new Client({ name: 'ghostchars-tests', version: '1.0.0' })
    await server.server.connect(serverTransport)
    await client.connect(clientTransport)
    sessions.push(async () => {
      await client.close()
      await server.close()
    })
    return client
  }

  it('offers strict as an option and as a bar in every text tool, and as a gate bar', async () => {
    const client = await connect(true)
    const TOOLS = z.object({
      tools: z.array(
        z.object({
          name: z.string(),
          inputSchema: z
            .object({
              properties: z
                .object({
                  bar: z.object({ enum: z.array(z.string()) }).passthrough(),
                  options: z.object({ properties: z.record(z.string(), z.unknown()) }).passthrough(),
                })
                .passthrough(),
            })
            .passthrough(),
        }).passthrough(),
      ),
    })
    const { tools } = TOOLS.parse(
      await client.listTools().then((listed) => ({
        tools: listed.tools.filter((tool) => tool.name !== 'style_report'),
      })),
    )
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      'check_paths',
      'clean_files',
      'clean_text',
      'inspect_text',
    ])
    for (const tool of tools) {
      expect(Object.keys(tool.inputSchema.properties.options.properties), tool.name).toContain('strict')
      expect(tool.inputSchema.properties.bar.enum, tool.name).toEqual(
        tool.name === 'check_paths' ? ['default', 'strict', 'text'] : ['default', 'strict', 'text', 'max'],
      )
    }
  })

  it('clean_text verifies, plans, and names the keys in its content', async () => {
    const client = await connect()
    const result = CLEAN_RESULT.parse(
      await client.callTool({ name: 'clean_text', arguments: { text: DOUBLED, bar: 'default' } }),
    )
    expect(result.structuredContent.verified.nothing_readable).toBe(false)
    expect(result.structuredContent.removal_plan.map((entry) => entry.keys)).toEqual([['collapse']])
    expect(result.content[0]?.text).toContain(`Ghostchars: ${VERIFIED_STILL_READABLE}`)
    expect(result.content[0]?.text).toContain('remove it by turning on options: collapse')

    const fixed = CLEAN_RESULT.parse(
      await client.callTool({
        name: 'clean_text',
        arguments: { text: DOUBLED, bar: 'default', options: { collapse: true } },
      }),
    )
    expect(fixed.structuredContent.verified).toEqual({ nothing_readable: true, remaining: [] })
    expect(fixed.structuredContent.removal_plan).toEqual([])
    expect(fixed.content[0]?.text).toContain(`Ghostchars: ${VERIFIED_NOTHING_READABLE}`)
  })

  it('clean_text at bar strict removes the fake flag', async () => {
    const client = await connect()
    const result = CLEAN_RESULT.parse(
      await client.callTool({ name: 'clean_text', arguments: { text: FAKE_FLAG, bar: 'strict' } }),
    )
    expect(result.structuredContent.options_applied).toEqual(['strict'])
    expect(result.structuredContent.verified.nothing_readable).toBe(true)
  })

  it('inspect_text returns the plan', async () => {
    const client = await connect()
    const result = INSPECT_RESULT.parse(
      await client.callTool({ name: 'inspect_text', arguments: { text: FAKE_FLAG, bar: 'default' } }),
    )
    expect(result.structuredContent.removal_plan.map((entry) => [entry.payload.scheme, entry.keys])).toEqual([
      ['tag-ascii', ['strict']],
    ])
    expect(result.content[0]?.text).toContain('remove it by turning on options: strict')
  })

  it('clean_files lists a file whose cleaned text still reads', async () => {
    const tree = makeTree({ 'doubled.txt': DOUBLED, 'prose.txt': PROSE })
    try {
      const client = await connect(true, tree)
      const result = z
        .object({
          content: z.array(z.object({ type: z.literal('text'), text: z.string() })),
          structuredContent: z
            .object({
              still_readable: z.array(z.object({ path: z.string(), remaining: z.array(MCP_PAYLOAD) })),
            })
            .passthrough(),
        })
        .parse(
          await client.callTool({
            name: 'clean_files',
            arguments: { paths: ['doubled.txt', 'prose.txt'], bar: 'default', dry_run: true },
          }),
        )
      expect(result.structuredContent.still_readable.map((entry) => entry.path)).toEqual(['doubled.txt'])
      // The readable file leads, worded for a file the clean may not have changed.
      const lines = (result.content[0]?.text ?? '').split('\n')
      expect(lines[0]).toBe('Ghostchars: a hidden message is still readable in 1 file after this clean:')
      expect(lines[1]).toBe('  doubled.txt')
    } finally {
      removeTree(tree)
    }
  })
})
