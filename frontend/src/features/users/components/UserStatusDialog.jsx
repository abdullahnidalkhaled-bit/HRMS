import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useDeactivateUser, useUpdateUser } from '@/features/users/hooks'
import { getErrorMessage } from '@/utils/errors'

/**
 * Confirms deactivating (DELETE /users/:id, a soft delete) or re-activating (PATCH { isActive: true }) a user.
 * Deactivation ends all of the user's sessions at once and keeps their attendance history.
 */
export function UserStatusDialog({ user, open, onOpenChange }) {
  const { t } = useTranslation()
  const deactivate = useDeactivateUser()
  const update = useUpdateUser()

  if (!user) return null
  const activating = !user.isActive
  const pending = deactivate.isPending || update.isPending

  const run = () => {
    const options = {
      onSuccess: () => {
        toast.success(t(activating ? 'users.activatedToast' : 'users.deactivatedToast', { name: user.name }))
        onOpenChange(false)
      },
      onError: (error) => {
        toast.error(getErrorMessage(error)) // e.g. 409 LAST_ADMIN
        onOpenChange(false)
      },
    }
    if (activating) update.mutate({ id: user.id, body: { isActive: true } }, options)
    else deactivate.mutate(user.id, options)
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      destructive={!activating}
      loading={pending}
      title={activating ? t('users.activateTitle', { name: user.name }) : t('users.deactivateTitle', { name: user.name })}
      description={activating ? t('users.activateText') : t('users.deactivateText')}
      confirmLabel={activating ? t('users.activate') : t('users.deactivate')}
      onConfirm={run}
    />
  )
}
