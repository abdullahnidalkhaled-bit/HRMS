import i18n from '@/lib/i18n'
import { getErrorMessage } from '@/utils/errors'

// The backend refuses a check-in for several different reasons, all as `403 FORBIDDEN`, and tells them apart only by the MESSAGE
// (src/modules/attendance/attendance.service.js; the reason code is written to the audit log, not sent). Mapping those exact messages to
// translated text is the only way to say WHICH rule applied; an unknown message falls back to the generic 403 text. This is a contract
// gap, reported in docs/API-INTEGRATION.md: a machine-readable reason in `details` would make this mapping unnecessary.
const FORBIDDEN_REASONS = {
  'An inactive account cannot check in': 'attendance.forbidden.inactiveAccount',
  'You do not belong to a unit: there is nowhere to record your attendance': 'attendance.forbidden.noUnit',
  'Your unit was not found in your organization': 'attendance.forbidden.noUnit',
  'Your organization is not active: attendance cannot be recorded': 'attendance.forbidden.inactiveOrganization',
  'Your unit is not active: attendance cannot be recorded': 'attendance.forbidden.inactiveUnit',
  'Only a manager or an employee records attendance': 'attendance.forbidden.notMember',
}

/** The user-facing text for a failed check-in / check-out: the specific 403 reason when the backend gave one, else the usual mapping. */
export function attendanceErrorMessage(error) {
  const key = error?.status === 403 && error.code === 'FORBIDDEN' ? FORBIDDEN_REASONS[error.message] : undefined
  return key ? i18n.t(key) : getErrorMessage(error)
}
