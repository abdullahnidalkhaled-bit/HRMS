import { useTranslation } from 'react-i18next'
import logo from '@/assets/logo.svg'
import { cn } from '@/lib/utils'

export function Logo({ showName = true, className, nameClassName }) {
  const { t } = useTranslation()
  return (
    <div className={cn('flex items-center gap-2.5', className)}>
      <img src={logo} alt="" width="36" height="36" className="size-9 shrink-0 rounded-lg" />
      {showName && (
        <div className={cn('min-w-0 leading-tight', nameClassName)}>
          <p className="truncate text-base font-semibold tracking-tight">{t('app.name')}</p>
          <p className="truncate text-[11px] text-sidebar-muted">{t('app.tagline')}</p>
        </div>
      )}
    </div>
  )
}
