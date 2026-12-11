import Link from 'next/link'
import { Globe } from 'lucide-react'
import DashboardNav from '@/components/dashboard/DashboardNav'
import SidebarToggle from '@/components/dashboard/SidebarToggle'
import SignOutButton from '@/components/dashboard/SignOutButton'
import ThemeToggle from '@/components/layout/ThemeToggle'
import { cn } from '@/lib/utils'

/**
 * ============================================================================
 *  THE SIGNED-IN SIDEBAR — clinic admin, platform admin, patient portal
 * ============================================================================
 *  One component for all three. They had been the same markup copied into each
 *  layout, which was fine while it never changed — and the first change (folding
 *  to an icon rail) would have had to be made three times, and kept in step
 *  three times after that.
 *
 *  What differs between the three is passed in: the logo, the names, the nav
 *  items, the account line, an optional link at the bottom, and `children` for
 *  anything an area adds under its menu (the patient's "Book appointment").
 *
 *  FOLDED TO ICONS
 *  ---------------
 *  Every part of it responds to the `sidebar-collapsed:` variant — a class on
 *  <html>, see SidebarToggle.js. Words are not removed when it folds: they move
 *  to `sr-only`, so every link keeps its name for a screen reader, and a native
 *  `title` names it for a mouse. (The titles are there when it is open too:
 *  CSS cannot add or remove an attribute, and a tooltip repeating a visible word
 *  costs less than a rail of unnamed icons.) Desktop only: below lg the sidebar
 *  is not shown at all and the layouts use the bottom tab bar.
 *
 *  This is a Server Component. Only the pieces that need the browser
 *  (DashboardNav, the toggles, sign out) are Client Components.
 * ============================================================================
 */

const SIDEBAR_ID = 'dashboard-sidebar'

export default function DashboardSidebar({
  homeHref,
  logo,
  title,
  subtitle,
  navLabel,
  items,
  account,
  link,
  children,
}) {
  return (
    <aside
      id={SIDEBAR_ID}
      className="sticky top-0 hidden h-screen w-64 shrink-0 flex-col border-r border-ink-200 bg-white lg:flex dark:border-ink-800 dark:bg-ink-900 sidebar-collapsed:w-20"
    >
      <div className="p-5">
        <Link href={homeHref} className="flex items-center gap-2.5 sidebar-collapsed:justify-center" title={title}>
          {logo}
          <span className="sidebar-collapsed:sr-only">
            <span className="block font-display text-sm font-bold leading-tight">{title}</span>
            <span className="block text-[10px] text-ink-500">{subtitle}</span>
          </span>
        </Link>
      </div>

      <nav className="flex-1 overflow-y-auto px-3" aria-label={navLabel}>
        <DashboardNav items={items} />
      </nav>

      {children}

      <div className="border-t border-ink-100 p-3 dark:border-ink-800">
        <div className="flex items-center gap-2.5 rounded-xl p-2 sidebar-collapsed:justify-center" title={account.name}>
          {account.avatar}
          <div className="min-w-0 flex-1 sidebar-collapsed:sr-only">
            <p className="truncate text-sm font-semibold">{account.name}</p>
            {account.detail}
          </div>
        </div>
        <div className="mt-1 flex items-center gap-1 sidebar-collapsed:flex-col">
          <SignOutButton />
          <ThemeToggle />
          <SidebarToggle controls={SIDEBAR_ID} />
        </div>
        {link && (
          <Link
            href={link.href}
            title={link.label}
            className={cn(
              'mt-1 flex items-center rounded-xl px-3 py-2 text-xs font-medium text-ink-500 transition-colors sidebar-collapsed:justify-center sidebar-collapsed:px-0',
              link.className
            )}
          >
            <span className="sidebar-collapsed:sr-only">{link.label} →</span>
            <Globe className="hidden size-4 sidebar-collapsed:block" aria-hidden="true" />
          </Link>
        )}
      </div>
    </aside>
  )
}
