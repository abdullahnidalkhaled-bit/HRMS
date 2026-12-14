import { Building2, CalendarClock, ClipboardCheck, CreditCard, Layers, LayoutDashboard, Network, Puzzle, Settings, UserCircle, Users } from 'lucide-react'

import { ATTENDANCE_MODULE } from '@/utils/modules'

// Sidebar structure. `ability` hides an item from roles the backend would refuse (see utils/permissions.js). `module` hides it while that OPTIONAL module is not available to
// the user's organization (the session's `modules`, GET /auth/me). `roleTitleKeys` names it differently for a role (the platform
// identity's list of accounts is "Administrators": it lists nothing else); routes carry the same map in their `handle` (App.jsx) and `titleKeyFor` reads either.
// Only pages that are backed by real endpoints are listed: there is no audit-log read endpoint in the backend, so no such page.
/** The translation key of a navigation item or a route `handle` for a role. */
export const titleKeyFor = (entry, role) => entry.roleTitleKeys?.[role] ?? entry.labelKey ?? entry.titleKey

export const NAVIGATION = [
  {
    groupKey: 'nav.groups.overview',
    items: [
      { to: '/', icon: LayoutDashboard, labelKey: 'nav.dashboard', end: true },
      // an ADMIN's read-only view of their organization's plan and modules (the platform identity manages them from the Platform group)
      { to: '/subscription', icon: CreditCard, labelKey: 'nav.subscription', ability: 'subscription:viewOwn' },
    ],
  },
  {
    groupKey: 'nav.groups.people',
    items: [
      { to: '/organizations', icon: Building2, labelKey: 'nav.organizations', ability: 'organizations:manage' },
      { to: '/users', icon: Users, labelKey: 'nav.users', roleTitleKeys: { SUPER_ADMIN: 'nav.administrators' }, ability: 'users:list' },
      { to: '/organization', icon: Network, labelKey: 'nav.organization', ability: 'orgUnits:view' },
    ],
  },
  {
    groupKey: 'nav.groups.attendance',
    items: [
      { to: '/attendance', icon: CalendarClock, labelKey: 'nav.myAttendance', end: true, ability: 'attendance:record', module: ATTENDANCE_MODULE },
      { to: '/attendance/team', icon: ClipboardCheck, labelKey: 'nav.teamAttendance', ability: 'attendance:team', module: ATTENDANCE_MODULE },
    ],
  },
  {
    // the product's catalog and plans: the platform identity (SUPER_ADMIN) only
    groupKey: 'nav.groups.platform',
    items: [
      { to: '/platform/modules', icon: Puzzle, labelKey: 'nav.modules', ability: 'platform:manage' },
      { to: '/platform/plans', icon: Layers, labelKey: 'nav.plans', ability: 'platform:manage' },
    ],
  },
  {
    groupKey: 'nav.groups.account',
    items: [
      { to: '/profile', icon: UserCircle, labelKey: 'nav.profile' },
      { to: '/settings', icon: Settings, labelKey: 'nav.settings' },
    ],
  },
]
