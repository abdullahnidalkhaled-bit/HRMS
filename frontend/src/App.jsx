import { createBrowserRouter } from 'react-router-dom'
import { RouteError } from '@/components/common/RouteError'
import { FullPageLoader, GuestOnly, RequireAbility, RequireAuth } from '@/components/common/RouteGuards'
import { AppLayout } from '@/layouts/AppLayout'
import { AuthLayout } from '@/layouts/AuthLayout'

// Pages are loaded on demand: the login screen does not download the charts library, for example.
const page = (loader) => ({ lazy: async () => ({ Component: (await loader()).default }) })

// `handle` feeds the topbar breadcrumb and the document title.
const handle = (titleKey, groupKey) => ({ handle: { titleKey, groupKey } })

export const router = createBrowserRouter([
  {
    errorElement: <RouteError />,
    hydrateFallbackElement: <FullPageLoader />,
    children: [
      // ---- public: sign-in and password recovery ----
      {
        element: <AuthLayout />,
        children: [
          { element: <GuestOnly />, children: [{ path: '/login', ...page(() => import('@/pages/LoginPage')) }] },
          { path: '/forgot-password', ...page(() => import('@/pages/ForgotPasswordPage')) },
          { path: '/reset-password', ...page(() => import('@/pages/ResetPasswordPage')) },
        ],
      },

      // ---- everything else needs a session ----
      {
        element: <RequireAuth />,
        children: [
          { element: <AuthLayout />, children: [{ path: '/change-password', ...page(() => import('@/pages/ChangePasswordPage')) }] },
          {
            element: <AppLayout />,
            children: [
              { index: true, ...page(() => import('@/pages/DashboardPage')), ...handle('nav.dashboard', 'nav.groups.overview') },
              {
                element: <RequireAbility ability="users:list" />,
                children: [{ path: 'users', ...page(() => import('@/pages/UsersPage')), ...handle('nav.users', 'nav.groups.people') }],
              },
              // any signed-in user may open it: the backend decides (self, a manager's own tree, an administrator)
              { path: 'users/:id', ...page(() => import('@/pages/UserDetailsPage')), ...handle('users.detailsTitle', 'nav.groups.people') },
              { path: 'organization', ...page(() => import('@/pages/OrganizationPage')), ...handle('nav.organization', 'nav.groups.people') },
              { path: 'attendance', ...page(() => import('@/pages/MyAttendancePage')), ...handle('nav.myAttendance', 'nav.groups.attendance') },
              {
                element: <RequireAbility ability="attendance:team" />,
                children: [{ path: 'attendance/team', ...page(() => import('@/pages/TeamAttendancePage')), ...handle('nav.teamAttendance', 'nav.groups.attendance') }],
              },
              { path: 'profile', ...page(() => import('@/pages/ProfilePage')), ...handle('nav.profile', 'nav.groups.account') },
              { path: 'settings', ...page(() => import('@/pages/SettingsPage')), ...handle('nav.settings', 'nav.groups.account') },
              { path: '*', ...page(() => import('@/pages/NotFoundPage')) },
            ],
          },
        ],
      },
    ],
  },
])
