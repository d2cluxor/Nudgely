-- 061: forms inside WhatsApp (BUILD-PLAN B8, Meta "WhatsApp Flows"). A brand builds a form from
-- simple questions; publishing creates the Flow on Meta for one WhatsApp number's business
-- account. A customer opens it from a chat or template button and submits; the answers come back
-- as a message, are kept here and can fill in the contact (name, email, birthday, custom fields,
-- marketing opt-in) and add a tag.
begin;

create table if not exists wa_forms (
  id                   uuid primary key default app.uuid_v7(),
  workspace_id         uuid not null references workspaces(id) on delete cascade,
  name                 text not null check (char_length(name) between 1 and 80),
  category             text not null default 'OTHER'
                         check (category in ('SIGN_UP', 'SIGN_IN', 'APPOINTMENT_BOOKING', 'LEAD_GENERATION',
                                             'CONTACT_US', 'CUSTOMER_SUPPORT', 'SURVEY', 'OTHER')),
  starter_key          text check (starter_key is null or starter_key ~ '^[a-z_]{1,40}$'),
  -- What is being edited; published_definition is what customers see (Meta cannot change a
  -- published Flow, so publishing an edited form creates a new Flow and retires the old one).
  definition           jsonb not null,
  published_definition jsonb,
  -- Message sent with the form from the inbox, and its button.
  message_body         text not null check (char_length(message_body) between 1 and 1024),
  message_cta          text not null check (char_length(message_cta) between 1 and 30),
  -- After a submission: a tag for the contact and an optional thank-you reply.
  add_tag              text check (add_tag is null or add_tag ~ '^[A-Za-z0-9][A-Za-z0-9 _-]{0,39}$'),
  thank_you            text check (thank_you is null or char_length(thank_you) between 1 and 1024),
  channel_account_id   uuid,
  external_flow_id     text check (external_flow_id is null or external_flow_id ~ '^[0-9]{1,30}$'),
  status               text not null default 'draft'
                         check (status in ('draft', 'published', 'deprecated', 'blocked', 'throttled')),
  validation_errors    jsonb not null default '[]',
  last_error           text,
  published_at         timestamptz,
  archived_at          timestamptz,
  created_by           uuid references users(id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, channel_account_id) references channel_accounts (workspace_id, id) on delete set null (channel_account_id)
);
create unique index if not exists wa_forms_name_idx on wa_forms (workspace_id, lower(name)) where archived_at is null;
create index if not exists wa_forms_flow_idx on wa_forms (external_flow_id) where external_flow_id is not null;
select app.apply_tenant_rls('wa_forms', 'select, insert, update, delete');

-- Flows retired when an edited form was published again: replies to old messages still arrive.
create table if not exists wa_form_flows (
  workspace_id       uuid not null,
  form_id            uuid not null,
  external_flow_id   text not null check (external_flow_id ~ '^[0-9]{1,30}$'),
  channel_account_id uuid,
  status             text not null default 'deprecated',
  created_at         timestamptz not null default now(),
  primary key (workspace_id, external_flow_id),
  foreign key (workspace_id, form_id) references wa_forms (workspace_id, id) on delete cascade
);
select app.apply_tenant_rls('wa_form_flows', 'select, insert, update, delete');

create table if not exists wa_form_responses (
  id                  uuid primary key default app.uuid_v7(),
  workspace_id        uuid not null,
  form_id             uuid not null,
  contact_id          uuid,
  channel_account_id  uuid,
  inbound_message_id  uuid not null,
  -- The message with the form button (a chat message or a template), when known.
  message_id          uuid,
  -- [{key, label, text}] in the form's order; erased with the contact.
  answers             jsonb not null default '[]',
  -- What was written to the contact: {first_name, email, birthday, attributes, tag, opt_in}.
  saved               jsonb not null default '{}',
  submitted_at        timestamptz not null,
  created_at          timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, inbound_message_id),
  foreign key (workspace_id, form_id) references wa_forms (workspace_id, id) on delete cascade,
  foreign key (workspace_id, contact_id) references contacts (workspace_id, id) on delete cascade
);
create index if not exists wa_form_responses_form_idx on wa_form_responses (workspace_id, form_id, submitted_at desc);
create index if not exists wa_form_responses_contact_idx on wa_form_responses (workspace_id, contact_id, submitted_at desc);
select app.apply_tenant_rls('wa_form_responses', 'select, insert, update, delete');

commit;
