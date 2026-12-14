import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useSetOrganizationModule } from '@/features/subscriptions/hooks'
import { getErrorMessage } from '@/utils/errors'

/**
 * Deactivates one module for one Organization: PUT /organizations/:id/modules/:code { isEnabled: false }. It is always allowed and takes effect at once, so it is
 * confirmed; nothing is deleted (the activation row and its history stay) and the module can be activated again.
 */
export function DeactivateModuleDialog({ organization, module, open, onOpenChange }) {
  const { t } = useTranslation()
  const setModule = useSetOrganizationModule()

  const deactivate = () =>
    setModule.mutate(
      { organizationId: organization.id, code: module.code, isEnabled: false },
      {
        onSuccess: () => {
          toast.success(t('subscriptions.modules.deactivatedToast', { module: module.name, name: organization.name }))
          onOpenChange(false)
        },
        onError: (error) => {
          toast.error(getErrorMessage(error))
          onOpenChange(false)
        },
      },
    )

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      destructive
      loading={setModule.isPending}
      title={t('subscriptions.modules.deactivateTitle', { module: module.name, name: organization.name })}
      description={t('subscriptions.modules.deactivateText')}
      confirmLabel={t('subscriptions.modules.deactivate')}
      onConfirm={deactivate}
    />
  )
}
