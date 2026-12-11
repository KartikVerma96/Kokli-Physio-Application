'use client'

/**
 * The account menu in kokli.in's header, for someone who is signed in.
 *
 * The menu itself is components/layout/UserMenu.js, the same one a clinic's
 * header shows. It leaves `open` to its caller; on a clinic's site that is the
 * Navbar, which closes every menu together. Kokli's header has no other menu,
 * so this holds the one flag, and closes it on Escape as the Navbar does.
 */

import { useEffect, useState } from 'react'
import UserMenu from '@/components/layout/UserMenu'

export default function PlatformAccount({ user, homeHref }) {
  const [open, setOpen] = useState(false)

  useEffect(() => {
    if (!open) return
    const onKey = (e) => {
      if (e.key === 'Escape') setOpen(false)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open])

  return <UserMenu user={user} open={open} setOpen={setOpen} homeHref={homeHref} />
}
