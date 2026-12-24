-- 044: the chat menu (a WhatsApp list the customer opens by writing "hi" or "menu").
-- Settings live with the other messaging settings; see @nudgely/core chat-menu.ts for the shape.

begin;

alter table messaging_policies add column if not exists chat_menu jsonb not null default '{}'::jsonb;

commit;
