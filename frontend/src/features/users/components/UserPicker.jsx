import { useState } from 'react'
import { Check, ChevronsUpDown, X } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { SearchInput } from '@/components/common/SearchInput'
import { UserAvatar } from '@/components/common/UserAvatar'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { useUser, useUsers } from '@/features/users/hooks'
import { useDebounce } from '@/hooks/useDebounce'
import { cn } from '@/lib/utils'

/**
 * Picks one user by searching the backend (GET /users?search=, max 20 results at a time), so it works for any company size.
 * `value` is a user id (or ''); `onChange` receives the id ('' = cleared). SUPER_ADMIN, ADMIN and MANAGER only (the endpoint's rule).
 * `filters` narrows the search with the endpoint's own filters (`role`, `isActive`, `organizationId`, `orgUnitId`).
 */
export function UserPicker({ value, onChange, placeholder, className, filters }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const [term, setTerm] = useState('')
  const debounced = useDebounce(term.trim(), 300)

  const selected = useUser(value, { enabled: Boolean(value) })
  const results = useUsers({ ...filters, search: debounced, page: 1, limit: 20 }, { enabled: open })

  const choose = (id) => {
    onChange(id)
    setOpen(false)
    setTerm('')
  }

  return (
    <div className={cn('flex items-center gap-1', className)}>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <Button variant="outline" role="combobox" aria-expanded={open} className="min-w-0 flex-1 justify-between font-normal">
            <span className={cn('flex min-w-0 items-center gap-2', !value && 'text-muted-foreground')}>
              {value && selected.data ? (
                <>
                  <UserAvatar name={selected.data.name} seed={selected.data.id} className="size-6 text-[10px]" />
                  <span className="truncate">{selected.data.name}</span>
                </>
              ) : (
                <span className="truncate">{value ? '…' : placeholder}</span>
              )}
            </span>
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-(--radix-popover-trigger-width) min-w-72 p-0">
          <div className="border-b p-2">
            <SearchInput value={term} onChange={setTerm} placeholder={t('users.searchPlaceholder')} />
          </div>
          <ul role="listbox" aria-label={t('users.title')} className="scrollbar-thin max-h-64 overflow-y-auto p-1">
            {results.isLoading && <li className="px-3 py-6 text-center text-sm text-muted-foreground">{t('common.loading')}</li>}
            {results.isError && <li className="px-3 py-6 text-center text-sm text-destructive">{t('errors.UNKNOWN')}</li>}
            {results.data?.data.length === 0 && <li className="px-3 py-6 text-center text-sm text-muted-foreground">{t('users.noResultsTitle')}</li>}
            {results.data?.data.map((user) => (
              <li key={user.id} role="option" aria-selected={user.id === value}>
                <button
                  type="button"
                  onClick={() => choose(user.id)}
                  className="flex w-full items-center gap-3 rounded-md px-2 py-2 text-start hover:bg-accent focus-visible:bg-accent focus-visible:outline-none"
                >
                  <UserAvatar name={user.name} seed={user.id} className="size-7 text-[10px]" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-medium">{user.name}</span>
                    <span className="ltr-isolate block max-w-full truncate text-xs text-muted-foreground">{user.email}</span>
                  </span>
                  {user.id === value && <Check className="size-4 text-teal" aria-hidden="true" />}
                </button>
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
      {value && (
        <Button variant="ghost" size="icon" onClick={() => onChange('')} aria-label={t('common.clear')} title={t('common.clear')}>
          <X className="size-4" aria-hidden="true" />
        </Button>
      )}
    </div>
  )
}
