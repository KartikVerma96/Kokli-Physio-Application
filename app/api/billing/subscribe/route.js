import { NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { getCurrentClinic } from '@/lib/tenant'
import { query, queryOne } from '@/lib/db'
import { getPlanByCode } from '@/lib/queries'
import {
  ensureRazorpayPlan,
  createPlatformSubscription,
  platformPublicKeyId,
  isBillingDemoMode,
  demoPaymentIdFor,
} from '@/lib/platformBilling'
import { platform } from '@/config/platform'
import { clearCheckouts } from '@/lib/subscriptionChanges'

/**
 * ============================================================================
 *  POST /api/billing/subscribe — a clinic starts paying you
 * ============================================================================
 *
 *  Called from /admin/billing when a clinic picks a plan. It returns everything
 *  the browser needs to open Razorpay's subscription checkout, where the clinic
 *  authorises a recurring mandate.
 *
 *  THE AMOUNT IS NEVER TAKEN FROM THE REQUEST
 *  ------------------------------------------
 *  The body carries a plan CODE — 'professional' — and the price is looked up
 *  from the `plans` table. Exactly the same rule as patient bookings: send an
 *  identifier, look the price up. A body that could name its own price is a body
 *  that will eventually name ₹1.
 *
 *  ONLY THE OWNER MAY SUBSCRIBE
 *  ----------------------------
 *  Role 'admin' of this clinic, and nobody else. A physiotherapist should not be
 *  able to commit the practice to a monthly payment, and a patient obviously not.
 * ============================================================================
 */

export async function POST(request) {
  /* ------------------------------------------------------------- 1. who */
  const clinic = await getCurrentClinic()
  if (!clinic) return NextResponse.json({ error: 'Unknown clinic' }, { status: 404 })

  const session = await auth()
  if (!session?.user) {
    return NextResponse.json({ error: 'Please sign in.' }, { status: 401 })
  }
  if (session.user.role !== 'admin' || Number(session.user.clinicId) !== Number(clinic.id)) {
    return NextResponse.json(
      { error: 'Only the clinic administrator can change the subscription.' },
      { status: 403 }
    )
  }

  /* ------------------------------------------------------------ 2. plan */
  let planCode
  try {
    planCode = String((await request.json())?.planCode || '')
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 })
  }

  const plan = await getPlanByCode(planCode)
  if (!plan || !plan.is_active) {
    return NextResponse.json({ error: 'That plan is not available.' }, { status: 404 })
  }

  // Paying for the plan they are already on would replace it with itself and
  // charge a second full month on top of the one running. The page disables
  // that button; this is the same rule for a stale tab or a direct request.
  // (A past_due clinic MAY take its own plan again: that is how it pays with a
  // different method.)
  const current = await queryOne(
    `SELECT plan_id FROM subscriptions WHERE clinic_id = ? AND status = 'active' LIMIT 1`,
    [clinic.id]
  )
  if (current && Number(current.plan_id) === Number(plan.id)) {
    return NextResponse.json({ error: 'You are already on this plan.' }, { status: 409 })
  }

  try {
    /* -------------------------------------------- 3. the Razorpay plan */
    /**
     * Created lazily and cached on the row.
     *
     * Razorpay plans are immutable, so the cached id is only valid while the
     * price is unchanged. `razorpay_plan_id` is cleared whenever a price is
     * edited in the platform admin, which makes the next subscribe create a
     * fresh one — and leaves existing subscribers on the old plan at the old
     * price, which is what they agreed to.
     */
    /**
     * A DEMO id is never valid against real Razorpay.
     *
     * ensureRazorpayPlan() returns `plan_demo_<code>_<paise>` while billing is in
     * demo mode, and that id gets cached on the row like any other. The moment real
     * keys are configured, the cache is poison: Razorpay answers "The ID provided
     * is invalid or could not be found", every subscribe attempt 500s, and nothing
     * in the message points at a stale row in the plans table.
     *
     * This is not hypothetical — it happened the first time real test keys were
     * added, and the error gave no clue. Treating a demo id as absent means the
     * switch from demo to live, and from test keys to live keys, simply works.
     */
    const cachedId = plan.razorpay_plan_id
    const cacheIsUsable =
      cachedId && (isBillingDemoMode() ? cachedId.startsWith('plan_demo_') : !cachedId.startsWith('plan_demo_'))

    let razorpayPlanId = cacheIsUsable ? cachedId : null
    if (!razorpayPlanId) {
      razorpayPlanId = await ensureRazorpayPlan(plan)
      await query('UPDATE plans SET razorpay_plan_id = ? WHERE id = ?', [razorpayPlanId, plan.id])
    }

    /* --------------------------------- 4. checkouts opened before this one */
    /**
     * Settle them first. One may have been paid while nobody told us — the
     * browser died after checkout and no webhook came — and then the clinic is
     * already on that plan and must not be charged for another. The rest are
     * cancelled at Razorpay, so a checkout window left open in another tab
     * cannot be paid after this one. See lib/subscriptionChanges.js.
     */
    const earlier = await clearCheckouts(clinic.id, 'Replaced by a newer checkout')
    if (earlier === 'paid') {
      return NextResponse.json(
        {
          error: 'Your earlier payment went through, and that plan is now active. Refresh the page to see it.',
          alreadyPaid: true,
        },
        { status: 409 }
      )
    }
    if (earlier === 'processing') {
      return NextResponse.json(
        { error: 'Your last payment is still being processed. Please try again in a few minutes.' },
        { status: 409 }
      )
    }

    /* ------------------------------------------- 5. the subscription */
    const rzpSubscription = await createPlatformSubscription({
      clinic,
      plan,
      razorpayPlanId,
    })

    /**
     * Recorded as 'pending': a checkout, not yet a plan.
     *
     * Nothing about the clinic changes until it is paid. Its trial keeps
     * running, or its current plan stays in force; a closed checkout window
     * costs nothing. When the payment is confirmed (/api/billing/verify, the
     * charged webhook, or the nightly sweep), recordPayment() makes this row
     * the live one, closes the one it replaces and cancels that at Razorpay.
     *
     * The previous version closed the current row HERE, before any payment: a
     * paying clinic that opened "Change your plan" and closed it was left on an
     * unpaid row — read-only — and the old Razorpay subscription, never
     * cancelled, went on charging beside the new one.
     *
     * Paying ends a trial: there is no start_at, so Razorpay charges the first
     * month at checkout and the paid month starts that day. The billing page
     * says so above the plans. Keeping the unused days instead would mean
     * start_at = the trial's end and a mandate authorised at Razorpay for weeks;
     * choosing again, cancelling, extending the trial, or a browser that dies
     * after checkout would each have to cancel it THERE too, and the gap between
     * the trial ending and the charge webhook must not read as a failed payment.
     * Not worth it before launch.
     */
    await query(
      `INSERT INTO subscriptions
         (clinic_id, plan_id, status, razorpay_subscription_id, price_paise, billing_period)
       VALUES (?, ?, 'pending', ?, ?, ?)`,
      [clinic.id, plan.id, rzpSubscription.id, plan.price_paise, plan.billing_period]
    )

    return NextResponse.json({
      ok: true,
      subscriptionId: rzpSubscription.id,
      razorpayKeyId: platformPublicKeyId(),
      demoMode: isBillingDemoMode(),
      // In demo mode there is no real payment, so we mint the stand-in id HERE
      // rather than in the browser. Two reasons: a client-generated id is not
      // something a payment record should ever trust, and deriving it from the
      // subscription id keeps it stable — replaying the same demo confirmation
      // hits the idempotency check in /verify instead of raising a second invoice.
      demoPaymentId: isBillingDemoMode() ? demoPaymentIdFor(rzpSubscription.id) : null,
      planName: plan.name,
      amountPaise: plan.price_paise,
      platformName: platform.name,
      prefill: {
        name: session.user.name,
        email: session.user.email,
        contact: session.user.phone || '',
      },
    })
  } catch (error) {
    console.error('[billing/subscribe]', error)
    return NextResponse.json(
      { error: 'Could not start the subscription. Please try again.' },
      { status: 500 }
    )
  }
}
