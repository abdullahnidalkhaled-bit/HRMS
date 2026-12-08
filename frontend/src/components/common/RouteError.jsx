import { isRouteErrorResponse, useRouteError } from 'react-router-dom'
import { TriangleAlert } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

/** Last line of defence: an unexpected render error or a route chunk that failed to load. */
export function RouteError() {
  const { t } = useTranslation()
  const error = useRouteError()
  const notFound = isRouteErrorResponse(error) && error.status === 404

  return (
    <div role="alert" className="flex min-h-svh flex-col items-center justify-center gap-4 bg-background p-6 text-center">
      <div className="flex size-14 items-center justify-center rounded-full bg-danger-soft text-destructive">
        <TriangleAlert className="size-7" aria-hidden="true" />
      </div>
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{notFound ? t('states.notFoundTitle') : t('states.crashTitle')}</h1>
        <p className="max-w-md text-sm text-muted-foreground">{notFound ? t('states.notFoundText') : t('states.crashText')}</p>
      </div>
      <div className="flex gap-2">
        <Button onClick={() => window.location.reload()}>{t('common.reload')}</Button>
        <Button variant="outline" onClick={() => window.location.assign('/')}>
          {t('common.backToDashboard')}
        </Button>
      </div>
    </div>
  )
}
