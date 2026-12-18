-- 030_message_first_click.sql — messages.first_clicked_at was never filled in (only the short
-- link's was). The click processor now sets it; this fills it from the click touches already
-- recorded, so the analytics report and the contact timeline show past clicks.
begin;

update messages m set first_clicked_at = f.at
  from (select message_id, message_created_at, min(occurred_at) as at
          from attribution_touches where touch_type = 'click' group by 1, 2) f
 where m.id = f.message_id and m.created_at = f.message_created_at
   and (m.first_clicked_at is null or m.first_clicked_at > f.at);

commit;
