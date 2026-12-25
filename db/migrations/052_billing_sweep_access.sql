-- 052: the worker's billing sweeps (050) run their workspace lists as app_definer, which could
-- not read subscriptions or payment_transactions ("permission denied"). Give it the few columns
-- those lists need, through a read policy like the other sweeps (039, 045).
begin;

drop policy if exists definer_read on subscriptions;
create policy definer_read on subscriptions for select to app_definer using (true);
grant select (workspace_id, status, trial_ends_at, current_period_end, updated_at) on subscriptions to app_definer;

drop policy if exists definer_read on payment_transactions;
create policy definer_read on payment_transactions for select to app_definer using (status = 'created');
grant select (workspace_id, status, provider, created_at) on payment_transactions to app_definer;

commit;
