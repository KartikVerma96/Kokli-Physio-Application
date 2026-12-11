'use client'

/**
 * /signup, for someone who is already signed in.
 *
 * The session cookie spans kokli.in and every clinic (auth.config.js), so a
 * clinic owner who comes back to kokli.in and presses "Start free trial" is
 * still signed in. This page used to send them to their own clinic without a
 * word, which looked like the button was broken. It now says who is signed in,
 * and offers both ways on: back to their clinic, or sign out and sign up anew.
 *
 * Signing out returns here, with the plan they picked still selected.
 */

import { useState } from 'react'
import { signOut } from 'next-auth/react'
import { ArrowRight, LogOut, UserCheck } from 'lucide-react'
import Button from '@/components/ui/Button'

export default function SignedInNotice({ name, placeName, homeHref, homeLabel, backTo }) {
  const [leaving, setLeaving] = useState(false)

  return (
    <div className="container-page pt-39 pb-20 lg:pt-41">
      <div className="mx-auto max-w-xl text-center">
        <span className="mx-auto grid size-14 place-items-center rounded-2xl bg-brand-50 text-brand-600 dark:bg-brand-950/60 dark:text-brand-300">
          <UserCheck className="size-7" aria-hidden="true" />
        </span>

        <h1 className="mt-6 text-3xl font-bold">You&apos;re already signed in</h1>
        <p className="mt-3 text-ink-600 dark:text-ink-400">
          You&apos;re signed in as <strong className="text-ink-900 dark:text-white">{name}</strong>
          {placeName && (
            <>
              {' '}at <strong className="text-ink-900 dark:text-white">{placeName}</strong>
            </>
          )}
          . To create a new clinic, sign out first — you&apos;ll come straight back to this form.
        </p>

        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Button href={homeHref} size="lg">
            {homeLabel}
            <ArrowRight className="size-4" aria-hidden="true" />
          </Button>
          <Button
            variant="secondary"
            size="lg"
            loading={leaving}
            onClick={() => {
              setLeaving(true)
              signOut({ callbackUrl: backTo })
            }}
          >
            {/* "Sign out", the word every other menu uses for it — and short,
                because Button does not wrap: "Sign out and create a new clinic"
                ran past the edge of a 360px phone. The text above says why. */}
            {!leaving && <LogOut className="size-4" aria-hidden="true" />}
            Sign out
          </Button>
        </div>
      </div>
    </div>
  )
}
