import { useTranslation } from 'react-i18next'
import { Alert } from '@/components/ui/alert'

/**
 * Shown to a SUPER_ADMIN who is looking at an inactive Organization. Its people cannot sign in (their sessions ended when it was
 * deactivated) and nobody can record attendance in it; history stays readable and correctable. The notice states what the backend does;
 * it does not block anything the backend allows.
 */
export function InactiveOrganizationNotice({ organization, className }) {
  const { t } = useTranslation()
  if (!organization || organization.isActive) return null
  return (
    <Alert variant="warning" className={className}>
      <p className="font-medium">{t('organizations.inactiveTitle', { name: organization.name })}</p>
      <p className="mt-1 text-sm">{t('organizations.inactiveText')}</p>
    </Alert>
  )
}
