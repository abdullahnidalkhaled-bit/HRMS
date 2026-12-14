// The codes of the OPTIONAL modules, as the backend's module catalog names them (backend/prisma/schema.sql seeds `ATTENDANCE`). Whether an organization may use one is the backend's
// verdict, read from GET /auth/me (`modules`: entitled AND activated); the UI only asks `hasModule(code)` (hooks/usePermissions.js). Core capabilities are not modules.
export const ATTENDANCE_MODULE = 'ATTENDANCE'

// What a page of a module says while the organization does not have the module (RequireModule): the translation keys of its text, of the note shown when "Check again" finds
// nothing changed, and of the button.
export const MODULE_UNAVAILABLE_COPY = {
  [ATTENDANCE_MODULE]: {
    text: 'attendance.moduleUnavailable.text',
    stillUnavailable: 'attendance.moduleUnavailable.stillUnavailable',
    checkAgain: 'attendance.moduleUnavailable.checkAgain',
    checking: 'attendance.moduleUnavailable.checking',
  },
}
