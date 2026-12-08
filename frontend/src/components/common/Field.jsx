import { useId } from 'react'
import { useTranslation } from 'react-i18next'
import { Label } from '@/components/ui/label'
import { cn } from '@/lib/utils'

/**
 * Label + control + hint + error. The error is a react-hook-form error whose `message` is a translation key (the Zod
 * schemas use keys); a message that is not a key (a server error) is shown as it is.
 *
 *   <Field label={t('...')} error={errors.name} required>{(props) => <Input {...props} {...register('name')} />}</Field>
 *
 * `props` carries id, aria-invalid and aria-describedby so the control is announced correctly.
 */
export function Field({ label, error, hint, required, className, children }) {
  const { t, i18n } = useTranslation()
  const id = useId()
  const message = error?.message ? (i18n.exists(error.message) ? t(error.message) : error.message) : null
  const describedBy = [hint ? `${id}-hint` : null, message ? `${id}-error` : null].filter(Boolean).join(' ') || undefined

  return (
    <div className={cn('grid gap-1.5', className)}>
      {label && (
        <Label htmlFor={id} className="gap-1">
          {label}
          {required && (
            <span aria-hidden="true" className="text-destructive">
              *
            </span>
          )}
        </Label>
      )}
      {children({ id, 'aria-invalid': message ? true : undefined, 'aria-describedby': describedBy })}
      {hint && !message && (
        <p id={`${id}-hint`} className="text-xs text-muted-foreground">
          {hint}
        </p>
      )}
      {message && (
        <p id={`${id}-error`} role="alert" className="text-xs font-medium text-destructive">
          {message}
        </p>
      )}
    </div>
  )
}
