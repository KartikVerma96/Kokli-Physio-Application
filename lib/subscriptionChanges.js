import { query, transaction } from '@/lib/db'
import {
  invoiceNumber,
  gstOn,
  isBillingDemoMode,
  fetchPlatformSubscription,
  endPlatformSubscription,
  platformSubscriptionPayments,
} from '@/lib/platformBilling'
import { reportError } from '@/lib/errorLog'

/**
 * ============================================================================
 *  SUBSCRIPTION CHANGES — what a confirmed payment means, decided in one place
 * ============================================================================
 *
 *  Three things learn that a clinic's subscription has been paid for:
 *
 *    /api/billing/verify    the browser, straight after checkout
 *    /api/billing/webhook   Razorpay, server to server (subscription.charged)
 *    the nightly sweep      asking Razorpay about checkouts nobody reported
 *
 *  They used to decide separately, and each got a different case wrong. Now
 *  each calls recordPayment(), and this file is the only place that answers
 *  "which subscription is the clinic on now, and what happens to the old one".
 *
 *  THE RULE THAT FIXES THE DOUBLE CHARGE
 *  -------------------------------------
 *  A checkout is a 'pending' row (/api/billing/subscribe). It is not live, so
 *  opening a checkout changes nothing: the clinic stays on its trial or its
 *  paid plan. Only when the new subscription is PAID does it become the live
 *  row — and the one it replaces is closed here AND cancelled at Razorpay, so
 *  two subscriptions never both charge.
 *
 *  Before this, opening "Change your plan" cancelled the paid row in our
 *  database at once (a paying clinic that closed the window was read-only),
 *  and the old Razorpay subscription was never cancelled at all.
 *
 *  AND THE ONE THAT CATCHES WHAT SLIPS THROUGH
 *  -------------------------------------------
 *  A payment on a subscription we have CANCELLED — a checkout that was closed,
 *  a plan that was replaced or cancelled — is never applied. It is stopped at
 *  Razorpay and reported, because that money has to go back.
 * ============================================================================
 */

const LIVE = ['trialing', 'active', 'past_due']
const HOUR = 3_600_000
const DAY = 24 * HOUR

/** How long ago a row was created. `dateStrings` gives local 'YYYY-MM-DD HH:MM:SS'. */
function ageMs(row) {
  return Date.now() - new Date(String(row.created_at).replace(' ', 'T')).getTime()
}

/**
 * A payment on one of our subscriptions has been confirmed. Record it.
 *
 *   subscriptionId   OUR row id (subscriptions.id)
 *   paymentId        Razorpay's payment id — what makes this repeatable
 *   amountPaise      what was paid; the row's price if not known
 *   periodEnd        Date the paid period runs to; a month/year if not known
 *   source           'verify' | 'webhook' | 'sweep', for the error log
 *
 * Returns `{ outcome, invoice?, row }`, outcome one of:
 *
 *   activated   this subscription is now the clinic's plan (from a trial, a
 *               checkout, or one that had lapsed)
 *   renewed     the clinic's current plan was charged for another period
 *   duplicate   this payment was already recorded — nothing done
 *   orphan      paid on a subscription we had cancelled (or on a lapsed one
 *               while the clinic is on another paid plan): not applied;
 *               cancelled at Razorpay and reported, because the money has to
 *               go back
 *   unknown     no such row
 */
export async function recordPayment({ subscriptionId, paymentId = null, amountPaise = null, periodEnd = null, source }) {
  let toEnd = []
  let result

  async function decide(tx) {
    toEnd = [] // the helper also retries this callback on a deadlock

    /**
     * EVERY read before the decision is a locking read, deliberately. Under
     * MySQL's default REPEATABLE READ a transaction's snapshot is fixed by its
     * first PLAIN read: had this first SELECT been one, a run that waited for
     * the lock below would still be reading from before the other run
     * committed — and would not see the invoice it had just written.
     */
    const [[owner]] = await tx.execute('SELECT clinic_id FROM subscriptions WHERE id = ? FOR UPDATE', [subscriptionId])
    if (!owner) return { outcome: 'unknown' }

    const [rows] = await tx.execute(
      'SELECT * FROM subscriptions WHERE clinic_id = ? ORDER BY id FOR UPDATE',
      [owner.clinic_id]
    )
    const row = rows.find((r) => Number(r.id) === Number(subscriptionId))
    if (!row) return { outcome: 'unknown' }

    if (paymentId) {
      const [[seen]] = await tx.execute(
        'SELECT number FROM platform_invoices WHERE razorpay_payment_id = ? LIMIT 1',
        [paymentId]
      )
      if (seen) return { outcome: 'duplicate', row, invoice: { number: seen.number } }
    }

    const live = rows.find((r) => LIVE.includes(r.status)) ?? null
    const isLive = live != null && Number(live.id) === Number(row.id)

    /* ------------------------------------------------------------- orphan */
    // Cancelled means somebody decided it must not charge: a checkout closed
    // for a newer one, a plan replaced, a clinic that cancelled. A LAPSED
    // subscription may come back by being paid — unless the clinic is already
    // on another paid plan, when honouring it would mean paying for two.
    if (
      !isLive &&
      (row.status === 'cancelled' ||
        (row.status === 'expired' &&
          live?.razorpay_subscription_id &&
          ['active', 'past_due'].includes(live.status)))
    ) {
      return { outcome: 'orphan', row }
    }

    if (!isLive) {
      /* ----------------------------------- the old plan makes way for this */
      if (live) {
        await tx.execute(
          `UPDATE subscriptions
              SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = 'clinic',
                  cancel_reason = 'Replaced by a new plan'
            WHERE id = ?`,
          [live.id]
        )
        if (live.razorpay_subscription_id && live.razorpay_subscription_id !== row.razorpay_subscription_id) {
          toEnd.push(live)
        }
      }

      /* -------------------- and nothing else of this clinic charges again */
      // Another checkout still open (a second tab) is no longer wanted, and a
      // lapsed subscription halted at Razorpay must not wake up beside this one.
      for (const other of rows) {
        if (Number(other.id) === Number(row.id) || other === live || !other.razorpay_subscription_id) continue
        if (other.razorpay_subscription_id === row.razorpay_subscription_id) continue
        if (other.status === 'pending') {
          await tx.execute(
            `UPDATE subscriptions
                SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = 'system',
                    cancel_reason = 'Another checkout was paid'
              WHERE id = ?`,
            [other.id]
          )
          toEnd.push(other)
        } else if (other.status === 'expired') {
          toEnd.push(other)
        }
      }
    }

    /* ----------------------------------------------- this one is the plan */
    const interval = row.billing_period === 'yearly' ? 'YEAR' : 'MONTH'
    // The plan already running, charged again (a renewal, or a failed charge
    // retried). A cancellation the clinic asked for stays on it; only a
    // subscription being brought back from not-live starts clean.
    const renewal = isLive && ['active', 'past_due'].includes(row.status)
    await tx.execute(
      `UPDATE subscriptions
          SET ${isLive ? '' : 'cancelled_at = NULL, cancelled_by = NULL, cancel_reason = NULL,'}
              status = 'active',
              trial_ends_at = NULL,
              grace_ends_at = NULL,
              current_period_start = NOW(),
              current_period_end = ${periodEnd ? '?' : `DATE_ADD(NOW(), INTERVAL 1 ${interval})`}
        WHERE id = ?`,
      periodEnd ? [periodEnd, row.id] : [row.id]
    )

    // A clinic that had lapsed comes back. Not one you suspended by hand: that
    // stays off until you switch it back on, whatever they pay.
    await tx.execute(
      `UPDATE clinics SET status = 'active'
        WHERE id = ? AND status IN ('trialing', 'past_due', 'read_only')`,
      [row.clinic_id]
    )

    /* ------------------------------------------------------- the invoice */
    // Numbered inside the transaction; the UNIQUE index on number is the backstop.
    const year = new Date().getFullYear()
    const [[{ n }]] = await tx.execute(
      'SELECT COUNT(*) AS n FROM platform_invoices WHERE YEAR(created_at) = ?',
      [year]
    )
    const amount = Number(amountPaise ?? row.price_paise)
    const invoice = { number: invoiceNumber(year, n + 1), amount, tax: gstOn(amount) }

    await tx.execute(
      `INSERT INTO platform_invoices
         (clinic_id, subscription_id, number, razorpay_payment_id,
          amount_paise, tax_paise, status, period_start, period_end, paid_at)
       VALUES (?, ?, ?, ?, ?, ?, 'paid', CURDATE(), ${periodEnd ? '?' : `DATE_ADD(CURDATE(), INTERVAL 1 ${interval})`}, NOW())`,
      periodEnd
        ? [row.clinic_id, row.id, invoice.number, paymentId, invoice.amount, invoice.tax, periodEnd]
        : [row.clinic_id, row.id, invoice.number, paymentId, invoice.amount, invoice.tax]
    )

    return { outcome: renewal ? 'renewed' : 'activated', row, invoice }
  }

  /**
   * Two deliveries of one payment (verify and the webhook together), or two
   * clinics numbering an invoice in the same instant, can meet on the UNIQUE
   * invoice number. Running again is the answer: the second run sees the
   * other's committed row and comes out 'duplicate', or takes the next number.
   */
  for (let attempt = 1; ; attempt++) {
    try {
      result = await transaction(decide)
      break
    } catch (error) {
      if (error?.code !== 'ER_DUP_ENTRY' || attempt >= 3) throw error
    }
  }

  /* ------------------------------------------- after the commit: Razorpay */
  if (result.outcome === 'orphan') {
    const { row } = result
    try {
      await endPlatformSubscription(row.razorpay_subscription_id)
    } catch (error) {
      await reportError({ error, route: `billing:${source}:end-orphan`, clinicId: row.clinic_id })
    }
    await reportError({
      error: new Error(
        `REFUND NEEDED: payment ${paymentId ?? '(unknown id)'} of ${amountPaise ?? row.price_paise} paise ` +
          `was taken on subscription ${row.razorpay_subscription_id}, which we had already ` +
          `${row.status === 'expired' ? 'let lapse' : 'cancelled'} (${row.cancel_reason ?? 'no reason recorded'}). ` +
          'It was not applied and has been cancelled at Razorpay; refund the payment there.'
      ),
      route: `billing:${source}`,
      clinicId: row.clinic_id,
    })
  }

  // Never charges again. If Razorpay cannot be told now it is reported, not
  // swallowed; and should one charge anyway, that payment arrives here as an
  // orphan (it is cancelled on our side) and is stopped then.
  for (const ended of toEnd) {
    try {
      await endPlatformSubscription(ended.razorpay_subscription_id)
    } catch (error) {
      await reportError({ error, route: `billing:${source}:end-replaced`, clinicId: ended.clinic_id })
    }
  }

  return result
}

/**
 * An open checkout as Razorpay sees it, settled:
 *
 *   'paid'        money has been taken on it. Anything not yet recorded has
 *                 been recorded now (the browser died after checkout, and no
 *                 webhook came). Never to be ended.
 *   'processing'  authorised or charging at Razorpay, with no paid invoice we
 *                 can see yet — Razorpay may simply be a moment behind. Not to
 *                 be ended on sight.
 *   'ended'       it can no longer be paid. Closed in our records.
 *   'open'        nobody has paid it ('created'), and in demo mode always.
 *                 Safe to end.
 */
export async function settleCheckout(row) {
  const id = row.razorpay_subscription_id
  if (!id || isBillingDemoMode() || id.startsWith('sub_demo_')) return 'open'

  const subscription = await fetchPlatformSubscription(id)

  if (['cancelled', 'completed', 'expired'].includes(subscription.status)) {
    await closeCheckout(row, 'Checkout never completed')
    return 'ended'
  }
  if (subscription.status === 'created') return 'open'

  const payments = await platformSubscriptionPayments(id)
  if (payments.length === 0) return 'processing'

  let applied = false
  for (const payment of payments) {
    const { outcome } = await recordPayment({ subscriptionId: row.id, ...payment, source: 'sweep' })
    if (outcome !== 'orphan' && outcome !== 'unknown') applied = true
  }
  // Every payment an orphan: the row was closed in the same instant, and the
  // money has been reported for a refund. The clinic's plan did not change.
  return applied ? 'paid' : 'ended'
}

/**
 * Let go of a checkout in our records: a pending row is closed; a legacy
 * trialing row keeps its trial and only forgets the Razorpay id, so it is not
 * looked at again. Does NOT touch Razorpay — see endPlatformSubscription().
 */
export async function closeCheckout(row, reason) {
  if (row.status === 'pending') {
    await query(
      `UPDATE subscriptions
          SET status = 'cancelled', cancelled_at = NOW(), cancelled_by = 'system', cancel_reason = ?
        WHERE id = ? AND status = 'pending'`,
      [reason, row.id]
    )
  } else if (row.status === 'trialing') {
    await query(
      `UPDATE subscriptions SET razorpay_subscription_id = NULL
        WHERE id = ? AND status = 'trialing' AND razorpay_subscription_id = ?`,
      [row.id, row.razorpay_subscription_id]
    )
  }
}

/**
 * End a checkout at Razorpay, then in our records. One that was 'processing'
 * may have taken money nobody can see yet, so it is reported for a look.
 *
 * Returns false, ending nothing, when a checkout that was unpaid a moment ago
 * has been paid since — the clinic finished it in another tab just now, and it
 * is becoming the plan. Cancelling it there would lock a paying clinic out.
 */
async function abandonCheckout(row, reason, state) {
  const { wasStatus, skipped } = await endPlatformSubscription(row.razorpay_subscription_id, {
    onlyIfUnpaid: state === 'open',
  })
  if (skipped) return false
  await closeCheckout(row, reason)
  if (state === 'processing') {
    await reportError({
      error: new Error(
        `CHECK FOR A REFUND: checkout ${row.razorpay_subscription_id} was ${wasStatus ?? 'authorised'} at Razorpay ` +
          `with no paid invoice, and has been cancelled (${reason}). If a payment was taken on it, refund it there.`
      ),
      route: 'billing:abandon-checkout',
      clinicId: row.clinic_id,
    })
  }
  return true
}

/**
 * Checkouts still open: every 'pending' row with a Razorpay id, and a
 * 'trialing' one the code before migration 010 gave a Razorpay id — but not a
 * trialing row that has been paid for (a paid plan whose trial the platform
 * extended keeps its subscription; that is a plan, not a checkout).
 */
const OPEN_CHECKOUT = `
  s.razorpay_subscription_id IS NOT NULL
  AND (s.status = 'pending'
       OR (s.status = 'trialing'
           AND NOT EXISTS (SELECT 1 FROM platform_invoices i WHERE i.subscription_id = s.id)))`

/** The clinic's open checkouts, oldest first. */
export async function openCheckouts(clinicId) {
  return query(
    `SELECT s.* FROM subscriptions s WHERE s.clinic_id = ? AND ${OPEN_CHECKOUT} ORDER BY s.id`,
    [clinicId]
  )
}

/**
 * Clear the way before a clinic opens a new checkout or cancels: every open
 * checkout is settled, and ended at Razorpay unless money is on it. Returns
 *
 *   'clear'       nothing open is left
 *   'paid'        one had been paid — the clinic's plan has just changed, so
 *                 whatever it was about to do should be looked at again
 *   'processing'  one is being paid for right now; try again in a few minutes
 *
 * Throws if Razorpay cannot be reached: the caller must then change nothing.
 */
export async function clearCheckouts(clinicId, reason) {
  for (const row of await openCheckouts(clinicId)) {
    const state = await settleCheckout(row)
    if (state === 'paid') return 'paid'
    if (state === 'processing' && ageMs(row) < HOUR) return 'processing'
    if ((state === 'open' || state === 'processing') && !(await abandonCheckout(row, reason, state))) {
      return 'processing'
    }
  }
  return 'clear'
}

/**
 * The nightly sweep's part: every open checkout older than a quarter of an
 * hour (anyone still in the checkout window is left alone) is settled. One
 * nobody paid in two days is cancelled at Razorpay, so it cannot be paid later
 * by a tab left open somewhere; one stuck 'processing' for an hour is ended
 * and reported. One bad row never stops the rest.
 */
export async function reconcileCheckouts() {
  if (isBillingDemoMode()) return { checked: 0, paid: 0, closed: 0 }

  const rows = await query(
    `SELECT s.* FROM subscriptions s
      WHERE ${OPEN_CHECKOUT}
        AND s.created_at < DATE_SUB(NOW(), INTERVAL 15 MINUTE)
      ORDER BY s.id`
  )

  let paid = 0
  let closed = 0
  for (const row of rows) {
    try {
      const state = await settleCheckout(row)
      if (state === 'paid') paid++
      else if (state === 'ended') closed++
      else if (
        (state === 'open' && ageMs(row) > 2 * DAY) ||
        (state === 'processing' && ageMs(row) > HOUR)
      ) {
        if (await abandonCheckout(row, 'Checkout never completed', state)) closed++
      }
    } catch (error) {
      await reportError({ error, route: 'sweep:reconcile-checkouts', clinicId: row.clinic_id })
    }
  }
  return { checked: rows.length, paid, closed }
}
