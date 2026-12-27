-- 083: Media and buttons in journeys (E5). Two new step types for free-form WhatsApp messages
-- inside the 24-hour window: "Reply with buttons" (send_buttons: reply buttons or a list, a
-- path per answer and one for no reply) and "Send media" (send_media: a photo, video, PDF or
-- sticker). Their files are the brand's own (media_files purpose 'template', added in 056),
-- so no new table is needed: only the step-type list the step-runs check reads.
begin;

create or replace function app.journey_node_types()
returns text[] language sql immutable as $$
  select array['wait_delay', 'wait_until_event', 'condition', 'split_random', 'send_whatsapp', 'send_email',
               'send_sms', 'send_buttons', 'send_media', 'update_contact', 'commerce_action', 'webhook_call', 'exit']::text[]
$$;
grant execute on function app.journey_node_types() to app_user, app_admin;

commit;
