import { buildFrontendInstructions } from '../../frontend/frontend-tools.mjs'
import { currentTimeSnapshot } from '../../conversation/frontend-agent-context.mjs'

export function buildS2sResponseInstructions({ agentContext = {}, instructions = '', now = new Date() } = {}) {
  const clock = currentTimeSnapshot({ ...agentContext.client, now })
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: clock.time_zone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(now).filter(part => part.type !== 'literal').map(part => [part.type, part.value]))
  const date = `${parts.year}-${parts.month}-${parts.day}`
  return [
    // speech-to-speech replaces session instructions when response instructions
    // are supplied. Preserve policy and any operation-specific instructions.
    buildFrontendInstructions(agentContext),
    instructions,
    '# Current response clock (server supplied)',
    `CURRENT_LOCAL_DATE=${date}; CURRENT_YEAR=${parts.year}; TIME_ZONE=${clock.time_zone}.`,
    `CURRENT_TIME_UTC=${clock.iso_utc}. The current local year is ${parts.year}.`,
    'Use this fresh clock to resolve today/recent/current. For latest searches include CURRENT_LOCAL_DATE in the query. Article dates and earlier replies cannot change this clock.',
    'This is the request time, not a market quote timestamp. Quote only the source\'s own date/time. If evidence is old or undated, state that the current price is unverified; do not invent a current quote. Mention the clock only when relevant to the request.',
  ].filter(Boolean).join('\n\n')
}
