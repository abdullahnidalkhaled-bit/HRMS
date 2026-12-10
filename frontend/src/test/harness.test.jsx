import { screen } from '@testing-library/react'
import { describe, expect, test } from 'vitest'
import { createFakeApi, fail, pageOf } from './fakeApi'
import { renderApp } from './render'

// The harness itself, on the CURRENT behavior of the app: these were written before any Phase 6 change, so they also serve as
// the regression baseline for it. Handlers are registered BEFORE the app is mounted (it starts requesting at once).
describe('test harness (baseline behavior)', () => {
  test('an anonymous visit to a private route is sent to the sign-in page', async () => {
    renderApp({ route: '/users' })
    expect(await screen.findByRole('heading', { name: /welcome back/i })).toBeInTheDocument()
  })

  test('a signed-in EMPLOYEE sees their dashboard with the check-in action', async () => {
    const api = createFakeApi()
    api.get('/attendance/me', () => pageOf([]))
    api.get('/org-units/tree', () => [])
    api.get('/org-units/:id', () => ({ id: 'unit-1', name: 'Sales', parentId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', parent: null, _count: { children: 0, users: 1 } }))
    renderApp({ route: '/', session: { role: 'EMPLOYEE' }, api })
    expect(await screen.findByRole('button', { name: /check in/i })).toBeInTheDocument()
  })

  test('a 403 from the API is shown as an access-denied state, not as a crash', async () => {
    const api = createFakeApi()
    api.get('/attendance/me', () => fail(403, 'FORBIDDEN', 'You are not allowed to do this'))
    renderApp({ route: '/attendance', session: { role: 'EMPLOYEE' }, api })
    expect((await screen.findAllByText(/access denied/i)).length).toBeGreaterThan(0)
  })
})
