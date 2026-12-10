import { Building2, CalendarClock, ClipboardCheck, LayoutDashboard, Network, Settings, UserCircle, Users } from 'lucide-react'

// Sidebar structure. `ability` hides an item from roles the backend would refuse (see utils/permissions.js).
// Only pages that are backed by real endpoints are listed: there is no audit-log read endpoint in the backend, so no such page.
export const NAVIGATION = [
  {
    groupKey: 'nav.groups.overview',
    items: [{ to: '/', icon: LayoutDashboard, labelKey: 'nav.dashboard', end: true }],
  },
  {
    groupKey: 'nav.groups.people',
    items: [
      { to: '/organizations', icon: Building2, labelKey: 'nav.organizations', ability: 'organizations:manage' },
      { to: '/users', icon: Users, labelKey: 'nav.users', ability: 'users:list' },
      { to: '/organization', icon: Network, labelKey: 'nav.organization' },
    ],
  },
  {
    groupKey: 'nav.groups.attendance',
    items: [
      { to: '/attendance', icon: CalendarClock, labelKey: 'nav.myAttendance', end: true, ability: 'attendance:record' },
      { to: '/attendance/team', icon: ClipboardCheck, labelKey: 'nav.teamAttendance', ability: 'attendance:team' },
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
