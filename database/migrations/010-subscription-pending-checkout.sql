-- ===========================================================================
--  MIGRATION 010 — A CHECKOUT THAT IS NOT PAID FOR YET IS 'pending'
-- ===========================================================================
--
--      npm run db:migrate
--
--  WHAT WENT WRONG
--  ---------------
--  /api/billing/subscribe cancelled the clinic's current subscription row the
--  moment a checkout was OPENED, and put the new, unpaid one in its place:
--
--    * A paying clinic that opened "Change your plan" and closed the window was
--      left on an unpaid row with no trial date — read-only at once.
--    * Its old Razorpay subscription was never cancelled at Razorpay, so after
--      a plan change BOTH charged every month.
--
--  A new checkout is now a 'pending' row. It is not live (the generated
--  active_clinic_key only counts trialing / active / past_due), so the current
--  plan stays in force until the new one is paid; only then is the old row
--  closed — and its Razorpay subscription cancelled THERE. lib/subscriptionChanges.js.
--
--  Additive: the value goes on the end of the list, and code that does not
--  know it never writes it and filters it out (every reader names the live
--  statuses explicitly). Re-running it changes nothing.
-- ===========================================================================

ALTER TABLE subscriptions
  MODIFY COLUMN status ENUM('trialing', 'active', 'past_due', 'cancelled', 'expired', 'pending')
    NOT NULL DEFAULT 'trialing';
