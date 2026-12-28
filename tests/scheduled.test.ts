import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordSamples } from '../src/modules/live/readings.js'
import { modules } from '../src/worker/registry.js'
import { runScheduled } from '../src/worker/scheduled.js'
import { configuredEnv, ok, testEnv } from './helpers.js'

const CALENDAR_URL = 'https://calendar.example.com/private-a1b2c3/basic.ics'
const LIVE_ADDRESS = 'https://api.example.com/v1'
const ICS = [
  'BEGIN:VCALENDAR',
  'BEGIN:VEVENT',
  'UID:1',
  'SUMMARY:Standup',
  'DTSTART:20260710T080000Z',
  'DTEND:20260710T090000Z',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

async function setupCalendarAndLive(readingCount: number) {
  const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (url.includes('calendar.example.com')) return new Response(ICS)
    return Response.json({ v: 42 })
  })
  const { id: feedId } = await ok<{ id: string }>('calendar_feed_edit', {
    action: 'add',
    name: 'Work',
    url: CALENDAR_URL,
  })
  const { id: sourceId } = await ok<{ id: string }>('live_source_save', {
    name: 'Sensors',
    shared: true,
    minutes: 5,
    address: LIVE_ADDRESS,
    signIn: { kind: 'none', headers: [] },
    readings: Array.from({ length: readingCount }, (_, index) => ({
      name: `R${index}`,
      path: `/reading-${index}`,
    })),
  })
  const { sources } = await ok<{ sources: { id: string; readings: { id: string }[] }[] }>(
    'live_sources',
    {},
  )
  const { readings } = sources.find((source) => source.id === sourceId)!
  await ok('widgets_add', {
    widgets: readings.map(({ id }) => ({
      type: 'live_chart',
      settings: { reading: id, from: 'recorded', value: 'v' },
    })),
  })
  fetchSpy.mockRestore()
  return { feedId, readings }
}

beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-07-01T09:00:00Z'), toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('scheduled concurrency', () => {
  it('runs calendar and live hooks concurrently and bounds live refreshes to 3', async () => {
    await setupCalendarAndLive(5)
    // Advance past calendar's 30-minute check interval so both calendar and live are due.
    vi.setSystemTime(new Date('2026-07-01T09:35:00Z'))

    let calendarInFlight = 0
    let liveInFlight = 0
    let maxLiveInFlight = 0
    let overlappedCalendarAndLive = false

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const isCalendar = url.includes('calendar.example.com')
      if (isCalendar) {
        calendarInFlight++
      } else {
        liveInFlight++
        maxLiveInFlight = Math.max(maxLiveInFlight, liveInFlight)
      }
      if (calendarInFlight > 0 && liveInFlight > 0) {
        overlappedCalendarAndLive = true
      }
      await delay(100)
      if (isCalendar) {
        calendarInFlight--
        return new Response(ICS)
      }
      liveInFlight--
      return Response.json({ v: 7 })
    })

    await runScheduled(configuredEnv)

    expect(overlappedCalendarAndLive).toBe(true)
    expect(maxLiveInFlight).toBe(3)

    const recorded = await testEnv.DB.prepare(
      'SELECT COUNT(DISTINCT reading_id) AS n FROM live_samples',
    ).first<number>('n')
    expect(recorded).toBe(5)
  })

  it('logs a rejected module hook without aborting sibling hooks', async () => {
    await setupCalendarAndLive(1)
    vi.setSystemTime(new Date('2026-07-01T09:35:00Z'))

    const calendarModule = modules.find(({ name }) => name === 'calendar')!
    const boom = new Error('calendar hook failed')
    vi.spyOn(calendarModule, 'scheduled').mockRejectedValueOnce(boom)
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ v: 12 }))

    await runScheduled(configuredEnv)

    expect(errorSpy).toHaveBeenCalledWith('calendar failed on schedule', boom)
    const recorded = await testEnv.DB.prepare(
      'SELECT COUNT(*) AS n FROM live_samples',
    ).first<number>('n')
    expect(recorded).toBe(1)
  })

  it('queries settings once per recordSamples run instead of once per due reading', async () => {
    await setupCalendarAndLive(5)
    vi.setSystemTime(new Date('2026-07-01T09:35:00Z'))

    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ v: 9 }))

    let settingsQueries = 0
    const prepare = testEnv.DB.prepare.bind(testEnv.DB)
    vi.spyOn(testEnv.DB, 'prepare').mockImplementation((sql: string) => {
      if (/\bFROM\s+settings\b/i.test(sql)) settingsQueries++
      return prepare(sql)
    })
    const batchSpy = vi.spyOn(testEnv.DB, 'batch')

    await recordSamples(testEnv.DB, new Date().toISOString())

    expect(settingsQueries).toBe(1)
    expect(batchSpy).toHaveBeenCalledTimes(1)
    expect(batchSpy.mock.calls[0]![0]).toHaveLength(6)
    const recorded = await testEnv.DB.prepare(
      'SELECT COUNT(DISTINCT reading_id) AS n FROM live_samples',
    ).first<number>('n')
    expect(recorded).toBe(5)
  })
})
