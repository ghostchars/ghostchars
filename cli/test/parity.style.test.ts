/**
 * `report --json`, byte for byte against `python3 style_report.py --json`.
 *
 * WHY BYTES AND NOT PARSED VALUES. The whole claim this suite defends is the
 * difference between `2` and `2.0`, and `JSON.parse` throws that away on the
 * first line. `golden.json` cannot help either: `gen_golden.py` stores the
 * reports already parsed AND with `sort_keys=True`, so it can prove neither the
 * int-versus-float rendering nor the key order. Only Python's real stdout can,
 * so this suite compares buffers.
 *
 * THE THREE TRAPS, EACH ONE A REAL INPUT. `Number.isInteger` looks like it
 * would decide int from float and does not:
 *
 *  1. Twenty-four two-word sentences and one one-word sentence give an exact
 *     mean of 1.96, and `round(1.96, 1)` is the FLOAT 2.0, which Python prints
 *     as `2.0` and `Number.isInteger` would call an int.
 *  2. Three two-word sentences give `statistics.mean([2,2,2])`, which is the
 *     INT 2 and prints as `2`, next to a `pstdev` that is always a float and
 *     prints as `0.0`.
 *  3. One hundred and eleven words with one em dash give
 *     `round(1000 * 1 / 111, 1)`, a per-thousand value that lands on a whole
 *     number and still prints as `9.0`, because `per_k` is always a float.
 *
 * A FOURTH CASE LOOKS REACHABLE AND IS NOT.
 * `cv = sd / mean if mean else 0` yields the INT `0` only when the mean of the
 * sentence word counts is zero, and that cannot happen: `sentences()` drops
 * every candidate with no word character in it, and any string containing a
 * word character produces at least one `\b[\w'-]+\b` match, so every counted
 * sentence has at least one word. `src/pyjson.ts` implements the branch anyway
 * (`cvIsInt: total === 0`), where it is correct and dead. There is no input to
 * pin it with, and inventing one would be a fixture that proves nothing.
 *
 * THE ONE KEY PYTHON DOES NOT PRINT. Each report ends with `markdown`, the
 * Markdown marks in the text, which `style_report.py` does not know about. It
 * is appended last, so every comparison below removes exactly that key from
 * our bytes and then demands the rest be Python's, byte for byte. The key
 * itself is checked against `markdown_marks.py --json` at the end.
 *
 * WHY THE PYTHON HELPER FAILS LOUDLY. A parity suite that silently skips itself
 * when `python3` is missing is worse than no parity suite: the reassurance
 * stays and the evidence goes.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  HISTOGRAM_KEY_ORDER,
  OBSERVATION_KEY_ORDER,
  PARAGRAPH_SHAPE_KEY_ORDER,
  SENTENCE_LENGTH_KEY_ORDER,
  STYLE_KEY_ORDER,
  SUMMARY_KEY_ORDER,
} from '../src/pyjson.js'
import { golden } from './helpers/golden.js'
import { MARKDOWN_MARKS, STYLE_REPORT, requirePython, runPythonScript } from './helpers/python.js'
import { requireBuild, runCli } from './helpers/run.js'

beforeAll(() => {
  requireBuild()
  requirePython()
})

/** A plain JSON object, narrowed without a cast so key ORDER survives intact. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text)
  if (!isRecord(value)) throw new Error('report --json did not print a JSON object')
  return value
}

/** The declared order, cut down to the keys this particular report carries. */
function expectedOrder(order: readonly string[], value: Record<string, unknown>): string[] {
  return order.filter((key) => key in value)
}

/**
 * Our bytes with every appended `markdown` key cut out: the comma before it,
 * the key, and its block up to the brace at the key's own indentation. What
 * is left must be Python's output exactly.
 */
const MARKDOWN_KEY = /,\n( *)"markdown": \{\n[\s\S]*?\n\1\}/g

function withoutMarkdown(bytes: Buffer): Buffer {
  return Buffer.from(bytes.toString('utf8').replace(MARKDOWN_KEY, ''), 'utf8')
}

/** `report --json` with the `markdown` key removed: what the reference prints. */
function reportJson(args: readonly string[], input?: string): { code: number; bytes: Buffer; text: string; stderr: string } {
  const result = input === undefined ? runCli(['report', '--json', ...args]) : runCli(['report', '--json', ...args], { input })
  const bytes = withoutMarkdown(result.stdoutBytes)
  return { code: result.code, bytes, text: bytes.toString('utf8'), stderr: result.stderr }
}

function pythonJson(input: string, args: readonly string[] = []): Buffer {
  return runPythonScript(STYLE_REPORT, ['--json', ...args], input).stdout
}

describe('the 17 golden style fixtures', () => {
  for (const sample of golden.style) {
    it(`prints byte-identical JSON to style_report.py for ${sample.id}`, () => {
      const result = reportJson([], sample.text)
      expect(result.code).toBe(0)
      expect(result.bytes.equals(pythonJson(sample.text))).toBe(true)
    })

    it(`agrees with golden.json on every value for ${sample.id}`, () => {
      const parsed = parseObject(reportJson([], sample.text).text)
      expect(parsed).toEqual(sample.report)
    })

    it(`emits the keys in insertion order, not sorted, for ${sample.id}`, () => {
      const parsed = parseObject(reportJson([], sample.text).text)
      expect(Object.keys(parsed)).toEqual(expectedOrder(STYLE_KEY_ORDER, parsed))

      const length = parsed['sentence_length']
      if (isRecord(length)) {
        expect(Object.keys(length)).toEqual([...SENTENCE_LENGTH_KEY_ORDER])
        const histogram = length['histogram']
        if (isRecord(histogram)) expect(Object.keys(histogram)).toEqual([...HISTOGRAM_KEY_ORDER])
      }

      const shape = parsed['paragraph_shape']
      if (isRecord(shape)) expect(Object.keys(shape)).toEqual([...PARAGRAPH_SHAPE_KEY_ORDER])

      const summary = parsed['summary']
      if (isRecord(summary)) expect(Object.keys(summary)).toEqual([...SUMMARY_KEY_ORDER])

      const observations = parsed['observations']
      if (Array.isArray(observations)) {
        for (const observation of observations) {
          if (isRecord(observation)) {
            expect(Object.keys(observation)).toEqual([...OBSERVATION_KEY_ORDER])
          }
        }
      }
    })
  }

  it('proves the corpus is the size the fixture itself claims', () => {
    expect(golden.style.length).toBe(golden.meta.counts.style)
  })
})

/**
 * The three float traps, each one first shown to trigger in PYTHON (so the
 * fixture cannot quietly stop exercising the trap) and then compared byte for
 * byte.
 */
describe('the float traps', () => {
  /** Mean 49/25 = 1.96, which rounds to the float 2.0 and prints as `2.0`. */
  const INTEGER_VALUED_FLOAT_MEAN = `${'Aa bb. '.repeat(24)}Cc.`

  /** Mean 6/3 = the int 2, next to a pstdev that is always a float. */
  const INTEGER_MEAN_AND_ZERO_STDEV = 'Aa bb. Cc dd. Ee ff.'

  /** 111 words and one U+2014 EM DASH: 1000 * 1 / 111 rounds to 9.0. */
  const WHOLE_NUMBER_PER_THOUSAND = `${'Alpha beta gamma delta epsilon zeta eta theta iota kappa. '
    .repeat(10)
    .trimEnd()} Lambda\u2014mu nu xi omicron pi rho sigma tau upsilon phi.`

  const CASES: readonly (readonly [string, string, string])[] = [
    ['an integer-valued float mean', INTEGER_VALUED_FLOAT_MEAN, '"mean": 2.0'],
    ['a genuinely integer mean', INTEGER_MEAN_AND_ZERO_STDEV, '"mean": 2,'],
    ['a stdev that is always a float', INTEGER_MEAN_AND_ZERO_STDEV, '"stdev": 0.0'],
    ['a whole-number per-thousand', WHOLE_NUMBER_PER_THOUSAND, '"em_dashes_per_1000": 9.0'],
  ]

  for (const [name, text, needle] of CASES) {
    it(`still exercises ${name} in Python`, () => {
      expect(pythonJson(text).toString('utf8')).toContain(needle)
    })

    it(`renders ${name} exactly as Python does`, () => {
      const result = reportJson([], text)
      expect(result.text).toContain(needle)
      expect(result.bytes.equals(pythonJson(text))).toBe(true)
    })
  }
})

describe('the unwrap rule', () => {
  let root = ''
  let first = ''
  let second = ''
  let missing = ''

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'ghostchars-style-'))
    first = join(root, 'a.md')
    second = join(root, 'b.md')
    missing = join(root, 'gone.md')
    writeFileSync(first, 'Aa bb. Cc dd. Ee ff.', 'utf8')
    writeFileSync(second, 'One two three. Four five six. Seven eight nine.', 'utf8')
  })

  afterAll(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('unwraps a single result to a bare report', () => {
    const result = reportJson([first])
    expect(result.code).toBe(0)
    expect(Object.keys(parseObject(result.text))[0]).toBe('words')
    expect(result.bytes.equals(pythonJson('', [first]))).toBe(true)
  })

  it('wraps two results in a label-keyed object', () => {
    const result = reportJson([first, second])
    expect(result.code).toBe(0)
    expect(Object.keys(parseObject(result.text))).toEqual([first, second])
    expect(result.bytes.equals(pythonJson('', [first, second]))).toBe(true)
  })

  it('unwraps when two files produce ONE result, because a file failed to read', () => {
    const result = reportJson([first, missing])
    // The unwrap condition is on the number of RESULTS, not of arguments.
    expect(Object.keys(parseObject(result.text))[0]).toBe('words')
    expect(result.bytes.equals(pythonJson('', [first, missing]))).toBe(true)
    // The one divergence: Python always exits 0 here, we report the failure.
    expect(result.code).toBe(2)
    expect(result.stderr).toContain(missing)
  })

  it('unwraps when the same file is named twice, exactly as a Python dict does', () => {
    const result = reportJson([first, first])
    expect(Object.keys(parseObject(result.text))[0]).toBe('words')
    expect(result.bytes.equals(pythonJson('', [first, first]))).toBe(true)
  })

  it('prints an empty object when every file failed', () => {
    const result = runCli(['report', '--json', missing])
    expect(result.code).toBe(2)
    expect(result.stdoutBytes.equals(pythonJson('', [missing]))).toBe(true)
  })
})

/**
 * The appended `markdown` key: last in every report, the counts the Python
 * reference `markdown_marks.py --json` gives for the same text, and no effect
 * on the exit code or on `--fail-on`.
 */
describe('the markdown key', () => {
  const CHAT = '## Plan\n\n**Bold** and *soft* with `code`.\n\n* one\n* two\n'

  function pythonCounts(text: string): Record<string, unknown> {
    const parsed = parseObject(runPythonScript(MARKDOWN_MARKS, ['--json'], text).stdout.toString('utf8'))
    const counts = parsed['counts']
    if (!isRecord(counts)) throw new Error('markdown_marks.py --json printed no counts')
    return counts
  }

  it('comes last, with the total and the counts markdown_marks.py gives', () => {
    const result = runCli(['report', '--json'], { input: CHAT })
    expect(result.code).toBe(0)
    const parsed = parseObject(result.stdout)
    const keys = Object.keys(parsed)
    expect(keys[keys.length - 1]).toBe('markdown')
    const block = parsed['markdown']
    if (!isRecord(block)) throw new Error('no markdown block')
    expect(Object.keys(block)).toEqual(['total', 'counts'])
    const counts = pythonCounts(CHAT)
    expect(block['counts']).toEqual(counts)
    const sum = Object.values(counts).reduce<number>((total, value) => total + (typeof value === 'number' ? value : 0), 0)
    expect(block['total']).toBe(sum)
    expect(sum).toBeGreaterThan(0)
  })

  it('is the only difference from style_report.py, for text full of marks', () => {
    const result = reportJson([], CHAT)
    expect(result.bytes.equals(pythonJson(CHAT))).toBe(true)
  })

  it('sits inside each report of a label-keyed map', () => {
    const root = mkdtempSync(join(tmpdir(), 'ghostchars-style-md-'))
    try {
      const a = join(root, 'a.txt')
      const b = join(root, 'b.txt')
      writeFileSync(a, CHAT, 'utf8')
      writeFileSync(b, 'No marks here at all.', 'utf8')
      const parsed = parseObject(runCli(['report', '--json', a, b]).stdout)
      const first = parsed[a]
      const second = parsed[b]
      if (!isRecord(first) || !isRecord(second)) throw new Error('not a label-keyed map')
      expect(isRecord(first['markdown']) ? first['markdown']['total'] : undefined).toBeGreaterThan(0)
      expect(isRecord(second['markdown']) ? second['markdown']['total'] : undefined).toBe(0)
      expect(reportJson([a, b]).bytes.equals(pythonJson('', [a, b]))).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('never changes the exit code, even under --fail-on low', () => {
    expect(runCli(['report', '--json', '--fail-on', 'low'], { input: 'Short. Plain. Text.' }).code).toBe(
      runCli(['report', '--json', '--fail-on', 'low'], { input: '**Short.** *Plain.* `Text.`' }).code,
    )
  })
})
