import { Link } from 'react-router-dom'
import { Compass } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '@/components/ui/button'

export default function NotFoundPage() {
  const { t } = useTranslation()
  return (
    <div className="flex min-h-[60svh] flex-col items-center justify-center gap-4 text-center">
      <div className="flex size-14 items-center justify-center rounded-full bg-muted text-muted-foreground">
        <Compass className="size-7" aria-hidden="true" />
      </div>
      <div className="space-y-1">
        <h1 className="text-2xl font-semibold">{t('states.notFoundTitle')}</h1>
        <p className="max-w-md text-sm text-muted-foreground">{t('states.notFoundText')}</p>
      </div>
      <Button asChild>
        <Link to="/">{t('common.backToDashboard')}</Link>
      </Button>
    </div>
  )
}
