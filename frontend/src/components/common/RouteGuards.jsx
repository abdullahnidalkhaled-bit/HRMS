import { Navigate, Outlet, useLocation } from 'react-router-dom'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { ErrorState, AccessDenied } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { useAuth } from '@/contexts/AuthContext'
import { usePermissions } from '@/hooks/usePermissions'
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

/** Everything behind the login: waits for the session check, then sends anonymous users to /login. */
export function RequireAuth() {
  const { status, user, bootError, retry, endedReason } = useAuth()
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
