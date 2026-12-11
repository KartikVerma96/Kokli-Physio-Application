import { NextResponse } from 'next/server'
import { query, queryOne, transaction } from '@/lib/db'
import { verifyPlatformWebhook, invoiceNumber, gstOn } from '@/lib/platformBilling'
import { recordPayment } from '@/lib/subscriptionChanges'
import { reportError } from '@/lib/errorLog'
import { platform } from '@/config/platform'
import { sendEmailInBackground } from '@/lib/email'
import { subscriptionReceipt, subscriptionPaymentFailed } from '@/lib/emailTemplates'

/**
 * ============================================================================
 *  POST /api/billing/webhook — Razorpay tells YOU about a subscription
 * ============================================================================
 *
 *  This is how recurring revenue actually arrives. Nobody is sitting at a
 *  browser when a mandate is debited on the 14th of next month — Razorpay
 *  charges the card and posts here.
 *
 *  IT LIVES ON THE PLATFORM DOMAIN, NOT A CLINIC SUBDOMAIN
 *  -------------------------------------------------------
 *  Unlike /api/payments/webhook, which is per-clinic and verified with that
 *  clinic's secret, this one is YOUR account and YOUR single secret. The clinic
 *  is identified from `notes.clinic_id`, which was stamped on the subscription
 *  when it was created.
 *
 *  Register it once: Razorpay Dashboard → Settings → Webhooks →
 *  https://yourdomain.com/api/billing/webhook, subscribing to
 *  subscription.charged, subscription.pending, subscription.halted,
 *  subscription.cancelled and subscription.completed.
 *
 *  IDEMPOTENCY IS NOT OPTIONAL
 *  ---------------------------
 *  Razorpay retries until it gets a 2xx and may deliver the same event twice
 *  even after success. Every handler below checks state before writing, so
 *  processing an event five times produces the same result as processing it
 *  once — otherwise a retried charge would raise five invoices.
 * ============================================================================
 */

export async function POST(request) {
  // The RAW body. Parsing to JSON and re-stringifying reorders keys and changes
  // whitespace, and the signature then never matches. This is the number one
  // cause of "my webhook signature is always invalid".
  const rawBody = await request.text()
  const signature = request.headers.get('x-razorpay-signature')

  if (!verifyPlatformWebhook({ rawBody, signature })) {
    // 400, not 500. A 5xx tells Razorpay to retry, and there is no point
    // retrying something that will never verify.
    console.error('[billing/webhook] signature verification failed')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 })
  }

  let event
  try {
    event = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Malformed JSON' }, { status: 400 })
  }

  try {
    switch (event.event) {
      case 'subscription.charged':
        await handleCharged(event)
        break
      case 'subscription.halted':
      case 'subscription.pending':
        await handleFailed(event)
        break
      case 'subscription.cancelled':
      case 'subscription.completed':
        await handleCancelled(event)
        break
      default:
        // Unknown events get a 200 — Razorpay adds new types, and an error would
        // make it retry something we will never handle.
        break
    }
    return NextResponse.json({ ok: true })
  } catch (error) {
    // A genuine 500 is correct here: something broke on our side and we DO want
    // the retry.
    console.error('[billing/webhook] handler error:', error)
    return NextResponse.json({ error: 'Handler failed' }, { status: 500 })
  }
}

/** Find our subscription row from the Razorpay id in the event. */
async function findSubscription(event) {
  const entity = event.payload?.subscription?.entity
  if (!entity?.id) return null

  return queryOne(
    `SELECT s.*, c.slug AS clinic_slug, c.name AS clinic_name, c.phone AS clinic_phone,
            p.name AS plan_name, owner.email AS owner_email
       FROM subscriptions s
       JOIN clinics c ON c.id = s.clinic_id
       JOIN plans p ON p.id = s.plan_id
       LEFT JOIN users owner ON owner.id = c.owner_user_id
      WHERE s.razorpay_subscription_id = ?`,
    [entity.id]
  )
}

/* ========================================================================== */
/*  CHARGED — the money arrived                                               */
/* ========================================================================== */

async function handleCharged(event) {
  const subscription = await findSubscription(event)
  if (!subscription) {
    // Usually means the webhook is pointed at the wrong environment — test keys
    // hitting production, or the reverse. Worth logging loudly.
    console.warn('[billing/webhook] charge for an unknown subscription')
    // Money was taken on a subscription we hold no row for — for instance a
    // checkout from before migration 010 that was let go of. It cannot be
    // applied to anything, so somebody has to look, and maybe refund it.
    const payment = event.payload?.payment?.entity
    if (payment?.id) {
      await reportError({
        error: new Error(
          `CHECK FOR A REFUND: payment ${payment.id} of ${payment.amount ?? '?'} paise was charged on ` +
            `subscription ${event.payload?.subscription?.entity?.id}, which no clinic here has. ` +
            'If it belongs to this platform, refund it at Razorpay.'
        ),
        route: 'billing:webhook',
      })
    }
    return
  }

  const payment = event.payload?.payment?.entity
  const entity = event.payload.subscription.entity
  const periodEnd = entity.current_end ? new Date(entity.current_end * 1000) : null

  // First payment of a checkout, a renewal, one already recorded by
  // /api/billing/verify, or a charge on a plan that was replaced — all decided
  // in lib/subscriptionChanges.js, the same way verify decides them.
  const result = await recordPayment({
    subscriptionId: subscription.id,
    paymentId: payment?.id ?? null,
    amountPaise: payment?.amount ?? null,
    periodEnd,
    source: 'webhook',
  })

  if (result.outcome !== 'activated' && result.outcome !== 'renewed') {
    console.log(`[billing/webhook] ${subscription.clinic_slug}: charge ${result.outcome}`)
    return
  }

  console.log(`[billing/webhook] ${subscription.clinic_slug} charged (${result.outcome})`)

  // The receipt. Sent after the transaction, so it can only describe something
  // that really happened.
  if (subscription.owner_email) {
    sendEmailInBackground({
      to: subscription.owner_email,
      ...subscriptionReceipt({
        clinic: { name: subscription.clinic_name, slug: subscription.clinic_slug },
        planName: subscription.plan_name,
        amountPaise: result.invoice.amount,
        taxPaise: result.invoice.tax,
        invoiceNumber: result.invoice.number,
        periodEnd: periodEnd ?? null,
      }),
    })
  }
}

/* ========================================================================== */
/*  FAILED — the mandate could not be debited                                 */
/* ========================================================================== */

async function handleFailed(event) {
  const subscription = await findSubscription(event)
  if (!subscription) return

  const payment = event.payload?.payment?.entity
  const eventAt = Number(event.created_at) || null
  const year = new Date().getFullYear()

  /**
   * Once per lapse, not once per event.
   *
   * One failed charge arrives as subscription.pending (Razorpay is retrying)
   * and later subscription.halted (it gave up), and either may be delivered
   * twice, or together. Each used to raise its own failed invoice and its own
   * "payment failed" email. Now the first one since the current paid period
   * began does that, and the rest only keep the status right. Deciding by
   * "already past_due" instead would skip the email altogether whenever the
   * nightly sweep had marked the clinic past due before the webhook came.
   */
  const firstNotice = await transaction(async (tx) => {
    // Locked first, so a delivery that waits here then reads what the other
    // one committed (the reads below are the transaction's first plain reads).
    const [[row]] = await tx.execute('SELECT status FROM subscriptions WHERE id = ? FOR UPDATE', [subscription.id])

    // Only the plan the clinic is on can fail to renew. A replaced plan or an
    // unfinished checkout has nothing to tell them.
    if (!row || !['active', 'past_due'].includes(row.status)) return false

    // A failure from BEFORE the current paid period — a late delivery of one
    // that a later successful charge already put right — changes nothing.
    if (eventAt) {
      const [[stale]] = await tx.execute(
        'SELECT id FROM subscriptions WHERE id = ? AND current_period_start > FROM_UNIXTIME(?)',
        [subscription.id, eventAt]
      )
      if (stale) return false
    }

    /**
     * past_due, not read_only. The clinic keeps working through the grace period.
     *
     * A halted mandate is usually an expired card or a bank's fraud check, not a
     * decision to leave — and cutting off a clinic's bookings the same morning
     * harms their patients, not just them. `grace_ends_at` is stamped once so the
     * countdown is a fixed date rather than sliding forward on every retry.
     */
    await tx.execute(
      `UPDATE subscriptions
          SET status = 'past_due',
              grace_ends_at = COALESCE(grace_ends_at, DATE_ADD(NOW(), INTERVAL ? DAY))
        WHERE id = ?`,
      [platform.graceDays, subscription.id]
    )
    await tx.execute(
      `UPDATE clinics SET status = 'past_due' WHERE id = ? AND status = 'active'`,
      [subscription.clinic_id]
    )

    const [[told]] = await tx.execute(
      `SELECT i.id FROM platform_invoices i
         JOIN subscriptions s ON s.id = i.subscription_id
        WHERE s.id = ? AND i.status = 'failed'
          AND i.created_at >= COALESCE(s.current_period_start, s.created_at)
        LIMIT 1`,
      [subscription.id]
    )
    if (told) return false

    // Recorded as a failed invoice rather than silently dropped, so the clinic can
    // see what happened on their billing page and you can see it in your ledger.
    const [[{ n }]] = await tx.execute(
      'SELECT COUNT(*) AS n FROM platform_invoices WHERE YEAR(created_at) = ?',
      [year]
    )
    await tx.execute(
      `INSERT INTO platform_invoices
         (clinic_id, subscription_id, number, razorpay_payment_id,
          amount_paise, tax_paise, status, failure_reason)
       VALUES (?, ?, ?, ?, ?, ?, 'failed', ?)`,
      [
        subscription.clinic_id,
        subscription.id,
        invoiceNumber(year, n + 1),
        payment?.id ?? null,
        subscription.price_paise,
        gstOn(subscription.price_paise),
        String(payment?.error_description || 'The recurring payment could not be collected').slice(0, 500),
      ]
    )
    return true
  })

  if (!firstNotice) return

  console.warn(`[billing/webhook] ${subscription.clinic_slug} payment failed — grace period started`)

  /**
   * Tell them, today.
   *
   * This is the highest-value email the platform sends. A clinic whose card
   * quietly expired will not notice anything until bookings stop, and by then
   * they are annoyed at you rather than at their bank. One clear email inside the
   * grace period turns almost all of these back into paying customers.
   */
  if (subscription.owner_email) {
    sendEmailInBackground({
      to: subscription.owner_email,
      ...subscriptionPaymentFailed({
        clinic: { name: subscription.clinic_name, slug: subscription.clinic_slug },
        graceDays: platform.graceDays,
      }),
    })
  }
}

/* ========================================================================== */
/*  CANCELLED                                                                 */
/* ========================================================================== */

async function handleCancelled(event) {
  const subscription = await findSubscription(event)
  if (!subscription) return

  // Only the plan in force. A subscription we replaced or let go of ourselves
  // (lib/subscriptionChanges.js) is reported cancelled too — and its old
  // period end, already past, would otherwise make the clinic read-only.
  if (!['active', 'past_due'].includes(subscription.status)) return

  await query(
    `UPDATE subscriptions
        SET status = 'cancelled',
            cancelled_at = COALESCE(cancelled_at, NOW()),
            cancelled_by = COALESCE(cancelled_by, 'clinic'),
            cancel_reason = COALESCE(cancel_reason, 'Cancelled at Razorpay')
      WHERE id = ?`,
    [subscription.id]
  )

  /**
   * They keep working until the period they have already paid for runs out.
   *
   * The lifecycle derivation in lib/subscriptionLifecycle.js handles the rest:
   * once current_period_end passes with no live subscription, the clinic becomes
   * read_only on its own. Cutting them off the moment they click cancel would be
   * taking money for a service withdrawn early.
   */
  await query(
    `UPDATE clinics SET status = 'read_only'
      WHERE id = ? AND ? < NOW()`,
    [subscription.clinic_id, subscription.current_period_end]
  )

  console.log(`[billing/webhook] ${subscription.clinic_slug} cancelled`)
}
