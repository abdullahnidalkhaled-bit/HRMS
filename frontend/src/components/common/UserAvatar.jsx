import { Avatar, AvatarFallback } from '@/components/ui/avatar'
import { cn } from '@/lib/utils'
import { initials } from '@/utils/format'

// A stable colour per person, from a small palette that has enough contrast with white text in both themes.
const COLORS = ['bg-[#0b2545]', 'bg-[#1d4ed8]', 'bg-[#0f766e]', 'bg-[#6d28d9]', 'bg-[#b45309]', 'bg-[#be185d]']

function colorFor(seed = '') {
  let hash = 0
  for (const char of seed) hash = (hash * 31 + char.codePointAt(0)) >>> 0
  return COLORS[hash % COLORS.length]
}

export function UserAvatar({ name, seed, className }) {
  return (
    <Avatar className={cn('size-9', className)}>
      <AvatarFallback className={cn('text-xs font-semibold text-white', colorFor(seed ?? name))}>{initials(name)}</AvatarFallback>
    </Avatar>
  )
}
