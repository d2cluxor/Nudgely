-- 027_parcel_items.sql — what is in each parcel (doc 03 F-11F edge case "partial fulfilment")
--   fulfillments.line_items: [{ "line_id": "<Shopify line item id>", "quantity": n }]
--   Titles come from order_items, so no product text is copied here.
begin;

alter table fulfillments add column if not exists line_items jsonb not null default '[]'
  check (jsonb_typeof(line_items) = 'array');

commit;
