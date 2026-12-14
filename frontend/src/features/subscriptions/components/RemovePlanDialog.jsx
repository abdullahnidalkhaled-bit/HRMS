import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useSetSubscription } from '@/features/subscriptions/hooks'
import { getErrorMessage } from '@/utils/errors'

/** Removes the plan of an Organization: PUT /organizations/:id/subscription { planId: null }. The subscription stays with no plan; nothing else is touched. */
export function RemovePlanDialog({ organization, open, onOpenChange }) {
  const { t } = useTranslation()
  const setSubscription = useSetSubscription()

  const remove = () =>
    setSubscription.mutate(
      { organizationId: organization.id, planId: null },
      {
        onSuccess: () => {
          toast.success(t('subscriptions.assign.removedToast', { name: organization.name }))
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
      loading={setSubscription.isPending}
      title={t('subscriptions.assign.removeTitle', { name: organization.name })}
      description={t('subscriptions.assign.removeText')}
      confirmLabel={t('subscriptions.assign.removeConfirm')}
      onConfirm={remove}
    />
  )
}
