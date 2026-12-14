import { useState } from 'react'
import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { ErrorState, AccessDenied, ModuleUnavailable } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
import { MODULE_UNAVAILABLE_COPY } from '@/utils/modules'
import { Link } from 'react-router-dom'

export function FullPageLoader() {
  const { t } = useTranslation()
  return (
    <div role="status" className="flex min-h-svh flex-col items-center justify-center gap-3 bg-background text-muted-foreground">
      <Loader2 className="size-8 animate-spin text-brand" aria-hidden="true" />
      <p className="text-sm">{t('common.loading')}</p>
    </div>
  )
}

// Where somebody whose organization has no unit yet is kept (src/App.jsx has the route): the one thing the backend still allows them is to create the first unit.
const SETUP_PATH = '/setup'

/** Everything behind the login: waits for the session check, then sends anonymous users to /login. */
export function RequireAuth() {
  const { status, user, bootError, retry, endedReason } = useAuth()
  const { isSetupPending } = usePermissions()
  const location = useLocation()

  if (status === 'loading') {
    if (bootError) {
      return (
        <div className="flex min-h-svh items-center justify-center bg-background p-6">
          <ErrorState error={bootError} onRetry={retry} />
        </div>
      )
    }
    return <FullPageLoader />
  }

  // After an explicit sign-out nobody wants to be sent back to the page they left; after an expiry they do.
  if (status === 'unauthenticated') {
    return <Navigate to="/login" replace state={endedReason === 'logout' ? undefined : { from: location }} />
  }

  // An administrator-chosen password must be replaced before anything else (the backend refuses every other request).
  const onForcedPage = location.pathname === '/change-password'
  if (user.mustChangePassword && !onForcedPage) return <Navigate to="/change-password" replace />
  if (!user.mustChangePassword && onForcedPage) return <Navigate to="/" replace />

  // Then, in the backend's own order, the organization's setup: until its first unit exists the backend refuses everything but creating it (ORGANIZATION_SETUP_REQUIRED), so the
  // only place to be is the setup page - from any route, on a reload and on the back button alike. The state is what /auth/me last said: the gate opens only when the backend
  // says the setup is complete, never because the UI assumes it.
  const onSetupPage = location.pathname === SETUP_PATH
  if (isSetupPending && !onSetupPage && !onForcedPage) return <Navigate to={SETUP_PATH} replace />
  if (!isSetupPending && onSetupPage) return <Navigate to="/" replace />

  return <Outlet />
}

/** Login-type pages: signed-in users are sent to the app. */
export function GuestOnly() {
  const { status } = useAuth()
  const location = useLocation()
  if (status === 'loading') return <FullPageLoader />
  if (status === 'authenticated') return <Navigate to={location.state?.from?.pathname ?? '/'} replace />
  return <Outlet />
}

/** Route-level role check (UX only: the backend refuses the requests anyway). */
export function RequireAbility({ ability }) {
  const { t } = useTranslation()
  const { can } = usePermissions()
  if (can(ability)) return <Outlet />
  return (
    <div className="rounded-xl border bg-card shadow-card">
      <AccessDenied>
        <Button asChild variant="outline" size="sm">
          <Link to="/">{t('common.backToDashboard')}</Link>
        </Button>
      </AccessDenied>
    </div>
  )
}

/**
 * Route-level check that an OPTIONAL module is available to the user's organization (`modules` of GET /auth/me: entitled AND activated); what it says otherwise is the
 * module's entry in MODULE_UNAVAILABLE_COPY (utils/modules.js). Placed INSIDE the ability guard, so a
 * role that may not use the page is told that and never learns about modules. While the module is unavailable the page is not mounted: none of its requests is made. The
 * session can be stale (a platform administrator may have switched the module on, or off, since): "Check again" re-reads it, and a refusal from the backend
 * (MODULE_NOT_AVAILABLE) re-reads it by itself (AuthContext), after which this guard follows the session.
 */
export function RequireModule({ module }) {
  const { t } = useTranslation()
  const copy = MODULE_UNAVAILABLE_COPY[module]
  const { hasModule } = usePermissions()
  const { refreshSession } = useAuth()
  const [check, setCheck] = useState({ running: false, done: false })

  if (hasModule(module)) return <Outlet />

  const checkAgain = async () => {
    setCheck({ running: true, done: false })
    try {
      await refreshSession()
    } catch {
      // a failed read leaves the state as it was: the next attempt may succeed
    }
    setCheck({ running: false, done: true })
  }

  return (
    <div className="rounded-xl border bg-card shadow-card">
      <ModuleUnavailable
        text={t(copy.text)}
        stillText={t(copy.stillUnavailable)}
        checkAgainLabel={t(copy.checkAgain)}
        checkingLabel={t(copy.checking)}
        onCheckAgain={checkAgain}
        checking={check.running}
        checked={check.done}
      >
        <Button asChild variant="ghost" size="sm">
          <Link to="/">{t('common.backToDashboard')}</Link>
        </Button>
      </ModuleUnavailable>
    </div>
  )
}
