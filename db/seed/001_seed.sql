-- 001_seed.sql — global catalogue rows only (no tenant data).
-- All prices and limits are HYPOTHESIS (doc 00 §5). Plans differ by volume, not by
-- locking API / webhooks / RBAC. USD (Shopify Billing) prices are not decided -> null.

begin;

-- ---------------------------------------------------------------------------
-- roles
-- ---------------------------------------------------------------------------
insert into roles (role, label, description, permissions, sort_order) values
 ('owner',     'Owner',     'Full control incl. billing, deletion and ownership transfer', array['*'], 1),
 ('admin',     'Admin',     'Everything except ownership transfer and workspace deletion',
   array['workspace.manage','members.manage','billing.manage','channels.manage','campaigns.*','journeys.*',
         'contacts.*','templates.*','analytics.read','developer.*','audit.read'], 2),
 ('marketer',  'Marketer',  'Campaigns, journeys, templates, segments, contacts',
   array['campaigns.*','journeys.*','templates.*','segments.*','contacts.read','contacts.write','analytics.read'], 3),
 ('analyst',   'Analyst',   'Read-only analytics and exports',
   array['analytics.read','contacts.read','campaigns.read','journeys.read'], 4),
 ('support',   'Support',   'Contacts and consent handling (inbox in P2)',
   array['contacts.read','contacts.write','consents.write','messages.read'], 5),
 ('developer', 'Developer', 'API keys and webhooks',
   array['developer.*','analytics.read','contacts.read'], 6)
on conflict (role) do update set label = excluded.label, description = excluded.description,
  permissions = excluded.permissions, sort_order = excluded.sort_order;

-- ---------------------------------------------------------------------------
-- plans (HYPOTHESIS). features = identical for all paid plans by design.
-- ---------------------------------------------------------------------------
-- Prices, limits and MMH as in migration 050 (keep the two in step).
insert into plans (code, name, price_inr_monthly, price_inr_annual_pm, price_usd_monthly, price_inr_annual, is_hypothesis,
                   limits, features, is_public, sort_order) values
 ('trial', '14-day trial', 0, null, null, null, true,
  '{"trial_days":14,"contacts":2000,"mmh":2000,"mtu":500,"seats":3,"api_rpm":60,"webhook_endpoints":2,"active_journeys":10,"card_required":false}',
  '{"api":true,"webhooks":true,"rbac":true,"journeys":true,"segments_rfm":true,"email":true}', true, 0),
 ('starter', 'Starter', 2499, 2083, 29, 24990, true,
  '{"contacts":5000,"mmh":15000,"mtu":2500,"seats":3,"api_rpm":120,"webhook_endpoints":5,"active_journeys":25}',
  '{"api":true,"webhooks":true,"rbac":true,"journeys":true,"segments_rfm":true,"email":true}', true, 1),
 ('growth', 'Growth', 5999, 4999, 69, 59990, true,
  '{"contacts":25000,"mmh":75000,"mtu":10000,"seats":8,"api_rpm":300,"webhook_endpoints":10,"active_journeys":100}',
  '{"api":true,"webhooks":true,"rbac":true,"journeys":true,"segments_rfm":true,"email":true}', true, 2),
 ('scale', 'Scale', 14999, 12499, 179, 149990, true,
  '{"contacts":100000,"mmh":300000,"mtu":50000,"seats":20,"api_rpm":600,"webhook_endpoints":25,"active_journeys":500}',
  '{"api":true,"webhooks":true,"rbac":true,"journeys":true,"segments_rfm":true,"email":true}', true, 3),
 ('enterprise', 'Enterprise', null, null, null, null, true,
  '{"contacts":null,"mtu":null,"seats":null,"api_rpm":1200,"webhook_endpoints":100,"active_journeys":null,"custom":true}',
  '{"api":true,"webhooks":true,"rbac":true,"journeys":true,"segments_rfm":true,"email":true,"sso":true}', true, 4)
on conflict (code) do update set name = excluded.name, price_inr_monthly = excluded.price_inr_monthly,
  price_inr_annual_pm = excluded.price_inr_annual_pm, price_usd_monthly = excluded.price_usd_monthly,
  price_inr_annual = excluded.price_inr_annual, limits = excluded.limits, features = excluded.features, is_hypothesis = excluded.is_hypothesis,
  sort_order = excluded.sort_order;

-- ---------------------------------------------------------------------------
-- feature flags (P2 features default off)
-- ---------------------------------------------------------------------------
insert into feature_flags (key, description, enabled_globally) values
 ('channel.sms',            'SMS via DLT aggregator (P2)', false),
 ('inbox.shared',           'Shared inbox UI (P2)', false),
 ('ai.copy_assistant',      'AI template/copy assistant (P2)', false),
 ('whatsapp.platform_wallet','BSP platform_wallet billing mode (P3)', false),
 ('journeys.browse_abandonment', 'Browse abandonment needs storefront pixel events', true)
on conflict (key) do nothing;

-- ---------------------------------------------------------------------------
-- playbooks: P1 prebuilt journeys (doc 00 §4). Definitions are copied VERBATIM from
-- docs/08-journey-engine.md §8.1–8.6 (journey engine team owns the schema, schema_version 1.0).
-- Node types incl. commerce_action are checked by app.journey_node_types() (011).
-- Template keys are playbook template keys; the merchant maps/creates real templates on clone.
-- ---------------------------------------------------------------------------
insert into playbooks (key, name, description, category, phase, trigger_type, default_definition, required_templates)
values
('abandoned_cart_3_step', 'Abandoned cart recovery (1/2/3)',
 'Three reminders: 30 min after abandonment, then 24 h and 72 h. Exits when an order is placed.',
 'cart_recovery', 'P1', 'checkout_abandoned',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "checkout_abandoned",
  "abandon_after": "PT30M",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "context.checkout.total",
     "operator": "gt",
     "value": 0
    },
    {
     "field": "context.checkout.has_contact",
     "operator": "is_true"
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp",
   "email"
  ]
 },
 "reentry": {
  "mode": "after_exit",
  "cooldown": "P1D",
  "on_retrigger_while_active": "update_context",
  "entry_key": "checkout:{{event.checkout_id}}"
 },
 "goals": [
  {
   "id": "g_order",
   "event": "order_created",
   "match": {
    "op": "and",
    "rules": [
     {
      "field": "order.contact_id",
      "operator": "eq",
      "value": "{{enrollment.contact_id}}"
     }
    ]
   },
   "within": "P7D",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  },
  {
   "id": "g_checkout_done",
   "event": "checkout_completed",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_cart1",
   "type": "send_whatsapp",
   "label": "Reminder 1 (30 min)",
   "config": {
    "template_key": "cart_reminder_1",
    "variables": {
     "1": {
      "source": "contact.first_name",
      "default": "there",
      "transform": "title_case"
     },
     "2": {
      "source": "context.checkout.first_item_title",
      "default": "your items"
     },
     "btn_url_suffix": {
      "source": "context.checkout.recovery_url",
      "transform": "short_link"
     }
    },
    "fallback": {
     "on": [
      "not_whatsapp_user",
      "no_consent_whatsapp"
     ],
     "send_email_template_key": "email_cart_1"
    },
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_wait2",
   "type": "wait_delay",
   "config": {
    "duration": "P1D",
    "relative_to": "enrollment_start"
   }
  },
  {
   "id": "n_cart2",
   "type": "send_whatsapp",
   "label": "Reminder 2 (24 h, optional offer)",
   "config": {
    "template_key": "cart_reminder_2_offer",
    "variables": {
     "1": {
      "source": "contact.first_name",
      "default": "there"
     },
     "2": {
      "source": "workspace.settings.cart_offer_code",
      "default": ""
     },
     "btn_url_suffix": {
      "source": "context.checkout.recovery_url",
      "transform": "short_link"
     }
    },
    "fallback": {
     "on": [
      "not_whatsapp_user",
      "no_consent_whatsapp"
     ],
     "send_email_template_key": "email_cart_2"
    },
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_wait3",
   "type": "wait_delay",
   "config": {
    "duration": "P3D",
    "relative_to": "enrollment_start"
   }
  },
  {
   "id": "n_cart3",
   "type": "send_whatsapp",
   "label": "Reminder 3 (72 h, last call)",
   "config": {
    "template_key": "cart_reminder_3_last",
    "variables": {
     "1": {
      "source": "contact.first_name",
      "default": "there"
     },
     "btn_url_suffix": {
      "source": "context.checkout.recovery_url",
      "transform": "short_link"
     }
    },
    "fallback": {
     "on": [
      "not_whatsapp_user",
      "no_consent_whatsapp"
     ],
     "send_email_template_key": "email_cart_3"
    },
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_tag",
   "type": "update_contact",
   "config": {
    "add_tags": [
     "cart_sequence_completed"
    ]
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {
    "reason": "sequence_completed"
   }
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_cart1"
  },
  {
   "from": "n_cart1",
   "to": "n_wait2"
  },
  {
   "from": "n_wait2",
   "to": "n_cart2"
  },
  {
   "from": "n_cart2",
   "to": "n_wait3"
  },
  {
   "from": "n_wait3",
   "to": "n_cart3"
  },
  {
   "from": "n_cart3",
   "to": "n_tag"
  },
  {
   "from": "n_tag",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P7D",
  "conversion_window": "P1D"
 }
}$j$::jsonb,
 '[{"key": "cart_reminder_1", "channel": "whatsapp"}, {"key": "email_cart_1", "channel": "email"}, {"key": "cart_reminder_2_offer", "channel": "whatsapp"}, {"key": "email_cart_2", "channel": "email"}, {"key": "cart_reminder_3_last", "channel": "whatsapp"}, {"key": "email_cart_3", "channel": "email"}]'::jsonb),

('cod_confirmation', 'COD order confirmation',
 'Asks the buyer to confirm or cancel a cash-on-delivery order with buttons; reminder; tags the order (commerce_action); cancel only with merchant opt-in.',
 'cod', 'P1', 'order_cod_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "order_cod_created",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "order.financial_status",
     "operator": "in",
     "value": [
      "pending"
     ]
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}"
 },
 "goals": [
  {
   "id": "g_cancelled",
   "event": "custom_event",
   "match": {
    "op": "and",
    "rules": [
     {
      "field": "event.name",
      "operator": "eq",
      "value": "order_cancelled"
     }
    ]
   },
   "action": "exit_enrollment",
   "counts_as_conversion": false
  },
  {
   "id": "g_paid",
   "event": "order_paid",
   "action": "exit_enrollment",
   "counts_as_conversion": false
  }
 ],
 "nodes": [
  {
   "id": "n_ask",
   "type": "send_whatsapp",
   "label": "Ask to confirm COD",
   "config": {
    "template_key": "cod_confirm",
    "variables": {
     "1": {
      "source": "contact.first_name",
      "default": "there"
     },
     "2": {
      "source": "context.order.name"
     },
     "3": {
      "source": "context.order.total",
      "transform": "currency_inr"
     }
    },
    "button_payloads": {
     "0": "confirm",
     "1": "cancel",
     "2": "change_address"
    },
    "max_delay": "PT10H"
   }
  },
  {
   "id": "n_wait1",
   "type": "wait_until_event",
   "config": {
    "event": "button_reply",
    "timeout": "PT12H",
    "choices": [
     {
      "id": "confirm",
      "payloads": [
       "confirm"
      ],
      "text_intents": [
       "yes",
       "haan",
       "ha",
       "confirm",
       "ok",
       "1"
      ]
     },
     {
      "id": "cancel",
      "payloads": [
       "cancel"
      ],
      "text_intents": [
       "no",
       "nahi",
       "cancel",
       "2"
      ]
     },
     {
      "id": "change_address",
      "payloads": [
       "change_address"
      ],
      "text_intents": [
       "address",
       "pata"
      ]
     }
    ]
   }
  },
  {
   "id": "n_remind",
   "type": "send_whatsapp",
   "label": "Reminder after 12 h",
   "config": {
    "template_key": "cod_confirm_reminder",
    "variables": {
     "1": {
      "source": "context.order.name"
     }
    },
    "button_payloads": {
     "0": "confirm",
     "1": "cancel",
     "2": "change_address"
    }
   }
  },
  {
   "id": "n_wait2",
   "type": "wait_until_event",
   "config": {
    "event": "button_reply",
    "timeout": "PT12H",
    "choices": [
     {
      "id": "confirm",
      "payloads": [
       "confirm"
      ],
      "text_intents": [
       "yes",
       "haan",
       "confirm",
       "1"
      ]
     },
     {
      "id": "cancel",
      "payloads": [
       "cancel"
      ],
      "text_intents": [
       "no",
       "nahi",
       "cancel",
       "2"
      ]
     },
     {
      "id": "change_address",
      "payloads": [
       "change_address"
      ],
      "text_intents": [
       "address",
       "pata"
      ]
     }
    ]
   }
  },
  {
   "id": "n_tag_confirmed",
   "type": "commerce_action",
   "config": {
    "action": "add_order_tag",
    "value": "cod_confirmed"
   }
  },
  {
   "id": "n_ack_confirmed",
   "type": "send_whatsapp",
   "label": "Session ack (free-form inside window)",
   "config": {
    "template_key": "session:cod_confirmed_ack"
   }
  },
  {
   "id": "n_tag_cancel_req",
   "type": "commerce_action",
   "config": {
    "action": "add_order_tag",
    "value": "cod_cancel_requested"
   }
  },
  {
   "id": "n_cancel_hook",
   "type": "webhook_call",
   "config": {
    "webhook_endpoint_id": "{{workspace.settings.cod_cancel_endpoint}}",
    "method": "POST",
    "body_template": {
     "order_id": "{{context.order.id}}",
     "reason": "customer_cancelled_via_whatsapp"
    },
    "on_failure": "continue"
   }
  },
  {
   "id": "n_ack_cancel",
   "type": "send_whatsapp",
   "config": {
    "template_key": "session:cod_cancel_ack"
   }
  },
  {
   "id": "n_tag_addr",
   "type": "commerce_action",
   "config": {
    "action": "add_order_tag",
    "value": "cod_address_change"
   }
  },
  {
   "id": "n_ack_addr",
   "type": "send_whatsapp",
   "config": {
    "template_key": "session:cod_address_ack"
   }
  },
  {
   "id": "n_tag_noreply",
   "type": "commerce_action",
   "config": {
    "action": "add_order_tag",
    "value": "cod_unconfirmed"
   }
  },
  {
   "id": "n_to_prepaid",
   "type": "condition",
   "label": "Offer prepaid after confirm?",
   "config": {
    "if": {
     "op": "and",
     "rules": [
      {
       "field": "workspace.settings.cod_to_prepaid_after_confirm",
       "operator": "is_true"
      }
     ]
    }
   }
  },
  {
   "id": "n_emit",
   "type": "update_contact",
   "config": {
    "set_attributes": {
     "last_cod_confirmed_order": "{{context.order.id}}"
    }
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_ask"
  },
  {
   "from": "n_ask",
   "to": "n_wait1"
  },
  {
   "from": "n_wait1",
   "to": "n_tag_confirmed",
   "port": "choice:confirm"
  },
  {
   "from": "n_wait1",
   "to": "n_tag_cancel_req",
   "port": "choice:cancel"
  },
  {
   "from": "n_wait1",
   "to": "n_tag_addr",
   "port": "choice:change_address"
  },
  {
   "from": "n_wait1",
   "to": "n_remind",
   "port": "timeout"
  },
  {
   "from": "n_remind",
   "to": "n_wait2"
  },
  {
   "from": "n_wait2",
   "to": "n_tag_confirmed",
   "port": "choice:confirm"
  },
  {
   "from": "n_wait2",
   "to": "n_tag_cancel_req",
   "port": "choice:cancel"
  },
  {
   "from": "n_wait2",
   "to": "n_tag_addr",
   "port": "choice:change_address"
  },
  {
   "from": "n_wait2",
   "to": "n_tag_noreply",
   "port": "timeout"
  },
  {
   "from": "n_tag_confirmed",
   "to": "n_ack_confirmed"
  },
  {
   "from": "n_ack_confirmed",
   "to": "n_to_prepaid"
  },
  {
   "from": "n_to_prepaid",
   "to": "n_emit",
   "port": "true"
  },
  {
   "from": "n_to_prepaid",
   "to": "n_exit",
   "port": "false"
  },
  {
   "from": "n_emit",
   "to": "n_exit"
  },
  {
   "from": "n_tag_cancel_req",
   "to": "n_cancel_hook"
  },
  {
   "from": "n_cancel_hook",
   "to": "n_ack_cancel"
  },
  {
   "from": "n_ack_cancel",
   "to": "n_exit"
  },
  {
   "from": "n_tag_addr",
   "to": "n_ack_addr"
  },
  {
   "from": "n_ack_addr",
   "to": "n_exit"
  },
  {
   "from": "n_tag_noreply",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": false,
  "max_enrollment_age": "P3D"
 }
}$j$::jsonb,
 '[{"key": "cod_confirm", "channel": "whatsapp"}, {"key": "cod_confirm_reminder", "channel": "whatsapp"}, {"key": "session:cod_confirmed_ack", "channel": "whatsapp"}, {"key": "session:cod_cancel_ack", "channel": "whatsapp"}, {"key": "session:cod_address_ack", "channel": "whatsapp"}]'::jsonb),

('cod_to_prepaid', 'COD to prepaid nudge',
 'Offers a payment link to switch a COD order to prepaid, with an optional discount. Tags the order when paid.',
 'cod', 'P1', 'order_cod_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "order_cod_created",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "order.total",
     "operator": "gte",
     "value": 299
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "c2p:{{event.order_id}}"
 },
 "goals": [
  {
   "id": "g_cancelled",
   "event": "order_cancelled",
   "action": "exit_enrollment",
   "counts_as_conversion": false
  }
 ],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "config": {
    "duration": "PT15M",
    "prepaid_timing": "standalone"
   }
  },
  {
   "id": "n_has_offer",
   "type": "condition",
   "label": "Is there a discount for paying online?",
   "config": {
    "if": {
     "op": "and",
     "rules": [
      {
       "field": "workspace.settings.prepaid_discount_kind",
       "operator": "neq",
       "value": "none"
      }
     ]
    }
   }
  },
  {
   "id": "n_link_offer",
   "type": "webhook_call",
   "label": "Create the payment link (with your discount)",
   "config": {
    "webhook_endpoint_id": "internal:payment_link",
    "prepaid_variant": "offer",
    "on_failure": "exit"
   }
  },
  {
   "id": "n_send_offer",
   "type": "send_whatsapp",
   "label": "Offer: pay online and save",
   "config": {
    "template_key": "cod_to_prepaid_link_offer",
    "prepaid_variant": "offer"
   }
  },
  {
   "id": "n_link_plain",
   "type": "webhook_call",
   "label": "Create the payment link",
   "config": {
    "webhook_endpoint_id": "internal:payment_link",
    "prepaid_variant": "plain",
    "on_failure": "exit"
   }
  },
  {
   "id": "n_send_plain",
   "type": "send_whatsapp",
   "label": "Offer to pay online now",
   "config": {
    "template_key": "cod_to_prepaid_link",
    "prepaid_variant": "plain"
   }
  },
  {
   "id": "n_wait_pay",
   "type": "wait_until_event",
   "label": "Wait for the payment",
   "config": {
    "event": "payment_link_paid",
    "timeout": "P1D"
   }
  },
  {
   "id": "n_mark_paid",
   "type": "commerce_action",
   "config": {
    "action": "add_order_tag",
    "value": "converted_to_prepaid"
   }
  },
  {
   "id": "n_send_thanks",
   "type": "send_whatsapp",
   "label": "Thanks for paying",
   "config": {
    "template_key": "cod_to_prepaid_paid",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit_paid",
   "type": "exit",
   "label": "Finish: paid online",
   "config": {
    "reason": "converted"
   }
  },
  {
   "id": "n_exit_nopay",
   "type": "exit",
   "label": "Finish: stayed cash on delivery",
   "config": {
    "reason": "stayed_cod"
   }
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_has_offer"
  },
  {
   "from": "n_has_offer",
   "to": "n_link_offer",
   "port": "true"
  },
  {
   "from": "n_has_offer",
   "to": "n_link_plain",
   "port": "false"
  },
  {
   "from": "n_link_offer",
   "to": "n_send_offer"
  },
  {
   "from": "n_link_plain",
   "to": "n_send_plain"
  },
  {
   "from": "n_send_offer",
   "to": "n_wait_pay"
  },
  {
   "from": "n_send_plain",
   "to": "n_wait_pay"
  },
  {
   "from": "n_wait_pay",
   "to": "n_mark_paid",
   "port": "event"
  },
  {
   "from": "n_wait_pay",
   "to": "n_exit_nopay",
   "port": "timeout"
  },
  {
   "from": "n_mark_paid",
   "to": "n_send_thanks"
  },
  {
   "from": "n_send_thanks",
   "to": "n_exit_paid"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P2D"
 }
}$j$::jsonb,
 '[{"key": "cod_to_prepaid_link_offer", "channel": "whatsapp"}, {"key": "cod_to_prepaid_link", "channel": "whatsapp"}, {"key": "cod_to_prepaid_paid", "channel": "whatsapp"}]'::jsonb),

('cod_high_risk_prepaid', 'High-risk COD: offer to pay online',
 'Only for COD orders your store history marks as high RTO risk: offers a payment link (with your optional discount) a few minutes after the order. Tags the order when paid.',
 'cod', 'P1', 'order_cod_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "order_cod_created",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "order.rto_risk",
     "operator": "eq",
     "value": "high"
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "c2p-risk:{{event.order_id}}"
 },
 "goals": [
  {
   "id": "g_cancelled",
   "event": "order_cancelled",
   "action": "exit_enrollment",
   "counts_as_conversion": false
  }
 ],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "config": {
    "duration": "PT5M",
    "prepaid_timing": "standalone"
   }
  },
  {
   "id": "n_has_offer",
   "type": "condition",
   "label": "Is there a discount for paying online?",
   "config": {
    "if": {
     "op": "and",
     "rules": [
      {
       "field": "workspace.settings.prepaid_discount_kind",
       "operator": "neq",
       "value": "none"
      }
     ]
    }
   }
  },
  {
   "id": "n_link_offer",
   "type": "webhook_call",
   "label": "Create the payment link (with your discount)",
   "config": {
    "webhook_endpoint_id": "internal:payment_link",
    "prepaid_variant": "offer",
    "on_failure": "exit"
   }
  },
  {
   "id": "n_send_offer",
   "type": "send_whatsapp",
   "label": "Offer: pay online and save",
   "config": {
    "template_key": "cod_to_prepaid_link_offer",
    "prepaid_variant": "offer"
   }
  },
  {
   "id": "n_link_plain",
   "type": "webhook_call",
   "label": "Create the payment link",
   "config": {
    "webhook_endpoint_id": "internal:payment_link",
    "prepaid_variant": "plain",
    "on_failure": "exit"
   }
  },
  {
   "id": "n_send_plain",
   "type": "send_whatsapp",
   "label": "Offer to pay online now",
   "config": {
    "template_key": "cod_to_prepaid_link",
    "prepaid_variant": "plain"
   }
  },
  {
   "id": "n_wait_pay",
   "type": "wait_until_event",
   "label": "Wait for the payment",
   "config": {
    "event": "payment_link_paid",
    "timeout": "P1D"
   }
  },
  {
   "id": "n_mark_paid",
   "type": "commerce_action",
   "config": {
    "action": "add_order_tag",
    "value": "converted_to_prepaid"
   }
  },
  {
   "id": "n_send_thanks",
   "type": "send_whatsapp",
   "label": "Thanks for paying",
   "config": {
    "template_key": "cod_to_prepaid_paid",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit_paid",
   "type": "exit",
   "label": "Finish: paid online",
   "config": {
    "reason": "converted"
   }
  },
  {
   "id": "n_exit_nopay",
   "type": "exit",
   "label": "Finish: stayed cash on delivery",
   "config": {
    "reason": "stayed_cod"
   }
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_has_offer"
  },
  {
   "from": "n_has_offer",
   "to": "n_link_offer",
   "port": "true"
  },
  {
   "from": "n_has_offer",
   "to": "n_link_plain",
   "port": "false"
  },
  {
   "from": "n_link_offer",
   "to": "n_send_offer"
  },
  {
   "from": "n_link_plain",
   "to": "n_send_plain"
  },
  {
   "from": "n_send_offer",
   "to": "n_wait_pay"
  },
  {
   "from": "n_send_plain",
   "to": "n_wait_pay"
  },
  {
   "from": "n_wait_pay",
   "to": "n_mark_paid",
   "port": "event"
  },
  {
   "from": "n_wait_pay",
   "to": "n_exit_nopay",
   "port": "timeout"
  },
  {
   "from": "n_mark_paid",
   "to": "n_send_thanks"
  },
  {
   "from": "n_send_thanks",
   "to": "n_exit_paid"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P2D"
 }
}$j$::jsonb,
 '[{"key": "cod_to_prepaid_link_offer", "channel": "whatsapp"}, {"key": "cod_to_prepaid_link", "channel": "whatsapp"}, {"key": "cod_to_prepaid_paid", "channel": "whatsapp"}]'::jsonb),

('cod_address_check', 'COD: ask for a complete address',
 'When a new COD order''s address is missing a house number, pincode or other details, asks the customer on WhatsApp to reply with what is missing. Replies land in the inbox and the COD queue.',
 'cod', 'P1', 'address_check_needed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "address_check_needed"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "addr:{{event.order_id}}"
 },
 "goals": [
  {
   "id": "g_cancelled",
   "event": "order_cancelled",
   "action": "exit_enrollment",
   "counts_as_conversion": false
  }
 ],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Ask for the missing address details",
   "config": {
    "template_key": "cod_address_check",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": false,
  "respect_frequency_caps": false,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "cod_address_check", "channel": "whatsapp"}]'::jsonb),

('missed_call_followup', 'Missed call: message them back',
 'When a customer calls your WhatsApp number and nobody answers, sends them a WhatsApp message right away so they can write in instead. Replies land in the inbox.',
 'support', 'P1', 'call_missed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "call_missed"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "cooldown": "P1D",
  "entry_key": "missed:{{event.call_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Sorry we missed your call",
   "config": {
    "template_key": "missed_call_followup",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": false,
  "respect_frequency_caps": false,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "missed_call_followup", "channel": "whatsapp"}]'::jsonb),

('welcome_series', 'Welcome series',
 'Three WhatsApp messages after a marketing opt-in (right away, day 2, day 5), with your welcome code if you have one. Stops at the first order.',
 'lifecycle', 'P1', 'marketing_consent_granted',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "marketing_consent_granted"
 },
 "reentry": {
  "mode": "never",
  "entry_key": "contact:{{enrollment.contact_id}}"
 },
 "goals": [
  {
   "id": "g_first_order",
   "event": "order_created",
   "within": "P14D",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_w1",
   "type": "send_whatsapp",
   "label": "Welcome message",
   "config": {
    "template_key": "welcome_offer",
    "code_template_key": "welcome_code_offer",
    "fallback": {
     "on": [
      "not_whatsapp_user",
      "no_consent_whatsapp"
     ],
     "send_email_template_key": "email_welcome"
    },
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_wait1",
   "type": "wait_delay",
   "config": {
    "duration": "P2D",
    "variant": "three"
   }
  },
  {
   "id": "n_w2",
   "type": "send_whatsapp",
   "label": "Bestsellers (day 2)",
   "config": {
    "template_key": "welcome_bestsellers",
    "variant": "three",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_wait2",
   "type": "wait_delay",
   "config": {
    "duration": "P3D",
    "variant": "three"
   }
  },
  {
   "id": "n_w3",
   "type": "send_whatsapp",
   "label": "Reminder (day 5)",
   "config": {
    "template_key": "welcome_reminder",
    "code_template_key": "welcome_reminder_code",
    "variant": "three",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_tag",
   "type": "update_contact",
   "config": {
    "add_tags": [
     "welcomed"
    ]
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_w1"
  },
  {
   "from": "n_w1",
   "to": "n_wait1"
  },
  {
   "from": "n_wait1",
   "to": "n_w2"
  },
  {
   "from": "n_w2",
   "to": "n_wait2"
  },
  {
   "from": "n_wait2",
   "to": "n_w3"
  },
  {
   "from": "n_w3",
   "to": "n_tag"
  },
  {
   "from": "n_tag",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P14D"
 }
}$j$::jsonb,
 '[{"key": "welcome_offer", "channel": "whatsapp"}, {"key": "welcome_code_offer", "channel": "whatsapp"}, {"key": "welcome_bestsellers", "channel": "whatsapp"}, {"key": "welcome_reminder", "channel": "whatsapp"}, {"key": "welcome_reminder_code", "channel": "whatsapp"}, {"key": "email_welcome", "channel": "email"}]'::jsonb),

('browse_abandonment', 'Browse abandonment',
 'Reminds a known customer about a product they looked at, an hour later, at most once a week. Needs storefront tracking.',
 'cart_recovery', 'P1', 'product_viewed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "product_viewed"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "after_exit",
  "cooldown": "P7D",
  "on_retrigger_while_active": "update_context",
  "entry_key": "browse:{{enrollment.contact_id}}:{{event.product_id}}"
 },
 "goals": [
  {
   "id": "g_cart",
   "event": "custom_event",
   "match": {
    "op": "and",
    "rules": [
     {
      "field": "event.name",
      "operator": "in",
      "value": [
       "cart_updated",
       "checkout_started"
      ]
     }
    ]
   },
   "action": "exit_enrollment",
   "counts_as_conversion": false
  },
  {
   "id": "g_order",
   "event": "order_created",
   "within": "P2D",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "config": {
    "duration": "PT1H"
   }
  },
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Still thinking about it?",
   "config": {
    "template_key": "browse_reminder",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D",
  "conversion_window": "P1D"
 }
}$j$::jsonb,
 '[{"key": "browse_reminder", "channel": "whatsapp"}]'::jsonb),

('order_status_updates', 'Order and shipping status',
 'Utility updates on fulfilment status changes (shipped, per parcel when an order ships in parts; out for delivery, sent 07:00-21:00; delivered).',
 'transactional', 'P1', 'fulfillment_status_changed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "fulfillment_status_changed",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.shipment_status",
     "operator": "in",
     "value": [
      "in_transit",
      "out_for_delivery",
      "delivered"
     ]
    }
   ]
  }
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "ful:{{event.fulfillment_id}}:{{event.shipment_status}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_route",
   "type": "condition",
   "label": "Delivered?",
   "config": {
    "if": {
     "op": "and",
     "rules": [
      {
       "field": "event.shipment_status",
       "operator": "eq",
       "value": "delivered"
      }
     ]
    }
   }
  },
  {
   "id": "n_ofd_check",
   "type": "condition",
   "label": "Out for delivery?",
   "config": {
    "if": {
     "op": "and",
     "rules": [
      {
       "field": "event.shipment_status",
       "operator": "eq",
       "value": "out_for_delivery"
      }
     ]
    }
   }
  },
  {
   "id": "n_delivered",
   "type": "send_whatsapp",
   "config": {
    "template_key": "order_delivered",
    "variables": {
     "1": {
      "source": "context.order.name"
     }
    }
   }
  },
  {
   "id": "n_ofd",
   "type": "send_whatsapp",
   "config": {
    "template_key": "out_for_delivery",
    "send_window": {
     "start": "07:00",
     "end": "21:00"
    },
    "max_delay": "PT14H",
    "skip_if_delivered": true,
    "variables": {
     "1": {
      "source": "context.order.name"
     }
    }
   }
  },
  {
   "id": "n_partial_check",
   "type": "condition",
   "label": "Part of the order?",
   "config": {
    "if": {
     "op": "and",
     "rules": [
      {
       "field": "context.fulfillment.partial",
       "operator": "eq",
       "value": true
      }
     ]
    }
   }
  },
  {
   "id": "n_shipped_partial",
   "type": "send_whatsapp",
   "config": {
    "template_key": "order_shipped_partial"
   }
  },
  {
   "id": "n_shipped",
   "type": "send_whatsapp",
   "config": {
    "template_key": "order_shipped",
    "variables": {
     "1": {
      "source": "context.order.name"
     },
     "2": {
      "source": "context.fulfillment.tracking_company",
      "default": "our courier"
     },
     "btn_url_suffix": {
      "source": "context.fulfillment.tracking_url",
      "transform": "short_link"
     }
    }
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_route"
  },
  {
   "from": "n_route",
   "to": "n_delivered",
   "port": "true"
  },
  {
   "from": "n_route",
   "to": "n_ofd_check",
   "port": "false"
  },
  {
   "from": "n_ofd_check",
   "to": "n_ofd",
   "port": "true"
  },
  {
   "from": "n_ofd_check",
   "to": "n_partial_check",
   "port": "false"
  },
  {
   "from": "n_partial_check",
   "to": "n_shipped_partial",
   "port": "true"
  },
  {
   "from": "n_partial_check",
   "to": "n_shipped",
   "port": "false"
  },
  {
   "from": "n_shipped_partial",
   "to": "n_exit"
  },
  {
   "from": "n_delivered",
   "to": "n_exit"
  },
  {
   "from": "n_ofd",
   "to": "n_exit"
  },
  {
   "from": "n_shipped",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": false,
  "respect_frequency_caps": false,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "order_delivered", "channel": "whatsapp"}, {"key": "out_for_delivery", "channel": "whatsapp"}, {"key": "order_shipped", "channel": "whatsapp"}, {"key": "order_shipped_partial", "channel": "whatsapp"}]'::jsonb),

('order_confirmation', 'Order confirmation',
 'Utility message when a prepaid order is placed (COD orders get the COD confirmation instead).',
 'transactional', 'P1', 'order_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "order_created",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "context.order.payment_method",
     "operator": "not_in",
     "value": [
      "cod"
     ]
    }
   ]
  }
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:confirmed"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Confirm the order",
   "config": {
    "template_key": "order_confirmed",
    "variables": {
     "1": {
      "source": "context.order.name"
     }
    }
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": false,
  "respect_frequency_caps": false,
  "max_enrollment_age": "P2D"
 }
}$j$::jsonb,
 '[{"key": "order_confirmed", "channel": "whatsapp"}]'::jsonb),

('order_cancellation', 'Order cancelled',
 'Utility message when an order is cancelled in Shopify.',
 'transactional', 'P1', 'order_cancelled',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "order_cancelled",
  "filters": {
   "op": "and",
   "rules": []
  }
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:cancelled"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Tell them it was cancelled",
   "config": {
    "template_key": "order_cancelled",
    "variables": {
     "1": {
      "source": "context.order.name"
     }
    }
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": false,
  "respect_frequency_caps": false,
  "max_enrollment_age": "P2D"
 }
}$j$::jsonb,
 '[{"key": "order_cancelled", "channel": "whatsapp"}]'::jsonb),

-- Repeat-purchase and feedback playbooks (P2): one wait, one library template.
('review_request', 'Review request',
 'Asks for a review 3 days after an order is delivered.',
 'lifecycle', 'P2', 'fulfillment_status_changed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "fulfillment_status_changed",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.shipment_status",
     "operator": "eq",
     "value": "delivered"
    }
   ]
  }
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:review"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "label": "Wait 3 days",
   "config": {
    "duration": "P3D"
   }
  },
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Ask for a review",
   "config": {
    "template_key": "review_request",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P5D"
 }
}$j$::jsonb,
 '[{"key": "review_request", "channel": "whatsapp"}]'::jsonb),

('nps_feedback', 'Feedback survey (NPS)',
 'Asks how likely they are to recommend you, 7 days after delivery. Answers arrive in the inbox.',
 'lifecycle', 'P2', 'fulfillment_status_changed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "fulfillment_status_changed",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.shipment_status",
     "operator": "eq",
     "value": "delivered"
    }
   ]
  }
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:nps"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "label": "Wait 7 days",
   "config": {
    "duration": "P7D"
   }
  },
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Ask for feedback",
   "config": {
    "template_key": "nps_survey",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P10D"
 }
}$j$::jsonb,
 '[{"key": "nps_survey", "channel": "whatsapp"}]'::jsonb),

('cross_sell', 'Cross-sell after purchase',
 'Suggests products that go well with their order, 10 days after it ships. Stops if they order again.',
 'lifecycle', 'P2', 'fulfillment_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "fulfillment_created"
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:cross_sell"
 },
 "goals": [
  {
   "id": "g_reorder",
   "event": "order_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  },
  {
   "id": "g_reorder_cod",
   "event": "order_cod_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "label": "Wait 10 days",
   "config": {
    "duration": "P10D"
   }
  },
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Suggest related products",
   "config": {
    "template_key": "cross_sell",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P14D"
 }
}$j$::jsonb,
 '[{"key": "cross_sell", "channel": "whatsapp"}]'::jsonb),

('replenishment', 'Replenishment reminder',
 'Reminds them to restock 30 days after an order ships (consumables like skincare, coffee, supplements). Stops if they order again.',
 'lifecycle', 'P2', 'fulfillment_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "fulfillment_created"
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:replenish"
 },
 "goals": [
  {
   "id": "g_reorder",
   "event": "order_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  },
  {
   "id": "g_reorder_cod",
   "event": "order_cod_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "label": "Wait 30 days",
   "config": {
    "duration": "P30D"
   }
  },
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Remind them to restock",
   "config": {
    "template_key": "replenishment",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P35D"
 }
}$j$::jsonb,
 '[{"key": "replenishment", "channel": "whatsapp"}]'::jsonb),

('win_back', 'Win-back',
 'Brings back customers with no new order 75 days after their last one shipped. Stops when they order again.',
 'lifecycle', 'P2', 'fulfillment_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "fulfillment_created"
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "order:{{event.order_id}}:win_back"
 },
 "goals": [
  {
   "id": "g_reorder",
   "event": "order_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  },
  {
   "id": "g_reorder_cod",
   "event": "order_cod_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_wait",
   "type": "wait_delay",
   "label": "Wait 75 days",
   "config": {
    "duration": "P75D"
   }
  },
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Win them back",
   "config": {
    "template_key": "win_back",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_wait"
  },
  {
   "from": "n_wait",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P80D"
 }
}$j$::jsonb,
 '[{"key": "win_back", "channel": "whatsapp"}]'::jsonb),

-- B6: product, birthday and API-event playbooks (one send each).
('back_in_stock', 'Back in stock',
 'Tells customers who wanted a sold-out product (asked to be told, viewed it or left it in a cart in the last 30 days) that it is available again. At most once a week per product.',
 'lifecycle', 'P2', 'back_in_stock',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "back_in_stock"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "after_exit",
  "cooldown": "P7D",
  "on_retrigger_while_active": "ignore",
  "entry_key": "bis:{{enrollment.contact_id}}:{{event.product_id}}"
 },
 "goals": [
  {
   "id": "g_order",
   "event": "order_created",
   "within": "P3D",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "It is back",
   "config": {
    "template_key": "back_in_stock_alert",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "back_in_stock_alert", "channel": "whatsapp"}]'::jsonb),

('price_drop', 'Price drop',
 'Tells customers who wanted a product that its price fell by 10% or more, with the old and new price. At most once a week per product.',
 'lifecycle', 'P2', 'price_drop',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "price_drop",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.drop_percent",
     "operator": "gte",
     "value": 10
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "after_exit",
  "cooldown": "P7D",
  "on_retrigger_while_active": "ignore",
  "entry_key": "drop:{{enrollment.contact_id}}:{{event.product_id}}"
 },
 "goals": [
  {
   "id": "g_order",
   "event": "order_created",
   "within": "P3D",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "New lower price",
   "config": {
    "template_key": "price_drop_alert",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "price_drop_alert", "channel": "whatsapp"}]'::jsonb),

('birthday', 'Birthday wish',
 'Wishes customers a happy birthday on the day, with your gift. Uses the "birthday" field on the contact.',
 'lifecycle', 'P2', 'birthday',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "birthday"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "birthday:{{enrollment.contact_id}}:{{event.year}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Birthday wish",
   "config": {
    "template_key": "birthday_wish",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "birthday_wish", "channel": "whatsapp"}]'::jsonb),

('api_event', 'Custom event (API)',
 'Sends a message when your system reports an event through the API, such as a loyalty tier change. You choose the event name.',
 'lifecycle', 'P2', 'api_event',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "api_event",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.name",
     "operator": "eq",
     "value": "order.delivered_custom"
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Message",
   "config": {
    "template_key": "custom_event_message",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "custom_event_message", "channel": "whatsapp"}]'::jsonb),

('loyalty_points_earned', 'Loyalty: points earned',
 'Tells customers how many points they just earned and their new balance. Needs Nector connected in Settings → Loyalty.',
 'loyalty', 'P2', 'loyalty_points_earned',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "loyalty_points_earned"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "loyalty:{{event.loyalty_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Points earned",
   "config": {
    "template_key": "loyalty_points_earned",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "loyalty_points_earned", "channel": "whatsapp"}]'::jsonb),

('loyalty_points_expiring', 'Loyalty: points about to expire',
 'Reminds customers to use points before they expire, when Nector sends its expiry reminder.',
 'loyalty', 'P2', 'loyalty_points_expiring',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "loyalty_points_expiring"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "loyalty:{{event.loyalty_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Points expiring",
   "config": {
    "template_key": "loyalty_points_expiring",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P3D"
 }
}$j$::jsonb,
 '[{"key": "loyalty_points_expiring", "channel": "whatsapp"}]'::jsonb),

('loyalty_coupon', 'Loyalty: coupon issued',
 'Sends the coupon code when a customer redeems points for a coupon in Nector.',
 'loyalty', 'P2', 'loyalty_coupon_issued',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "loyalty_coupon_issued"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "loyalty:{{event.loyalty_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Coupon code",
   "config": {
    "template_key": "loyalty_coupon_issued",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "loyalty_coupon_issued", "channel": "whatsapp"}]'::jsonb),

('loyalty_tier_up', 'Loyalty: moved up a tier',
 'Congratulates customers when they move up a VIP tier in Nector.',
 'loyalty', 'P2', 'loyalty_tier_changed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "loyalty_tier_changed",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.tier_direction",
     "operator": "eq",
     "value": "up"
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "loyalty:{{event.loyalty_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Tier upgrade",
   "config": {
    "template_key": "loyalty_tier_up",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "loyalty_tier_up", "channel": "whatsapp"}]'::jsonb),

('loyalty_referral_reward', 'Loyalty: referral reward',
 'Thanks customers when a friend they referred orders, with their reward and their referral link.',
 'loyalty', 'P2', 'loyalty_referral_reward',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "loyalty_referral_reward"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "loyalty:{{event.loyalty_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Referral thanks",
   "config": {
    "template_key": "loyalty_referral_reward",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "loyalty_referral_reward", "channel": "whatsapp"}]'::jsonb),

('ndr_delivery_failed', 'Delivery: failed attempt (NDR)',
 'Tells customers when the courier could not deliver (Shiprocket NDR) and asks for a good time or a new address, so the parcel is not returned.',
 'transactional', 'P2', 'delivery_failed',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "delivery_failed"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "delivery:{{event.delivery_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Delivery failed",
   "config": {
    "template_key": "ndr_delivery_failed",
    "max_delay": "PT6H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "PT12H"
 }
}$j$::jsonb,
 '[{"key": "ndr_delivery_failed", "channel": "whatsapp"}]'::jsonb),

('review_thank_you', 'Reviews: thank happy reviewers',
 'Thanks customers who leave a 4 or 5 star review on Judge.me.',
 'reviews', 'P2', 'review_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "review_created",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.rating",
     "operator": "gte",
     "value": 4
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "review:{{event.review_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Thank you",
   "config": {
    "template_key": "review_thank_you",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "review_thank_you", "channel": "whatsapp"}]'::jsonb),

('review_low_rating', 'Reviews: follow up on low ratings',
 'Asks customers who leave a 1 or 2 star review on Judge.me what went wrong, so your team can reply in the inbox.',
 'reviews', 'P2', 'review_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "review_created",
  "filters": {
   "op": "and",
   "rules": [
    {
     "field": "event.rating",
     "operator": "lte",
     "value": 2
    }
   ]
  }
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "review:{{event.review_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Follow up",
   "config": {
    "template_key": "review_low_rating",
    "max_delay": "PT12H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "review_low_rating", "channel": "whatsapp"}]'::jsonb),

('ticket_opened', 'Support: ticket opened on WhatsApp',
 'Tells customers on WhatsApp that their Gorgias or Freshdesk ticket is open, with its number, so they can follow up in the chat.',
 'support', 'P2', 'ticket_created',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "ticket_created"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "ticket:{{event.ticket_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Ticket opened",
   "config": {
    "template_key": "ticket_opened",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "ticket_opened", "channel": "whatsapp"}]'::jsonb),

('ticket_resolved_csat', 'Support: ticket resolved + rating',
 'When a Gorgias or Freshdesk ticket is resolved, asks the customer on WhatsApp how it went. Their answer lands in the inbox.',
 'support', 'P2', 'ticket_resolved',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "ticket_resolved"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "ticket:{{event.ticket_id}}"
 },
 "goals": [],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Ask for a rating",
   "config": {
    "template_key": "ticket_resolved_csat",
    "max_delay": "PT6H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P1D"
 }
}$j$::jsonb,
 '[{"key": "ticket_resolved_csat", "channel": "whatsapp"}]'::jsonb),

('churn_rescue', 'Win back customers at churn risk',
 'When the nightly predictions move a customer into high churn risk, sends a “we miss you” message with your welcome code. At most once every 90 days per customer; stops when they order.',
 'lifecycle', 'P2', 'churn_risk_high',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "churn_risk_high"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "after_exit",
  "cooldown": "P90D",
  "on_retrigger_while_active": "ignore",
  "entry_key": "churn:{{enrollment.contact_id}}:{{event.period}}"
 },
 "goals": [
  {
   "id": "g_order",
   "event": "order_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  },
  {
   "id": "g_order_cod",
   "event": "order_cod_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "We miss you",
   "config": {
    "template_key": "churn_rescue",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P2D"
 }
}$j$::jsonb,
 '[{"key": "churn_rescue", "channel": "whatsapp"}]'::jsonb),

('order_due_reminder', 'Running low? (predicted)',
 'On the day a customer’s own predicted next order date arrives (worked out nightly from how often they buy), reminds them to reorder what they bought last. Different from “Time to reorder”, which uses each product’s usual reorder time: if both are on, a customer gets only the one that triggers first. Skips customers at high churn risk; stops when they order.',
 'lifecycle', 'P2', 'order_due',
 $j${
 "schema_version": "1.0",
 "trigger": {
  "type": "order_due"
 },
 "entry": {
  "require_channel_reachable": [
   "whatsapp"
  ]
 },
 "reentry": {
  "mode": "always_new",
  "on_retrigger_while_active": "ignore",
  "entry_key": "due:{{enrollment.contact_id}}:{{event.due_on}}"
 },
 "goals": [
  {
   "id": "g_order",
   "event": "order_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  },
  {
   "id": "g_order_cod",
   "event": "order_cod_created",
   "action": "exit_enrollment",
   "counts_as_conversion": true
  }
 ],
 "nodes": [
  {
   "id": "n_send",
   "type": "send_whatsapp",
   "label": "Reorder reminder",
   "config": {
    "template_key": "order_due_reminder",
    "max_delay": "PT2H"
   }
  },
  {
   "id": "n_exit",
   "type": "exit",
   "config": {}
  }
 ],
 "edges": [
  {
   "from": "trigger",
   "to": "n_send"
  },
  {
   "from": "n_send",
   "to": "n_exit"
  }
 ],
 "settings": {
  "timezone_strategy": "contact",
  "respect_quiet_hours": true,
  "respect_frequency_caps": true,
  "max_enrollment_age": "P2D"
 }
}$j$::jsonb,
 '[{"key": "order_due_reminder", "channel": "whatsapp"}]'::jsonb)
on conflict (key) do update set name = excluded.name, description = excluded.description,
  default_definition = excluded.default_definition, required_templates = excluded.required_templates,
  trigger_type = excluded.trigger_type,
  -- a new version only when what the playbook does changes (re-running the seed is not an update)
  version = playbooks.version + case
    when playbooks.default_definition is distinct from excluded.default_definition
      or playbooks.trigger_type is distinct from excluded.trigger_type then 1 else 0 end,
  updated_at = case
    when playbooks.default_definition is distinct from excluded.default_definition
      or playbooks.trigger_type is distinct from excluded.trigger_type then now() else playbooks.updated_at end;

-- guard: every node type used by a playbook must be a known doc 08 node type
do $$
declare bad text;
begin
  select string_agg(distinct p.key || ':' || (n ->> 'type'), ', ') into bad
    from playbooks p, jsonb_array_elements(p.default_definition -> 'nodes') n
   where not ((n ->> 'type') = any (app.journey_node_types()));
  if bad is not null then
    raise exception 'unknown journey node types in playbooks: %', bad;
  end if;
end $$;

commit;
