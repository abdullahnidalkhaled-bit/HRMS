import { act, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, test } from 'vitest'
import en from '@/locales/en.json'
import { qk, queryClient } from '@/lib/queryClient'
import { createFakeApi, fail, makeOrganization } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'
import { catalogModule, installSubscriptionsBackend, seedOrganization, seedPlan, subscriptionCalls } from '../subscriptionsApi'

// Decision 3 (platform side): the SUPER_ADMIN manages the module catalog, the plans, and the subscription and modules of each Organization. The facts about a module are
// kept apart: what the plan includes, an exception, ENTITLED, ACTIVATED, AVAILABLE. Only the backend's verdict (entitled AND activated) says "available", and the fake backend
// (test/subscriptionsApi.js) applies the real rules: assigning a plan activates nothing, an exception entitles but never activates, a suspension makes everything unavailable.

const SUPER = { role: 'SUPER_ADMIN', orgUnitId: null, name: 'Sam Super' }
const ORG = '/organizations/org-acme'

const modules = () => [catalogModule('ATTENDANCE', 'Attendance', { description: 'Check in and out' }), catalogModule('PAYROLL', 'Payroll'), catalogModule('LEGACY', 'Legacy reports', { isActive: false })]
const plans = () => [
  seedPlan('plan-pro', 'PROFESSIONAL', 'Professional', ['ATTENDANCE'], { description: 'For growing teams' }),
  seedPlan('plan-basic', 'BASIC', 'Basic'),
  seedPlan('plan-old', 'OLD', 'Retired plan', ['ATTENDANCE'], { isActive: false }),
]

/** The fake backend with the platform's data and the Organizations' own records (GET /organizations/:id feeds the details page). */
function platform({ organizations = [seedOrganization('org-acme', 'Acme')] } = {}) {
  const api = stubShell(createFakeApi())
  const backend = installSubscriptionsBackend(api, { modules: modules(), plans: plans(), organizations })
  const records = new Map(organizations.map((o) => [o.id, makeOrganization({ id: o.id, name: o.name, isActive: o.isActive })]))
  api.get('/organizations/:id', ({ params }) => records.get(params.id) ?? fail(404, 'NOT_FOUND', 'Organization not found'))
  return { api, backend }
}

const card = () => within(screen.getByRole('region', { name: 'Subscription' }))
const modulesTable = () => screen.getByRole('table', { name: 'Modules' })
const row = (name) => within(modulesTable()).getByRole('row', { name: new RegExp(name) })
/** What one module row says, fact by fact (each fact is its own column with its own words). */
const facts = (name) => {
  const cells = within(row(name))
  return {
    included: Boolean(cells.queryByText('Included')),
    exception: Boolean(cells.queryByText('Granted')),
    entitled: Boolean(cells.queryByText('Entitled')),
    activated: Boolean(cells.queryByText('Activated')),
    available: Boolean(cells.queryByText('Available')),
  }
}
const openOrganization = async (options) => {
  const rendered = renderApp({ route: ORG, session: SUPER, ...options })
  await screen.findByRole('table', { name: 'Modules' })
  return rendered
}
const rowAction = async (user, module, action) => {
  await user.click(within(row(module)).getByRole('button', { name: `Actions for ${module}` }))
  await user.click(await screen.findByRole('menuitem', { name: action }))
}
const lastBody = (api, method, path) => api.callsTo(method, path).at(-1)?.body

describe('the module catalog', () => {
  test('lists every module with its code, name, description and state, explains that a withdrawn module is available to nobody, and offers no create or delete', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/modules', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Module catalog' })).toBeInTheDocument()
    const table = within(await screen.findByRole('table'))
    expect(await table.findByText('ATTENDANCE')).toBeInTheDocument()
    expect(table.getByText('Check in and out')).toBeInTheDocument()
    expect(within(table.getByRole('row', { name: /ATTENDANCE/ })).getByText('Active')).toBeInTheDocument()
    expect(within(table.getByRole('row', { name: /LEGACY/ })).getByText('Inactive')).toBeInTheDocument()
    expect(table.getAllByText('No description').length).toBeGreaterThan(0)

    expect(screen.getByText(en.subscriptions.catalog.inactiveNote)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /new module|add module|create|delete/i })).not.toBeInTheDocument()
    expect(subscriptionCalls(api).map((c) => `${c.method} ${c.path}`)).toEqual(['GET /modules'])
  })

  test('editing sends only what changed (a new name) and the list shows it', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/modules', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await within(await screen.findByRole('table')).findByRole('button', { name: 'Edit Payroll' }))

    const dialog = await screen.findByRole('dialog', { name: 'Edit Payroll' })
    const name = within(dialog).getByLabelText(/^name/i)
    await user.clear(name)
    await user.type(name, 'Payroll and benefits')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.callsTo('PATCH', '/modules/PAYROLL')).toHaveLength(1))
    expect(lastBody(api, 'PATCH', '/modules/PAYROLL')).toEqual({ name: 'Payroll and benefits' })
    expect(await screen.findByText('Payroll and benefits saved')).toBeInTheDocument()
    await waitFor(() => expect(within(screen.getByRole('table')).getByText('Payroll and benefits')).toBeInTheDocument())
  })

  test('withdrawing a module sends isActive false with the new description, warns that every organization loses it, and an emptied description is null', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/modules', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await within(await screen.findByRole('table')).findByRole('button', { name: 'Edit Attendance' }))

    const dialog = await screen.findByRole('dialog', { name: 'Edit Attendance' })
    const description = within(dialog).getByLabelText(/^description/i)
    await user.clear(description)
    await user.type(description, 'Time and presence')
    expect(within(dialog).queryByText(en.subscriptions.catalog.inactiveNote)).not.toBeInTheDocument()
    await user.click(within(dialog).getByRole('switch', { name: 'Offered' }))
    expect(within(dialog).getByText(en.subscriptions.catalog.inactiveNote)).toBeInTheDocument()
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.callsTo('PATCH', '/modules/ATTENDANCE')).toHaveLength(1))
    expect(lastBody(api, 'PATCH', '/modules/ATTENDANCE')).toEqual({ description: 'Time and presence', isActive: false })

    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    await user.click(within(screen.getByRole('table')).getByRole('button', { name: 'Edit Attendance' }))
    const again = await screen.findByRole('dialog', { name: 'Edit Attendance' })
    await user.clear(within(again).getByLabelText(/^description/i))
    await user.click(within(again).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(api.callsTo('PATCH', '/modules/ATTENDANCE')).toHaveLength(2))
    expect(lastBody(api, 'PATCH', '/modules/ATTENDANCE')).toEqual({ description: null })
  })

  test('saving without a change sends nothing', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/modules', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await within(await screen.findByRole('table')).findByRole('button', { name: 'Edit Payroll' }))
    await user.click(within(await screen.findByRole('dialog', { name: 'Edit Payroll' })).getByRole('button', { name: 'Save changes' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(api.callsTo('PATCH', '/modules/PAYROLL')).toHaveLength(0)
  })
})

describe('the subscription plans', () => {
  test('lists the plans with their code, modules and state, says that a plan activates nothing, and filters by status through the backend', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/plans', session: SUPER, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'Subscription plans' })).toBeInTheDocument()
    expect(screen.getByText(/assigning a plan activates nothing, and an inactive plan cannot be assigned/i)).toBeInTheDocument()
    const table = within(await screen.findByRole('table'))
    expect(within(await table.findByRole('row', { name: /PROFESSIONAL/ })).getByText('1 included')).toBeInTheDocument()
    expect(within(table.getByRole('row', { name: /BASIC/ })).getByText('None')).toBeInTheDocument()
    expect(within(table.getByRole('row', { name: /OLD/ })).getByText('Inactive')).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('combobox', { name: 'Status' }))
    await user.click(await screen.findByRole('option', { name: 'Inactive' }))
    await waitFor(() => expect(api.callsTo('GET', '/subscription-plans').some((c) => c.query.isActive === 'false')).toBe(true))
    await waitFor(() => expect(within(screen.getByRole('table')).queryByText('PROFESSIONAL')).not.toBeInTheDocument())
    expect(within(screen.getByRole('table')).getByText('OLD')).toBeInTheDocument()
  })

  test('creating a plan offers only the ACTIVE catalog modules and sends exactly code, name, description and the chosen module codes', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/plans', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'New plan' }))

    const dialog = await screen.findByRole('dialog', { name: 'New plan' })
    await within(dialog).findByRole('checkbox', { name: /attendance/i })
    expect(within(dialog).getByRole('checkbox', { name: /payroll/i })).toBeInTheDocument()
    expect(within(dialog).queryByRole('checkbox', { name: /legacy/i })).not.toBeInTheDocument() // withdrawn from the catalog: not selectable

    await user.type(within(dialog).getByLabelText(/^code/i), 'ENTERPRISE')
    await user.type(within(dialog).getByLabelText(/^name/i), 'Enterprise')
    await user.type(within(dialog).getByLabelText(/^description/i), 'Everything')
    await user.click(within(dialog).getByRole('checkbox', { name: /payroll/i }))
    await user.click(within(dialog).getByRole('checkbox', { name: /attendance/i }))
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))

    await waitFor(() => expect(api.callsTo('POST', '/subscription-plans')).toHaveLength(1))
    expect(lastBody(api, 'POST', '/subscription-plans')).toEqual({ code: 'ENTERPRISE', name: 'Enterprise', description: 'Everything', moduleCodes: ['PAYROLL', 'ATTENDANCE'] })
    expect(await screen.findByText('Plan Enterprise created')).toBeInTheDocument()
    expect(await within(screen.getByRole('table')).findByText('ENTERPRISE')).toBeInTheDocument()
  })

  test('a plan with no description and no module is created without a description key and with an empty module list', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/plans', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'New plan' }))
    const dialog = await screen.findByRole('dialog', { name: 'New plan' })
    await user.type(within(dialog).getByLabelText(/^code/i), 'SOLO')
    await user.type(within(dialog).getByLabelText(/^name/i), 'Solo')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    await waitFor(() => expect(api.callsTo('POST', '/subscription-plans')).toHaveLength(1))
    expect(lastBody(api, 'POST', '/subscription-plans')).toEqual({ code: 'SOLO', name: 'Solo', moduleCodes: [] })
  })

  test('a code that is not valid is refused in the form before any request', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/plans', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'New plan' }))
    const dialog = await screen.findByRole('dialog', { name: 'New plan' })
    await user.type(within(dialog).getByLabelText(/^code/i), 'bad code')
    await user.type(within(dialog).getByLabelText(/^name/i), 'Bad')
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))
    expect(await within(dialog).findByText(en.subscriptions.validation.planCode)).toBeInTheDocument()
    expect(api.callsTo('POST', '/subscription-plans')).toHaveLength(0)
  })

  test.each([
    ['409 PLAN_CODE_EXISTS lands on the code field', 'PROFESSIONAL', null, (dialog) => within(dialog).getByLabelText(/^code/i), en.errors.PLAN_CODE_EXISTS],
    ['400 INVALID_MODULE lands on the modules field', 'NEWPLAN', fail(400, 'INVALID_MODULE', 'Unknown module', { unknown: ['GHOST'] }), (dialog) => within(dialog).getByRole('group'), en.errors.INVALID_MODULE],
    ['409 MODULE_INACTIVE lands on the modules field', 'NEWPLAN', fail(409, 'MODULE_INACTIVE', 'Not offered', { inactive: ['PAYROLL'] }), (dialog) => within(dialog).getByRole('group'), en.errors.MODULE_INACTIVE],
  ])('%s', async (_name, code, refusal, target, message) => {
    const { api } = platform()
    if (refusal) api.post('/subscription-plans', () => refusal)
    renderApp({ route: '/platform/plans', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: 'New plan' }))
    const dialog = await screen.findByRole('dialog', { name: 'New plan' })
    await within(dialog).findByRole('checkbox', { name: /attendance/i })
    await user.type(within(dialog).getByLabelText(/^code/i), code)
    await user.type(within(dialog).getByLabelText(/^name/i), 'A plan')
    await user.click(within(dialog).getByRole('checkbox', { name: /attendance/i }))
    await user.click(within(dialog).getByRole('button', { name: 'Create plan' }))

    expect(await within(dialog).findByText(message)).toBeInTheDocument()
    expect(target(dialog)).toHaveAttribute('aria-invalid', 'true') // the message is on the field it is about, not only in a banner
    expect(screen.getByRole('dialog', { name: 'New plan' })).toBeInTheDocument() // the dialog stays open: nothing was created
  })

  test('editing a plan sends only what changed: the new name and the switch to inactive', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/plans', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await within(await screen.findByRole('table')).findByRole('button', { name: 'Actions for Basic' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Edit' }))

    const dialog = await screen.findByRole('dialog', { name: 'Edit Basic' })
    expect(within(dialog).queryByLabelText(/^code/i)).not.toBeInTheDocument() // the code never changes
    const name = within(dialog).getByLabelText(/^name/i)
    await user.clear(name)
    await user.type(name, 'Starter')
    await user.click(within(dialog).getByRole('switch', { name: 'Active' }))
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))

    await waitFor(() => expect(api.callsTo('PATCH', '/subscription-plans/plan-basic')).toHaveLength(1))
    expect(lastBody(api, 'PATCH', '/subscription-plans/plan-basic')).toEqual({ name: 'Starter', isActive: false })
    expect(await screen.findByText('Plan Starter saved')).toBeInTheDocument()
  })

  test('the Modules dialog switches one module of a plan with {isIncluded}, follows the backend, and does not let a withdrawn module be added', async () => {
    const { api } = platform()
    renderApp({ route: '/platform/plans', session: SUPER, api })
    const user = userEvent.setup()
    await user.click(await within(await screen.findByRole('table')).findByRole('button', { name: 'Actions for Professional' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Modules' }))

    const dialog = await screen.findByRole('dialog', { name: 'Modules of Professional' })
    const payroll = await within(dialog).findByRole('switch', { name: 'Include Payroll in this plan' })
    expect(within(dialog).getByRole('switch', { name: 'Include Attendance in this plan' })).toBeChecked()
    expect(payroll).not.toBeChecked()
    const legacy = within(dialog).getByRole('switch', { name: 'Include Legacy reports in this plan' })
    expect(legacy).toBeDisabled()
    expect(within(dialog).getByText('Not offered: it cannot be added')).toBeInTheDocument()

    await user.click(payroll)
    await waitFor(() => expect(api.callsTo('PUT', '/subscription-plans/plan-pro/modules/PAYROLL')).toHaveLength(1))
    expect(lastBody(api, 'PUT', '/subscription-plans/plan-pro/modules/PAYROLL')).toEqual({ isIncluded: true })
    await waitFor(() => expect(within(dialog).getByRole('switch', { name: 'Include Payroll in this plan' })).toBeChecked())

    await user.click(within(dialog).getByRole('switch', { name: 'Include Attendance in this plan' }))
    await waitFor(() => expect(api.callsTo('PUT', '/subscription-plans/plan-pro/modules/ATTENDANCE')).toHaveLength(1))
    expect(lastBody(api, 'PUT', '/subscription-plans/plan-pro/modules/ATTENDANCE')).toEqual({ isIncluded: false })
    await waitFor(() => expect(within(dialog).getByRole('switch', { name: 'Include Attendance in this plan' })).not.toBeChecked())
  })
})

describe('the subscription and modules of an Organization', () => {
  test('an Organization without a subscription says so, cannot be suspended, shows every module as not available, and the rules are written on the page', async () => {
    const { api } = platform()
    await openOrganization({ api })

    expect(screen.getByRole('heading', { level: 2, name: 'Subscription and modules' })).toBeInTheDocument()
    expect(card().getByText('No subscription')).toBeInTheDocument()
    expect(screen.getByText(en.subscriptions.card.noSubscription)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /suspend/i })).toBeDisabled()
    expect(screen.getByText(en.subscriptions.card.needsSubscription)).toBeInTheDocument()
    for (const key of ['plan', 'exception', 'available', 'suspension']) expect(screen.getByText(en.subscriptions.explain[key])).toBeInTheDocument()

    for (const name of ['Attendance', 'Payroll']) {
      expect(facts(name)).toEqual({ included: false, exception: false, entitled: false, activated: false, available: false })
    }
    expect(within(row('Legacy reports')).getByText('Not offered')).toBeInTheDocument()
    expect(within(row('Attendance')).getByText(en.subscriptions.modules.needsEntitlement)).toBeInTheDocument()
  })

  test('assigning a plan sends {planId}, offers only ACTIVE plans, entitles the modules of the plan and ACTIVATES NOTHING', async () => {
    const { api, backend } = platform()
    await openOrganization({ api })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Assign a plan' }))

    const dialog = await screen.findByRole('dialog', { name: 'Assign a plan to Acme' })
    expect(within(dialog).getByText(en.subscriptions.assign.onlyActive)).toBeInTheDocument()
    await user.click(await within(dialog).findByRole('combobox', { name: /^plan/i }))
    expect(await screen.findByRole('option', { name: 'Basic (BASIC)' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: /retired plan/i })).not.toBeInTheDocument() // inactive: not offered
    await user.click(screen.getByRole('option', { name: 'Professional (PROFESSIONAL)' }))
    await user.click(within(dialog).getByRole('button', { name: 'Assign plan' }))

    await waitFor(() => expect(api.callsTo('PUT', '/organizations/org-acme/subscription')).toHaveLength(1))
    expect(lastBody(api, 'PUT', '/organizations/org-acme/subscription')).toEqual({ planId: 'plan-pro' })
    expect(await screen.findByText('Plan Professional assigned to Acme')).toBeInTheDocument()

    // entitled, but NOT activated and therefore not available
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: true, exception: false, entitled: true, activated: false, available: false }))
    expect(facts('Payroll')).toEqual({ included: false, exception: false, entitled: false, activated: false, available: false })
    expect(backend.organization('org-acme').activations.size).toBe(0)
    expect(card().getByText('Active')).toBeInTheDocument()
    expect(card().getByText('Professional')).toBeInTheDocument()
  })

  test('activating needs the entitlement: Activate is not offered for a module the Organization is not entitled to, and sends {isEnabled: true} for one it is', async () => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-pro' } })] })
    await openOrganization({ api })
    const user = userEvent.setup()

    await user.click(within(row('Payroll')).getByRole('button', { name: 'Actions for Payroll' }))
    expect(await screen.findByRole('menuitem', { name: 'Grant exception' })).toBeInTheDocument()
    expect(screen.queryByRole('menuitem', { name: 'Activate' })).not.toBeInTheDocument()
    await user.keyboard('{Escape}')

    await rowAction(user, 'Attendance', 'Activate')
    await waitFor(() => expect(api.callsTo('PUT', '/organizations/org-acme/modules/ATTENDANCE')).toHaveLength(1))
    expect(lastBody(api, 'PUT', '/organizations/org-acme/modules/ATTENDANCE')).toEqual({ isEnabled: true })
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: true, exception: false, entitled: true, activated: true, available: true }))
    expect(within(row('Attendance')).getByText(/^Since /)).toBeInTheDocument()
    expect(await screen.findByText('Attendance activated for Acme')).toBeInTheDocument()
  })

  test('deactivating asks first, sends {isEnabled: false}, and the module stays entitled but is no longer available', async () => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-pro' }, enabled: ['ATTENDANCE'] })] })
    await openOrganization({ api })
    expect(facts('Attendance').available).toBe(true)
    const user = userEvent.setup()

    await rowAction(user, 'Attendance', 'Deactivate')
    const confirm = await screen.findByRole('alertdialog')
    expect(api.callsTo('PUT', '/organizations/org-acme/modules/ATTENDANCE')).toHaveLength(0) // nothing before the confirmation
    await user.click(within(confirm).getByRole('button', { name: 'Deactivate' }))

    await waitFor(() => expect(api.callsTo('PUT', '/organizations/org-acme/modules/ATTENDANCE')).toHaveLength(1))
    expect(lastBody(api, 'PUT', '/organizations/org-acme/modules/ATTENDANCE')).toEqual({ isEnabled: false })
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: true, exception: false, entitled: true, activated: false, available: false }))
  })

  test('changing the plan sends {planId}: an activation whose entitlement is gone is kept but unavailable', async () => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-pro' }, enabled: ['ATTENDANCE'] })] })
    await openOrganization({ api })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Change plan' }))
    const dialog = await screen.findByRole('dialog', { name: 'Change the plan of Acme' })
    await user.click(await within(dialog).findByRole('combobox', { name: /^plan/i }))
    expect(screen.queryByRole('option', { name: /professional/i })).not.toBeInTheDocument() // the current plan is not offered again
    await user.click(await screen.findByRole('option', { name: 'Basic (BASIC)' }))
    await user.click(within(dialog).getByRole('button', { name: 'Assign plan' }))

    await waitFor(() => expect(lastBody(api, 'PUT', '/organizations/org-acme/subscription')).toEqual({ planId: 'plan-basic' }))
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: false, exception: false, entitled: false, activated: true, available: false }))
  })

  test('removing the plan asks first and sends {planId: null}; the subscription stays, with no plan, and nothing is available', async () => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-pro' }, enabled: ['ATTENDANCE'] })] })
    await openOrganization({ api })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Remove plan' }))
    const confirm = await screen.findByRole('alertdialog')
    expect(api.callsTo('PUT', '/organizations/org-acme/subscription')).toHaveLength(0)
    await user.click(within(confirm).getByRole('button', { name: 'Remove plan' }))

    await waitFor(() => expect(api.callsTo('PUT', '/organizations/org-acme/subscription')).toHaveLength(1))
    expect(lastBody(api, 'PUT', '/organizations/org-acme/subscription')).toEqual({ planId: null })
    expect(await screen.findByText(en.subscriptions.card.noPlanSubscription)).toBeInTheDocument()
    expect(card().getByText('Active')).toBeInTheDocument() // the status is kept
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: false, exception: false, entitled: false, activated: true, available: false }))
  })

  test('suspending needs a reason of 3 to 500 characters, sends {status, reason}, and makes EVERY module unavailable; reactivating needs a reason too and brings them back', async () => {
    const { api } = platform({
      organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-pro' }, enabled: ['ATTENDANCE', 'PAYROLL'], exceptions: [{ code: 'PAYROLL', reason: 'Pilot' }] })],
    })
    await openOrganization({ api })
    expect(facts('Attendance').available).toBe(true)
    expect(facts('Payroll').available).toBe(true) // entitled by an exception and activated
    const user = userEvent.setup()

    await user.click(screen.getByRole('button', { name: 'Suspend' }))
    const dialog = await screen.findByRole('dialog', { name: 'Suspend the subscription of Acme?' })
    await user.click(within(dialog).getByRole('button', { name: 'Suspend subscription' }))
    expect(await within(dialog).findByText(en.validation.required)).toBeInTheDocument()
    await user.type(within(dialog).getByLabelText(/^reason/i), 'ab')
    await user.click(within(dialog).getByRole('button', { name: 'Suspend subscription' }))
    expect(await within(dialog).findByText(en.validation.reasonMin)).toBeInTheDocument()
    expect(api.callsTo('PATCH', '/organizations/org-acme/subscription')).toHaveLength(0) // refused in the form

    await user.clear(within(dialog).getByLabelText(/^reason/i))
    await user.type(within(dialog).getByLabelText(/^reason/i), 'Unpaid invoice')
    await user.click(within(dialog).getByRole('button', { name: 'Suspend subscription' }))
    await waitFor(() => expect(api.callsTo('PATCH', '/organizations/org-acme/subscription')).toHaveLength(1))
    expect(lastBody(api, 'PATCH', '/organizations/org-acme/subscription')).toEqual({ status: 'SUSPENDED', reason: 'Unpaid invoice' })
    expect(await screen.findByText('Subscription of Acme suspended')).toBeInTheDocument()

    // every module: unavailable (the exception does not override the suspension); the activations are kept
    await waitFor(() => expect(facts('Attendance').available).toBe(false))
    expect(facts('Attendance')).toEqual({ included: true, exception: false, entitled: false, activated: true, available: false })
    expect(facts('Payroll')).toEqual({ included: false, exception: true, entitled: false, activated: true, available: false })
    expect(card().getByText('Suspended')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Suspend' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Reactivate' }))
    const reactivate = await screen.findByRole('dialog', { name: 'Reactivate the subscription of Acme?' })
    await user.type(within(reactivate).getByLabelText(/^reason/i), 'Invoice paid')
    await user.click(within(reactivate).getByRole('button', { name: 'Reactivate subscription' }))
    await waitFor(() => expect(api.callsTo('PATCH', '/organizations/org-acme/subscription')).toHaveLength(2))
    expect(lastBody(api, 'PATCH', '/organizations/org-acme/subscription')).toEqual({ status: 'ACTIVE', reason: 'Invoice paid' })
    await waitFor(() => expect(facts('Attendance').available).toBe(true))
    expect(facts('Payroll').available).toBe(true)
  })

  test('an exception entitles but does not activate: Entitled yes, Available no until the module is activated; revoking sends the reason in the DELETE body and the activation is kept', async () => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-basic' } })] })
    await openOrganization({ api })
    expect(facts('Attendance')).toEqual({ included: false, exception: false, entitled: false, activated: false, available: false })
    const user = userEvent.setup()

    await rowAction(user, 'Attendance', 'Grant exception')
    const grant = await screen.findByRole('dialog', { name: 'Grant an exception for Attendance' })
    await user.click(within(grant).getByRole('button', { name: 'Grant exception' }))
    expect(await within(grant).findByText(en.validation.required)).toBeInTheDocument()
    expect(api.callsTo('POST', '/organizations/org-acme/modules/ATTENDANCE/exception')).toHaveLength(0)
    await user.type(within(grant).getByLabelText(/^reason/i), 'Pilot customer')
    await user.click(within(grant).getByRole('button', { name: 'Grant exception' }))

    await waitFor(() => expect(api.callsTo('POST', '/organizations/org-acme/modules/ATTENDANCE/exception')).toHaveLength(1))
    expect(lastBody(api, 'POST', '/organizations/org-acme/modules/ATTENDANCE/exception')).toEqual({ reason: 'Pilot customer' })
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: false, exception: true, entitled: true, activated: false, available: false }))
    expect(within(row('Attendance')).getByText('Pilot customer')).toBeInTheDocument() // the reason and who granted it
    expect(within(row('Attendance')).getByText(/^Sam Super · /)).toBeInTheDocument()

    await rowAction(user, 'Attendance', 'Activate')
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: false, exception: true, entitled: true, activated: true, available: true }))

    await rowAction(user, 'Attendance', 'Revoke exception')
    const revoke = await screen.findByRole('dialog', { name: 'Revoke the exception for Attendance?' })
    await user.type(within(revoke).getByLabelText(/^reason/i), 'Pilot over')
    await user.click(within(revoke).getByRole('button', { name: 'Revoke exception' }))

    await waitFor(() => expect(api.callsTo('DELETE', '/organizations/org-acme/modules/ATTENDANCE/exception')).toHaveLength(1))
    expect(lastBody(api, 'DELETE', '/organizations/org-acme/modules/ATTENDANCE/exception')).toEqual({ reason: 'Pilot over' }) // a JSON body on a DELETE
    await waitFor(() => expect(facts('Attendance')).toEqual({ included: false, exception: false, entitled: false, activated: true, available: false }))
  })

  test.each(['MODULE_NOT_ENTITLED', 'SUBSCRIPTION_REQUIRED', 'SUBSCRIPTION_SUSPENDED', 'MODULE_INACTIVE', 'ORGANIZATION_INACTIVE'])(
    'a refused activation (409 %s) is shown in the words of the user, and the module stays as it was',
    async (code) => {
      const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-pro' } })] })
      api.put('/organizations/:id/modules/:code', () => fail(409, code, 'refused')) // the screen was stale: the backend says no
      await openOrganization({ api })
      const user = userEvent.setup()
      await rowAction(user, 'Attendance', 'Activate')
      expect(await screen.findByText(en.errors[code])).toBeInTheDocument()
      expect(facts('Attendance').activated).toBe(false)
    },
  )

  test.each(['MODULE_EXCEPTION_EXISTS', 'MODULE_INACTIVE'])('a refused exception (409 %s) is shown in the dialog, which stays open', async (code) => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-basic' } })] })
    api.post('/organizations/:id/modules/:code/exception', () => fail(409, code, 'refused'))
    await openOrganization({ api })
    const user = userEvent.setup()
    await rowAction(user, 'Payroll', 'Grant exception')
    const dialog = await screen.findByRole('dialog', { name: 'Grant an exception for Payroll' })
    await user.type(within(dialog).getByLabelText(/^reason/i), 'Pilot customer')
    await user.click(within(dialog).getByRole('button', { name: 'Grant exception' }))
    expect(await within(dialog).findByText(en.errors[code])).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Grant an exception for Payroll' })).toBeInTheDocument()
  })

  test('assigning a plan that was deactivated meanwhile (409 PLAN_INACTIVE) says so in the dialog', async () => {
    const { api } = platform()
    api.put('/organizations/:id/subscription', () => fail(409, 'PLAN_INACTIVE', 'inactive'))
    await openOrganization({ api })
    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Assign a plan' }))
    const dialog = await screen.findByRole('dialog', { name: 'Assign a plan to Acme' })
    await user.click(await within(dialog).findByRole('combobox', { name: /^plan/i }))
    await user.click(await screen.findByRole('option', { name: 'Professional (PROFESSIONAL)' }))
    await user.click(within(dialog).getByRole('button', { name: 'Assign plan' }))
    expect(await within(dialog).findByText(en.errors.PLAN_INACTIVE)).toBeInTheDocument()
  })

  test('the subscription history lists what was done, by whom and why, only when it is opened; the module history shows activations and exceptions', async () => {
    const { api } = platform()
    await openOrganization({ api })
    const user = userEvent.setup()
    expect(api.callsTo('GET', '/organizations/org-acme/subscription/history')).toHaveLength(0)

    await user.click(screen.getByRole('button', { name: 'Assign a plan' }))
    const assign = await screen.findByRole('dialog', { name: 'Assign a plan to Acme' })
    await user.click(await within(assign).findByRole('combobox', { name: /^plan/i }))
    await user.click(await screen.findByRole('option', { name: 'Professional (PROFESSIONAL)' }))
    await user.click(within(assign).getByRole('button', { name: 'Assign plan' }))
    await waitFor(() => expect(facts('Attendance').entitled).toBe(true))
    await user.click(screen.getByRole('button', { name: 'Suspend' }))
    const suspend = await screen.findByRole('dialog', { name: 'Suspend the subscription of Acme?' })
    await user.type(within(suspend).getByLabelText(/^reason/i), 'Unpaid invoice')
    await user.click(within(suspend).getByRole('button', { name: 'Suspend subscription' }))
    await waitFor(() => expect(card().getByText('Suspended')).toBeInTheDocument())

    await user.click(screen.getByRole('button', { name: 'Show history' }))
    const history = within(await screen.findByRole('region', { name: 'Subscription history' }))
    expect(await history.findByText('Plan assigned')).toBeInTheDocument()
    expect(history.getByText('no plan → PROFESSIONAL')).toBeInTheDocument()
    expect(history.getByText('Subscription suspended')).toBeInTheDocument()
    expect(history.getByText('Reason: Unpaid invoice')).toBeInTheDocument()
    expect(history.getAllByText('by Sam Super').length).toBe(2)
    expect(api.callsTo('GET', '/organizations/org-acme/subscription/history')).toHaveLength(1)

    await user.click(screen.getByRole('button', { name: 'Hide history' }))
    expect(screen.queryByRole('region', { name: 'Subscription history' })).not.toBeInTheDocument()
  })

  test('the module history shows the activations and every exception, with who, why and the revocation', async () => {
    const { api } = platform({ organizations: [seedOrganization('org-acme', 'Acme', { subscription: { planId: 'plan-basic' } })] })
    await openOrganization({ api })
    const user = userEvent.setup()
    await rowAction(user, 'Attendance', 'Grant exception')
    const grant = await screen.findByRole('dialog', { name: 'Grant an exception for Attendance' })
    await user.type(within(grant).getByLabelText(/^reason/i), 'Pilot customer')
    await user.click(within(grant).getByRole('button', { name: 'Grant exception' }))
    await waitFor(() => expect(facts('Attendance').entitled).toBe(true))
    await rowAction(user, 'Attendance', 'Activate')
    await waitFor(() => expect(facts('Attendance').activated).toBe(true))
    await rowAction(user, 'Attendance', 'Revoke exception')
    const revoke = await screen.findByRole('dialog', { name: 'Revoke the exception for Attendance?' })
    await user.type(within(revoke).getByLabelText(/^reason/i), 'Pilot over')
    await user.click(within(revoke).getByRole('button', { name: 'Revoke exception' }))
    await waitFor(() => expect(facts('Attendance').exception).toBe(false))

    await rowAction(user, 'Attendance', 'History')
    const dialog = await screen.findByRole('dialog', { name: 'Attendance: history' })
    const activations = within(await within(dialog).findByRole('region', { name: 'Activations' }))
    expect(await activations.findByText('Module activated')).toBeInTheDocument()
    const exceptions = within(within(dialog).getByRole('region', { name: 'Exceptions' }))
    expect(await exceptions.findByText('Exception granted')).toBeInTheDocument()
    expect(exceptions.getByText('Reason: Pilot customer')).toBeInTheDocument()
    expect(exceptions.getByText(/^Revoked .+ by Sam Super: Pilot over$/)).toBeInTheDocument()
    expect(api.callsTo('GET', '/organizations/org-acme/modules/ATTENDANCE/exceptions').at(-1).query).toEqual({ page: '1', limit: '20' }) // the default: revoked grants included
  })

  test('a failed read of the subscription shows the error with a retry, and not an empty table', async () => {
    const { api } = platform()
    let down = true
    api.get('/organizations/:id/subscription', () => (down ? fail(500, 'INTERNAL_ERROR', 'boom') : { plan: null, status: null, assignedAt: null, assignedBy: null, statusChangedAt: null, statusChangedBy: null, modules: [] }))
    renderApp({ route: ORG, session: SUPER, api })
    const retry = await screen.findByRole('button', { name: /retry|try again/i })
    expect(screen.queryByRole('table', { name: 'Modules' })).not.toBeInTheDocument()
    down = false
    await userEvent.setup().click(retry)
    expect(await screen.findByText(en.subscriptions.modules.emptyTitle)).toBeInTheDocument()
  })
})

describe('what a change invalidates', () => {
  const stale = (key) => queryClient.getQueryCache().findAll({ queryKey: key }).map((query) => query.state.isInvalidated)
  const go = (router, path) => act(async () => router.navigate(path))

  test('a change to one Organization refreshes that Organization and leaves the plans and the catalog alone', async () => {
    const { api } = platform()
    const { router } = renderApp({ route: '/platform/plans', session: SUPER, api })
    await screen.findByRole('table')
    await go(router, '/platform/modules')
    await screen.findByRole('heading', { level: 1, name: 'Module catalog' })
    await go(router, ORG)
    await screen.findByRole('table', { name: 'Modules' })
    const plansBefore = api.callsTo('GET', '/subscription-plans').length
    const catalogBefore = api.callsTo('GET', '/modules').length

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Assign a plan' }))
    const dialog = await screen.findByRole('dialog', { name: 'Assign a plan to Acme' })
    await user.click(await within(dialog).findByRole('combobox', { name: /^plan/i }))
    await user.click(await screen.findByRole('option', { name: 'Professional (PROFESSIONAL)' }))
    const plansAfterOpening = api.callsTo('GET', '/subscription-plans').length // the dialog reads the ACTIVE plans for its select
    await user.click(within(dialog).getByRole('button', { name: 'Assign plan' }))
    await waitFor(() => expect(facts('Attendance').entitled).toBe(true))

    expect(plansAfterOpening).toBeGreaterThanOrEqual(plansBefore)
    expect(api.callsTo('GET', '/modules')).toHaveLength(catalogBefore) // the catalog was not read again
    expect(stale(qk.subscriptions.catalog)).toEqual([false])
    expect(stale(qk.subscriptions.plans).every((flag) => flag === false)).toBe(true)
    expect(api.callsTo('GET', '/organizations/org-acme/subscription').length).toBe(2) // this Organization's view, read again
  })

  test('a change to a plan (its modules) marks the plans and every cached Organization view stale', async () => {
    const { api } = platform()
    const { router } = renderApp({ route: ORG, session: SUPER, api })
    await screen.findByRole('table', { name: 'Modules' })
    await go(router, '/platform/plans')
    const table = within(await screen.findByRole('table'))
    expect(stale(qk.subscriptions.organizationView('org-acme'))).toEqual([false])

    const user = userEvent.setup()
    await user.click(await table.findByRole('button', { name: 'Actions for Professional' }))
    await user.click(await screen.findByRole('menuitem', { name: 'Modules' }))
    const dialog = await screen.findByRole('dialog', { name: 'Modules of Professional' })
    await user.click(await within(dialog).findByRole('switch', { name: 'Include Payroll in this plan' }))
    await waitFor(() => expect(within(dialog).getByRole('switch', { name: 'Include Payroll in this plan' })).toBeChecked())

    expect(stale(qk.subscriptions.organizationView('org-acme'))).toEqual([true])
  })

  test('a change to the catalog marks the catalog, the plans and every cached Organization view stale', async () => {
    const { api } = platform()
    const { router } = renderApp({ route: ORG, session: SUPER, api })
    await screen.findByRole('table', { name: 'Modules' })
    await go(router, '/platform/plans')
    await screen.findByRole('table')
    await go(router, '/platform/modules')
    const user = userEvent.setup()
    await user.click(await within(await screen.findByRole('table')).findByRole('button', { name: 'Edit Payroll' }))
    const dialog = await screen.findByRole('dialog', { name: 'Edit Payroll' })
    const name = within(dialog).getByLabelText(/^name/i)
    await user.clear(name)
    await user.type(name, 'Pay')
    await user.click(within(dialog).getByRole('button', { name: 'Save changes' }))
    await screen.findByText('Pay saved')

    expect(stale(qk.subscriptions.plans).every((flag) => flag === true)).toBe(true)
    expect(stale(qk.subscriptions.organizationView('org-acme'))).toEqual([true])
  })
})
