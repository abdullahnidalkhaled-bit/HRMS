import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useUpdateOrganization } from '@/features/organizations/hooks'
import { getErrorMessage } from '@/utils/errors'

/**
 * Deactivates or re-activates an Organization (PATCH /organizations/:id { isActive }). SUPER_ADMIN only.
 * Deactivating ends every session of its people at once (they get 401, and cannot sign in) and blocks new attendance; nothing of theirs
 * is deleted or changed, and the SUPER_ADMIN can still read and correct its history. Re-activating needs an active unit: when it has none
 * the backend answers 409 ORGANIZATION_HAS_NO_ACTIVE_UNIT, which is shown as it is. There is no frontend-only "reactivation".
 */
export function OrganizationStatusDialog({ organization, open, onOpenChange }) {
  const { t } = useTranslation()
  const update = useUpdateOrganization()
  if (!organization) return null
  const activating = !organization.isActive

  const run = () =>
    update.mutate(
      { id: organization.id, body: { isActive: activating } },
      {
        onSuccess: () => {
          toast.success(t(activating ? 'organizations.activatedToast' : 'organizations.deactivatedToast', { name: organization.name }))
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
      destructive={!activating}
      loading={update.isPending}
      title={t(activating ? 'organizations.activateTitle' : 'organizations.deactivateTitle', { name: organization.name })}
      description={t(activating ? 'organizations.activateText' : 'organizations.deactivateText')}
      confirmLabel={t(activating ? 'organizations.activate' : 'organizations.deactivate')}
      onConfirm={run}
    />
  )
}
