import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import { changeLanguage } from '@/lib/i18n'
import ar from '@/locales/ar.json'
import en from '@/locales/en.json'
import { createFakeApi, fail, makeOrganization } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'
import { catalogModule, installSubscriptionsBackend, seedOrganization, seedPlan, subscriptionCalls } from '../subscriptionsApi'

// Decision 3 (ADMIN side): an ADMIN READS their own organization's plan and modules (GET /subscription) and manages nothing: a platform administrator does. The three facts are
// shown apart (entitled / activated / available), the rules are written on the page, and only the roles that may see the page ever ask for it.

afterEach(async () => {
  await changeLanguage('en') // the language is module-level state: a test that switched it must not leak into the next
})

const ADMIN = { role: 'ADMIN', orgUnitId: null }
const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null, name: 'Sam Super' }
const MANAGER = { role: 'MANAGER', orgUnitId: 'unit-1' }
const EMPLOYEE = { role: 'EMPLOYEE', orgUnitId: 'unit-1' }
const ORG = 'org-acme'

const modules = () => [catalogModule('ATTENDANCE', 'Attendance'), catalogModule('PAYROLL', 'Payroll'), catalogModule('LEGACY', 'Legacy reports', { isActive: false })]
const plans = () => [seedPlan('plan-pro', 'PROFESSIONAL', 'Professional', ['ATTENDANCE', 'PAYROLL'])]

/** The fake backend as seen by `role`; the Organization is `organization` (an ADMIN reads only their own). */
function backendFor(role, organization = seedOrganization(ORG, 'Acme', { subscription: { planId: 'plan-pro' }, enabled: ['ATTENDANCE'] })) {
  const api = stubShell(createFakeApi())
  const backend = installSubscriptionsBackend(api, { role, modules: modules(), plans: plans(), organizations: [organization], ownOrganizationId: ORG })
  const record = makeOrganization({ id: ORG, name: 'Acme' })
  api.get('/organizations/:id', () => record)
  return { api, backend }
}

const modulesTable = () => screen.getByRole('table', { name: 'Modules' })
const row = (name) => within(modulesTable()).getByRole('row', { name: new RegExp(name) })
const facts = (name, words = en.subscriptions.badge) => {
  const cells = within(row(name))
  return {
    entitled: Boolean(cells.queryByText(words.entitled)),
    activated: Boolean(cells.queryByText(words.activated)),
    available: Boolean(cells.queryByText(words.available)),
  }
}
const openSubscription = async ({ api, session = ADMIN } = {}) => {
  const rendered = renderApp({ route: '/subscription', session, api })
  await screen.findByRole('table', { name: 'Modules' })
  return rendered
}

describe('the ADMIN view of the subscription', () => {
  test('shows the plan, its status and assigned date, and for every module whether it is entitled, activated and available, each in its own column', async () => {
    const { api } = backendFor('ADMIN')
    await openSubscription({ api })

    expect(screen.getByRole('heading', { level: 1, name: 'Subscription' })).toBeInTheDocument()
    const plan = within(screen.getByRole('region', { name: 'Plan' }))
    expect(plan.getByText('Professional')).toBeInTheDocument()
    expect(plan.getByText('(PROFESSIONAL)')).toBeInTheDocument()
    expect(plan.getByText('Active')).toBeInTheDocument()
    expect(plan.getByText(/Feb 1, 2026/)).toBeInTheDocument()

    expect(within(modulesTable()).getAllByRole('columnheader').map((header) => header.textContent)).toEqual(['Module', 'Entitled', 'Activated', 'Available'])
    // entitled AND activated = available
    expect(facts('Attendance')).toEqual({ entitled: true, activated: true, available: true })
    // the plan lists Payroll, so it is entitled - but nobody activated it, so it is NOT available
    expect(facts('Payroll')).toEqual({ entitled: true, activated: false, available: false })
    // withdrawn from the catalog: not entitled, whatever the plan says
    expect(facts('Legacy reports')).toEqual({ entitled: false, activated: false, available: false })
  })

  test('the rules are written on the page; an ADMIN is not told about exceptions', async () => {
    const { api } = backendFor('ADMIN')
    await openSubscription({ api })
    for (const key of ['plan', 'available', 'suspension']) expect(screen.getByText(en.subscriptions.explain[key])).toBeInTheDocument()
    expect(screen.queryByText(en.subscriptions.explain.exception)).not.toBeInTheDocument()
  })

  test('has no management control, shows no id and no exception reason, and asks for nothing but GET /subscription', async () => {
    const { api } = backendFor('ADMIN')
    // a backend that sent MORE than the contract promises: the screen still shows only the plan, the status and the three facts
    api.get('/subscription', () => ({
      plan: { id: 'plan-secret-id', code: 'PROFESSIONAL', name: 'Professional', moduleCodes: ['ATTENDANCE'] },
      status: 'ACTIVE',
      assignedAt: '2026-02-01T09:00:00.000Z',
      modules: [
        { id: 'module-secret-id', code: 'ATTENDANCE', name: 'Attendance', entitled: true, enabled: false, effective: false, activeException: { reason: 'Secret pilot reason', grantedBy: { name: 'Hidden Person' } } },
      ],
    }))
    await openSubscription({ api })

    expect(within(screen.getByRole('main')).queryAllByRole('button')).toEqual([])
    const text = document.body.textContent
    for (const secret of ['plan-secret-id', 'module-secret-id', 'Secret pilot reason', 'Hidden Person']) expect(text).not.toContain(secret)
    expect(screen.queryByText('Granted')).not.toBeInTheDocument()
    expect(subscriptionCalls(api).map((call) => `${call.method} ${call.path}`)).toEqual(['GET /subscription'])
  })

  test('an organization with no plan yet says that a platform administrator assigns it, and its modules are all unavailable', async () => {
    const { api } = backendFor('ADMIN', seedOrganization(ORG, 'Acme'))
    await openSubscription({ api })
    expect(screen.getByText(en.subscriptions.own.noPlanTitle)).toBeInTheDocument()
    expect(screen.getByText(en.subscriptions.own.noPlanText)).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Plan' })).not.toBeInTheDocument()
    for (const name of ['Attendance', 'Payroll']) expect(facts(name)).toEqual({ entitled: false, activated: false, available: false })
  })

  test('a subscription that has no plan is the same: nothing is entitled', async () => {
    const { api } = backendFor('ADMIN', seedOrganization(ORG, 'Acme', { subscription: { planId: null }, enabled: ['ATTENDANCE'] }))
    await openSubscription({ api })
    expect(screen.getByText(en.subscriptions.own.noPlanTitle)).toBeInTheDocument()
    expect(facts('Attendance')).toEqual({ entitled: false, activated: true, available: false }) // activated before, kept, not available
  })

  test('a suspended subscription says so and every module is unavailable, those already activated included', async () => {
    const { api } = backendFor('ADMIN', seedOrganization(ORG, 'Acme', { subscription: { planId: 'plan-pro', status: 'SUSPENDED' }, enabled: ['ATTENDANCE', 'PAYROLL'] }))
    await openSubscription({ api })
    expect(within(screen.getByRole('region', { name: 'Plan' })).getByText('Suspended')).toBeInTheDocument()
    expect(screen.getByText(en.subscriptions.own.suspendedText)).toBeInTheDocument()
    for (const name of ['Attendance', 'Payroll']) expect(facts(name)).toEqual({ entitled: false, activated: true, available: false })
  })

  test('shows a loading state, then the subscription', async () => {
    const { api } = backendFor('ADMIN')
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    api.get('/subscription', async () => {
      await gate
      return { plan: null, status: null, assignedAt: null, modules: [] }
    })
    renderApp({ route: '/subscription', session: ADMIN, api })
    expect(await screen.findByRole('heading', { level: 1, name: 'Subscription' })).toBeInTheDocument()
    expect(screen.queryByRole('table')).not.toBeInTheDocument()
    expect(screen.queryByText(en.subscriptions.own.noPlanTitle)).not.toBeInTheDocument() // not "empty" while it is still loading
    release()
    expect(await screen.findByText(en.subscriptions.own.noPlanTitle)).toBeInTheDocument()
  })

  test('a failed read shows the error and a retry, never an empty subscription', async () => {
    const { api } = backendFor('ADMIN')
    let down = true
    api.get('/subscription', () => (down ? fail(500, 'INTERNAL_ERROR', 'boom') : { plan: null, status: null, assignedAt: null, modules: [] }))
    renderApp({ route: '/subscription', session: ADMIN, api })
    const retry = await screen.findByRole('button', { name: /retry|try again/i })
    expect(screen.queryByText(en.subscriptions.own.noPlanTitle)).not.toBeInTheDocument()
    down = false
    await userEvent.setup().click(retry)
    expect(await screen.findByText(en.subscriptions.own.noPlanTitle)).toBeInTheDocument()
  })

  test('a 403 from the backend is shown as "not allowed", with no stale subscription on the screen', async () => {
    const { api } = backendFor('ADMIN')
    api.get('/subscription', () => fail(403, 'FORBIDDEN', 'Forbidden'))
    renderApp({ route: '/subscription', session: ADMIN, api })
    expect(await screen.findByText(en.states.accessDeniedTitle)).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Modules' })).not.toBeInTheDocument()
  })
})

describe('who can open the subscription pages', () => {
  test.each([
    ['MANAGER', MANAGER],
    ['EMPLOYEE', EMPLOYEE],
    ['SUPER_ADMIN', SUPER],
  ])('a %s is refused /subscription and nothing is requested', async (_role, session) => {
    const { api } = backendFor(session.role)
    renderApp({ route: '/subscription', session, api })
    expect(await screen.findByText(en.states.accessDeniedTitle)).toBeInTheDocument()
    expect(screen.queryByRole('table', { name: 'Modules' })).not.toBeInTheDocument()
    expect(subscriptionCalls(api)).toEqual([])
  })

  test.each([
    ['ADMIN', ADMIN],
    ['MANAGER', MANAGER],
    ['EMPLOYEE', EMPLOYEE],
  ])('a %s is refused the module catalog, the plans and an Organization\'s subscription, and nothing is requested', async (_role, session) => {
    for (const route of ['/platform/modules', '/platform/plans', `/organizations/${ORG}`]) {
      const { api } = backendFor(session.role)
      const { unmount } = renderApp({ route, session, api })
      expect(await screen.findByText(en.states.accessDeniedTitle)).toBeInTheDocument()
      expect(subscriptionCalls(api)).toEqual([])
      unmount()
    }
  })

  test.each([
    ['ADMIN', ADMIN, ['Subscription'], ['Modules', 'Plans']],
    ['SUPER_ADMIN', SUPER, ['Modules', 'Plans'], ['Subscription']],
    ['MANAGER', MANAGER, [], ['Subscription', 'Modules', 'Plans']],
    ['EMPLOYEE', EMPLOYEE, [], ['Subscription', 'Modules', 'Plans']],
  ])('the navigation of a %s shows %j and not %j', async (_role, session, shown, hidden) => {
    const { api } = backendFor(session.role)
    renderApp({ route: '/', session, api })
    expect(await screen.findByRole('link', { name: 'My profile' })).toBeInTheDocument() // the navigation is there
    for (const name of shown) expect(screen.getByRole('link', { name })).toBeInTheDocument()
    for (const name of hidden) expect(screen.queryByRole('link', { name })).not.toBeInTheDocument()
    if (session.role === 'SUPER_ADMIN') {
      expect(screen.getByRole('link', { name: 'Modules' })).toHaveAttribute('href', '/platform/modules')
      expect(screen.getByRole('link', { name: 'Plans' })).toHaveAttribute('href', '/platform/plans')
      expect(screen.getByText('Platform')).toBeInTheDocument()
    } else {
      expect(screen.queryByText('Platform')).not.toBeInTheDocument()
    }
    if (session.role === 'ADMIN') expect(screen.getByRole('link', { name: 'Subscription' })).toHaveAttribute('href', '/subscription')
    await waitFor(() => expect(subscriptionCalls(api)).toEqual([])) // a dashboard asks for no subscription, whoever opens it
  })
})

describe('Arabic', () => {
  test('the ADMIN view is in Arabic, right to left, with the three facts in their own words', async () => {
    await changeLanguage('ar')
    const { api } = backendFor('ADMIN')
    renderApp({ route: '/subscription', session: ADMIN, api })

    expect(await screen.findByRole('heading', { level: 1, name: ar.subscriptions.own.title })).toBeInTheDocument()
    const table = await screen.findByRole('table', { name: ar.subscriptions.own.modules })
    expect(document.documentElement).toHaveAttribute('dir', 'rtl')
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      ar.subscriptions.modules.module,
      ar.subscriptions.modules.entitled,
      ar.subscriptions.modules.activated,
      ar.subscriptions.modules.available,
    ])
    const attendance = within(within(table).getByRole('row', { name: /Attendance/ }))
    expect(attendance.getByText(ar.subscriptions.badge.entitled)).toBeInTheDocument()
    expect(attendance.getByText(ar.subscriptions.badge.activated)).toBeInTheDocument()
    expect(attendance.getByText(ar.subscriptions.badge.available)).toBeInTheDocument()
    const payroll = within(within(table).getByRole('row', { name: /Payroll/ }))
    expect(payroll.getByText(ar.subscriptions.badge.notActivated)).toBeInTheDocument()
    expect(payroll.getByText(ar.subscriptions.badge.unavailable)).toBeInTheDocument()
    for (const key of ['plan', 'available', 'suspension']) expect(screen.getByText(ar.subscriptions.explain[key])).toBeInTheDocument()
  })

  test('the platform section of an Organization is in Arabic too: the card, the columns, the rules and the exception', async () => {
    await changeLanguage('ar')
    const { api } = backendFor('SUPER_ADMIN', seedOrganization(ORG, 'Acme', { subscription: { planId: 'plan-pro' }, exceptions: [{ code: 'LEGACY', reason: 'Pilot' }] }))
    renderApp({ route: `/organizations/${ORG}`, session: SUPER, api })

    const table = await screen.findByRole('table', { name: ar.subscriptions.modules.title })
    expect(document.documentElement).toHaveAttribute('dir', 'rtl')
    expect(screen.getByRole('heading', { level: 2, name: ar.subscriptions.section.title })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: ar.subscriptions.card.title })).toBeInTheDocument()
    expect(within(table).getAllByRole('columnheader').map((header) => header.textContent)).toEqual([
      ar.subscriptions.modules.module,
      ar.subscriptions.modules.planIncludes,
      ar.subscriptions.modules.exception,
      ar.subscriptions.modules.entitled,
      ar.subscriptions.modules.activated,
      ar.subscriptions.modules.available,
      ar.subscriptions.modules.actions,
    ])
    for (const key of ['plan', 'exception', 'available', 'suspension']) expect(screen.getByText(ar.subscriptions.explain[key])).toBeInTheDocument()
    const attendance = within(within(table).getByRole('row', { name: /Attendance/ }))
    expect(attendance.getByText(ar.subscriptions.badge.included)).toBeInTheDocument()
    expect(attendance.getByText(ar.subscriptions.badge.entitled)).toBeInTheDocument()
    expect(attendance.getByText(ar.subscriptions.badge.notActivated)).toBeInTheDocument()
    expect(attendance.getByText(ar.subscriptions.badge.unavailable)).toBeInTheDocument()
    const legacy = within(within(table).getByRole('row', { name: /Legacy reports/ }))
    expect(legacy.getByText(ar.subscriptions.badge.exception)).toBeInTheDocument()
    expect(legacy.getByText(ar.subscriptions.badge.notOffered)).toBeInTheDocument()
  })

  test('the platform pages (catalog and plans) and their navigation are in Arabic', async () => {
    await changeLanguage('ar')
    const { api } = backendFor('SUPER_ADMIN')
    renderApp({ route: '/platform/plans', session: SUPER, api })
    expect(await screen.findByRole('heading', { level: 1, name: ar.subscriptions.plans.title })).toBeInTheDocument()
    expect(screen.getByText(ar.subscriptions.plans.subtitle)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: ar.nav.modules })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: ar.nav.plans })).toBeInTheDocument()
    // the group is named in the sidebar and again in the breadcrumb of the page
    expect(within(screen.getByRole('navigation', { name: ar.nav.main })).getByText(ar.nav.groups.platform)).toBeInTheDocument()
    const breadcrumb = within(screen.getByRole('navigation', { name: ar.nav.breadcrumb }))
    expect(breadcrumb.getByText(ar.nav.groups.platform)).toBeInTheDocument()
    expect(breadcrumb.getByText(ar.nav.plans)).toBeInTheDocument()
    expect(document.documentElement).toHaveAttribute('dir', 'rtl')
  })
})
