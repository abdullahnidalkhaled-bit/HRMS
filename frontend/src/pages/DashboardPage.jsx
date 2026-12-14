import { useTranslation } from 'react-i18next'
import { PageHeader } from '@/components/common/PageHeader'
import { useAuth } from '@/contexts/AuthContext'
import { useLocale } from '@/contexts/LocaleContext'
import AdminDashboard from '@/features/dashboard/AdminDashboard'
import EmployeeDashboard from '@/features/dashboard/EmployeeDashboard'
import PlatformDashboard from '@/features/dashboard/PlatformDashboard'
import { usePermissions } from '@/hooks/usePermissions'
import { COMPANY_TIMEZONE, todayYmd } from '@/utils/dates'
import { formatYmd } from '@/utils/format'

function greetingKey() {
  const hour = Number(new Intl.DateTimeFormat('en-US', { timeZone: COMPANY_TIMEZONE, hour: 'numeric', hourCycle: 'h23' }).format(new Date()))
  if (hour < 12) return 'dashboard.greetingMorning'
  if (hour < 18) return 'dashboard.greetingAfternoon'
  return 'dashboard.greetingEvening'
}

export default function DashboardPage() {
  const { t } = useTranslation()
  const { lang } = useLocale()
  const { user } = useAuth()
  const { isSuperAdmin, isAdmin, can } = usePermissions()
  const overview = can('users:list') // ADMIN and MANAGER get the company / team overview; the platform identity has its own

  return (
    <>
      <PageHeader
        title={t(greetingKey(), { name: user.name.split(/\s+/)[0] })}
        description={`${formatYmd(todayYmd(), lang, { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' })} · ${
          isSuperAdmin ? t('dashboard.scopePlatform') : overview ? (isAdmin ? t('dashboard.scopeCompany') : t('dashboard.scopeTeam')) : t('dashboard.scopePersonal')
        }`}
      />
      {isSuperAdmin ? <PlatformDashboard /> : overview ? <AdminDashboard /> : <EmployeeDashboard />}
    </>
  )
}
