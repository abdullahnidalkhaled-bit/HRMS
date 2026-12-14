import { describe, expect, test } from 'vitest'
import { ROLES, can, canManageAccount, canSetEmployeeStatus, canViewAttendanceOf, creatableRoles, isLimitedUserRecord, roleHasUnit, switchableRoles } from './permissions'

// The UI mirrors the backend's role model to decide what to OFFER. These tests pin the mirror to the backend's route guards
// (backend/src/modules/*/*.routes.js, authorize(...)); the backend still authorizes every request.
describe('roles and abilities', () => {
  test('there are exactly four roles, SUPER_ADMIN first', () => {
    expect(ROLES).toEqual(['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EMPLOYEE'])
  })

  // The whole role x ability matrix, written out: a change to the table must change this list on purpose.
  const MATRIX = {
    'organizations:manage': ['SUPER_ADMIN'],
    'platform:manage': ['SUPER_ADMIN'],
    'subscription:viewOwn': ['ADMIN'],
    'users:list': ['SUPER_ADMIN', 'ADMIN', 'MANAGER'],
    'users:create': ['SUPER_ADMIN', 'ADMIN'],
    'users:manage': ['SUPER_ADMIN', 'ADMIN'],
    'employees:setStatus': ['MANAGER'],
    'orgUnits:view': ['ADMIN', 'MANAGER', 'EMPLOYEE'],
    'orgUnits:manage': ['ADMIN'],
    'orgUnits:members': ['ADMIN', 'MANAGER'],
    'orgUnits:managers': ['ADMIN', 'MANAGER'],
    'managers:assign': ['ADMIN'],
    'employees:transfer': ['ADMIN'],
    'transfers:read': ['ADMIN', 'EMPLOYEE'],
    'attendance:record': ['MANAGER', 'EMPLOYEE'],
    'attendance:team': ['ADMIN', 'MANAGER'],
    'attendance:correct': ['ADMIN'],
  }

  test.each(Object.entries(MATRIX))('%s is for %j and nobody else', (ability, allowed) => {
    for (const role of ROLES) expect(can(role, ability), `${role} / ${ability}`).toBe(allowed.includes(role))
  })

  test('an unknown ability, or no role at all, is never granted', () => {
    expect(can('ADMIN', 'nothing:here')).toBe(false)
    expect(can(undefined, 'users:list')).toBe(false)
    expect(can(null, 'attendance:record')).toBe(false)
  })

  test('the SUPER_ADMIN is the platform identity: it holds NO operational ability', () => {
    const operational = Object.keys(MATRIX).filter((ability) => !['organizations:manage', 'platform:manage', 'users:list', 'users:create', 'users:manage'].includes(ability))
    for (const ability of operational) expect(can('SUPER_ADMIN', ability), ability).toBe(false)
  })

  test('only MANAGER and EMPLOYEE record attendance: ADMIN and SUPER_ADMIN never do', () => {
    expect(can('SUPER_ADMIN', 'attendance:record')).toBe(false)
    expect(can('ADMIN', 'attendance:record')).toBe(false)
  })
})

describe('the account policy the UI offers (never a substitute for the backend)', () => {
  test('an ADMIN creates MANAGER and EMPLOYEE only; a SUPER_ADMIN creates ADMIN accounts only; nobody creates a SUPER_ADMIN', () => {
    expect(creatableRoles('ADMIN')).toEqual(['MANAGER', 'EMPLOYEE'])
    expect(creatableRoles('SUPER_ADMIN')).toEqual(['ADMIN'])
    expect(creatableRoles('MANAGER')).toEqual([])
    expect(creatableRoles('EMPLOYEE')).toEqual([])
    for (const role of ROLES) expect(creatableRoles(role)).not.toContain('SUPER_ADMIN')
  })

  test('an ADMIN manages MANAGER and EMPLOYEE accounts, never other administrators; a SUPER_ADMIN manages administrators only', () => {
    expect(canManageAccount('ADMIN', 'EMPLOYEE')).toBe(true)
    expect(canManageAccount('ADMIN', 'MANAGER')).toBe(true)
    expect(canManageAccount('ADMIN', 'ADMIN')).toBe(false)
    expect(canManageAccount('ADMIN', 'SUPER_ADMIN')).toBe(false)
    expect(canManageAccount('SUPER_ADMIN', 'ADMIN')).toBe(true)
    expect(canManageAccount('SUPER_ADMIN', 'SUPER_ADMIN')).toBe(true)
    expect(canManageAccount('SUPER_ADMIN', 'MANAGER')).toBe(false) // an operational account does not exist for the platform identity
    expect(canManageAccount('SUPER_ADMIN', 'EMPLOYEE')).toBe(false)
    for (const target of ROLES) expect(canManageAccount('MANAGER', target)).toBe(false)
    for (const target of ROLES) expect(canManageAccount('EMPLOYEE', target)).toBe(false)
  })

  test('a MANAGER is offered the status action for an EMPLOYEE who is not themselves, and for nobody else', () => {
    const manager = { id: 'm1', role: 'MANAGER' }
    expect(canSetEmployeeStatus(manager, { id: 'e1', role: 'EMPLOYEE' })).toBe(true)
    expect(canSetEmployeeStatus(manager, { id: 'm2', role: 'MANAGER' })).toBe(false)
    expect(canSetEmployeeStatus(manager, { id: 'a1', role: 'ADMIN' })).toBe(false)
    expect(canSetEmployeeStatus(manager, { id: 's1', role: 'SUPER_ADMIN' })).toBe(false)
    expect(canSetEmployeeStatus(manager, { id: 'm1', role: 'EMPLOYEE' })).toBe(false) // never themselves
    for (const role of ['SUPER_ADMIN', 'ADMIN', 'EMPLOYEE']) expect(canSetEmployeeStatus({ id: 'x', role }, { id: 'e1', role: 'EMPLOYEE' })).toBe(false)
    expect(canSetEmployeeStatus(undefined, { id: 'e1', role: 'EMPLOYEE' })).toBe(false)
  })

  test('only MANAGER <-> EMPLOYEE is a plain role switch', () => {
    expect(switchableRoles('MANAGER')).toEqual(['MANAGER', 'EMPLOYEE'])
    expect(switchableRoles('EMPLOYEE')).toEqual(['MANAGER', 'EMPLOYEE'])
    expect(switchableRoles('ADMIN')).toEqual([])
    expect(switchableRoles('SUPER_ADMIN')).toEqual([])
  })

  test('a MANAGER is not offered the attendance of ANOTHER manager; themselves, an employee and (for an ADMIN) everybody who records attendance are', () => {
    const manager = { id: 'm1', role: 'MANAGER' }
    expect(canViewAttendanceOf(manager, { id: 'm2', role: 'MANAGER' })).toBe(false)
    expect(canViewAttendanceOf(manager, { id: 'm1', role: 'MANAGER' })).toBe(true)
    expect(canViewAttendanceOf(manager, { id: 'e1', role: 'EMPLOYEE' })).toBe(true)
    expect(canViewAttendanceOf(manager, { id: 'a1', role: 'ADMIN' })).toBe(false) // an administrator records no attendance
    const admin = { id: 'a1', role: 'ADMIN' }
    expect(canViewAttendanceOf(admin, { id: 'm2', role: 'MANAGER' })).toBe(true)
    expect(canViewAttendanceOf(admin, { id: 'e1', role: 'EMPLOYEE' })).toBe(true)
    expect(canViewAttendanceOf(admin, { id: 'a2', role: 'ADMIN' })).toBe(false)
    for (const role of ['SUPER_ADMIN', 'EMPLOYEE']) expect(canViewAttendanceOf({ id: 'x', role }, { id: 'e1', role: 'EMPLOYEE' })).toBe(false)
  })

  test('a limited record is a MANAGER / EMPLOYEE record WITHOUT the orgUnitId field; a null unit is a full record of somebody with no unit', () => {
    expect(isLimitedUserRecord({ id: 'm2', name: 'Max', email: 'm@example.com', role: 'MANAGER', isActive: true })).toBe(true)
    expect(isLimitedUserRecord({ id: 'm2', role: 'MANAGER', orgUnitId: null })).toBe(false)
    expect(isLimitedUserRecord({ id: 'm2', role: 'MANAGER', orgUnitId: 'unit-1' })).toBe(false)
    expect(isLimitedUserRecord({ id: 'a1', role: 'ADMIN', orgUnitId: null })).toBe(false)
    expect(isLimitedUserRecord(undefined)).toBe(false)
  })

  test('MANAGER and EMPLOYEE belong to a unit; ADMIN and SUPER_ADMIN to none', () => {
    expect(roleHasUnit('MANAGER')).toBe(true)
    expect(roleHasUnit('EMPLOYEE')).toBe(true)
    expect(roleHasUnit('ADMIN')).toBe(false)
    expect(roleHasUnit('SUPER_ADMIN')).toBe(false)
  })
})
