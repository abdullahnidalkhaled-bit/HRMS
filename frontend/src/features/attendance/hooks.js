import { keepPreviousData, useMutation, useQueries, useQuery, useQueryClient } from '@tanstack/react-query'
import { qk } from '@/lib/queryClient'
import * as attendanceService from '@/services/attendance.service'
import { fetchAllPages } from '@/utils/paging'

export function useMyAttendance(params, options) {
  return useQuery({
    queryKey: qk.attendance.mine(params),
    queryFn: () => attendanceService.listMine(params),
    placeholderData: keepPreviousData,
    ...options,
  })
}

/**
 * Every session of the signed-in user in a date range (up to 500), for totals. The backend has no statistics endpoint,
 * so statistics are computed from the records; `truncated` flags a range with more records than were read.
 */
export function useMyAttendanceAll(range, options) {
  return useQuery({
    queryKey: qk.attendance.mineAll(range),
    queryFn: () => fetchAllPages((page) => attendanceService.listMine({ ...range, page, limit: 100 })),
    ...options,
  })
}

/**
 * The user's most recent session. The newest session is the open one when the user is checked in (the database allows a
 * single open session per user), so one 1-row request answers "am I checked in?".
 */
export function useCurrentSession(options) {
  return useQuery({
    queryKey: qk.attendance.current,
    queryFn: async () => (await attendanceService.listMine({ page: 1, limit: 1 })).data[0] ?? null,
    ...options,
  })
}

export function useTeamAttendance(params, options) {
  return useQuery({
    queryKey: qk.attendance.team(params),
    queryFn: () => attendanceService.listTeam(params),
    placeholderData: keepPreviousData,
    ...options,
  })
}

export function useTeamAttendanceAll(range, options) {
  return useQuery({
    queryKey: qk.attendance.teamAll(range),
    queryFn: () => fetchAllPages((page) => attendanceService.listTeam({ ...range, page, limit: 100 })),
    ...options,
  })
}

/** Number of sessions that started on one work day (from `meta.total` of a 1-row page). */
export function useDayCheckins(day, options) {
  return useQuery({
    queryKey: qk.attendance.dayCount(day),
    queryFn: async () => (await attendanceService.listTeam({ from: day, to: day, page: 1, limit: 1 })).meta.total,
    ...options,
  })
}

/** Sessions started per work day for several days at once (one 1-row request per day; results are cached per day). */
export function useWeekCheckins(days, options) {
  return useQueries({
    queries: days.map((day) => ({
      queryKey: qk.attendance.dayCount(day),
      queryFn: async () => (await attendanceService.listTeam({ from: day, to: day, page: 1, limit: 1 })).meta.total,
      ...options,
    })),
  })
}

function useRefreshAttendance() {
  const queryClient = useQueryClient()
  return () => queryClient.invalidateQueries({ queryKey: qk.attendance.all })
}

export function useCheckIn() {
  const refresh = useRefreshAttendance()
  return useMutation({ mutationFn: attendanceService.checkIn, onSuccess: refresh, onError: refresh })
}

export function useCheckOut() {
  const refresh = useRefreshAttendance()
  return useMutation({ mutationFn: attendanceService.checkOut, onSuccess: refresh, onError: refresh })
}

export function useCorrectAttendance() {
  const refresh = useRefreshAttendance()
  // 409 CONFLICT means someone else changed the record: reload it whatever the outcome.
  return useMutation({ mutationFn: ({ id, body }) => attendanceService.correct(id, body), onSuccess: refresh, onError: refresh })
}
