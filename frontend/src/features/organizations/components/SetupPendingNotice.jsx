import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'

/**
 * Shown to a SUPER_ADMIN who is looking at an Organization that is still in setup: it has its first administrator but no unit yet, and until that administrator creates
 * one nobody in it can do anything else (the backend answers ORGANIZATION_SETUP_REQUIRED). It states what the backend does; it blocks nothing.
 */
export function SetupPendingNotice({ organization, className }) {
  const { t } = useTranslation()
  if (!organization || organization.setupComplete) return null
  return (
    <Alert variant="info" className={className}>
      <p className="font-medium">{t('organizations.setupPendingTitle', { name: organization.name })}</p>
      <p className="mt-1 text-sm">{t('organizations.setupPendingText')}</p>
    </Alert>
  )
}
