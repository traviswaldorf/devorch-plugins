import { atom, read } from 'claude-code'
import type { Register } from 'claude-code'

type On = Parameters<Register>[0]

import { TONE_TEXT, type BandRun } from './band-model.ts'

// Literal on purpose (it equals BAND_REF in band-model.ts and the atom register.ts writes): the host state scan
// reads only a literal reference.
const bandAtom = atom({ plugin: 'devorch', key: 'band' }, null)

/**
 * The companion's status band (DEV-165 phase 3, AC-2, AC-7): one row above the prompt, drawn from the atom that
 * `register.ts`'s `redraw` writes. Left: glyph, slug, `Stage › Step`, state word, optional timer, truncated at the
 * end. Right: the health segments, only when degraded, pushed to the edge by `space-between` and never truncated.
 * A dim debug row under it when that toggle is on. It yields to a survey and draws nothing until the first write.
 *
 * Drawing only: no logic beyond mapping a tone to its text props (`band-model.ts`, node-tested), and it reads only
 * the atom, so a redraw spawns and fetches nothing (AC-13). The devorch-workspace-status band is its own row; the
 * host stacks the two (BQ-2 working assumption).
 */
/** Called from register.ts: the host loads one hooks module per plugin, so the band rides on it. */
export function registerBand(on: On): void {
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const band = await read($, bandAtom)
    if (!band) return next(e)
    const { Box, Text } = $.ui.resolve(e)
    const runs = (rs: readonly BandRun[]) => rs.map((r) => <Text {...(r.tone ? TONE_TEXT[r.tone] : {})}>{r.text}</Text>)
    return (
      <Box flexDirection="column">
        <Box flexDirection="row" justifyContent="space-between" columnGap={3}>
          <Box flexShrink={1} minWidth={0}>
            <Text wrap="truncate-end">{runs(band.left)}</Text>
          </Box>
          {band.right.length > 0 ? (
            <Box flexShrink={0}>
              <Text>{runs(band.right)}</Text>
            </Box>
          ) : null}
        </Box>
        {band.debug ? <Text dimColor wrap="truncate-end">{runs(band.debug)}</Text> : null}
      </Box>
    )
  })
}
