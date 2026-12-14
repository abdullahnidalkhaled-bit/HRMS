import { act, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { AxiosError } from 'axios'
import { afterEach, describe, expect, test } from 'vitest'
import { changeLanguage } from '@/lib/i18n'
import { qk, queryClient } from '@/lib/queryClient'
import { sessionStore } from '@/lib/session'
import { createFakeApi, fail, pageOf, reply } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'

// Organization onboarding. The first ADMIN of an organization (created by the platform identity) finds an organization with no unit: until its first unit exists the backend
// refuses everything but reading who they are, the unit tree, signing out, their own PATCH and creating that unit (403 ORGANIZATION_SETUP_REQUIRED, see
// backend/src/middlewares/authenticate.js). The UI keeps that user on /setup, creates the unit, and opens the application ONLY when GET /auth/me says setupComplete: true.

afterEach(async () => {
  await changeLanguage('en') // the language is module-level state (and localStorage): a test that switched it must not leak into the next
})

const ADMIN = { role: 'ADMIN', orgUnitId: null, name: 'Ada Admin' }
const PENDING = { ...ADMIN, organization: { setupComplete: false }, modules: [] }

const SETUP_TITLE = 'Set up your organization'
const setupHeading = () => screen.findByRole('heading', { level: 1, name: SETUP_TITLE })
const dashboardHeading = (name) => screen.findByRole('heading', { level: 1, name: new RegExp(`good (morning|afternoon|evening), ${name}`, 'i') })

/** GET /auth/me as the backend answers it for the session user. */
const meOf = (setupComplete, extra = {}) => ({
  user: { id: 'user-me', role: 'ADMIN', orgUnitId: null, isActive: true, mustChangePassword: false, organization: { setupComplete }, modules: [], ...extra },
})

// The only requests the backend answers while the organization is in setup (and the password does not have to be changed): everything else is 403 ORGANIZATION_SETUP_REQUIRED.
const ALLOWED_WHILE_PENDING = ['GET /auth/me', 'GET /org-units/tree', 'POST /org-units', 'POST /auth/logout', 'PATCH /users/user-me']
const requested = (api) => api.calls.map((call) => `${call.method} ${call.path}`)
const refusedByTheBackend = (api) => requested(api).filter((call) => !ALLOWED_WHILE_PENDING.includes(call))
const indexOfCall = (api, call, nth = 0) => requested(api).reduce((found, c, i) => (c === call ? [...found, i] : found), [])[nth] ?? -1
const pathOf = (router) => router.state.location.pathname

/**
 * The backend of an organization in setup. The setup completes ONLY when a root unit is created, exactly as the real one does; `staysPending` is the backend that does not
 * say so (yet). Every other route answers what the real gate answers while pending, so a screen that asks for one fails loudly (and the call is recorded).
 */
function setupBackend({ staysPending = false } = {}) {
  const api = stubShell(createFakeApi())
  const state = { complete: false }
  api.get('/auth/me', () => meOf(state.complete))
  api.post('/org-units', ({ body }) => {
    if (body.parentId) return fail(409, 'ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT', 'The first unit of an organization must be a root unit')
    if (!staysPending) state.complete = true
    return { id: 'unit-first', name: body.name, parentId: null, createdAt: '2026-12-14T08:00:00.000Z', updatedAt: '2026-12-14T08:00:00.000Z' }
  })
  // the dashboard's head count: 42 people in all (GET /users?limit=1 answers meta.total), 40 of them active
  api.get('/users', ({ query }) => {
    if (!state.complete) return fail(403, 'ORGANIZATION_SETUP_REQUIRED', 'The organization has not completed its setup')
    return pageOf([], { limit: 1, total: query.isActive === undefined ? 42 : 40 })
  })
  return { api, state }
}

const createFirstUnit = async (user, name = 'Head Office') => {
  await user.type(await screen.findByLabelText(/name of the first unit/i), name)
  await user.click(screen.getByRole('button', { name: 'Create first unit' }))
}

describe('an ADMIN whose organization has no unit yet is kept on the setup page', () => {
  // A deep link, a reload and a bookmark all start the app on that URL: the session is read from /auth/me first, then the route is decided.
  test.each(['/', '/users', '/organization', '/attendance', '/attendance/team', '/profile', '/settings', '/no/such/page'])('opening %s ends on /setup, and nothing the backend refuses is requested', async (route) => {
    const { api } = setupBackend()
    const { router } = renderApp({ route, session: PENDING, api })

    expect(await setupHeading()).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(1)
    expect(refusedByTheBackend(api)).toEqual([])
    expect(api.callsTo('POST', '/org-units')).toHaveLength(0) // nothing is created until the user asks
  })

  test('going to another page from there (a link, the back button) leads back to /setup', async () => {
    const { api } = setupBackend()
    const { router } = renderApp({ route: '/setup', session: PENDING, api })
    await setupHeading()

    for (const route of ['/users', '/organization', '/']) {
      await act(() => router.navigate(route))
      await waitFor(() => expect(pathOf(router)).toBe('/setup'))
    }
    expect(await setupHeading()).toBeInTheDocument()
    expect(refusedByTheBackend(api)).toEqual([])
  })

  test('the page names the user, says what is pending, offers the one step, and is outside the application layout (no navigation)', async () => {
    const { api } = setupBackend()
    renderApp({ route: '/', session: PENDING, api })

    expect(await setupHeading()).toBeInTheDocument()
    expect(screen.getByText('Welcome, Ada Admin')).toBeInTheDocument()
    expect(screen.getByText(/has no organizational units yet/i)).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: /create your first unit/i })).toBeInTheDocument()
    expect(screen.getByLabelText(/name of the first unit/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create first unit' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Sign out' })).toBeInTheDocument()
    expect(screen.queryByRole('navigation', { name: /main navigation/i })).not.toBeInTheDocument()
  })

  test('in Arabic: the words, the direction (right to left) and the validation are Arabic', async () => {
    await changeLanguage('ar')
    const { api } = setupBackend()
    renderApp({ route: '/', session: PENDING, api })

    expect(await screen.findByRole('heading', { level: 1, name: 'إعداد مؤسستك' })).toBeInTheDocument()
    expect(document.documentElement).toHaveAttribute('dir', 'rtl')
    expect(document.documentElement).toHaveAttribute('lang', 'ar')
    expect(screen.getByText(/مرحباً/)).toHaveTextContent('Ada Admin')
    expect(screen.getByLabelText(/اسم الوحدة الأولى/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'تسجيل الخروج' })).toBeInTheDocument()

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'إنشاء الوحدة الأولى' }))
    expect(await screen.findByText('هذا الحقل مطلوب.')).toBeInTheDocument()
    expect(api.callsTo('POST', '/org-units')).toHaveLength(0)
  })

  test('signing out is offered, calls the backend, and ends on the sign-in page with no session left', async () => {
    const { api } = setupBackend()
    api.post('/auth/logout', () => reply(204))
    const { router } = renderApp({ route: '/setup', session: PENDING, api })
    await setupHeading()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Sign out' }))

    await waitFor(() => expect(pathOf(router)).toBe('/login'))
    expect(api.callsTo('POST', '/auth/logout')).toHaveLength(1)
    expect(sessionStore.getToken()).toBeNull()
    expect(refusedByTheBackend(api)).toEqual([])
  })

  test('signing in as such an ADMIN lands on /setup, not on the dashboard', async () => {
    const { api } = setupBackend()
    api.post('/auth/login', () => ({ token: 'jwt-1', user: { id: 'user-me', name: 'Ada Admin', email: 'ada@acme.com', role: 'ADMIN', mustChangePassword: false } }))
    const { router } = renderApp({ route: '/login', api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'ada@acme.com')
    await user.type(screen.getByLabelText(/^password/i), 'Passw0rd1')
    await user.click(screen.getByRole('button', { name: /sign in/i }))

    expect(await setupHeading()).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: false })
    expect(refusedByTheBackend(api)).toEqual(['POST /auth/login']) // the sign-in itself comes before there is a session to be pending; nothing else was asked
  })
})

describe('creating the first unit', () => {
  test('a name is sent as a ROOT unit, the session is re-read, and the application opens only because the backend says setupComplete: true', async () => {
    const { api } = setupBackend()
    const { router } = renderApp({ route: '/users', session: PENDING, api })
    // something cached before the setup (a unit tree read while the organization was still empty) must not be what the application shows afterwards
    queryClient.setQueryData(qk.orgUnits.tree(), [])
    await setupHeading()

    await createFirstUnit(userEvent.setup(), '  Head Office ')

    expect(await dashboardHeading('ada')).toBeInTheDocument()
    expect((await screen.findAllByText('42')).length).toBeGreaterThan(0) // the page shows what the backend answered AFTER the setup (it refused the same request before)
    expect(pathOf(router)).toBe('/')
    expect(api.callsTo('POST', '/org-units')).toHaveLength(1)
    expect(api.callsTo('POST', '/org-units')[0].body).toEqual({ name: 'Head Office' }) // no parentId: a root unit; nothing else (the organization is the caller's own)
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2) // the start of the app + the re-read after the creation
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: true })

    // the order of events: the unit, then the re-read, and only then the first request an ordinary screen makes
    const created = indexOfCall(api, 'POST /org-units')
    const reread = indexOfCall(api, 'GET /auth/me', 1)
    expect(reread).toBeGreaterThan(created)
    expect(indexOfCall(api, 'GET /users')).toBeGreaterThan(reread)
    expect(requested(api).slice(0, reread)).toEqual(requested(api).slice(0, reread).filter((call) => ALLOWED_WHILE_PENDING.includes(call)))
    // and the tree cached before the setup was not served to the dashboard: it was asked again, after the setup
    expect(indexOfCall(api, 'GET /org-units/tree')).toBeGreaterThan(reread)
  })

  test('the backend does not say the setup is complete: the user stays on /setup with a message and "Check again", and nothing is assumed', async () => {
    const { api, state } = setupBackend({ staysPending: true })
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    const user = userEvent.setup()
    await createFirstUnit(user)

    expect(await screen.findByText('The unit was created, but the setup is not confirmed yet')).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: false })
    expect(screen.queryByLabelText(/name of the first unit/i)).not.toBeInTheDocument() // a second submit would create a second unit, not repeat the first
    expect(api.callsTo('POST', '/org-units')).toHaveLength(1)
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2)

    await user.click(screen.getByRole('button', { name: 'Check again' })) // still the same answer
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(3))
    expect(await screen.findByText('The unit was created, but the setup is not confirmed yet')).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')

    state.complete = true // now the backend says so
    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await dashboardHeading('ada')).toBeInTheDocument()
    expect(pathOf(router)).toBe('/')
    expect(api.callsTo('POST', '/org-units')).toHaveLength(1)
  })

  test('the re-read itself fails (the unit exists): the user is told so in words, and "Check again" completes it', async () => {
    const { api, state } = setupBackend()
    let reads = 0
    api.get('/auth/me', () => {
      reads += 1
      return reads === 2 ? fail(500, 'INTERNAL_ERROR', 'boom') : meOf(state.complete)
    })
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    const user = userEvent.setup()
    await createFirstUnit(user)

    expect(await screen.findByText(/the unit was created, but the state of your setup could not be read: the server hit an unexpected problem/i)).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')

    await user.click(screen.getByRole('button', { name: 'Check again' }))
    expect(await dashboardHeading('ada')).toBeInTheDocument()
    expect(api.callsTo('POST', '/org-units')).toHaveLength(1)
  })

  test('a name that is taken (409 DUPLICATE_NAME) is said on the field and the session is re-read once; while the backend still says pending, another name can be tried', async () => {
    const { api } = setupBackend()
    let first = true
    api.post('/org-units', ({ body }) => {
      if (first) {
        first = false
        return fail(409, 'DUPLICATE_NAME', 'A unit with this name already exists')
      }
      return { id: 'unit-first', name: body.name, parentId: null, createdAt: '2026-12-14T08:00:00.000Z', updatedAt: '2026-12-14T08:00:00.000Z' }
    })
    api.get('/auth/me', () => meOf(api.callsTo('POST', '/org-units').length > 1))
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    const user = userEvent.setup()
    await createFirstUnit(user, 'Head Office')

    const field = screen.getByLabelText(/name of the first unit/i)
    expect(await screen.findByText('A unit with this name already exists at this level.')).toBeInTheDocument()
    expect(field).toHaveAttribute('aria-invalid', 'true')
    expect(pathOf(router)).toBe('/setup')
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(2)) // the start of the app + the one re-read the conflict triggers: the backend answers "still pending"
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: false })
    expect(screen.getByLabelText(/name of the first unit/i)).toBeInTheDocument() // nothing was released and the field is still there

    await user.clear(field)
    await user.type(field, 'HQ')
    await user.click(screen.getByRole('button', { name: 'Create first unit' }))
    expect(await dashboardHeading('ada')).toBeInTheDocument()
    expect(api.callsTo('POST', '/org-units').map((call) => call.body)).toEqual([{ name: 'Head Office' }, { name: 'HQ' }])
  })

  test('the first unit was created by ANOTHER session meanwhile (409 DUPLICATE_NAME here): the re-read says setupComplete and this tab is taken into the application, with no second unit', async () => {
    const { api, state } = setupBackend()
    api.post('/org-units', () => {
      state.complete = true // the other session's unit exists now; this tab never heard of it
      return fail(409, 'DUPLICATE_NAME', 'A unit with this name already exists')
    })
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    await createFirstUnit(userEvent.setup(), 'Head Office')

    expect(await dashboardHeading('ada')).toBeInTheDocument()
    expect(pathOf(router)).toBe('/')
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: true }) // because the backend said so
    expect(api.callsTo('POST', '/org-units')).toHaveLength(1) // nothing was created twice
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2)
    expect(indexOfCall(api, 'GET /users')).toBeGreaterThan(indexOfCall(api, 'GET /auth/me', 1)) // the first ordinary request comes after the re-read
  })

  test('the re-read after a taken name fails: the name is still said on the field and nothing is released or assumed', async () => {
    const { api } = setupBackend()
    api.post('/org-units', () => fail(409, 'DUPLICATE_NAME', 'A unit with this name already exists'))
    let reads = 0
    api.get('/auth/me', () => {
      reads += 1
      return reads === 1 ? meOf(false) : fail(500, 'INTERNAL_ERROR', 'boom')
    })
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    await createFirstUnit(userEvent.setup(), 'Head Office')

    expect(await screen.findByText('A unit with this name already exists at this level.')).toBeInTheDocument()
    await waitFor(() => expect(api.callsTo('GET', '/auth/me')).toHaveLength(2))
    expect(pathOf(router)).toBe('/setup')
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: false })
    expect(screen.getByLabelText(/name of the first unit/i)).toBeInTheDocument()
  })

  test('in Arabic a taken name is said in Arabic on the field', async () => {
    await changeLanguage('ar')
    const { api } = setupBackend()
    api.post('/org-units', () => fail(409, 'DUPLICATE_NAME', 'A unit with this name already exists'))
    renderApp({ route: '/', session: PENDING, api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/اسم الوحدة الأولى/), 'المقر الرئيسي')
    await user.click(screen.getByRole('button', { name: 'إنشاء الوحدة الأولى' }))

    expect(await screen.findByText('توجد وحدة بهذا الاسم في المستوى نفسه.')).toBeInTheDocument()
  })

  test('VALIDATION_ERROR: the backend\'s message for the name is shown on the field; one for a field this form does not have is shown as a message', async () => {
    const { api } = setupBackend()
    const answers = [
      fail(400, 'VALIDATION_ERROR', 'Validation failed', [{ field: 'name', message: 'Name must not contain control characters' }]),
      fail(400, 'VALIDATION_ERROR', 'Validation failed', [{ field: 'parentId', message: 'Invalid id' }]),
    ]
    api.post('/org-units', () => answers.shift())
    renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    const user = userEvent.setup()
    await createFirstUnit(user, 'Head Office')
    expect(await screen.findByText('Name must not contain control characters')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Create first unit' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Some of the submitted information is not valid. Check the form and try again.')
  })

  test('409 ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT is said in words and the page stays as it is', async () => {
    const { api } = setupBackend()
    api.post('/org-units', () => fail(409, 'ORGANIZATION_SETUP_REQUIRES_ROOT_UNIT', 'The first unit of an organization must be a root unit'))
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    await createFirstUnit(userEvent.setup())

    expect(await screen.findByText('The first unit of an organization must be a top-level unit: it cannot have a parent.')).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')
    expect(screen.getByRole('button', { name: 'Create first unit' })).toBeEnabled()
  })

  test.each([
    ['a 5xx answer', () => fail(500, 'INTERNAL_ERROR', 'boom'), 'The server hit an unexpected problem. Please try again later.'],
    ['no answer at all (the network)', () => { throw new AxiosError('Network Error', 'ERR_NETWORK') }, 'The server cannot be reached. Check your connection and try again.'],
  ])('%s while creating the unit is said in words, keeps the name typed, and the form can be submitted again', async (_name, answer, message) => {
    const { api } = setupBackend()
    let failing = true
    api.post('/org-units', ({ body }) => {
      if (failing) return answer()
      return { id: 'unit-first', name: body.name, parentId: null, createdAt: '2026-12-14T08:00:00.000Z', updatedAt: '2026-12-14T08:00:00.000Z' }
    })
    api.get('/auth/me', () => meOf(!failing))
    const { router } = renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    const user = userEvent.setup()
    await createFirstUnit(user, 'Head Office')

    expect(await screen.findByRole('alert')).toHaveTextContent(message)
    expect(pathOf(router)).toBe('/setup')
    expect(screen.getByLabelText(/name of the first unit/i)).toHaveValue('Head Office')
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(1) // nothing was created: nothing to confirm

    failing = false
    await user.click(screen.getByRole('button', { name: 'Create first unit' }))
    expect(await dashboardHeading('ada')).toBeInTheDocument()
  })

  test('an empty name is stopped on the page: nothing is sent', async () => {
    const { api } = setupBackend()
    renderApp({ route: '/', session: PENDING, api })
    await setupHeading()

    await userEvent.setup().click(screen.getByRole('button', { name: 'Create first unit' }))

    expect(await screen.findByText('This field is required.')).toBeInTheDocument()
    expect(api.callsTo('POST', '/org-units')).toHaveLength(0)
  })
})

describe('the gate follows what the backend says, for everybody', () => {
  // Everybody whose organization is complete (and the platform identity, who has none) never sees the setup page: not on a route, and not by typing its URL.
  test.each([
    ['an ADMIN of a completed organization', { ...ADMIN, organization: { setupComplete: true } }],
    ['a MANAGER', { role: 'MANAGER', orgUnitId: 'unit-sales', name: 'Mia Manager' }],
    ['an EMPLOYEE', { role: 'EMPLOYEE', orgUnitId: 'unit-sales', name: 'Eve Employee' }],
    ['the platform identity (SUPER_ADMIN)', { role: 'SUPER_ADMIN', orgUnitId: null, name: 'Sam Super' }],
  ])('%s: "/" stays "/" and "/setup" leads to "/"', async (_name, session) => {
    const first = session.name.split(' ')[0]
    for (const route of ['/', '/setup']) {
      const api = stubShell(createFakeApi())
      const { router, unmount } = renderApp({ route, session, api })

      expect(await dashboardHeading(first)).toBeInTheDocument()
      expect(pathOf(router)).toBe('/')
      expect(screen.queryByRole('heading', { level: 1, name: SETUP_TITLE })).not.toBeInTheDocument()
      unmount()
    }
  })

  test('the forced password change comes first: even a pending organization\'s ADMIN is sent to /change-password, from every route, and only /auth/me is asked', async () => {
    for (const route of ['/', '/setup', '/users']) {
      const api = stubShell(createFakeApi())
      const { router, unmount } = renderApp({ route, session: { ...PENDING, mustChangePassword: true }, api })

      expect(await screen.findByRole('heading', { level: 1, name: 'Choose your own password' })).toBeInTheDocument()
      expect(pathOf(router)).toBe('/change-password')
      expect(requested(api)).toEqual(['GET /auth/me'])
      unmount()
    }
  })
})

describe('a refusal in the middle of a session', () => {
  test('ORGANIZATION_SETUP_REQUIRED on an ordinary request: the session is re-read once, and the user is taken to /setup', async () => {
    const api = stubShell(createFakeApi())
    let pending = false
    api.get('/auth/me', () => meOf(!pending))
    api.get('/users', () => {
      pending = true // from now on the backend says the organization is in setup
      return fail(403, 'ORGANIZATION_SETUP_REQUIRED', 'The organization has not completed its setup')
    })
    const { router } = renderApp({ route: '/users', session: { ...ADMIN, organization: { setupComplete: true } }, api })

    expect(await setupHeading()).toBeInTheDocument()
    expect(pathOf(router)).toBe('/setup')
    expect(sessionStore.get().user.organization).toEqual({ setupComplete: false })
    expect(api.callsTo('GET', '/auth/me')).toHaveLength(2) // the start of the app + the one re-read
    expect(screen.getByRole('button', { name: 'Create first unit' })).toBeEnabled()
  })
})
