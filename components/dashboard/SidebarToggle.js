'use client'

/**
 * Folds the signed-in sidebar to an icon rail, and back.
 *
 * Built exactly like ThemeToggle.js, on purpose. The state is a class on
 * <html> (`sidebar-collapsed`), not React state: the inline script in
 * app/layout.js applies it from localStorage before the first paint, so a
 * folded sidebar never opens wide and snaps shut on the next page, and every
 * part of the sidebar can respond to it in CSS through the `sidebar-collapsed:`
 * variant (app/globals.css) — including the server-rendered parts, which could
 * never read React state.
 *
 * This button only flips the class and remembers the choice. Reading it back
 * goes through useSyncExternalStore; see ThemeToggle.js for why.
 */

import { useSyncExternalStore } from 'react'
import { PanelLeftClose, PanelLeftOpen } from 'lucide-react'

const COLLAPSED = 'sidebar-collapsed'

/** Watch the class attribute on <html> for changes. */
function subscribe(onChange) {
  const observer = new MutationObserver(onChange)
  observer.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] })
  return () => observer.disconnect()
}

const getSnapshot = () => document.documentElement.classList.contains(COLLAPSED)

// On the server there is no <html> to read, so it renders open. The inline
// script has already applied the real state by the time anyone sees the page.
const getServerSnapshot = () => false

export default function SidebarToggle({ controls }) {
  const collapsed = useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot)

  function toggle() {
    const next = !document.documentElement.classList.contains(COLLAPSED)
    document.documentElement.classList.toggle(COLLAPSED, next)
    // Read by the inline script in app/layout.js on the next page load.
    localStorage.setItem('sidebar', next ? 'collapsed' : 'expanded')
  }

  const label = collapsed ? 'Expand sidebar' : 'Collapse sidebar'

  return (
    <button
      type="button"
      onClick={toggle}
      aria-controls={controls}
      aria-expanded={!collapsed}
      aria-label={label}
      title={label}
      className="grid size-10 shrink-0 place-items-center rounded-xl text-ink-600 transition-colors hover:bg-brand-50 dark:text-ink-300 dark:hover:bg-brand-500/10"
    >
      {collapsed ? (
        <PanelLeftOpen className="size-4.5" aria-hidden="true" />
      ) : (
        <PanelLeftClose className="size-4.5" aria-hidden="true" />
      )}
    </button>
  )
}
