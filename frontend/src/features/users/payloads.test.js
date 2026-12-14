import { describe, expect, test } from 'vitest'
import { buildActivatePayload, buildCreateUserPayload, buildEmployeeStatusPayload, buildUpdateUserPayload } from './payloads'
import { createUserSchema, editUserSchema } from './schemas'

const valid = { name: 'Ann Lee', email: 'ann@example.com', password: 'Passw0rdOK', role: 'EMPLOYEE', orgUnitId: 'unit-1', organizationId: '' }

describe('POST /users body', () => {
  test('a MANAGER or EMPLOYEE carries the unit (their first placement) and never an organizationId', () => {
    expect(buildCreateUserPayload({ ...valid, organizationId: 'org-1' })).toEqual({ name: 'Ann Lee', email: 'ann@example.com', password: 'Passw0rdOK', role: 'EMPLOYEE', orgUnitId: 'unit-1' })
    expect(buildCreateUserPayload({ ...valid, role: 'MANAGER' })).toMatchObject({ role: 'MANAGER', orgUnitId: 'unit-1' })
  })

  test('an ADMIN carries the Organization and NO unit (an administrator belongs to no unit)', () => {
    const body = buildCreateUserPayload({ ...valid, role: 'ADMIN', orgUnitId: 'unit-stale', organizationId: 'org-1' })
    expect(body).toEqual({ name: 'Ann Lee', email: 'ann@example.com', password: 'Passw0rdOK', role: 'ADMIN', organizationId: 'org-1' })
    expect(body).not.toHaveProperty('orgUnitId')
  })
})

describe('create form validation mirrors what only the shape can decide', () => {
  test('an ADMIN actor may create MANAGER and EMPLOYEE only; ADMIN and SUPER_ADMIN are refused before any request', () => {
    const schema = createUserSchema('ADMIN')
    expect(schema.safeParse(valid).success).toBe(true)
    expect(schema.safeParse({ ...valid, role: 'ADMIN' }).success).toBe(false)
    expect(schema.safeParse({ ...valid, role: 'SUPER_ADMIN' }).success).toBe(false)
  })

  test('a SUPER_ADMIN may create an ADMIN, who needs an Organization and no unit', () => {
    const schema = createUserSchema('SUPER_ADMIN')
    const admin = { ...valid, role: 'ADMIN', orgUnitId: '', organizationId: 'org-1' }
    expect(schema.safeParse(admin).success).toBe(true)
    const missing = schema.safeParse({ ...admin, organizationId: '' })
    expect(missing.success).toBe(false)
    expect(missing.error.issues.map((i) => i.message)).toContain('validation.organizationRequired')
  })

  test('a MANAGER or EMPLOYEE needs a unit', () => {
    const result = createUserSchema('ADMIN').safeParse({ ...valid, orgUnitId: '' })
    expect(result.success).toBe(false)
    expect(result.error.issues).toEqual(expect.arrayContaining([expect.objectContaining({ path: ['orgUnitId'], message: 'validation.unitRequired' })]))
  })

  test('the password policy of the backend: 8-128 characters, a letter and a digit', () => {
    const schema = createUserSchema('ADMIN')
    for (const password of ['short1', 'allletters', '12345678']) expect(schema.safeParse({ ...valid, password }).success).toBe(false)
    expect(schema.safeParse({ ...valid, password: 'abcdefg1' }).success).toBe(true)
  })

  test('editing: MANAGER <-> EMPLOYEE only; an administrator keeps their role', () => {
    expect(editUserSchema('EMPLOYEE').safeParse({ name: 'Ann Lee', email: 'ann@example.com', role: 'MANAGER' }).success).toBe(true)
    expect(editUserSchema('EMPLOYEE').safeParse({ name: 'Ann Lee', email: 'ann@example.com', role: 'ADMIN' }).success).toBe(false)
    expect(editUserSchema('ADMIN').safeParse({ name: 'Ann Lee', email: 'ann@example.com', role: 'ADMIN' }).success).toBe(true)
    expect(editUserSchema('ADMIN').safeParse({ name: 'Ann Lee', email: 'ann@example.com', role: 'EMPLOYEE' }).success).toBe(false)
  })
})

describe('PATCH /users/:id body', () => {
  const employee = { id: 'u1', name: 'Ann Lee', email: 'ann@example.com', role: 'EMPLOYEE', isActive: true, orgUnitId: 'unit-1' }

  test('only the fields that changed are sent', () => {
    expect(buildUpdateUserPayload(employee, { name: 'Ann Lee', email: 'ann@example.com', role: 'EMPLOYEE' })).toEqual({})
    expect(buildUpdateUserPayload(employee, { name: 'Ann L.', email: 'ann@example.com', role: 'EMPLOYEE' })).toEqual({ name: 'Ann L.' })
    expect(buildUpdateUserPayload(employee, { name: 'Ann Lee', email: 'new@example.com', role: 'MANAGER' })).toEqual({ email: 'new@example.com', role: 'MANAGER' })
  })

  test('NEVER the unit: a manager changes unit by assignment and an employee by transfer, which record who, when and why', () => {
    const body = buildUpdateUserPayload(employee, { name: 'Ann Lee', email: 'ann@example.com', role: 'EMPLOYEE', orgUnitId: 'unit-2' })
    expect(body).not.toHaveProperty('orgUnitId')
  })

  test('NEVER the status: that is the activate / deactivate action', () => {
    expect(buildUpdateUserPayload(employee, { name: 'Ann Lee', email: 'ann@example.com', role: 'EMPLOYEE', isActive: false })).not.toHaveProperty('isActive')
  })

  test('nobody changes their own role (the backend answers 400)', () => {
    expect(buildUpdateUserPayload(employee, { name: 'Ann Lee', email: 'ann@example.com', role: 'MANAGER' }, { isSelf: true })).toEqual({})
  })

  test('an administrator account never gets a role from this form', () => {
    const admin = { ...employee, role: 'ADMIN', orgUnitId: null }
    expect(buildUpdateUserPayload(admin, { name: 'Ann Lee', email: 'ann@example.com', role: 'EMPLOYEE' })).toEqual({})
  })
})

describe('re-activation body', () => {
  test('sends the unit only when one had to be chosen (the old one was deactivated)', () => {
    expect(buildActivatePayload()).toEqual({ isActive: true })
    expect(buildActivatePayload({ chosenUnitId: 'unit-9' })).toEqual({ isActive: true, orgUnitId: 'unit-9' })
  })
})

describe("a manager's activation / deactivation body", () => {
  test('is { isActive } and nothing else, in both directions', () => {
    expect(buildEmployeeStatusPayload(false)).toEqual({ isActive: false })
    expect(buildEmployeeStatusPayload(true)).toEqual({ isActive: true })
    expect(Object.keys(buildEmployeeStatusPayload(true))).toEqual(['isActive'])
  })

  test('always a boolean, so the strict backend validation never sees anything else', () => {
    expect(buildEmployeeStatusPayload(undefined)).toEqual({ isActive: false })
    expect(buildEmployeeStatusPayload('yes')).toEqual({ isActive: true })
  })
})
