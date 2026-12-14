import { useTranslation } from 'react-i18next'
import { toast } from 'sonner'
import { ErrorState } from '@/components/common/States'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { Switch } from '@/components/ui/switch'
import { useModuleCatalog, useSetPlanModule } from '@/features/subscriptions/hooks'
import { getErrorMessage, showsQueryError } from '@/utils/errors'

/**
 * Which modules a plan includes: one switch per catalog module (PUT /subscription-plans/:id/modules/:code { isIncluded }). Switching takes effect at once for every
 * organization on the plan but touches none of their activations. A module that is not offered cannot be added (it can still be removed). `plan` is the CURRENT plan of the
 * list, so the switches follow the backend's answer after each change.
 */
export function PlanModulesDialog({ plan, open, onOpenChange }) {
  const { t } = useTranslation()
  const catalog = useModuleCatalog({ enabled: open })
  const setPlanModule = useSetPlanModule()
  if (!plan) return null

  const toggle = (module, isIncluded) =>
    setPlanModule.mutate(
      { id: plan.id, code: module.code, isIncluded },
      {
        onSuccess: () => toast.success(t(isIncluded ? 'subscriptions.plans.moduleAddedToast' : 'subscriptions.plans.moduleRemovedToast', { module: module.name, plan: plan.name })),
        onError: (error) => toast.error(getErrorMessage(error)),
      },
    )

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[92svh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t('subscriptions.plans.modulesTitle', { name: plan.name })}</DialogTitle>
          <DialogDescription>{t('subscriptions.plans.modulesText')}</DialogDescription>
        </DialogHeader>

        {showsQueryError(catalog) ? (
          <ErrorState compact error={catalog.error} onRetry={() => catalog.refetch()} retrying={catalog.isFetching} />
        ) : catalog.isPending ? (
          <Skeleton className="h-24 w-full" />
        ) : (
          <ul className="divide-y rounded-lg border">
            {catalog.data.data.map((module) => {
              const included = plan.moduleCodes.includes(module.code)
              const blocked = !included && !module.isActive
              const id = `plan-switch-${module.code}`
              return (
                <li key={module.code} className="flex items-center justify-between gap-3 px-3 py-2.5">
                  <div className="min-w-0">
                    <Label htmlFor={id}>{module.name}</Label>
                    <p className="ltr-isolate text-xs text-muted-foreground">{module.code}</p>
                    {blocked && <p className="text-xs text-muted-foreground">{t('subscriptions.plans.moduleNotOffered')}</p>}
                  </div>
                  <Switch
                    id={id}
                    checked={included}
                    disabled={blocked || setPlanModule.isPending}
                    aria-label={t('subscriptions.plans.includeModule', { name: module.name })}
                    onCheckedChange={(next) => toggle(module, next)}
                  />
                </li>
              )
            })}
          </ul>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
            {t('common.close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
