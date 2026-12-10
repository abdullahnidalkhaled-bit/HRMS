import { describe, expect, test } from 'vitest'
import { dateToZonedInput, isWorkDateToday, sessionZone, workDateOf, ymdInZone, zonedInputToDate } from './dates'
import { formatDateTime, formatTime, formatYmd } from './format'

const session = (overrides = {}) => ({ workDate: '2026-12-09T00:00:00.000Z', timeZoneSnapshot: 'UTC', ...overrides })

describe('work dates are calendar days, never reinterpreted', () => {
  test('workDate is the first 10 characters of the ISO midnight the backend sends', () => {
    expect(workDateOf({ workDate: '2026-12-09T00:00:00.000Z' })).toBe('2026-12-09')
  })

  test('formatYmd prints that day whatever the machine zone is (no shift to the previous or next day)', () => {
    // the date column is midnight UTC: a browser west of UTC must not show the previous day
    expect(formatYmd('2026-12-09', 'en', { year: 'numeric', month: '2-digit', day: '2-digit' })).toBe('12/09/2026')
    expect(formatYmd('2026-01-01', 'en', { year: 'numeric', month: '2-digit', day: '2-digit' })).toBe('01/01/2026')
  })
})

describe('a session is shown in the zone it was recorded in', () => {
  test('sessionZone is the snapshot of the session; a missing or invalid one falls back to the configured zone', () => {
    expect(sessionZone(session({ timeZoneSnapshot: 'Asia/Riyadh' }))).toBe('Asia/Riyadh')
    expect(sessionZone(session({ timeZoneSnapshot: undefined }))).toBe('UTC')
    expect(sessionZone(session({ timeZoneSnapshot: 'Not/AZone' }))).toBe('UTC')
  })

  test('the same instant reads differently per zone: 22:30 UTC is 01:30 the next morning in Riyadh', () => {
    const instant = '2026-12-09T22:30:00.000Z'
    expect(formatTime(instant, 'en', 'UTC')).toBe('10:30 PM')
    expect(formatTime(instant, 'en', 'Asia/Riyadh')).toBe('01:30 AM')
    expect(formatDateTime(instant, 'en', 'Asia/Riyadh')).toContain('Dec 10')
  })

  test('isWorkDateToday asks the zone of the SESSION, not the browser or a constant', () => {
    const s = session({ workDate: '2026-12-10T00:00:00.000Z', timeZoneSnapshot: 'Asia/Riyadh' })
    // 22:30 UTC on the 9th is already the 10th in Riyadh: that session's day IS today there...
    expect(isWorkDateToday(s, new Date('2026-12-09T22:30:00.000Z'))).toBe(true)
    // ...while for a UTC session with the same work date it is still yesterday
    expect(isWorkDateToday(session({ workDate: '2026-12-10T00:00:00.000Z', timeZoneSnapshot: 'UTC' }), new Date('2026-12-09T22:30:00.000Z'))).toBe(false)
  })

  test('ymdInZone gives the calendar day an instant falls on in a zone', () => {
    expect(ymdInZone(new Date('2026-12-09T22:30:00.000Z'), 'UTC')).toBe('2026-12-09')
    expect(ymdInZone(new Date('2026-12-09T22:30:00.000Z'), 'Asia/Riyadh')).toBe('2026-12-10')
    expect(ymdInZone(new Date('2026-12-10T02:30:00.000Z'), 'America/New_York')).toBe('2026-12-09')
  })
})

describe('the correction form reads wall-clock time in the session zone', () => {
  test('a time typed for Riyadh (UTC+3) is three hours earlier in UTC, and back again', () => {
    const date = zonedInputToDate('2026-12-09T17:30', 'Asia/Riyadh')
    expect(date.toISOString()).toBe('2026-12-09T14:30:00.000Z')
    expect(dateToZonedInput(date, 'Asia/Riyadh')).toBe('2026-12-09T17:30')
  })

  test('daylight saving: 12:00 in New York is 17:00 UTC in winter and 16:00 UTC in summer', () => {
    expect(zonedInputToDate('2026-01-15T12:00', 'America/New_York').toISOString()).toBe('2026-01-15T17:00:00.000Z')
    expect(zonedInputToDate('2026-07-15T12:00', 'America/New_York').toISOString()).toBe('2026-07-15T16:00:00.000Z')
  })

  test('a malformed value is refused, not guessed', () => {
    expect(zonedInputToDate('', 'UTC')).toBeNull()
    expect(zonedInputToDate('2026-12-09 17:30', 'UTC')).toBeNull()
  })
})
