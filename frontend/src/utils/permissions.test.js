import { describe, expect, test } from 'vitest'
import { ROLES, can, canManageAccount, creatableRoles, roleHasUnit, switchableRoles } from './permissions'

// The UI mirrors the backend's role model to decide what to OFFER. These tests pin the mirror to the backend contract
// (docs/API-INTEGRATION.md); the backend still authorizes every request.
describe('roles and abilities', () => {
  test('there are exactly four roles, SUPER_ADMIN first (the old three-role model is gone)', () => {
    expect(ROLES).toEqual(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EMPLOYEE'])
  })

  test.each([
    ['organizations:manage', ['SUPER_ADMIN']],
    ['users:list', ['SUPER_ADMIN', 'ADMIN', 'MANAGER']],
    ['users:create', ['SUPER_ADMIN', 'ADMIN']],
    ['users:manage', ['SUPER_ADMIN', 'ADMIN']],
    ['orgUnits:manage', ['SUPER_ADMIN', 'ADMIN']],
    ['orgUnits:members', ['SUPER_ADMIN', 'ADMIN', 'MANAGER']],
    ['orgUnits:managers', ['SUPER_ADMIN', 'ADMIN', 'MANAGER']],
    ['managers:assign', ['SUPER_ADMIN', 'ADMIN']],
    ['employees:transfer', ['SUPER_ADMIN', 'ADMIN']],
    ['transfers:read', ['SUPER_ADMIN', 'ADMIN', 'EMPLOYEE']],
    ['attendance:record', ['MANAGER', 'EMPLOYEE']],
    ['attendance:team', ['SUPER_ADMIN', 'ADMIN', 'MANAGER']],
    ['attendance:correct', ['SUPER_ADMIN', 'ADMIN']],
  ])('%s is for %j and nobody else', (ability, allowed) => {
    for (const role of ROLES) expect(can(role, ability)).toBe(allowed.includes(role))
  })

  test('an unknown ability, or no role at all, is never granted', () => {
    expect(can('ADMIN', 'nothing:here')).toBe(false)
    expect(can(undefined, 'users:list')).toBe(false)
    expect(can(null, 'attendance:record')).toBe(false)
  })

  test('only MANAGER and EMPLOYEE record attendance: ADMIN and SUPER_ADMIN never do', () => {
    expect(can('SUPER_ADMIN', 'attendance:record')).toBe(false)
    expect(can('ADMIN', 'attendance:record')).toBe(false)
  })
})

describe('the account policy the UI offers (never a substitute for the backend)', () => {
  test('an ADMIN creates MANAGER and EMPLOYEE only; a SUPER_ADMIN also ADMIN; nobody creates a SUPER_ADMIN', () => {
    expect(creatableRoles('ADMIN')).toEqual(['MANAGER', 'EMPLOYEE'])
    expect(creatableRoles('SUPER_ADMIN')).toEqual(['ADMIN', 'MANAGER', 'EMPLOYEE'])
    expect(creatableRoles('SUPER_ADMIN')).not.toContain('SUPER_ADMIN')
    expect(creatableRoles('MANAGER')).toEqual([])
    expect(creatableRoles('EMPLOYEE')).toEqual([])
  })

  test('an ADMIN manages MANAGER and EMPLOYEE accounts, not other administrators; a SUPER_ADMIN manages all', () => {
    expect(canManageAccount('ADMIN', 'EMPLOYEE')).toBe(true)
    expect(canManageAccount('ADMIN', 'MANAGER')).toBe(true)
    expect(canManageAccount('ADMIN', 'ADMIN')).toBe(false)
    expect(canManageAccount('ADMIN', 'SUPER_ADMIN')).toBe(false)
    for (const target of ROLES) expect(canManageAccount('SUPER_ADMIN', target)).toBe(true)
    for (const target of ROLES) expect(canManageAccount('MANAGER', target)).toBe(false)
    for (const target of ROLES) expect(canManageAccount('EMPLOYEE', target)).toBe(false)
  })

  test('only MANAGER <-> EMPLOYEE is a plain role switch', () => {
    expect(switchableRoles('MANAGER')).toEqual(['MANAGER', 'EMPLOYEE'])
    expect(switchableRoles('EMPLOYEE')).toEqual(['MANAGER', 'EMPLOYEE'])
    expect(switchableRoles('ADMIN')).toEqual([])
    expect(switchableRoles('SUPER_ADMIN')).toEqual([])
  })

  test('MANAGER and EMPLOYEE belong to a unit; ADMIN and SUPER_ADMIN to none', () => {
    expect(roleHasUnit('MANAGER')).toBe(true)
    expect(roleHasUnit('EMPLOYEE')).toBe(true)
    expect(roleHasUnit('ADMIN')).toBe(false)
    expect(roleHasUnit('SUPER_ADMIN')).toBe(false)
  })
})
