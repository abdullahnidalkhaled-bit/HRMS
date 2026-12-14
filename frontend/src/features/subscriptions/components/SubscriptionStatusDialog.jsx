import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ReasonDialog } from '@/features/subscriptions/components/ReasonDialog'
import { useSetSubscriptionStatus } from '@/features/subscriptions/hooks'

/**
 * Suspends or reactivates the subscription of an Organization (PATCH /organizations/:id/subscription { status, reason }); the reason is mandatory. A suspension makes every
 * optional module unavailable at once (exceptions do not override it) and deletes nothing.
 */
export function SubscriptionStatusDialog({ organization, status, open, onOpenChange }) {
  const { t } = useTranslation()
  const setStatus = useSetSubscriptionStatus()
  const suspending = status === 'SUSPENDED'

  return (
    <ReasonDialog
      open={open}
      onOpenChange={onOpenChange}
      pending={setStatus.isPending}
      destructive={suspending}
      title={t(suspending ? 'subscriptions.suspension.suspendTitle' : 'subscriptions.suspension.reactivateTitle', { name: organization.name })}
      description={t(suspending ? 'subscriptions.suspension.suspendText' : 'subscriptions.suspension.reactivateText')}
      reasonLabel={t('subscriptions.suspension.reasonLabel')}
      reasonHint={t('subscriptions.suspension.reasonHint')}
      confirmLabel={t(suspending ? 'subscriptions.suspension.suspendConfirm' : 'subscriptions.suspension.reactivateConfirm')}
      onSubmit={async (reason) => {
        await setStatus.mutateAsync({ organizationId: organization.id, status, reason })
        toast.success(t(suspending ? 'subscriptions.suspension.suspendedToast' : 'subscriptions.suspension.reactivatedToast', { name: organization.name }))
      }}
    />
  )
}
