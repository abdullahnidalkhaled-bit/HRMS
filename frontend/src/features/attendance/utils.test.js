import { describe, expect, test } from 'vitest'
import { makeSession } from '@/test/fakeApi'
import { attendanceState, hoursPerDay, interpretCheckOut, recordedUnit, summarizeSessions } from './utils'

const NOW = new Date('2026-12-09T12:00:00.000Z')
const closedToday = makeSession({ workDate: '2026-12-09T00:00:00.000Z', checkInAt: '2026-12-09T08:00:00.000Z', checkOutAt: '2026-12-09T10:00:00.000Z' })

describe('attendanceState: what the check-in card should offer', () => {
  test('no session at all: ready to check in', () => {
    expect(attendanceState(null, NOW)).toBe('ready')
  })

  test('an open session: offer check-out', () => {
    expect(attendanceState(makeSession({ checkOutAt: null }), NOW)).toBe('open')
  })

  test('a session closed TODAY: one session per work date, so a second check-in is not offered', () => {
    expect(attendanceState(closedToday, NOW)).toBe('recordedToday')
  })

  test('a session closed on an EARLIER day: ready again', () => {
    expect(attendanceState(makeSession({ workDate: '2026-12-08T00:00:00.000Z', checkOutAt: '2026-12-08T16:00:00.000Z' }), NOW)).toBe('ready')
  })

  test('an automatically closed session still counts for its day: nothing is re-offered', () => {
    expect(attendanceState({ ...closedToday, autoClosed: true }, NOW)).toBe('recordedToday')
  })

  test('"today" is the work date in the zone of the session', () => {
    // 22:30 UTC on the 9th is the 10th in Riyadh, whose session is dated the 10th
    const riyadh = makeSession({ workDate: '2026-12-10T00:00:00.000Z', timeZoneSnapshot: 'Asia/Riyadh', checkOutAt: '2026-12-10T01:00:00.000Z' })
    expect(attendanceState(riyadh, new Date('2026-12-09T22:30:00.000Z'))).toBe('recordedToday')
  })
})

describe('recordedUnit: the unit a session was RECORDED in', () => {
  const units = new Map([['unit-1', { id: 'unit-1', name: 'Sales', path: ['HQ', 'Sales'] }]])

  test('a snapshot of a unit the viewer can see is named', () => {
    expect(recordedUnit(makeSession({ orgUnitId: 'unit-1' }), units)).toEqual({ kind: 'unit', name: 'Sales', path: ['HQ', 'Sales'] })
  })

  test('NO snapshot is "unrecorded": it is never replaced by anything else, whatever units are known', () => {
    expect(recordedUnit(makeSession({ orgUnitId: null }), units)).toEqual({ kind: 'unrecorded' })
    expect(recordedUnit(makeSession({ orgUnitId: null }), undefined)).toEqual({ kind: 'unrecorded' })
  })

  test('a snapshot of a unit that is not in the visible tree is "unavailable", not guessed', () => {
    expect(recordedUnit(makeSession({ orgUnitId: 'unit-gone' }), units)).toEqual({ kind: 'unavailable' })
  })

  test('the employee\'s CURRENT unit on a team row is ignored entirely', () => {
    const row = { ...makeSession({ orgUnitId: null }), user: { id: 'u', name: 'Ann', orgUnitId: 'unit-1' } }
    expect(recordedUnit(row, units)).toEqual({ kind: 'unrecorded' })
  })
})

describe('summaries', () => {
  test('only closed sessions add worked time; open, automatic and corrected sessions are counted', () => {
    const summary = summarizeSessions([
      closedToday, // 2 h
      makeSession({ workDate: '2026-12-08T00:00:00.000Z', checkInAt: '2026-12-08T08:00:00.000Z', checkOutAt: '2026-12-08T16:00:00.000Z', autoClosed: true }), // 8 h
      makeSession({ checkOutAt: null }),
      makeSession({ correctedAt: '2026-12-09T11:00:00.000Z' }),
    ])
    expect(summary).toMatchObject({ sessions: 4, open: 1, autoClosed: 1, corrected: 1, days: 2 })
    expect(summary.totalMs).toBe((2 + 8 + 8) * 3_600_000)
  })

  test('hoursPerDay groups by the work date', () => {
    expect(hoursPerDay([closedToday], ['2026-12-08', '2026-12-09'])).toEqual([
      { day: '2026-12-08', hours: 0 },
      { day: '2026-12-09', hours: 2 },
    ])
  })
})

describe('interpretCheckOut: what a check-out answer means, for every shape the backend sends', () => {
  const session = makeSession({ checkOutAt: '2026-12-09T10:00:00.000Z' })

  test('an ordinary answer (voided: false) is a closed session', () => {
    expect(interpretCheckOut({ ...session, voided: false })).toEqual({ kind: 'closed', session: { ...session, voided: false } })
  })

  test('a session the system closed because it was forgotten is reported as such', () => {
    expect(interpretCheckOut({ ...session, autoClosed: true, voided: false }).kind).toBe('autoClosed')
  })

  test("an EMPLOYEE's voided answer carries the session, voidedAt and voidReason: none of it is exposed, the check-out is not a completed one", () => {
    const answer = { ...session, voided: true, voidedAt: '2026-12-09T10:00:00.000Z', voidReason: 'ACCIDENTAL_CHECK_OUT' }
    expect(interpretCheckOut(answer)).toEqual({ kind: 'voided' })
  })

  test("a MANAGER's voided answer is exactly { voided: true }: no session fields are read or needed", () => {
    expect(interpretCheckOut({ voided: true })).toEqual({ kind: 'voided' })
  })

  test('voided is checked before anything else, even when the session says autoClosed', () => {
    expect(interpretCheckOut({ ...session, autoClosed: true, voided: true })).toEqual({ kind: 'voided' })
  })

  test('an answer without a session or a flag does not throw', () => {
    expect(() => interpretCheckOut(undefined)).not.toThrow()
    expect(() => interpretCheckOut({})).not.toThrow()
    expect(interpretCheckOut({}).kind).toBe('closed')
  })
})
