-- 036_cod_confirmed_trigger.sql — COD-to-prepaid can start when the customer confirms their COD
-- order (doc 03 F-11C "with COD confirmation" timing), on the order.cod_confirmed event (025).
begin;

create or replace function app.journey_trigger_types()
returns text[] language sql immutable as $$
  select array['checkout_abandoned', 'order_created', 'order_cod_created', 'order_cod_confirmed', 'order_paid', 'order_cancelled',
               'fulfillment_created', 'fulfillment_status_changed', 'customer_created', 'marketing_consent_granted',
               'product_viewed', 'cart_updated', 'segment_entered', 'api_event', 'date_attribute']::text[]
$$;

commit;
