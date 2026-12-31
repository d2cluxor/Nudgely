-- 110: one reorder slot for the two reorder journeys.
--
-- "Running low? (predicted)" (order_due_reminder, C6 / migration 073: each customer's own
-- predicted next order date) and "Time to reorder" (product_reorder, G3 / migrations 095 and 102:
-- each product's usual reorder time) both ask a customer to buy again. From now on a customer
-- gets only one of them per window: the first to trigger wins and the other is recorded as
-- skipped (journey enrollment exit_reason 'reorder_already_nudged'; for "Time to reorder" the
-- reminder too). The window is the larger of the two journeys' reentry.shared_slot_days,
-- 21 days by default. That rule is code (packages/db/src/journeys.ts); no schema change.
--
-- Here: the playbook names and descriptions explain the difference, as a new playbook version
-- (like migration 102). The definitions do not change, so installed journeys see no update
-- offer. Runs once per text change: re-running leaves the versions alone. The seed carries the
-- same order_due_reminder text, so a fresh database gets it from there.
begin;

update playbooks
   set name = 'Running low? (predicted)',
       description = 'On the day a customer’s own predicted next order date arrives (worked out nightly from how often they buy), '
         || 'reminds them to reorder what they bought last. Different from “Time to reorder”, which uses each product’s usual reorder time: '
         || 'if both are on, a customer gets only the one that triggers first. Skips customers at high churn risk; stops when they order.',
       version = version + 1,
       updated_at = now()
 where key = 'order_due_reminder'
   and (name is distinct from 'Running low? (predicted)'
        or description not like 'On the day a customer’s own predicted next order date arrives%gets only the one that triggers first%');

update playbooks
   set description = 'A few days before a product they bought runs out, sends a one-tap reorder link with the product in the cart. '
         || 'Each product''s interval is learned from repeat purchases, or the one you set (per product, per product type, or a store default '
         || 'in Settings → Codes, reorders and recommendations). Different from “Running low? (predicted)”, which uses each customer’s own '
         || 'predicted next order date: if both are on, a customer gets only the one that triggers first. '
         || 'Once per order line; skipped if they already reordered; stops when they order.',
       version = version + 1,
       updated_at = now()
 where key = 'product_reorder'
   and description not like 'A few days before a product they bought runs out, sends a one-tap%learned%gets only the one that triggers first%';

commit;
