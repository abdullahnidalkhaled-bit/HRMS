import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { Field } from '@/components/common/Field'
import { UnitSelect } from '@/features/org-units/components/UnitSelect'
import { useUnitDirectory } from '@/features/org-units/hooks'
import { buildActivatePayload } from '@/features/users/payloads'
import { useDeactivateUser, useUpdateUser } from '@/features/users/hooks'
import { usePermissions } from '@/hooks/usePermissions'
import { getErrorMessage } from '@/utils/errors'
import { roleHasUnit } from '@/utils/permissions'

/**
 * Confirms deactivating (DELETE /users/:id, a soft delete) or re-activating (PATCH { isActive: true }) an account.
 * Deactivation ends all of the account's sessions at once and keeps its attendance history.
 *
 * Re-activating a MANAGER or EMPLOYEE whose unit has since been deactivated is refused by the backend (400 INVALID_ORG_UNIT) unless the
 * same request names an active unit. The unit is "active" when it appears in the tree the backend returns (it leaves out deactivated units);
 * then the dialog asks for one and sends it with the activation, and only then.
 */
export function UserStatusDialog({ user, open, onOpenChange }) {
  const { t } = useTranslation()
  const { isSuperAdmin } = usePermissions()
  const deactivate = useDeactivateUser()
  const update = useUpdateUser()
  // the unit chosen for THIS account; a choice made for another account (or before the dialog was closed) does not count
  const [choice, setChoice] = useState({ userId: null, unitId: '' })
  const chosenUnitId = choice.userId === user?.id ? choice.unitId : ''
  const close = (next) => {
    if (!next) setChoice({ userId: null, unitId: '' })
    onOpenChange(next)
  }

  const activating = Boolean(user) && !user.isActive
  const placed = Boolean(user) && roleHasUnit(user.role)
  // a SUPER_ADMIN reads the tree of the account's Organization (their own tree is the mix of all of them)
  const tree = useUnitDirectory(isSuperAdmin ? user?.organizationId : undefined, { enabled: open && activating && placed })
  const unitIsActive = Boolean(user?.orgUnitId) && tree.byId.has(user?.orgUnitId)
  const mustChooseUnit = activating && placed && tree.isSuccess && !unitIsActive

  if (!user) return null
  const pending = deactivate.isPending || update.isPending
  const waitingForTree = activating && placed && tree.isLoading
  const blocked = waitingForTree || (mustChooseUnit && !chosenUnitId)

  const run = () => {
    const options = {
      onSuccess: () => {
        toast.success(t(activating ? 'users.activatedToast' : 'users.deactivatedToast', { name: user.name }))
        close(false)
      },
      onError: (error) => {
        toast.error(getErrorMessage(error)) // e.g. 409 LAST_ADMIN, 400 INVALID_ORG_UNIT
        close(false)
      },
    }
    if (activating) update.mutate({ id: user.id, body: buildActivatePayload({ chosenUnitId: mustChooseUnit ? chosenUnitId : undefined }) }, options)
    else deactivate.mutate(user.id, options)
  }

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={close}
      destructive={!activating}
      loading={pending || waitingForTree}
      confirmDisabled={blocked}
      title={activating ? t('users.activateTitle', { name: user.name }) : t('users.deactivateTitle', { name: user.name })}
      description={activating ? t('users.activateText') : t('users.deactivateText')}
      confirmLabel={activating ? t('users.activate') : t('users.deactivate')}
      onConfirm={run}
    >
      {mustChooseUnit && (
        <div className="space-y-2">
          <p className="text-sm text-muted-foreground">{t('users.unitDeactivatedText')}</p>
          <Field label={t('users.orgUnit')} required>
            {(props) => <UnitSelect {...props} units={tree.flat} value={chosenUnitId} onChange={(unitId) => setChoice({ userId: user.id, unitId })} placeholder={t('users.chooseUnit')} />}
          </Field>
        </div>
      )}
    </ConfirmDialog>
  )
}
