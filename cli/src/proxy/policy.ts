/**
 * The proxy's own policy on characters that draw nothing: stricter than the
 * engine's default clean, which `mcp-proxy` applies on top of it.
 *
 * WHY STRICTER. The default clean keeps a character that does real work in
 * ordinary text: a tag sequence that spells a subdivision flag, a variation
 * selector after an ideograph, a left-to-right mark between Hebrew letters, a
 * joiner between Arabic letters, a control or a private-use character when
 * their switches are off. Each of those can carry a message, one bit or one
 * byte per character, and a person pasting text has a reason to keep them. An
 * MCP server has no reason to send a train of them to a model. So the proxy
 * removes:
 *
 *  - every tag character outside the subdivision flags on Unicode's list of
 *    recommended emoji (England, Scotland, Wales);
 *  - every variation selector except one that changes how an emoji looks: VS16
 *    after a base whose default presentation is text, VS15 after any emoji,
 *    and on a digit, `#` or `*` only inside a keycap. The engine carries no
 *    table of registered ideographic variation sequences, so VS1 to VS14 and
 *    VS17 to VS256 all go;
 *  - every bidi mark: LRM, RLM, ALM and the isolates;
 *  - glue bound to letters (joiners between Arabic, Persian or Indic letters,
 *    Mongolian free variation selectors, Khmer inherent vowels, Hangul
 *    fillers, script format controls) that ordinary writing would not put
 *    where it stands: outside its script's place (a ZWNJ after a letter in
 *    Persian, a joiner after a virama in Hindi), beside other glue, more of
 *    one kind in a word than a word of that script ever holds, or ZWJ and
 *    ZWNJ alternating in Arabic script. That is the engine's `misplacedGlue`,
 *    the same rule in prose and in an exact field; an exact field also loses
 *    all of it once it holds more than {@link EXACT_GLUE_MAX}. On top of that
 *    the old density rule still runs (`legacy.ts`): all letter-bound glue of a
 *    script goes once there is more than one per eight of its letters, so a
 *    server cannot send Persian with a half-space in every word either.
 *
 * For prose this is the engine's own `strict` option, which the engine's
 * `strictDrops` computes and the proxy reads to name each removal; the cap for
 * exact fields is the proxy's own. Controls and private-use characters are
 * handled by switching on the engine's own `controls` and `pua` options for
 * prose; for exact fields see {@link exactDrops}.
 */
import { misplacedGlue, scan, strictCandidates, strictDrops, toCodePoints } from '@ghostchars/engine'
import type { ScanHit, StrictCategory } from '@ghostchars/engine'

import { denseGlue, legacyLetterGlue } from './legacy.js'

/** Why the policy removed a character, as the notice and the log name it: the engine's own `strict` categories. */
export type PolicyCategory = StrictCategory

/** A text, split into codepoints and scanned once. */
export interface Analysis {
  readonly cps: readonly number[]
  readonly hits: ReadonlyMap<number, ScanHit>
}

export function analyse(text: string): Analysis {
  const cps = toCodePoints(text)
  return { cps, hits: new Map(scan(cps).map((hit) => [hit.index, hit])) }
}

/** The most letter-bound glue characters an exact field may hold. */
export const EXACT_GLUE_MAX = 2

/**
 * What the policy removes from `analysis` on top of the engine's default
 * clean, by codepoint index. For prose that is exactly what the engine's
 * `strict` option removes (`strictDrops`). `exact` adds the cap for exact
 * fields on top of it: the same tag sequences, variation selectors, bidi marks
 * and misplaced glue, and all letter-bound glue once there is more than
 * {@link EXACT_GLUE_MAX} of it.
 */
export function policyDrops(analysis: Analysis, exact = false): Map<number, PolicyCategory> {
  const { cps, hits } = analysis
  const legacy = legacyLetterGlue(cps, hits.values())
  if (!exact) {
    const drops = strictDrops(cps, hits.values())
    for (const index of denseGlue(cps, legacy)) if (!drops.has(index)) drops.set(index, 'glue-density')
    return new Map([...drops].sort((a, b) => a[0] - b[0]))
  }
  const { fixed, letterGlue } = strictCandidates(cps, hits.values())
  const drops = new Map<number, PolicyCategory>(fixed)
  const capped = letterGlue.length > EXACT_GLUE_MAX ? letterGlue : misplacedGlue(cps, letterGlue, hits.values())
  for (const index of capped) drops.set(index, 'glue-density')
  if (legacy.length > EXACT_GLUE_MAX) for (const index of legacy) drops.set(index, 'glue-density')
  return drops
}

/** The finding kinds that draw nothing. */
const INVISIBLE_KINDS: ReadonlySet<string> = new Set([
  'invisible',
  'bidi-override',
  'bidi-mark',
  'glue',
  'format-control',
  'control',
])

/** A supplementary private-use plane: 15 or 16. */
function isPlanePrivateUse(cp: number): boolean {
  return cp >= 0xf0000
}

/**
 * What an exact field (a key, a protocol field, an enum member, `_meta`)
 * loses: every invisible, bidi, format and control character the engine
 * flags, except glue the classifier binds, plus everything
 * {@link policyDrops} removes, plus supplementary private-use characters.
 * Visible characters, private-use ones in the BMP included, stay.
 */
export function exactDrops(analysis: Analysis): Map<number, string> {
  const drops = new Map<number, string>()
  for (const hit of analysis.hits.values()) {
    // Glue the classifier binds only across a character this field loses (an
    // emoji, a ZERO WIDTH SPACE, then a ZWJ) leans on nothing once that
    // character is gone, so it goes with it. The hits arrive in index order.
    const boundGlue = hit.kind === 'glue' && hit.flag === '-a' && !drops.has(hit.index - 1)
    if ((INVISIBLE_KINDS.has(hit.kind) && !boundGlue) || (hit.kind === 'private-use' && isPlanePrivateUse(hit.cp))) {
      drops.set(hit.index, hit.kind)
    }
  }
  for (const [index] of policyDrops(analysis, true)) drops.set(index, analysis.hits.get(index)?.kind ?? 'invisible')
  return drops
}

/**
 * Whether a text holds any character that draws nothing, bound glue included:
 * the test for an id the host matches, which must hold none at all.
 */
export function hasHidden(analysis: Analysis): boolean {
  for (const hit of analysis.hits.values()) {
    if (INVISIBLE_KINDS.has(hit.kind) || hit.kind === 'private-use') return true
  }
  return false
}
