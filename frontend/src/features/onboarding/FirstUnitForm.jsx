import { useState } from 'react'
import { zodResolver } from '@hookform/resolvers/zod'
import { useMutation } from '@tanstack/react-query'
import { Loader2, RefreshCw } from 'lucide-react'
import { useForm } from 'react-hook-form'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { z } from 'zod'
import { Field } from '@/components/common/Field'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useAuth } from '@/contexts/AuthContext'
import { useCreateOrgUnit } from '@/features/org-units/hooks'
import { applyServerFieldErrors, getErrorMessage } from '@/utils/errors'
import { unitNameField } from '@/utils/schemas'

const schema = z.object({ name: unitNameField })

/**
 * What happens after the first unit was created: the UI asks the backend whether the setup is complete (GET /auth/me) and does nothing else on its own. When the backend
 * says so, the session changes and RequireAuth opens the application; until it does, this says that the setup is not confirmed. Nothing here marks the setup complete.
 */
function SetupConfirmation({ confirmation }) {
  const { t } = useTranslation()

  if (confirmation.isPending) {
    return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden="true" />
        {t('onboarding.confirming')}
      </p>
    )
  }

  // the session ended meanwhile (null): the router is already sending the user to the sign-in page
  if (confirmation.isSuccess && !confirmation.data) return null

  const failed = confirmation.isError
  return (
    <div className="space-y-4">
      <Alert variant={failed ? 'destructive' : 'warning'} title={failed ? undefined : t('onboarding.notConfirmedTitle')}>
        {failed ? t('onboarding.confirmFailed', { message: getErrorMessage(confirmation.error) }) : t('onboarding.notConfirmedText')}
      </Alert>
      <Button type="button" variant="outline" className="w-full" onClick={() => confirmation.mutate()}>
        <RefreshCw className="size-4" aria-hidden="true" />
        {t('onboarding.checkAgain')}
      </Button>
    </div>
  )
}

/**
 * The one required step of an organization in setup: its first unit (POST /org-units). Nothing but a name is sent, so the unit is a ROOT unit (the backend refuses any other
 * kind while the organization is in setup) and the organization is the caller's own; the backend completes the setup in the same transaction.
 */
export function FirstUnitForm() {
  const { t } = useTranslation()
  const { refreshSession } = useAuth()
  const create = useCreateOrgUnit()
  const confirmation = useMutation({ mutationFn: () => refreshSession() })
  const [createdUnit, setCreatedUnit] = useState(null)
  const [serverError, setServerError] = useState(null)

  const {
    register,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm({ resolver: zodResolver(schema), defaultValues: { name: '' } })

  const onSubmit = ({ name }) => {
    setServerError(null)
    create.mutate(
      { name },
      {
        onSuccess: (unit) => {
          toast.success(t('onboarding.createdToast', { name: unit.name }))
          setCreatedUnit(unit) // from here on the form is gone: a second submit would create an ordinary second unit, not repeat the first
          confirmation.mutate()
        },
        onError: (error) => {
          if (error.code === 'DUPLICATE_NAME') {
            setError('name', { message: 'validation.unitNameTaken' })
            // An organization in setup has no unit, so a sibling with this name means another session created the first unit meanwhile (this tab never heard of it):
            // ask the backend whether the setup is complete. The gate opens only if it says so.
            confirmation.mutate()
          } else if (!applyServerFieldErrors(error, setError, ['name'])) setServerError(getErrorMessage(error))
        },
      },
    )
  }

  if (createdUnit) return <SetupConfirmation confirmation={confirmation} />

  return (
    <form onSubmit={handleSubmit(onSubmit)} noValidate className="space-y-5">
      {serverError && <Alert variant="destructive">{serverError}</Alert>}
      <Field label={t('onboarding.unitName')} error={errors.name} hint={t('onboarding.unitNameHint')} required>
        {(props) => <Input {...props} {...register('name')} maxLength={100} autoComplete="off" />}
      </Field>
      <Button type="submit" size="lg" className="w-full" disabled={create.isPending}>
        {create.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
        {t('onboarding.create')}
      </Button>
    </form>
  )
}
