import { NextResponse } from 'next/server'
import { auth } from '@/lib/auth'
import { getCurrentClinic } from '@/lib/tenant'
import { queryOne } from '@/lib/db'
import { verifySubscriptionSignature, isBillingDemoMode } from '@/lib/platformBilling'
import { recordPayment } from '@/lib/subscriptionChanges'
import { platform } from '@/config/platform'
import { sendEmailInBackground } from '@/lib/email'
import { subscriptionReceipt } from '@/lib/emailTemplates'

/**
 * ============================================================================
 *  POST /api/billing/verify — the mandate was authorised
 * ============================================================================
 *
 *  Razorpay Checkout has told the BROWSER the subscription mandate is set up.
 *  The browser now tells us, and this decides whether to believe it.
 *
 *  Everything the browser sends can be forged, so the signature is the proof:
 *  an HMAC of `payment_id|subscription_id` keyed with the platform secret, which
 *  only Razorpay and this server know.
 *
 *  NOTE THE ARGUMENT ORDER — payment FIRST for subscriptions, the opposite of
 *  one-off orders. See the comment in lib/platformBilling.js.
 *
 *  AND A SECOND PATH: THE WEBHOOK
 *  ------------------------------
 *  This route only runs if the browser survives long enough to call it.
 *  /api/billing/webhook receives the same news from Razorpay server-to-server
 *  and activates the subscription even if the browser never returns. Both are
 *  written to be safely repeatable, so it does not matter which arrives first —
 *  or if both do.
 * ============================================================================
 */

export async function POST(request) {
  const clinic = await getCurrentClinic()
  if (!clinic) return NextResponse.json({ error: 'Unknown clinic' }, { status: 404 })

  const session = await auth()
  if (!session?.user) return NextResponse.json({ error: 'Please sign in.' }, { status: 401 })
  if (session.user.role !== 'admin' || Number(session.user.clinicId) !== Number(clinic.id)) {
    return NextResponse.json({ error: 'Not allowed.' }, { status: 403 })
  }

  let body
  try {
    body = await request.json()
  } catch {
    return NextResponse.json({ error: 'Expected a JSON body' }, { status: 400 })
  }

  const {
    razorpay_subscription_id: subscriptionId,
    razorpay_payment_id: paymentId,
    razorpay_signature: signature,
  } = body

  if (!subscriptionId || !paymentId || !signature) {
    return NextResponse.json({ error: 'Incomplete confirmation.' }, { status: 422 })
  }

  /* ------------------------------------------------------- 1. is it ours? */
  // The subscription must be the one WE created for THIS clinic. Without this a
  // valid signature from another clinic's cheaper subscription could be replayed
  // here.
  const subscription = await queryOne(
    `SELECT s.*, p.name AS plan_name, p.code AS plan_code
       FROM subscriptions s
       JOIN plans p ON p.id = s.plan_id
      WHERE s.clinic_id = ? AND s.razorpay_subscription_id = ?`,
    [clinic.id, subscriptionId]
  )

  if (!subscription) {
    return NextResponse.json(
      { error: 'That subscription does not belong to this clinic.' },
      { status: 400 }
    )
  }

  // Already handled — by the webhook, or by a refresh. Idempotent by design.
  if (subscription.status === 'active') {
    return NextResponse.json({ ok: true, alreadyActive: true })
  }

  /* --------------------------------------------------- 2. the signature */
  if (!verifySubscriptionSignature({ subscriptionId, paymentId, signature })) {
    console.error(`[billing/verify] BAD SIGNATURE for clinic ${clinic.id}`)
    return NextResponse.json(
      { error: 'We could not verify that payment. Please contact support.' },
      { status: 400 }
    )
  }

  /* ------------------------------------------------- 3. record the payment */
  // Which plan the clinic is on now, what happens to the one this replaces, and
  // whether it was already recorded (the webhook may have been first) — all
  // decided in lib/subscriptionChanges.js, the same way for every caller.
  try {
    const result = await recordPayment({
      subscriptionId: subscription.id,
      paymentId,
      source: 'verify',
    })

    if (result.outcome === 'duplicate') {
      return NextResponse.json({ ok: true, alreadyActive: true })
    }

    if (result.outcome === 'orphan') {
      // Paid on a checkout that another, already PAID plan had replaced. It is
      // cancelled at Razorpay and reported to you for a refund.
      return NextResponse.json(
        {
          error:
            'That checkout had already been closed, so this payment was not applied and the ' +
            `subscription has been stopped. Email ${platform.supportEmail} and we will refund it.`,
        },
        { status: 409 }
      )
    }

    if (result.outcome !== 'activated' && result.outcome !== 'renewed') {
      throw new Error(`recordPayment returned ${result.outcome}`)
    }

    // The receipt, after the commit and without blocking the response.
    if (session.user.email) {
      sendEmailInBackground({
        to: session.user.email,
        ...subscriptionReceipt({
          clinic,
          planName: subscription.plan_name,
          amountPaise: result.invoice.amount,
          taxPaise: result.invoice.tax,
          invoiceNumber: result.invoice.number,
          periodEnd: null,
        }),
      })
    }

    return NextResponse.json({
      ok: true,
      planName: subscription.plan_name,
      demoMode: isBillingDemoMode(),
    })
  } catch (error) {
    console.error('[billing/verify]', error)
    return NextResponse.json(
      { error: 'Your payment went through but we could not record it. Please contact support.' },
      { status: 500 }
    )
  }
}
