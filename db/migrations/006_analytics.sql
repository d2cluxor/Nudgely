-- 006_analytics.sql — click tracking, attribution touches, conversions, daily rollups.
-- P1 model: last-click within a window (default 7 days for click, 1 day for read — HYPOTHESIS, configurable).

begin;

-- short_links (NEW): short links in messages; the redirect service resolves code -> url
-- through app.resolve_short_link() (SECURITY DEFINER), then records a click touch.
create table if not exists short_links (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  code                text not null unique check (code ~ '^[A-Za-z0-9_-]{6,16}$'),
  message_id          uuid,
  message_created_at  timestamptz,
  destination_url     text not null,
  click_count         int not null default 0,
  first_clicked_at    timestamptz,
  last_clicked_at     timestamptz,
  expires_at          timestamptz,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, message_id, message_created_at) references messages (workspace_id, id, created_at)
    on delete set null (message_id, message_created_at)
);

create table if not exists attribution_touches (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  contact_id          uuid not null,
  channel             channel_type not null,
  touch_type          text not null check (touch_type in ('click', 'read', 'delivered', 'reply')),
  message_id          uuid,
  message_created_at  timestamptz,
  campaign_id         uuid,
  journey_id          uuid,
  short_link_id     uuid,
  occurred_at         timestamptz not null,
  utm                 jsonb not null default '{}',
  unique (workspace_id, id),
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, message_id, message_created_at) references messages (workspace_id, id, created_at)
    on delete set null (message_id, message_created_at),
  foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete set null (campaign_id),
  foreign key (workspace_id, journey_id) references journeys (workspace_id, id) on delete set null (journey_id),
  foreign key (workspace_id, short_link_id) references short_links (workspace_id, id) on delete set null (short_link_id)
);
create index if not exists attribution_touches_lookup_idx on attribution_touches (workspace_id, contact_id, occurred_at desc);

create table if not exists conversions (
  id                    uuid primary key default app.uuid_v7(),
  workspace_id          uuid not null,
  order_id              uuid not null,
  contact_id            uuid,
  model                 text not null default 'last_click' check (model in ('last_click', 'last_touch')),
  window_hours          int not null check (window_hours between 1 and 720),
  attributed_touch_id   uuid,               -- null = unattributed (organic)
  channel               channel_type,
  campaign_id           uuid,
  journey_id            uuid,
  revenue               numeric(14,2) not null,
  currency              char(3) not null default 'INR',
  converted_at          timestamptz not null,
  computed_at           timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, order_id, model),
  foreign key (workspace_id, order_id) references orders (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete set null (contact_id),
  foreign key (workspace_id, attributed_touch_id) references attribution_touches (workspace_id, id)
    on delete set null (attributed_touch_id),
  foreign key (workspace_id, campaign_id) references campaigns (workspace_id, id) on delete set null (campaign_id),
  foreign key (workspace_id, journey_id) references journeys (workspace_id, id) on delete set null (journey_id)
);
create index if not exists conversions_ws_time_idx on conversions (workspace_id, converted_at desc);
create index if not exists conversions_ws_campaign_idx on conversions (workspace_id, campaign_id) where campaign_id is not null;
create index if not exists conversions_ws_journey_idx on conversions (workspace_id, journey_id) where journey_id is not null;

-- daily_metrics: rollup per workspace x day x dimension (workspace | channel | campaign | journey | template)
create table if not exists daily_metrics (
  id              uuid primary key default app.uuid_v7(),
  workspace_id    uuid not null references workspaces(id) on delete cascade,
  metric_date     date not null,
  dimension_type  text not null check (dimension_type in ('workspace', 'channel', 'campaign', 'journey', 'template')),
  dimension_key   text not null default '',     -- '' for workspace; channel name or uuid text otherwise
  sent            bigint not null default 0,
  delivered       bigint not null default 0,
  read            bigint not null default 0,
  failed          bigint not null default 0,
  clicked         bigint not null default 0,
  replied         bigint not null default 0,
  conversions     bigint not null default 0,
  revenue         numeric(16,2) not null default 0,
  message_cost    numeric(16,4) not null default 0,
  computed_at     timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, metric_date, dimension_type, dimension_key)
);

commit;
