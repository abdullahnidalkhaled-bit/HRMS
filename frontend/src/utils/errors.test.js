import { QueryClient } from '@tanstack/react-query'
import { render, screen } from '@testing-library/react'
import i18n from 'i18next'
import { createElement } from 'react'
import { describe, expect, test } from 'vitest'
import '@/lib/i18n'
import { ErrorState } from '@/components/common/States'
import { attendanceErrorMessage } from '@/features/attendance/errors'
import { ApiError, toApiError } from '@/services/apiClient'
import { applyServerFieldErrors, getErrorMessage, isAccessError, isForbidden, isModuleUnavailable, isNotFound, isSetupRequired, showsQueryError } from './errors'

const error = (status, code, extra = {}) => new ApiError({ status, code, message: `server says ${code}`, ...extra })

describe('error codes are translated, not echoed', () => {
  test.each([
    ['ALREADY_RECORDED_FOR_DATE', 409, /only one session is recorded per day/i],
    ['ALREADY_CHECKED_IN', 409, /already checked in/i],
    ['NOT_AN_EMPLOYEE', 400, /only an employee can be transferred/i],
    ['EMPLOYEE_INACTIVE', 409, /inactive employee cannot be transferred/i],
    ['NOT_A_MANAGER', 400, /only a manager can be assigned/i],
    ['MANAGER_INACTIVE', 409, /inactive manager cannot be assigned/i],
    ['INVALID_ORGANIZATION', 400, /organization does not exist/i],
    ['LAST_ORG_UNIT', 409, /at least one active unit/i],
    ['LAST_SUPER_ADMIN', 409, /super administrator must remain/i],
    ['ORGANIZATION_HAS_NO_ACTIVE_UNIT', 409, /re-activated while it has an active unit/i],
  ])('%s (%i) has its own plain-language text', (code, status, expected) => {
    expect(getErrorMessage(error(status, code))).toMatch(expected)
  })

  test('UNIT_NOT_EMPTY names the counts the backend sent (ACTIVE children and users)', () => {
    const text = getErrorMessage(error(409, 'UNIT_NOT_EMPTY', { details: { children: 2, users: 5 } }))
    expect(text).toContain('2 active sub-unit')
    expect(text).toContain('5 active user')
  })

  test('an unknown code falls back to the HTTP status text, then to the server message', () => {
    expect(getErrorMessage(error(404, 'SOMETHING_NEW'))).toMatch(/not found/i)
    expect(getErrorMessage(error(418, 'TEAPOT'))).toBe('server says TEAPOT')
  })

  test('anything that is not an ApiError is the generic message', () => {
    expect(getErrorMessage(new Error('boom'))).toMatch(/something went wrong|unexpected/i)
  })
})

describe('the refusals that come from the organization\'s state (its modules, its setup) have their own wording', () => {
  test.each([
    ['ORGANIZATION_SETUP_REQUIRED', 403, /not finished its setup.*first unit/i],
    ['ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT', 409, /first unit .* top-level/i],
    ['ORGANIZATION_INACTIVE', 403, /organization is not active/i],
    ['MODULE_NOT_AVAILABLE', 403, /not available to your organization/i],
    ['MODULE_CHECK_FAILED', 500, /could not be checked/i], // the backend answers 500: the check itself failed and it fails closed
    ['MODULE_NOT_ENTITLED', 409, /not entitled.*plan does not include it/i],
    ['MODULE_INACTIVE', 409, /inactive in the catalog/i],
    ['MODULE_EXCEPTION_EXISTS', 409, /already has an active exception/i],
    ['PLAN_CODE_EXISTS', 409, /plan with this code already exists/i],
    ['PLAN_INACTIVE', 409, /inactive plan cannot be assigned/i],
    ['SUBSCRIPTION_REQUIRED', 409, /no subscription plan/i],
    ['SUBSCRIPTION_SUSPENDED', 409, /subscription is suspended/i],
    ['INVALID_MODULE', 400, /do not exist/i],
    ['ATTENDANCE_VOIDED', 409, /cancelled attendance session cannot be corrected/i],
  ])('%s (%i) is said in plain English', (code, status, expected) => {
    expect(getErrorMessage(error(status, code))).toMatch(expected)
  })

  test('every one of those codes also has an Arabic text, different from the English one', () => {
    const codes = [
      'ORGANIZATION_SETUP_REQUIRED', 'ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT', 'ORGANIZATION_INACTIVE', 'MODULE_NOT_AVAILABLE', 'MODULE_CHECK_FAILED', 'MODULE_NOT_ENTITLED',
      'MODULE_INACTIVE', 'MODULE_EXCEPTION_EXISTS', 'PLAN_CODE_EXISTS', 'PLAN_INACTIVE', 'SUBSCRIPTION_REQUIRED', 'SUBSCRIPTION_SUSPENDED', 'INVALID_MODULE', 'ATTENDANCE_VOIDED',
    ]
    const en = i18n.getFixedT('en')
    const ar = i18n.getFixedT('ar')
    for (const code of codes) {
      expect(ar(`errors.${code}`), code).not.toBe(`errors.${code}`) // a missing key would come back as the key itself
      expect(ar(`errors.${code}`), code).not.toBe(en(`errors.${code}`))
      expect(ar(`errors.${code}`), code).toMatch(/[\u0600-\u06FF]/)
    }
  })
})

describe('the check-in 403 reasons: the backend tells them apart only by message', () => {
  const forbidden = (message) => error(403, 'FORBIDDEN', { message })

  test.each([
    ['An inactive account cannot check in', /account is inactive/i],
    ['You do not belong to a unit: there is nowhere to record your attendance', /do not belong to a unit/i],
    ['Your unit was not found in your organization', /do not belong to a unit/i],
    ['Your organization is not active: attendance cannot be recorded', /organization is not active/i],
    ['Your unit is not active: attendance cannot be recorded', /unit is not active/i],
    ['Only a manager or an employee records attendance', /only managers and employees/i],
  ])('"%s" is explained', (message, expected) => {
    expect(attendanceErrorMessage(forbidden(message))).toMatch(expected)
  })

  test('an unknown 403 message gets the generic "not allowed", never the raw English string', () => {
    expect(attendanceErrorMessage(forbidden('Something else entirely'))).toBe(getErrorMessage(error(403, 'FORBIDDEN')))
  })

  test('other errors (409 ALREADY_RECORDED_FOR_DATE) pass through to the normal mapping', () => {
    expect(attendanceErrorMessage(error(409, 'ALREADY_RECORDED_FOR_DATE'))).toMatch(/only one session is recorded per day/i)
  })
})

describe('access errors', () => {
  test('403 and 404 are access errors; a forced password change is not a "forbidden" page', () => {
    expect(isAccessError(error(403, 'FORBIDDEN'))).toBe(true)
    expect(isAccessError(error(404, 'NOT_FOUND'))).toBe(true)
    expect(isAccessError(error(409, 'CONFLICT'))).toBe(false)
    expect(isAccessError(error(500, 'INTERNAL_ERROR'))).toBe(false)
    expect(isForbidden(error(403, 'PASSWORD_CHANGE_REQUIRED'))).toBe(false)
    expect(isNotFound(error(404, 'NOT_FOUND'))).toBe(true)
  })

  test('MODULE_NOT_AVAILABLE and ORGANIZATION_SETUP_REQUIRED are 403s about the organization\'s state: access errors, but not "forbidden" (a different explanation)', () => {
    const moduleOff = error(403, 'MODULE_NOT_AVAILABLE')
    const setup = error(403, 'ORGANIZATION_SETUP_REQUIRED')
    expect(isModuleUnavailable(moduleOff)).toBe(true)
    expect(isSetupRequired(setup)).toBe(true)
    expect(isModuleUnavailable(setup)).toBe(false)
    expect(isSetupRequired(moduleOff)).toBe(false)
    expect(isModuleUnavailable(error(403, 'FORBIDDEN'))).toBe(false)
    expect(isModuleUnavailable(error(404, 'MODULE_NOT_AVAILABLE'))).toBe(false) // only the 403 is this refusal
    expect(isModuleUnavailable(new Error('x'))).toBe(false)
    expect(isForbidden(moduleOff)).toBe(false)
    expect(isForbidden(setup)).toBe(false)
    expect(isForbidden(error(403, 'FORBIDDEN'))).toBe(true)
    expect(isAccessError(moduleOff)).toBe(true) // what the backend refuses must not stay visible
    expect(isAccessError(setup)).toBe(true)
    expect(showsQueryError({ isError: true, data: { rows: [1] }, error: moduleOff })).toBe(true)
  })

  test('a failed refresh keeps the data on screen, EXCEPT after 403 / 404: what the backend now refuses must not stay visible', () => {
    const shown = { isError: true, data: { rows: [1] } }
    expect(showsQueryError({ ...shown, error: error(500, 'INTERNAL_ERROR') })).toBe(false) // stale data stays beside a transient failure
    expect(showsQueryError({ ...shown, error: error(0, 'NETWORK_ERROR') })).toBe(false)
    expect(showsQueryError({ ...shown, error: error(403, 'FORBIDDEN') })).toBe(true)
    expect(showsQueryError({ ...shown, error: error(404, 'NOT_FOUND') })).toBe(true)
    expect(showsQueryError({ isError: true, data: undefined, error: error(500, 'INTERNAL_ERROR') })).toBe(true) // nothing to keep
    expect(showsQueryError({ isError: false, data: { rows: [1] } })).toBe(false)
    expect(new QueryClient()).toBeTruthy()
  })
})

describe('ErrorState says WHICH refusal it is', () => {
  test('MODULE_NOT_AVAILABLE is a "module not available" state with the module wording, not "access denied" and not a generic failure', () => {
    render(createElement(ErrorState, { error: error(403, 'MODULE_NOT_AVAILABLE') }))
    expect(screen.getByText('Module not available')).toBeInTheDocument()
    expect(screen.getByText(/not available to your organization/i)).toBeInTheDocument()
    expect(screen.queryByText(/access denied/i)).not.toBeInTheDocument()
  })

  test('ORGANIZATION_SETUP_REQUIRED is a "finish the setup" state', () => {
    render(createElement(ErrorState, { error: error(403, 'ORGANIZATION_SETUP_REQUIRED') }))
    expect(screen.getByText(/finish your organization.s setup/i)).toBeInTheDocument()
    expect(screen.getByText(/create its first unit/i)).toBeInTheDocument()
  })

  test('a plain 403 is still "access denied"', () => {
    render(createElement(ErrorState, { error: error(403, 'FORBIDDEN') }))
    expect(screen.getByText(/access denied/i)).toBeInTheDocument()
  })
})

describe('server field errors', () => {
  test('VALIDATION_ERROR details land on the matching fields and nothing else', () => {
    const calls = []
    const apiError = error(400, 'VALIDATION_ERROR', { details: [{ field: 'email', message: 'Invalid' }, { field: 'unknown', message: 'x' }] })
    expect(applyServerFieldErrors(apiError, (field, value) => calls.push([field, value.message]), ['email', 'name'])).toBe(true)
    expect(calls).toEqual([['email', 'Invalid']])
  })

  test('"Nothing to update" has no field details (a string, not a list): not claimed as a field error', () => {
    expect(applyServerFieldErrors(error(400, 'VALIDATION_ERROR'), () => {}, ['email'])).toBe(false)
  })
})

describe('what the api client makes of an HTTP failure', () => {
  const axiosError = (status, body, headers = {}) => ({ response: { status, data: body, headers } })

  test('the backend envelope becomes an ApiError with its code, details and request id', () => {
    const apiError = toApiError(axiosError(409, { error: { code: 'ALREADY_CHECKED_IN', message: 'm', details: { checkInAt: 'x' }, requestId: 'r1' } }))
    expect(apiError).toMatchObject({ status: 409, code: 'ALREADY_CHECKED_IN', details: { checkInAt: 'x' }, requestId: 'r1' })
  })

  test('a gateway answer without a JSON body is "service unavailable", and no response at all is a network error', () => {
    expect(toApiError(axiosError(502, '<html>')).code).toBe('SERVICE_UNAVAILABLE')
    expect(toApiError({}).code).toBe('NETWORK_ERROR')
  })

  test('Retry-After is read as seconds', () => {
    expect(toApiError(axiosError(429, { error: { code: 'TOO_MANY_REQUESTS', message: 'm' } }, { 'retry-after': '30' })).retryAfter).toBe(30)
  })
})
