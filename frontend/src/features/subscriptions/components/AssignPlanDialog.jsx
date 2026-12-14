import { useState } from 'react'
import { Loader2 } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { Field } from '@/components/common/Field'
import { SimpleSelect } from '@/components/common/SimpleSelect'
import { ErrorState } from '@/components/common/States'
import { Alert } from '@/components/ui/alert'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Skeleton } from '@/components/ui/skeleton'
import { usePlans, useSetSubscription } from '@/features/subscriptions/hooks'
import { getErrorMessage } from '@/utils/errors'

/**
 * Assigns or changes the plan of an Organization (PUT /organizations/:id/subscription { planId }). Only ACTIVE plans are offered (an inactive plan is refused with
 * 409 PLAN_INACTIVE, shown as it is, and the list is read again). Assigning a plan ACTIVATES NO MODULE: the dialog says so.
 */
export function AssignPlanDialog({ organization, subscription, open, onOpenChange }) {
  const { t } = useTranslation()
  const plansQuery = usePlans({ page: 1, limit: 100, isActive: true }, { enabled: open })
  const setSubscription = useSetSubscription()
  const [planId, setPlanId] = useState('')
  const [serverError, setServerError] = useState(null)
  const changing = Boolean(subscription?.plan)

  // the dialog is mounted for as long as its card is: what was chosen or refused is forgotten when it closes
  const setOpen = (next) => {
    if (!next) {
      setPlanId('')
      setServerError(null)
    }
    onOpenChange(next)
  }

  const plans = (plansQuery.data?.data ?? []).filter((plan) => plan.isActive && plan.id !== subscription?.plan?.id)
  const chosen = plans.find((plan) => plan.id === planId)

  const assign = () =>
    setSubscription.mutate(
      { organizationId: organization.id, planId },
      {
        onSuccess: () => {
          toast.success(t('subscriptions.assign.assignedToast', { plan: chosen.name, name: organization.name }))
          setOpen(false)
        },
        onError: (error) => {
          setServerError(getErrorMessage(error))
          if (error.code === 'PLAN_INACTIVE') {
            setPlanId('')
            plansQuery.refetch()
          }
        },
      },
    )

  return (
    <Dialog open={open} onOpenChange={(next) => !setSubscription.isPending && setOpen(next)}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t(changing ? 'subscriptions.assign.changeTitle' : 'subscriptions.assign.title', { name: organization.name })}</DialogTitle>
          <DialogDescription>{t('subscriptions.assign.text')}</DialogDescription>
        </DialogHeader>

        {serverError && <Alert variant="destructive">{serverError}</Alert>}

        {plansQuery.isPending ? (
          <Skeleton className="h-9 w-full" />
        ) : plansQuery.isError ? (
          <ErrorState compact error={plansQuery.error} onRetry={() => plansQuery.refetch()} retrying={plansQuery.isFetching} />
        ) : plans.length === 0 ? (
          <Alert variant="warning">{t('subscriptions.assign.noPlans')}</Alert>
        ) : (
          <Field label={t('subscriptions.assign.planLabel')} hint={t('subscriptions.assign.onlyActive')} required>
            {(props) => (
              <SimpleSelect
                {...props}
                value={planId}
                onChange={setPlanId}
                placeholder={t('subscriptions.assign.planPlaceholder')}
                options={plans.map((plan) => ({ value: plan.id, label: `${plan.name} (${plan.code})` }))}
              />
            )}
          </Field>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={setSubscription.isPending}>
            {t('common.cancel')}
          </Button>
          <Button type="button" onClick={assign} disabled={!planId || setSubscription.isPending}>
            {setSubscription.isPending && <Loader2 className="size-4 animate-spin" aria-hidden="true" />}
            {t('subscriptions.assign.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
