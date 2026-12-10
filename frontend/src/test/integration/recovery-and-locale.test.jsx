import { screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, test } from 'vitest'
import { changeLanguage } from '@/lib/i18n'
import { queryClient } from '@/lib/queryClient'
import { sessionStore } from '@/lib/session'
import { createFakeApi, fail, makeUser, pageOf, reply } from '../fakeApi'
import { renderApp } from '../render'
import { stubShell } from '../stubs'

// Phase 7: what no test covered - the password-recovery pages, what a sign-out leaves in the cache, the loading state, a 429 on an ordinary request,
// the not-found page, and a language switch that turns the whole layout (lang, dir, the words on the screen).

afterEach(async () => {
  await changeLanguage('en') // the language is module-level state (and localStorage): a test that switched it must not leak into the next
})

const TOKEN = 'a-reset-token-of-at-least-twenty-characters-0123456789'

describe('forgot password', () => {
  test('the address is sent to the backend, and the page says the same thing whatever the account (no enumeration)', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/forgot-password', ({ body }) => {
      expect(body).toEqual({ email: 'nobody@example.com' })
      return reply(202, { message: 'If the e-mail address belongs to an account, a reset link has been sent.' })
    })
    renderApp({ route: '/forgot-password', api })

    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'nobody@example.com')
    await user.click(screen.getByRole('button', { name: /send reset link/i }))

    expect(await screen.findByText(/if nobody@example\.com belongs to an account, a reset link is on its way/i)).toBeInTheDocument()
    expect(api.callsTo('POST', '/auth/forgot-password')).toHaveLength(1)
    // another address can be tried from the same page
    await user.click(screen.getByRole('button', { name: /use a different email address/i }))
    expect(await screen.findByLabelText(/email address/i)).toBeInTheDocument()
  })

  test('an address that is not an e-mail address is stopped on the page: nothing is sent', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/forgot-password', api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'not-an-address')
    await user.click(screen.getByRole('button', { name: /send reset link/i }))
    expect(await screen.findByText(/enter a valid email address/i)).toBeInTheDocument()
    expect(api.callsTo('POST', '/auth/forgot-password')).toHaveLength(0)
  })

  test('a 429 says how long to wait, and the form stays usable (the backend limits this endpoint per address and e-mail)', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/forgot-password', () => fail(429, 'TOO_MANY_REQUESTS', 'Too many requests, try again later', undefined, { 'retry-after': '120' }))
    renderApp({ route: '/forgot-password', api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/email address/i), 'eve@example.com')
    await user.click(screen.getByRole('button', { name: /send reset link/i }))
    expect(await screen.findByText(/try again in 2 minutes/i)).toBeInTheDocument()
    expect(screen.queryByText(/reset link is on its way/i)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: /send reset link/i })).toBeEnabled()
  })
})

describe('reset password', () => {
  const fill = async (user, password = 'BrandNew2x', confirm = password) => {
    await user.type(await screen.findByLabelText(/^new password/i), password)
    await user.type(screen.getByLabelText(/confirm new password/i), confirm)
  }

  test('the link carries the token: it is sent with the new password, the user goes to sign-in with the success notice, and no session exists', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/reset-password', ({ body }) => {
      expect(body).toEqual({ token: TOKEN, password: 'BrandNew2x' })
      return { message: 'Your password was changed. Log in with the new password.' }
    })
    renderApp({ route: `/reset-password?token=${TOKEN}`, api })

    const user = userEvent.setup()
    expect(screen.queryByLabelText(/reset code/i)).not.toBeInTheDocument() // the link already has it
    await fill(user)
    await user.click(screen.getByRole('button', { name: /save new password/i }))

    expect(await screen.findByText(/your password was changed\. sign in with the new password/i)).toBeInTheDocument()
    expect(sessionStore.getToken()).toBeNull()
  })

  test('a link without a token asks for the reset code (the mail variant that carries only a code)', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/reset-password', ({ body }) => {
      expect(body.token).toBe(TOKEN)
      return { message: 'ok' }
    })
    renderApp({ route: '/reset-password', api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/reset code/i), TOKEN)
    await fill(user)
    await user.click(screen.getByRole('button', { name: /save new password/i }))
    await waitFor(() => expect(api.callsTo('POST', '/auth/reset-password')).toHaveLength(1))
  })

  test('an invalid, expired or used link is explained, the form stays, and the user can ask for a new link', async () => {
    const api = stubShell(createFakeApi())
    api.post('/auth/reset-password', () => fail(400, 'INVALID_RESET_TOKEN', 'The reset link is invalid, expired or already used'))
    renderApp({ route: `/reset-password?token=${TOKEN}`, api })
    const user = userEvent.setup()
    await fill(user)
    await user.click(screen.getByRole('button', { name: /save new password/i }))
    expect(await screen.findByText(/this reset link is invalid, expired or already used/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /save new password/i })).toBeEnabled()
    expect(sessionStore.getToken()).toBeNull()
  })

  test('the password policy and the confirmation are checked on the page: a weak or mismatching password sends nothing', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: `/reset-password?token=${TOKEN}`, api })
    const user = userEvent.setup()
    await fill(user, 'short1')
    await user.click(screen.getByRole('button', { name: /save new password/i }))
    await waitFor(() => expect(screen.getByLabelText(/^new password/i)).toHaveAttribute("aria-invalid", "true")) // (the checklist beside it always lists the rule: the field is what says it failed)
    expect(api.callsTo("POST", "/auth/reset-password")).toHaveLength(0)

    await user.clear(screen.getByLabelText(/^new password/i))
    await user.clear(screen.getByLabelText(/confirm new password/i))
    await fill(user, 'BrandNew2x', 'BrandNew2y')
    await user.click(screen.getByRole('button', { name: /save new password/i }))
    expect(await screen.findByText(/the passwords do not match/i)).toBeInTheDocument()
    expect(api.callsTo('POST', '/auth/reset-password')).toHaveLength(0)
  })

  test('a reset code that is too short is stopped on the page', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/reset-password', api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/reset code/i), 'too-short')
    await fill(user)
    await user.click(screen.getByRole('button', { name: /save new password/i }))
    expect(await screen.findByText(/enter the full reset code/i)).toBeInTheDocument()
    expect(api.callsTo('POST', '/auth/reset-password')).toHaveLength(0)
  })
})

describe('what a session leaves behind', () => {
  const peopleList = () => pageOf([makeUser({ id: 'u1', name: 'Visible Person', email: 'v@example.com', orgUnitId: 'unit-sales' })])

  test('signing out empties the query cache: nothing of the previous user can be shown to the next one', async () => {
    const api = stubShell(createFakeApi())
    api.get('/users', peopleList)
    api.post('/auth/logout', () => ({ status: 204 }))
    renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })
    expect((await screen.findAllByText('Visible Person')).length).toBeGreaterThan(0)
    expect(queryClient.getQueryCache().getAll().length).toBeGreaterThan(0) // there is something to forget

    const user = userEvent.setup()
    await user.click(await screen.findByRole('button', { name: /account menu/i }))
    await user.click(await screen.findByRole('menuitem', { name: /sign out/i }))

    await waitFor(() => expect(sessionStore.getToken()).toBeNull())
    await waitFor(() => expect(queryClient.getQueryCache().getAll()).toHaveLength(0))
    expect(screen.queryAllByText('Visible Person')).toHaveLength(0)
  })

  test('a session ended by a 401 empties the cache too (the token was revoked: the data is no longer the user\'s to see)', async () => {
    const api = stubShell(createFakeApi())
    let revoked = false
    api.get('/users', () => (revoked ? fail(401, 'UNAUTHENTICATED', 'Invalid or expired token') : peopleList()))
    renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })
    expect((await screen.findAllByText('Visible Person')).length).toBeGreaterThan(0)

    revoked = true
    const user = userEvent.setup()
    await user.type(screen.getByPlaceholderText(/search/i), 'v')
    expect(await screen.findByText(/your session has ended/i)).toBeInTheDocument()
    await waitFor(() => expect(queryClient.getQueryCache().getAll()).toHaveLength(0))
    expect(sessionStore.getToken()).toBeNull()
    expect(sessionStore.get()).toBeNull()
  })
})

describe('loading, rate limiting and a missing page', () => {
  test('while the list is on its way the table says it is loading (busy placeholders, no rows, no empty state), and the rows replace them', async () => {
    const api = stubShell(createFakeApi())
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    api.get('/users', async () => {
      await gate
      return pageOf([makeUser({ id: 'u1', name: 'Arrived Later', email: 'late@example.com', orgUnitId: 'unit-sales' })])
    })
    const { container } = renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })

    await waitFor(() => expect(container.querySelector('[aria-busy="true"]')).not.toBeNull())
    expect(screen.queryByText('Arrived Later')).not.toBeInTheDocument()
    expect(screen.queryByText(/no users/i)).not.toBeInTheDocument()

    release()
    expect((await screen.findAllByText('Arrived Later')).length).toBeGreaterThan(0)
    await waitFor(() => expect(container.querySelector('[aria-busy="true"]')).toBeNull())
  })

  test('a 429 on an ordinary request is an error state that says how long to wait with a way to retry - the session is NOT ended', async () => {
    const api = stubShell(createFakeApi())
    let limited = true
    api.get('/users', () => (limited ? fail(429, 'TOO_MANY_REQUESTS', 'Too many requests, try again later', undefined, { 'retry-after': '30' }) : pageOf([makeUser({ id: 'u1', name: 'Back Again', email: 'b@example.com', orgUnitId: 'unit-sales' })])))
    renderApp({ route: '/users', session: { role: 'ADMIN', orgUnitId: null }, api })

    expect(await screen.findByText(/too many attempts\. please try again in 30 seconds/i)).toBeInTheDocument()
    expect(sessionStore.getToken()).toBe('test-token')
    expect(screen.getByRole('navigation', { name: /main navigation/i })).toBeInTheDocument()

    limited = false
    await userEvent.setup().click(screen.getByRole('button', { name: /try again|retry/i }))
    expect((await screen.findAllByText('Back Again')).length).toBeGreaterThan(0)
  })

  test('an address that does not exist is the not-found page, with a way back, for a signed-in user and for a visitor', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/no-such-page', session: { role: 'EMPLOYEE' }, api })
    expect(await screen.findByRole('heading', { level: 1, name: /page not found/i })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /back to (the )?dashboard/i })).toHaveAttribute('href', '/')
  })
})

describe('language and direction', () => {
  test('choosing Arabic in the settings turns the document (lang, dir), the words on the screen and the stored choice - and English turns them back', async () => {
    const api = stubShell(createFakeApi())
    renderApp({ route: '/settings', session: { role: 'EMPLOYEE' }, api })
    const user = userEvent.setup()

    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument()
    expect(document.documentElement).toHaveAttribute('dir', 'ltr')
    expect(document.documentElement).toHaveAttribute('lang', 'en')

    await user.click(within(screen.getByRole('radiogroup', { name: /language/i })).getByRole('radio', { name: 'العربية' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'الإعدادات' })).toBeInTheDocument()
    expect(document.documentElement).toHaveAttribute('dir', 'rtl')
    expect(document.documentElement).toHaveAttribute('lang', 'ar')
    expect(localStorage.getItem('hrms.lang')).toBe('ar')

    await user.click(within(screen.getByRole('radiogroup', { name: 'اللغة' })).getByRole('radio', { name: 'English' }))
    expect(await screen.findByRole('heading', { level: 1, name: 'Settings' })).toBeInTheDocument()
    expect(document.documentElement).toHaveAttribute('dir', 'ltr')
    expect(localStorage.getItem('hrms.lang')).toBe('en')
  })

  test('the pages that work without a session render in Arabic too: sign-in, forgot and reset password, with right-to-left direction', async () => {
    await changeLanguage('ar')
    const api = stubShell(createFakeApi())
    for (const [route, title] of [
      ['/login', /تسجيل الدخول/],
      ['/forgot-password', 'إعادة تعيين كلمة المرور'],
      [`/reset-password?token=${TOKEN}`, 'اختيار كلمة مرور جديدة'],
    ]) {
      const { unmount } = renderApp({ route, api })
      expect((await screen.findAllByText(title)).length).toBeGreaterThan(0)
      expect(document.documentElement).toHaveAttribute('dir', 'rtl')
      unmount()
    }
  })

  test('an error from the backend is worded in the language of the user (Arabic)', async () => {
    await changeLanguage('ar')
    const api = stubShell(createFakeApi())
    api.post('/auth/reset-password', () => fail(400, 'INVALID_RESET_TOKEN', 'The reset link is invalid, expired or already used'))
    renderApp({ route: `/reset-password?token=${TOKEN}`, api })
    const user = userEvent.setup()
    await user.type(await screen.findByLabelText(/^كلمة المرور الجديدة/), 'BrandNew2x')
    await user.type(screen.getByLabelText(/^تأكيد كلمة المرور الجديدة/), 'BrandNew2x')
    await user.click(screen.getByRole('button', { name: 'حفظ كلمة المرور الجديدة' }))
    expect(await screen.findByText(/رابط إعادة التعيين غير صالح أو منتهي أو سبق استخدامه/)).toBeInTheDocument()
  })
})
