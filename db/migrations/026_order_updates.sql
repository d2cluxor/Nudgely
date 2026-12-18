-- 026_order_updates.sql — order confirmation and cancellation messages (doc 03 F-11F)
--   * orders.status_url: Shopify's order status page, the "View order" button target
--   * journey trigger type order_cancelled (domain event order.cancelled)
begin;

alter table orders add column if not exists status_url text
  check (status_url is null or (status_url like 'https://%' and length(status_url) <= 2000));

-- Same list as 011, plus order_cancelled. Check constraints on journeys and playbooks use it.
create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute']::text[]
$$;

commit;
