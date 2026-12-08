import { cva } from 'class-variance-authority'
import { AlertTriangle, CheckCircle2, Info, XCircle } from 'lucide-react'
import { cn } from '@/lib/utils'

const alertVariants = cva('relative flex w-full items-start gap-3 rounded-lg border p-3.5 text-sm [&>svg]:mt-0.5 [&>svg]:size-4 [&>svg]:shrink-0', {
  variants: {
    variant: {
      info: 'border-brand/25 bg-info-soft text-foreground [&>svg]:text-brand',
      success: 'border-success/30 bg-success-soft text-foreground [&>svg]:text-success',
      warning: 'border-warning/30 bg-warning-soft text-foreground [&>svg]:text-warning',
      destructive: 'border-destructive/30 bg-danger-soft text-foreground [&>svg]:text-destructive',
    },
  },
  defaultVariants: { variant: 'info' },
})

const icons = { info: Info, success: CheckCircle2, warning: AlertTriangle, destructive: XCircle }

function Alert({ className, variant = 'info', title, children, ...props }) {
  const Icon = icons[variant]
  return (
    <div
      role={variant === 'destructive' ? 'alert' : 'status'}
      data-slot="alert"
      className={cn(alertVariants({ variant }), className)}
      {...props}
    >
      <Icon aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5">
        {title && <p className="font-semibold leading-snug">{title}</p>}
        {children && <div className="text-pretty text-muted-foreground [&_strong]:text-foreground">{children}</div>}
      </div>
    </div>
  )
}

export { Alert }
