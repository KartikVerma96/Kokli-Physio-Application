import { auth } from '@/lib/auth'
import { accountHome } from '@/lib/guards'
import { getPublicPlans } from '@/lib/queries'
import { getClinicBySlug } from '@/lib/tenant'
import { buildMetadata } from '@/lib/seo'
import { platform } from '@/config/platform'
import SignupForm from './SignupForm'
import SignedInNotice from './SignedInNotice'

/**
 * ============================================================================
 *  CREATE YOUR CLINIC  →  kokli.local/signup
 * ============================================================================
 *  The server shell: loads the plans and hands them to the form.
 *
 *  ?plan=professional arrives from the pricing page, so the plan someone clicked
 *  is already selected when they get here. Small thing, but re-choosing a plan
 *  you just chose is exactly the kind of friction that loses signups.
 * ============================================================================
 */

export const metadata = buildMetadata({
  title: 'Create your clinic',
  description: `Set up your physiotherapy clinic on ${platform.name}. Free 30-day trial, no card required.`,
  path: '/signup',
  noIndex: true,
})

export const dynamic = 'force-dynamic'

export default async function SignupPage({ searchParams }) {
  const params = await searchParams
  const requested = typeof params?.plan === 'string' ? params.plan : null

  // Already signed in? Say so, rather than sending them to their own clinic
  // without a word (which is what redirectIfSignedIn did here). They can go
  // there, or sign out and come back to this form. See SignedInNotice.js.
  const session = await auth()
  const home = accountHome(session?.user)
  if (home) {
    const user = session.user
    const clinic = user.clinicSlug ? await getClinicBySlug(user.clinicSlug) : null
    const placeName = user.role === 'platform' ? `${platform.name} (platform account)` : clinic?.name ?? null

    return (
      <SignedInNotice
        name={user.name || user.email}
        placeName={placeName}
        homeHref={home}
        // Fixed and short: the button does not wrap, and a clinic's name can be
        // long enough to push it past a phone's edge. The text above names it.
        homeLabel={user.role === 'platform' ? 'Go to Platform admin' : 'Go to my clinic'}
        backTo={requested ? `/signup?plan=${encodeURIComponent(requested)}` : '/signup'}
      />
    )
  }

  const plans = await getPublicPlans()
  const selected = plans.find((p) => p.code === requested) || plans[0] || null

  return (
    <SignupForm
      plans={plans.map((p) => ({
        code: p.code,
        name: p.name,
        pricePaise: p.price_paise,
        trialDays: p.trial_days,
        videoEnabled: Boolean(p.video_enabled),
        maxPhysios: p.max_physios,
      }))}
      selectedPlan={selected?.code ?? null}
      platformDomain={platform.domain}
    />
  )
}
