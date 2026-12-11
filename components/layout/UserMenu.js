'use client'

/**
 * ============================================================================
 *  USER MENU — the signed-in account dropdown, in both headers
 * ============================================================================
 *  One menu for the two sites: a clinic's (components/layout/Navbar.js) and
 *  Kokli's own (app/(platform)/layout.js, through PlatformAccount). It lived in
 *  Navbar.js until kokli.in needed it too — kokli.in kept showing "Sign in" to
 *  someone who was signed in, because its header never looked at the session.
 *
 *  `homeHref` is where the user's own pages are, said in full by the caller:
 *  "/admin" on their clinic's site, "https://<slug>.kokli.in/admin" from
 *  kokli.in. A patient's extra links are built from it, so they point at the
 *  clinic from either site.
 *
 *  The caller owns `open`, so it can also close the menu on Escape or when
 *  another menu opens.
 * ============================================================================
 */

import { useEffect, useRef } from 'react'
import Link from 'next/link'
import { signOut } from 'next-auth/react'
import { ChevronDown, LayoutDashboard, CalendarCheck, LogOut, User, Shield } from 'lucide-react'
import { cn, initials } from '@/lib/utils'

export default function UserMenu({ user, open, setOpen, homeHref }) {
  const ref = useRef(null)

  // Close when the user clicks anywhere outside the menu. This is the standard
  // dropdown pattern: listen on the document, and check whether the click
  // landed inside our own subtree.
  useEffect(() => {
    if (!open) return
    const onClick = (event) => {
      if (ref.current && !ref.current.contains(event.target)) setOpen(false)
    }
    document.addEventListener('mousedown', onClick)
    return () => document.removeEventListener('mousedown', onClick)
  }, [open, setOpen])

  const staff = ['admin', 'physio'].includes(user.role)
  // Only kokli.in's header ever shows the platform owner: a clinic's header
  // passes no user who is not of that clinic (components/layout/Header.js).
  const owner = user.role === 'platform'

  return (
    <div className="relative" ref={ref}>
      <button
        type="button"
        onClick={() => setOpen(!open)}
        className="flex items-center gap-2 rounded-xl p-1 pr-2 transition-colors hover:bg-brand-50 dark:hover:bg-brand-500/10"
        aria-expanded={open}
        aria-haspopup="menu"
        // The button shows only a picture (alt="") and a chevron, so without
        // this a screen reader announced it as just "button".
        aria-label="Account menu"
      >
        {user.image ? (
          /* A plain <img>, not next/image. Google avatar URLs are on an external
             domain, which next/image would require whitelisting in next.config.mjs
             — and for a 32px avatar the optimisation is not worth the configuration.

             Note the disable comment has to sit on the line IMMEDIATELY before the
             element. Put an explanation between them and the directive applies to
             the comment instead, which is a genuinely confusing five minutes. */
          // eslint-disable-next-line @next/next/no-img-element
          <img src={user.image} alt="" className="size-8 rounded-full object-cover" />
        ) : (
          <span className="grid size-8 place-items-center rounded-full bg-brand-100 text-xs font-bold text-brand-700 dark:bg-brand-500/20 dark:text-brand-200">
            {initials(user.name)}
          </span>
        )}
        <ChevronDown className={cn('size-3.5 text-ink-400 transition-transform', open && 'rotate-180')} aria-hidden="true" />
      </button>

      {open && (
        <div role="menu" className="card absolute right-0 top-full mt-2 w-60 animate-fade-up overflow-hidden p-1.5 shadow-float">
          <div className="border-b border-ink-100 px-3 py-2.5 dark:border-ink-800">
            <p className="truncate text-sm font-bold">{user.name}</p>
            <p className="truncate text-xs text-ink-500">{user.email}</p>
            {staff && (
              <span className="mt-1.5 inline-flex items-center gap-1 rounded-full bg-brand-50 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wide text-brand-700 dark:bg-brand-500/15 dark:text-brand-200">
                <Shield className="size-2.5" aria-hidden="true" />
                {user.role}
              </span>
            )}
          </div>

          <div className="py-1">
            <MenuLink href={homeHref} icon={LayoutDashboard}>
              {owner ? 'Platform admin' : staff ? 'Admin panel' : 'My dashboard'}
            </MenuLink>
            {user.role === 'patient' && (
              <>
                {/* From homeHref, not "/dashboard/…": on kokli.in a bare path
                    would point at kokli.in, which has no patient pages. */}
                <MenuLink href={`${homeHref}/appointments`} icon={CalendarCheck}>My appointments</MenuLink>
                <MenuLink href={`${homeHref}/profile`} icon={User}>Profile & history</MenuLink>
              </>
            )}
          </div>

          <div className="border-t border-ink-100 pt-1 dark:border-ink-800">
            <button
              type="button"
              role="menuitem"
              onClick={() => signOut({ callbackUrl: '/' })}
              className="flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left text-sm font-medium text-red-600 transition-colors hover:bg-red-50 dark:hover:bg-red-950/40"
            >
              <LogOut className="size-4" aria-hidden="true" />
              Sign out
            </button>
          </div>
        </div>
      )}
    </div>
  )
}

function MenuLink({ href, icon: LinkIcon, children }) {
  return (
    <Link
      href={href}
      role="menuitem"
      className="flex items-center gap-2.5 rounded-xl px-3 py-2 text-sm font-medium text-ink-700 transition-colors hover:bg-brand-50/70 dark:text-ink-200 dark:hover:bg-brand-500/10"
    >
      <LinkIcon className="size-4 text-ink-400" aria-hidden="true" />
      {children}
    </Link>
  )
}
