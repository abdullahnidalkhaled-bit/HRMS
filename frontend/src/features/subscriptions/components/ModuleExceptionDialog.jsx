import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ReasonDialog } from '@/features/subscriptions/components/ReasonDialog'
import { useGrantException, useRevokeException } from '@/features/subscriptions/hooks'

/**
 * Grants (POST) or revokes (DELETE, the reason in the request body) the exception of one module for one Organization; the reason is mandatory both ways. An exception
 * entitles the module and nothing else: it never activates it, and it has no effect while the subscription is suspended or has no plan.
 */
export function ModuleExceptionDialog({ organization, module, mode, open, onOpenChange }) {
  const { t } = useTranslation()
  const grant = useGrantException()
  const revoke = useRevokeException()
  const granting = mode === 'grant'
  const mutation = granting ? grant : revoke

  return (
    <ReasonDialog
      open={open}
      onOpenChange={onOpenChange}
      pending={mutation.isPending}
      destructive={!granting}
      title={t(granting ? 'subscriptions.exception.grantTitle' : 'subscriptions.exception.revokeTitle', { module: module.name })}
      description={t(granting ? 'subscriptions.exception.grantText' : 'subscriptions.exception.revokeText')}
      reasonLabel={t('subscriptions.exception.reasonLabel')}
      reasonHint={t('subscriptions.exception.reasonHint')}
      confirmLabel={t(granting ? 'subscriptions.exception.grantConfirm' : 'subscriptions.exception.revokeConfirm')}
      onSubmit={async (reason) => {
        await mutation.mutateAsync({ organizationId: organization.id, code: module.code, reason })
        toast.success(t(granting ? 'subscriptions.exception.grantedToast' : 'subscriptions.exception.revokedToast', { module: module.name }))
      }}
    />
  )
}
