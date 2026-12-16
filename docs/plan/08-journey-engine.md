# 08 — Journey Engine

Owner team: Messaging (Workflow/Journey Engineer lead; Channel Engineer; Data Engineer)
Status: planning document, 15 Dec 2026. **Nothing here is built.** All behaviour is planned.
Binding inputs: doc 00 (stack: Trigger.dev for durable runs; canonical table names §9; P1 scope §4), digest. Depends on doc 07 (pre-send gate, consent, quiet hours, caps, STOP), doc 14 (attribution, goal events), doc 05 (SQL), doc 09 (React Flow canvas UI).

Tags: `[DIGEST §x][TAG]` competitor facts; `[EXT-VERIFY]` external rules or vendor API details (incl. Trigger.dev and Shopify specifics); `DEFAULT` = our chosen default, configurable; `ESTIMATE`; `HYPOTHESIS`; `OPEN`.

---

## 1. Goals and non-goals

**Goals (P1)**
1. Merchants can build journeys on a visual canvas (React Flow) and launch prebuilt playbooks in a few clicks: abandoned cart 1/2/3 (30m / 24h / 72h), COD confirmation, COD-to-prepaid, welcome, browse abandonment, order/shipping status (doc 00 §4).
2. Execution is **durable** (survives deploys, restarts), **exactly-once per send** from the merchant's point of view, **cancellable** the moment a goal is hit (e.g. order placed cancels the cart journey).
3. Every send passes the doc 07 pre-send gate (consent, suppression, window, quiet hours, frequency caps, template status, channel health).
4. Journeys are **versioned**; published versions are immutable; each enrollment is pinned to a version.
5. Test mode and dry-run with audience and cost estimate before going live (Retner MCP dry-run pattern [DIGEST §2][CONFIRMED]).
6. Minimal inbound: button payloads and STOP route into journeys (no inbox UI — P2).

**Non-goals (P1)**: A/B split node (P2, schema reserved), loops/jumps back to earlier nodes, SMS/RCS/IG send nodes (P2/P3, reserved), AI nodes (P2), per-node custom code, cross-journey orchestration ("if in journey X then…" — P2).

---

## 2. Concepts and tables

| Concept | Table (canonical, doc 00 §9) | Notes |
|---|---|---|
| Journey (the container: name, status, current published version) | `journeys` | mutable metadata |
| Journey version (definition JSON) | `journey_versions` | immutable once `published`; carries `workspace_id` (D8 rule 2) |
| Prebuilt playbook (global definition template) | `playbooks` | global, not tenant; copied into a workspace as a new journey + draft version |
| Enrollment (one contact going through one version) | `journey_enrollments` | pinned `journey_version_id`; holds context snapshot |
| Step execution record | `journey_step_runs` | one row per node visit; idempotency key |
| Outbound message | `messages`, `message_events`, `message_charges` | created by send nodes |
| Trigger source events | `inbound_events` → normalised commerce tables (`checkouts`, `orders`, `fulfillments`, …), `inbound_messages` | |
| Goal / conversion | `conversions`, `attribution_touches` | doc 14 |

### 2.1 Column needs (inputs to doc 05)

`journeys`: `workspace_id`, `id`, `name`, `status` (`draft|active|paused|stopped|archived`), `playbook_key` (nullable), `current_version_id`, `created_by`, `created_at`, `updated_at`, `is_test_mode bool`.

`journey_versions`: `workspace_id`, `id`, `journey_id` (composite FK), `version int`, `status` (`draft|published|superseded|archived`), `definition jsonb` (schema §3), `definition_sha256`, `schema_version text`, `published_at`, `published_by`, `dry_run_report jsonb`, `created_at`. Trigger: UPDATE of `definition` forbidden when `status <> 'draft'`.

`journey_enrollments`: `workspace_id`, `id`, `journey_id`, `journey_version_id`, `contact_id` (composite FKs), `status` (`active|waiting|completed|goal_reached|exited|cancelled|failed`), `exit_reason`, `entry_event_id`, `entry_key` (dedupe key, §6.2), `context jsonb` (snapshot: checkout/order ids, cart items, amounts, discount codes), `current_node_id`, `trigger_run_id` (Trigger.dev run id), `wait_token_id` (nullable), `enrolled_at`, `ended_at`, `is_test bool`.
Unique partial index: `(workspace_id, journey_id, contact_id) WHERE status IN ('active','waiting')` (DEFAULT max 1 concurrent per contact per journey).

`journey_step_runs`: `workspace_id`, `id`, `enrollment_id`, `node_id`, `node_type`, `visit int` (always 1 in P1 since no loops), `idempotency_key` UNIQUE per workspace, `status` (`scheduled|running|succeeded|skipped|deferred|failed|cancelled`), `outcome` (e.g. `sent`, `skipped_no_consent`, `skipped_freq_cap`, `deferred_quiet_hours`, `branch:true`, `event_received`, `timeout`), `message_id` (nullable), `attempt int`, `scheduled_for`, `started_at`, `finished_at`, `error jsonb`.

---

## 3. Journey definition — JSON schema

### 3.1 Shape

A definition is a **directed acyclic graph**: one `trigger`, nodes, edges, plus journey-level `goals`, `entry`, `reentry`, `settings`. Node ids are stable strings (`n_cart1`) kept across versions so analytics can compare versions per node (doc 14). In `edges`, the reserved id `trigger` is the source of the first edge.

```mermaid
flowchart LR
  T((trigger)) --> W1[wait_delay 30m]
  W1 --> S1[send_whatsapp cart_reminder_1]
  S1 --> W2[wait_delay 24h]
  W2 --> C{condition: has marketing email?}
  C -- true --> S2[send_email cart_2]
  C -- false --> S2w[send_whatsapp cart_reminder_2_offer]
  S2 --> X((exit))
  S2w --> X
  G[[goal: order_placed -> cancel]] -.-> W1
```

### 3.2 JSON Schema (draft 2020-12, planned `schema_version: "1.0"`)

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://schemas.platform.example/journey-definition/1.0.json",
  "title": "JourneyDefinition",
  "type": "object",
  "required": ["schema_version", "trigger", "nodes", "edges", "settings"],
  "additionalProperties": false,
  "properties": {
    "schema_version": { "const": "1.0" },
    "trigger": { "$ref": "#/$defs/Trigger" },
    "entry": {
      "type": "object",
      "description": "Filters evaluated once at enrollment time",
      "properties": {
        "conditions": { "$ref": "#/$defs/ConditionGroup" },
        "require_channel_reachable": { "type": "array", "items": { "enum": ["whatsapp", "email"] } }
      },
      "additionalProperties": false
    },
    "reentry": {
      "type": "object",
      "required": ["mode"],
      "properties": {
        "mode": { "enum": ["never", "after_exit", "always_new"] },
        "cooldown": { "type": "string", "format": "duration", "description": "ISO-8601, e.g. P1D" },
        "on_retrigger_while_active": { "enum": ["ignore", "update_context", "restart"] },
        "entry_key": { "type": "string", "description": "Template for dedupe key, e.g. 'checkout:{{event.checkout_id}}'" }
      },
      "additionalProperties": false
    },
    "goals": {
      "type": "array",
      "items": { "$ref": "#/$defs/Goal" }
    },
    "nodes": {
      "type": "array",
      "minItems": 1,
      "items": { "$ref": "#/$defs/Node" }
    },
    "edges": {
      "type": "array",
      "items": {
        "type": "object",
        "required": ["from", "to"],
        "properties": {
          "from": { "type": "string" },
          "to": { "type": "string" },
          "port": { "type": "string", "description": "out | true | false | event | timeout | branch:<id> | choice:<id>" }
        },
        "additionalProperties": false
      }
    },
    "settings": {
      "type": "object",
      "required": ["timezone_strategy"],
      "properties": {
        "timezone_strategy": { "enum": ["contact", "workspace"] },
        "respect_quiet_hours": { "type": "boolean", "default": true },
        "respect_frequency_caps": { "type": "boolean", "default": true },
        "max_enrollment_age": { "type": "string", "format": "duration", "default": "P14D" },
        "conversion_window": { "type": "string", "format": "duration", "description": "Attribution click window override, doc 14" },
        "test_mode": {
          "type": "object",
          "properties": {
            "enabled": { "type": "boolean" },
            "time_scale": { "type": "number", "minimum": 1, "maximum": 3600, "description": "Divide all waits by this" },
            "allowed_recipients": { "type": "array", "items": { "type": "string" } }
          }
        }
      },
      "additionalProperties": false
    }
  },
  "$defs": {
    "Duration": { "type": "string", "pattern": "^P(?!$)(\\d+D)?(T(\\d+H)?(\\d+M)?(\\d+S)?)?$" },
    "Trigger": {
      "type": "object",
      "required": ["type"],
      "properties": {
        "type": {
          "enum": [
            "checkout_abandoned",
            "order_created",
            "order_cod_created",
            "order_paid",
            "fulfillment_created",
            "fulfillment_status_changed",
            "customer_created",
            "marketing_consent_granted",
            "product_viewed",
            "cart_updated",
            "segment_entered",
            "api_event",
            "date_attribute"
          ]
        },
        "abandon_after": { "$ref": "#/$defs/Duration", "description": "checkout_abandoned only; DEFAULT PT30M" },
        "filters": { "$ref": "#/$defs/ConditionGroup" },
        "event_name": { "type": "string", "description": "api_event only" }
      },
      "additionalProperties": false
    },
    "Goal": {
      "type": "object",
      "required": ["id", "event", "action"],
      "properties": {
        "id": { "type": "string" },
        "event": { "enum": ["order_created", "order_paid", "checkout_completed", "payment_link_paid", "cod_confirmed", "custom_event"] },
        "match": { "$ref": "#/$defs/ConditionGroup", "description": "e.g. order.customer == enrollment.contact" },
        "within": { "$ref": "#/$defs/Duration" },
        "action": { "enum": ["exit_enrollment", "record_only"] },
        "counts_as_conversion": { "type": "boolean", "default": true }
      },
      "additionalProperties": false
    },
    "Node": {
      "type": "object",
      "required": ["id", "type"],
      "properties": {
        "id": { "type": "string", "pattern": "^n_[a-z0-9_]{1,40}$" },
        "type": {
          "enum": [
            "wait_delay",
            "wait_until_event",
            "condition",
            "split_random",
            "send_whatsapp",
            "send_email",
            "send_sms",
            "update_contact",
            "commerce_action",
            "webhook_call",
            "exit"
          ]
        },
        "label": { "type": "string", "maxLength": 80 },
        "config": { "type": "object" }
      },
      "allOf": [
        { "if": { "properties": { "type": { "const": "wait_delay" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/WaitDelay" } } } },
        { "if": { "properties": { "type": { "const": "wait_until_event" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/WaitUntilEvent" } } } },
        { "if": { "properties": { "type": { "const": "condition" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/ConditionNode" } } } },
        { "if": { "properties": { "type": { "const": "split_random" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/SplitRandom" } } } },
        { "if": { "properties": { "type": { "const": "send_whatsapp" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/SendWhatsApp" } } } },
        { "if": { "properties": { "type": { "const": "send_email" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/SendEmail" } } } },
        { "if": { "properties": { "type": { "const": "update_contact" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/UpdateContact" } } } },
        { "if": { "properties": { "type": { "const": "commerce_action" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/CommerceAction" } } } },
        { "if": { "properties": { "type": { "const": "webhook_call" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/WebhookCall" } } } },
        { "if": { "properties": { "type": { "const": "exit" } } }, "then": { "properties": { "config": { "$ref": "#/$defs/Exit" } } } }
      ]
    },
    "WaitDelay": {
      "type": "object",
      "oneOf": [
        { "required": ["duration"] },
        { "required": ["until_time_of_day"] }
      ],
      "properties": {
        "duration": { "$ref": "#/$defs/Duration" },
        "until_time_of_day": { "type": "string", "pattern": "^\\d{2}:\\d{2}$" },
        "relative_to": { "enum": ["previous_step", "enrollment_start"], "default": "previous_step" }
      }
    },
    "WaitUntilEvent": {
      "type": "object",
      "required": ["event", "timeout"],
      "properties": {
        "event": { "enum": ["button_reply", "text_reply", "order_paid", "payment_link_paid", "fulfillment_status_changed", "email_clicked", "message_read", "custom_event"] },
        "match": { "$ref": "#/$defs/ConditionGroup" },
        "choices": {
          "type": "array",
          "description": "button_reply / text_reply: named output ports",
          "items": {
            "type": "object",
            "required": ["id", "payloads"],
            "properties": {
              "id": { "type": "string" },
              "payloads": { "type": "array", "items": { "type": "string" } },
              "text_intents": { "type": "array", "items": { "type": "string" } }
            }
          }
        },
        "timeout": { "$ref": "#/$defs/Duration" }
      }
    },
    "ConditionNode": {
      "type": "object",
      "required": ["if"],
      "properties": { "if": { "$ref": "#/$defs/ConditionGroup" } }
    },
    "ConditionGroup": {
      "type": "object",
      "required": ["op", "rules"],
      "properties": {
        "op": { "enum": ["and", "or"] },
        "rules": {
          "type": "array",
          "items": {
            "oneOf": [
              { "$ref": "#/$defs/ConditionGroup" },
              {
                "type": "object",
                "required": ["field", "operator"],
                "properties": {
                  "field": { "type": "string", "description": "e.g. contact.tags, context.cart.total, order.payment_gateway, contact.consent.marketing.whatsapp, message.n_cart1.status" },
                  "operator": { "enum": ["eq", "neq", "gt", "gte", "lt", "lte", "in", "not_in", "contains", "not_contains", "exists", "not_exists", "is_true", "is_false"] },
                  "value": {}
                }
              }
            ]
          }
        }
      }
    },
    "SplitRandom": {
      "type": "object",
      "description": "P2 (A/B). Rejected by validator in P1.",
      "required": ["branches"],
      "properties": {
        "branches": {
          "type": "array",
          "minItems": 2,
          "maxItems": 5,
          "items": { "type": "object", "required": ["id", "weight"], "properties": { "id": { "type": "string" }, "weight": { "type": "integer", "minimum": 1, "maximum": 100 } } }
        },
        "holdout": { "type": "boolean", "description": "One branch sends nothing (for incrementality, doc 14)" }
      }
    },
    "SendWhatsApp": {
      "type": "object",
      "required": ["template_key"],
      "properties": {
        "template_key": { "type": "string", "description": "workspace template key; resolved to approved template_version at publish (pinned)" },
        "template_version_id": { "type": "string", "description": "filled by publish step; immutable in published version" },
        "language_strategy": { "enum": ["contact_language", "fixed"], "default": "contact_language" },
        "language": { "type": "string" },
        "variables": {
          "type": "object",
          "additionalProperties": {
            "type": "object",
            "required": ["source"],
            "properties": {
              "source": { "type": "string", "description": "e.g. contact.first_name, context.checkout.recovery_url, context.order.name" },
              "default": { "type": "string" },
              "transform": { "enum": ["none", "currency_inr", "short_link", "title_case", "date_short"] }
            }
          }
        },
        "button_payloads": { "type": "object", "description": "quick-reply index -> choice id; engine encodes enrollment ref" },
        "fallback": {
          "type": "object",
          "properties": {
            "on": { "type": "array", "items": { "enum": ["not_whatsapp_user", "template_unavailable", "no_consent_whatsapp"] } },
            "send_email_template_key": { "type": "string" }
          }
        },
        "max_delay": { "$ref": "#/$defs/Duration", "description": "if deferred longer than this (quiet hours, limits) then skip" }
      }
    },
    "SendEmail": {
      "type": "object",
      "required": ["email_template_key"],
      "properties": {
        "email_template_key": { "type": "string" },
        "template_version_id": { "type": "string" },
        "subject_override": { "type": "string" },
        "variables": { "type": "object" },
        "max_delay": { "$ref": "#/$defs/Duration" }
      }
    },
    "UpdateContact": {
      "type": "object",
      "properties": {
        "add_tags": { "type": "array", "items": { "type": "string" } },
        "remove_tags": { "type": "array", "items": { "type": "string" } },
        "set_attributes": { "type": "object" }
      }
    },
    "CommerceAction": {
      "type": "object",
      "required": ["action"],
      "properties": {
        "action": { "enum": ["add_order_tag", "remove_order_tag", "add_order_note", "cancel_order"] },
        "value": { "type": "string" },
        "requires_merchant_opt_in": { "type": "boolean", "description": "cancel_order always true" }
      }
    },
    "WebhookCall": {
      "type": "object",
      "required": ["webhook_endpoint_id", "method"],
      "properties": {
        "webhook_endpoint_id": { "type": "string", "description": "refers to webhook_endpoints (signed, doc 06)" },
        "method": { "enum": ["POST", "PUT"] },
        "body_template": { "type": "object" },
        "timeout_ms": { "type": "integer", "maximum": 10000, "default": 5000 },
        "retries": { "type": "integer", "maximum": 5, "default": 3 },
        "on_failure": { "enum": ["continue", "exit"], "default": "continue" },
        "save_response_to": { "type": "string", "description": "context.webhook.<name>; JSON <= 8 KB" }
      }
    },
    "Exit": {
      "type": "object",
      "properties": { "reason": { "type": "string", "default": "completed" } }
    }
  }
}
```

### 3.3 Validation rules beyond JSON Schema (publish-time validator)

| # | Rule | Error shown |
|---|---|---|
| V1 | Exactly one trigger; graph is acyclic; every node reachable from trigger; every non-exit node has ≥1 outgoing edge; ports match node type (condition → `true`+`false`; wait_until_event → each choice + `timeout`) | "Node X has no next step" |
| V2 | Every `send_*` resolves to an **approved** template version (WhatsApp) or a verified email domain; pinned into `template_version_id` | "Template cart_reminder_2 is still pending approval" |
| V3 | Purpose check: if template is MARKETING and trigger is transactional-only (e.g. `order_cod_created`), warn: "Contacts without marketing consent will be skipped at this step" | warning |
| V4 | Total path length (sum of waits) ≤ `max_enrollment_age` | error |
| V5 | `split_random` rejected in P1 | "A/B split is coming in P2" |
| V6 | `webhook_call` endpoint must be active and signed | error |
| V7 | `commerce_action: cancel_order` requires workspace setting `allow_journey_order_cancel = true` and Owner role publish | error |
| V8 | Max 60 nodes per journey (DEFAULT) | error |
| V9 | Variables: each template variable mapped; `short_link` transform required for URL buttons (tracking, doc 14) | error |
| V10 | Goals: at least one goal for marketing journeys (DEFAULT; e.g. order_created) else warning "you won't see recovered revenue" | warning |

---

## 4. Node reference

| Node | P | Ports | Behaviour | Writes |
|---|---|---|---|---|
| `trigger` | P1 | out | Not a node in `nodes[]`; defined in `trigger`. Creates enrollment when event + filters + entry + reentry pass | `journey_enrollments` |
| `wait_delay` | P1 | out | Durable sleep for `duration`, or until next `HH:MM` local. Interruptible by goal (§5.4) | `journey_step_runs` |
| `wait_until_event` | P1 | one per choice + `timeout` (or `event` + `timeout`) | Durable wait for matching event (button reply, payment) or timeout | same |
| `condition` | P1 | true / false | Evaluates rules against **fresh** contact/consent/order state (not only snapshot) | same |
| `split_random` | P2 | branch:<id> | Deterministic hash(enrollment_id, node_id) → branch | same |
| `send_whatsapp` | P1 | out | Pre-send gate (doc 07 §12) → send template → record. **Continues to `out` on skip too** (outcome recorded) | `messages`, `message_charges` |
| `send_email` | P1 | out | same for email | same |
| `send_sms` | P2 | out | DLT-template send | same |
| `update_contact` | P1 | out | Tags/attributes on `contacts` | `contacts`, `audit_logs` (system actor) |
| `commerce_action` | P1 (tags/notes); cancel = P1 behind opt-in | out | Shopify Admin API order tag/note; cancel via Shopify order cancel [EXT-VERIFY API] | `orders` (sync), `audit_logs` |
| `webhook_call` | P1 | out | Signed HTTP call to merchant endpoint; retries | `webhook_deliveries` (reuse) |
| `exit` | P1 | — | Ends enrollment `completed` with reason | enrollment |

"Skip continues" rationale: a cart step skipped for frequency cap should still let step 3 run later. A merchant can add a `condition` on `message.n_x.status` to change this.

---

## 5. Execution on Trigger.dev

### 5.1 Architecture

```mermaid
flowchart TD
  subgraph Ingress
    WH[Shopify / Meta / SES webhooks] --> IE[(inbound_events)]
  end
  IE --> NP[task: normalise-event\nidempotency = inbound_events.dedupe_key]
  NP --> CT[(checkouts / orders / fulfillments /\ninbound_messages)]
  NP --> ER[task: event-router]
  ER -->|trigger match| EN[task: enroll\nidempotency = journey_id + entry_key]
  ER -->|goal match| GL[goal handler: mark goal_reached\n+ complete interrupt token]
  ER -->|button / reply match| WP[complete waitpoint token\nfor waiting enrollment]
  EN --> RUN[task: enrollment-runner\n1 durable run per enrollment]
  RUN -->|wait_delay / wait_until_event| WAIT[(Trigger.dev waitpoints\ncheckpointed, no compute)]
  RUN -->|send node| SEND[task: send-step\nidempotency = enrollment x node x visit]
  SEND --> GATE[pre-send gate doc 07]
  GATE --> ADP[provider adapter]
  RUN --> SR[(journey_step_runs)]
  CR[cron: abandoned-checkout sweeper every 1 min] --> ER
  CR2[cron: reconciler every 10 min] --> RUN
```

Trigger.dev concepts used: durable tasks with checkpoint-resume waits (`wait.for`, `wait.until`), waitpoint tokens with timeout (`wait.forToken` / `wait.createToken`), idempotency keys on `trigger()`, per-queue concurrency limits with `concurrencyKey` (per workspace), `runs.cancel`, tags, retries config, schedules (cron) [EXT-VERIFY exact API names and limits for the Trigger.dev version we adopt, v4 assumed].

### 5.2 Enrollment runner (pseudocode)

```ts
export const enrollmentRunner = task({
  id: "enrollment-runner",
  queue: { name: "journeys", concurrencyLimit: 200 },           // ESTIMATE, tune
  retry: { maxAttempts: 3 },
  run: async ({ enrollmentId, workspaceId }) => {
    let enr = await loadEnrollment(workspaceId, enrollmentId);   // RLS-scoped service role w/ workspace_id
    const def = await loadVersion(enr.journey_version_id);       // immutable, cacheable
    let node = firstNodeAfterTrigger(def);
    while (node) {
      enr = await loadEnrollment(workspaceId, enrollmentId);     // cooperative cancellation check
      if (enr.status !== "active" && enr.status !== "waiting") return;
      if (await goalAlreadyMet(enr, def)) { await endEnrollment(enr, "goal_reached"); return; }

      const key = `enr:${enr.id}:node:${node.id}:v1`;            // idempotency per enrollment x step
      switch (node.type) {
        case "wait_delay": {
          const until = computeUntil(node.config, enr, def.settings);   // test_mode time_scale applied
          await recordStep(key, "scheduled", { scheduled_for: until });
          const r = await wait.forToken(enr.interruptTokenId, { timeout: until });  // goal completes token
          if (r.ok) { await endEnrollment(enr, "goal_reached"); return; }        // interrupted by goal
          await recordStep(key, "succeeded", { outcome: "elapsed" });
          node = next(def, node, "out"); break;
        }
        case "wait_until_event": {
          const token = await getOrCreateEventToken(enr, node);       // stored on enrollment.wait_token_id
          const r = await wait.forToken(token, { timeout: node.config.timeout });
          const port = r.ok ? r.output.choiceId ?? "event" : "timeout";
          await recordStep(key, "succeeded", { outcome: port });
          node = next(def, node, port); break;
        }
        case "condition": {
          const ok = evaluate(node.config.if, await freshState(enr));
          await recordStep(key, "succeeded", { outcome: `branch:${ok}` });
          node = next(def, node, ok ? "true" : "false"); break;
        }
        case "send_whatsapp": case "send_email": {
          const res = await sendStep.triggerAndWait({ enrollmentId, nodeId: node.id },
                                                    { idempotencyKey: key });
          // res.outcome: sent | skipped_* | deferred_until(t) -> runner waits then re-calls with same key+":d1"
          node = next(def, node, "out"); break;
        }
        // update_contact, commerce_action, webhook_call similar: child task with idempotency key
        case "exit": await endEnrollment(enr, node.config.reason ?? "completed"); return;
      }
    }
  }
});
```

Notes:
- **Idempotency key per enrollment × step**: `enr:{enrollment_id}:node:{node_id}:v{visit}`. Used (a) as Trigger.dev idempotency key for the child task, (b) as UNIQUE `journey_step_runs.idempotency_key`, (c) passed to the provider adapter as our client reference (`messages.idempotency_key` unique) so a retried child task never sends twice. If the child crashes after the provider accepted the message but before we stored the result, the retry finds the `messages` row in `sending` state and **reconciles** (via provider status webhook / lookup) instead of resending. Meta Cloud API has no general idempotency header [EXT-VERIFY], so our DB row written **before** the API call with state `sending` is the guard; a stale `sending` row older than 10 min without a provider id is marked `unknown` and not resent automatically for marketing (prefer missing over duplicate), but is resent for transactional COD confirmation after a provider lookup (DEFAULT).
- **Deferral** (quiet hours, messaging limit) returns `deferred_until`; runner waits (interruptible) and calls the send child again with key suffix `:d1`, `:d2` (max 3 deferrals, and never beyond `max_delay`).
- **Goal interruption**: each enrollment has one `interruptTokenId`. Any wait races against it. The goal handler completes the token → runner wakes, ends enrollment. If the runner is not waiting (e.g. mid-send), the cooperative check at loop top catches it.
- **Belt and braces**: the send child re-checks the goal condition against DB right before the gate (e.g. `exists order for contact created after enrollment.enrolled_at`). This covers Shopify webhook delays.

### 5.3 Retries

| Layer | Policy | Notes |
|---|---|---|
| Provider transient errors (5xx, throttling) | In adapter: 3 quick retries (200ms, 1s, 4s jitter); then child task retry: up to 5 attempts, exponential backoff base 30s, max 30 min | Same idempotency key |
| Non-retryable provider errors | No retry; outcome `failed_*` recorded; journey continues to `out` | doc 07 §3.13 classes |
| Webhook_call node | 3 retries exp backoff (10s, 60s, 5m); `on_failure` decides | Separate from outbound event webhooks (doc 06) but reuses signing |
| Runner task crash | Trigger.dev resumes from last checkpoint; loop is safe because each step is idempotent | |
| Stuck enrollments | Reconciler cron: enrollments `active` with no step activity for > expected wait + 1h → re-trigger runner (idempotent) or mark `failed` after 3 tries | alert |

### 5.4 Cancellation

| Cause | Mechanism | Enrollment status |
|---|---|---|
| Goal event (order placed for cart journey; payment link paid for COD-to-prepaid; `cod_confirmed`) | event-router → goal handler: UPDATE enrollment `goal_reached` WHERE active; complete interrupt token; insert `conversions` link (doc 14) | `goal_reached` |
| STOP (marketing) | doc 07 §4: cancel all active enrollments whose remaining send nodes are all marketing on that channel. Mixed journeys continue but marketing sends will be skipped by the gate | `cancelled` reason `optout` |
| STOP ALL / erasure | cancel all enrollments for contact | `cancelled` |
| Journey stopped by merchant | bulk: set `cancelled` + `runs.cancel` in batches of 500 | `cancelled` reason `journey_stopped` |
| Journey paused | no new enrollments; existing runners **hold before next send** (wait on journey-resume token, max `max_enrollment_age`) | `waiting` |
| Order cancelled (for COD/order status journeys) | goal-like "exit event" configured in playbook | `exited` reason `order_cancelled` |
| max_enrollment_age reached | runner checks; reconciler sweeps | `exited` reason `expired` |

```mermaid
stateDiagram-v2
  [*] --> active: enroll
  active --> waiting: wait node
  waiting --> active: timer / event
  active --> completed: exit node
  waiting --> goal_reached: goal event
  active --> goal_reached: goal (cooperative check)
  waiting --> cancelled: STOP / journey stopped / erasure
  active --> cancelled
  waiting --> exited: exit event / expired
  active --> failed: unrecoverable error
  completed --> [*]
  goal_reached --> [*]
  cancelled --> [*]
  exited --> [*]
  failed --> [*]
```

### 5.5 Throughput, cost and the fallback design

ESTIMATE: 1,000 merchants × ~2,000 cart enrollments/month + ~1,500 order/COD enrollments/month ≈ **3.5M enrollments/month**, each a long-lived run with 1–4 waits. Trigger.dev bills compute while running; waits are checkpointed [EXT-VERIFY pricing model, run count/concurrency limits and waitpoint limits]. Risk: per-run overhead or limits make "one run per enrollment" costly at 10k merchants.

**Decision (P1):** one durable run per enrollment (simplest, best debuggability).
**Spike S-J1 (week 1–2):** load test 100k concurrent waiting runs, 200 sends/s; measure cost per 1M enrollments.
**Fallback design (if S-J1 fails):** "due-queue" — `journey_step_runs` rows with `scheduled_for`; a Trigger.dev cron every minute claims due rows (`FOR UPDATE SKIP LOCKED`, batch 1,000) and fans out send tasks. Goal cancellation becomes a DB update. The JSON definition and idempotency rules are unchanged, so switching is an engine-internal change.

Concurrency: per-workspace `concurrencyKey` on the send queue so one merchant's broadcast-sized journey can't starve others (DEFAULT 20 concurrent sends per workspace, 200 global, tuned with Meta per-number throughput, doc 07 §3.6).

---

## 6. Enrollment rules

### 6.1 Entry pipeline

```mermaid
flowchart TD
  E[event] --> A{journey active &\ntrigger type matches?}
  A -- no --> Z[drop]
  A -- yes --> B{trigger.filters pass?}
  B -- no --> Z
  B -- yes --> C[resolve contact\ndoc 14 identity resolution]
  C --> D{entry.conditions pass?}
  D -- no --> Z1[log entry_rejected reason]
  D -- yes --> F{reentry rules\n§6.2}
  F -- reject --> Z1
  F -- update_context --> U[update active enrollment context]
  F -- allow --> G[insert journey_enrollments\nunique entry_key]
  G --> H[trigger enrollment-runner\nidempotency = journey_id + entry_key]
```

Entry is **not** blocked by missing consent (consent is checked per send), except when `entry.require_channel_reachable` is set — then contacts with no allowed channel at entry are rejected with reason `no_reachable_channel` (keeps enrollments and dashboards clean). DEFAULT for marketing playbooks: require reachable (WhatsApp marketing or email marketing consent).

### 6.2 Re-entry rules

| Setting | Meaning | Cart default | COD default | Welcome default |
|---|---|---|---|---|
| `entry_key` | dedupe key; same key never enrolls twice | `checkout:{checkout_id}` | `order:{order_id}` | `contact:{contact_id}` |
| `mode` | `never` = once per contact ever; `after_exit` = again after previous ended; `always_new` = parallel allowed (only with different entry_key) | `after_exit` | `always_new` (one per order) | `never` |
| `cooldown` | min gap after previous enrollment ended | `P1D` | — | — |
| `on_retrigger_while_active` | `ignore`, `update_context` (e.g. cart changed: new items/total, keep timers), `restart` (reset timers) | `update_context` | `ignore` | `ignore` |

Interakt allows one ongoing campaign per Shopify event [DIGEST §3][CONFIRMED]; we allow multiple journeys on the same trigger, but warn when two active journeys share trigger + overlapping filters ("contacts may receive both").

### 6.3 Frequency caps, consent and quiet hours inside journeys

- Every send node calls the doc 07 §12 gate at dispatch time. Journeys never bypass it.
- Caps (doc 07 §9.2): marketing 2/24h and 5/7d per channel by DEFAULT; on cap → step **skipped** with `skipped_freq_cap`.
- Quiet hours (doc 07 §9.1): marketing defers to 09:00 + jitter; if deferral exceeds the node's `max_delay` → skipped `skipped_quiet_hours_expired`. DEFAULT `max_delay` = **PT12H** for marketing sends. Why 12h and not shorter: a checkout abandoned at 23:10 makes reminder 1 due at 23:40, deferred to ~09:10 next day (9.5h). A 6h limit would skip every night-time cart, which is a large share of Indian D2C traffic (ESTIMATE). 12h lets the morning send happen while still dropping truly stale reminders.
- Consent is evaluated on **current** state at send time, so a contact who opts in mid-journey gets later steps.

### 6.4 Contact merge and deletion mid-journey

- If identity resolution merges two contacts (doc 14 §5), active enrollments of the merged-away contact are re-pointed to the survivor; duplicates by `entry_key` → keep the older, cancel newer (`cancelled` reason `merged_duplicate`).
- Erasure cancels all enrollments (doc 07 §11.2).

---

## 7. Minimal inbound processing (P1)

Scope: button payloads, quick replies, simple text intents for waiting enrollments, STOP/START. No inbox UI. Unhandled messages are stored in `inbound_messages` and forwarded as `inbound_message.received` outbound webhook (doc 06) and optionally email digest to merchant (DEFAULT ON, hourly) so customers aren't ignored.

### 7.1 Button payload format

Quick-reply payloads are set per message at send time [EXT-VERIFY template quick-reply payload parameter and max length]. Format:

```
j1.{enrollment_short_id}.{node_id_short}.{choice_id}.{mac4}
e.g. j1.8fK2aQ.c1.confirm.x7Q9
```

- `enrollment_short_id`: base62 of a 64-bit surrogate (lookup table index on `journey_enrollments`).
- `mac4`: first 4 chars of base62 HMAC (workspace key) over the rest — protects against crafted payloads via API clients. Not security-critical but cheap.
- Opt-out button payload: `optout.marketing`; resubscribe: `optin.marketing`.

### 7.2 Router order

```mermaid
flowchart TD
  M[inbound message] --> A{button payload?}
  A -- optout/optin --> K[consent handler doc 07 §4]
  A -- j1.* --> B{enrollment active & waiting on node?}
  B -- yes --> C[complete waitpoint token with choiceId]
  B -- no, already decided/expired --> D[session reply: 'Already noted' or 'This request has expired' - DEFAULT texts]
  A -- no payload --> E{STOP/START keyword?}
  E -- yes --> K
  E -- no --> F{contact has enrollment waiting on text_reply/button_reply?}
  F -- yes --> G{text intent match?\n'yes','haan','confirm','1' -> confirm\n'no','cancel','nahi','2' -> cancel}
  G -- match --> C
  G -- none --> H[store unhandled + forward]
  F -- no --> H
```

Text intent list is per choice (`text_intents` in schema); Hindi/Hinglish defaults included. Ambiguous text (e.g. "yes but change address") → unhandled + forwarded; COD journey stays waiting until timeout.

Every inbound message also updates `wa_last_inbound_at` (doc 07 §3.8) — which means acknowledgements ("Thanks! Your order is confirmed") can be free-form session messages within the window.

---

## 8. Prebuilt playbooks (P1) — full specs

Stored in `playbooks` (global). Installing a playbook copies the definition into a workspace `journeys` + draft `journey_versions`, maps template keys to the workspace's template pack (doc 07 §3.7.4), and opens the canvas in **test mode** (inactive — Retner's "new assistants created inactive" pattern [DIGEST §2][CONFIRMED]).

Competitor context: Kwik case studies show welcome, abandoned cart 1/2/3, browse abandonment, COD confirmation, prepaid nudge, with cart delay 30 min [DIGEST §1][CONFIRMED]; Retner focuses on cart recovery, COD confirmation, COD-to-prepaid [DIGEST §2][CONFIRMED]; QuickReply has COD Confirmation and COD To Prepaid [DIGEST §13][CONFIRMED]; BiteSpeed does COD confirmation via voice agent [DIGEST §6][CONFIRMED]; Wati's COD-to-prepaid is partial [DIGEST §4][CONFIRMED]. These are table stakes; our difference must be transparency (skip reasons, honest attribution) and reliability, not the flow list.

### 8.1 Abandoned cart 1/2/3 (default 30m / 24h / 72h)

Trigger: `checkout_abandoned` = a Shopify checkout with phone or email, not completed, no order by same contact, **30 min** after last checkout update (DEFAULT; configurable 15m–6h). We compute it ourselves via a sweeper cron on `checkouts` (`updated_at <= now()-abandon_after AND completed_at IS NULL AND not enrolled`), rather than relying on a platform's abandoned-checkout event. Interakt's Shopify abandoned checkout fires after 15 min [DIGEST §3][CONFIRMED]; Kwik shows 30 min [DIGEST §1][CONFIRMED]. Delays are measured from **abandonment detection** for step 1 and from the **checkout's last activity** for steps 2 and 3 (`relative_to: enrollment_start`), so quiet-hours deferral of step 1 does not push later steps.

```json
{
  "schema_version": "1.0",
  "trigger": {
    "type": "checkout_abandoned",
    "abandon_after": "PT30M",
    "filters": { "op": "and", "rules": [
      { "field": "context.checkout.total", "operator": "gt", "value": 0 },
      { "field": "context.checkout.has_contact", "operator": "is_true" }
    ]}
  },
  "entry": { "require_channel_reachable": ["whatsapp", "email"] },
  "reentry": { "mode": "after_exit", "cooldown": "P1D", "on_retrigger_while_active": "update_context", "entry_key": "checkout:{{event.checkout_id}}" },
  "goals": [
    { "id": "g_order", "event": "order_created", "match": { "op": "and", "rules": [{ "field": "order.contact_id", "operator": "eq", "value": "{{enrollment.contact_id}}" }] }, "within": "P7D", "action": "exit_enrollment", "counts_as_conversion": true },
    { "id": "g_checkout_done", "event": "checkout_completed", "action": "exit_enrollment", "counts_as_conversion": true }
  ],
  "nodes": [
    { "id": "n_cart1", "type": "send_whatsapp", "label": "Reminder 1 (30 min)",
      "config": { "template_key": "cart_reminder_1",
        "variables": {
          "1": { "source": "contact.first_name", "default": "there", "transform": "title_case" },
          "2": { "source": "context.checkout.first_item_title", "default": "your items" },
          "btn_url_suffix": { "source": "context.checkout.recovery_url", "transform": "short_link" } },
        "fallback": { "on": ["not_whatsapp_user", "no_consent_whatsapp"], "send_email_template_key": "email_cart_1" },
        "max_delay": "PT12H" } },
    { "id": "n_wait2", "type": "wait_delay", "config": { "duration": "P1D", "relative_to": "enrollment_start" } },
    { "id": "n_cart2", "type": "send_whatsapp", "label": "Reminder 2 (24 h, optional offer)",
      "config": { "template_key": "cart_reminder_2_offer",
        "variables": {
          "1": { "source": "contact.first_name", "default": "there" },
          "2": { "source": "workspace.settings.cart_offer_code", "default": "" },
          "btn_url_suffix": { "source": "context.checkout.recovery_url", "transform": "short_link" } },
        "fallback": { "on": ["not_whatsapp_user", "no_consent_whatsapp"], "send_email_template_key": "email_cart_2" },
        "max_delay": "PT12H" } },
    { "id": "n_wait3", "type": "wait_delay", "config": { "duration": "P3D", "relative_to": "enrollment_start" } },
    { "id": "n_cart3", "type": "send_whatsapp", "label": "Reminder 3 (72 h, last call)",
      "config": { "template_key": "cart_reminder_3_last",
        "variables": {
          "1": { "source": "contact.first_name", "default": "there" },
          "btn_url_suffix": { "source": "context.checkout.recovery_url", "transform": "short_link" } },
        "fallback": { "on": ["not_whatsapp_user", "no_consent_whatsapp"], "send_email_template_key": "email_cart_3" },
        "max_delay": "PT12H" } },
    { "id": "n_tag", "type": "update_contact", "config": { "add_tags": ["cart_sequence_completed"] } },
    { "id": "n_exit", "type": "exit", "config": { "reason": "sequence_completed" } }
  ],
  "edges": [
    { "from": "trigger", "to": "n_cart1" },
    { "from": "n_cart1", "to": "n_wait2" },
    { "from": "n_wait2", "to": "n_cart2" },
    { "from": "n_cart2", "to": "n_wait3" },
    { "from": "n_wait3", "to": "n_cart3" },
    { "from": "n_cart3", "to": "n_tag" },
    { "from": "n_tag", "to": "n_exit" }
  ],
  "settings": { "timezone_strategy": "contact", "respect_quiet_hours": true, "respect_frequency_caps": true, "max_enrollment_age": "P7D", "conversion_window": "P1D" }
}
```

Notes: the first step happens immediately at enrollment because the trigger itself waited 30 min. All three templates are MARKETING → need `marketing` consent per channel (doc 07 §8.2). The offer in step 2 is optional — if `cart_offer_code` empty, the merchant picks the no-offer variant at install.

### 8.2 COD confirmation (button replies + timeout)

Goal: reduce RTO by confirming COD orders. Trigger `order_cod_created` (order with COD gateway — gateway names list per store, DEFAULT matches "Cash on Delivery (COD)" and common app gateways [EXT-VERIFY gateway names]).

```json
{
  "schema_version": "1.0",
  "trigger": { "type": "order_cod_created",
    "filters": { "op": "and", "rules": [ { "field": "order.financial_status", "operator": "in", "value": ["pending"] } ] } },
  "entry": { "require_channel_reachable": ["whatsapp"] },
  "reentry": { "mode": "always_new", "on_retrigger_while_active": "ignore", "entry_key": "order:{{event.order_id}}" },
  "goals": [
    { "id": "g_cancelled", "event": "custom_event", "match": { "op": "and", "rules": [{ "field": "event.name", "operator": "eq", "value": "order_cancelled" }] }, "action": "exit_enrollment", "counts_as_conversion": false },
    { "id": "g_paid", "event": "order_paid", "action": "exit_enrollment", "counts_as_conversion": false }
  ],
  "nodes": [
    { "id": "n_ask", "type": "send_whatsapp", "label": "Ask to confirm COD",
      "config": { "template_key": "cod_confirm",
        "variables": {
          "1": { "source": "contact.first_name", "default": "there" },
          "2": { "source": "context.order.name" },
          "3": { "source": "context.order.total", "transform": "currency_inr" } },
        "button_payloads": { "0": "confirm", "1": "cancel", "2": "change_address" },
        "max_delay": "PT10H" } },
    { "id": "n_wait1", "type": "wait_until_event",
      "config": { "event": "button_reply", "timeout": "PT12H",
        "choices": [
          { "id": "confirm", "payloads": ["confirm"], "text_intents": ["yes", "haan", "ha", "confirm", "ok", "1"] },
          { "id": "cancel", "payloads": ["cancel"], "text_intents": ["no", "nahi", "cancel", "2"] },
          { "id": "change_address", "payloads": ["change_address"], "text_intents": ["address", "pata"] } ] } },
    { "id": "n_remind", "type": "send_whatsapp", "label": "Reminder after 12 h",
      "config": { "template_key": "cod_confirm_reminder",
        "variables": { "1": { "source": "context.order.name" } },
        "button_payloads": { "0": "confirm", "1": "cancel", "2": "change_address" } } },
    { "id": "n_wait2", "type": "wait_until_event",
      "config": { "event": "button_reply", "timeout": "PT12H",
        "choices": [
          { "id": "confirm", "payloads": ["confirm"], "text_intents": ["yes", "haan", "confirm", "1"] },
          { "id": "cancel", "payloads": ["cancel"], "text_intents": ["no", "nahi", "cancel", "2"] },
          { "id": "change_address", "payloads": ["change_address"], "text_intents": ["address", "pata"] } ] } },
    { "id": "n_tag_confirmed", "type": "commerce_action", "config": { "action": "add_order_tag", "value": "cod_confirmed" } },
    { "id": "n_ack_confirmed", "type": "send_whatsapp", "label": "Session ack (free-form inside window)",
      "config": { "template_key": "session:cod_confirmed_ack" } },
    { "id": "n_tag_cancel_req", "type": "commerce_action", "config": { "action": "add_order_tag", "value": "cod_cancel_requested" } },
    { "id": "n_cancel_hook", "type": "webhook_call", "config": { "webhook_endpoint_id": "{{workspace.settings.cod_cancel_endpoint}}", "method": "POST", "body_template": { "order_id": "{{context.order.id}}", "reason": "customer_cancelled_via_whatsapp" }, "on_failure": "continue" } },
    { "id": "n_ack_cancel", "type": "send_whatsapp", "config": { "template_key": "session:cod_cancel_ack" } },
    { "id": "n_tag_addr", "type": "commerce_action", "config": { "action": "add_order_tag", "value": "cod_address_change" } },
    { "id": "n_ack_addr", "type": "send_whatsapp", "config": { "template_key": "session:cod_address_ack" } },
    { "id": "n_tag_noreply", "type": "commerce_action", "config": { "action": "add_order_tag", "value": "cod_unconfirmed" } },
    { "id": "n_to_prepaid", "type": "condition", "label": "Offer prepaid after confirm?",
      "config": { "if": { "op": "and", "rules": [ { "field": "workspace.settings.cod_to_prepaid_after_confirm", "operator": "is_true" } ] } } },
    { "id": "n_emit", "type": "update_contact", "config": { "set_attributes": { "last_cod_confirmed_order": "{{context.order.id}}" } } },
    { "id": "n_exit", "type": "exit", "config": {} }
  ],
  "edges": [
    { "from": "trigger", "to": "n_ask" },
    { "from": "n_ask", "to": "n_wait1" },
    { "from": "n_wait1", "to": "n_tag_confirmed", "port": "choice:confirm" },
    { "from": "n_wait1", "to": "n_tag_cancel_req", "port": "choice:cancel" },
    { "from": "n_wait1", "to": "n_tag_addr", "port": "choice:change_address" },
    { "from": "n_wait1", "to": "n_remind", "port": "timeout" },
    { "from": "n_remind", "to": "n_wait2" },
    { "from": "n_wait2", "to": "n_tag_confirmed", "port": "choice:confirm" },
    { "from": "n_wait2", "to": "n_tag_cancel_req", "port": "choice:cancel" },
    { "from": "n_wait2", "to": "n_tag_addr", "port": "choice:change_address" },
    { "from": "n_wait2", "to": "n_tag_noreply", "port": "timeout" },
    { "from": "n_tag_confirmed", "to": "n_ack_confirmed" },
    { "from": "n_ack_confirmed", "to": "n_to_prepaid" },
    { "from": "n_to_prepaid", "to": "n_emit", "port": "true" },
    { "from": "n_to_prepaid", "to": "n_exit", "port": "false" },
    { "from": "n_emit", "to": "n_exit" },
    { "from": "n_tag_cancel_req", "to": "n_cancel_hook" },
    { "from": "n_cancel_hook", "to": "n_ack_cancel" },
    { "from": "n_ack_cancel", "to": "n_exit" },
    { "from": "n_tag_addr", "to": "n_ack_addr" },
    { "from": "n_ack_addr", "to": "n_exit" },
    { "from": "n_tag_noreply", "to": "n_exit" }
  ],
  "settings": { "timezone_strategy": "contact", "respect_quiet_hours": true, "respect_frequency_caps": false, "max_enrollment_age": "P3D" }
}
```

Behaviour decisions:
- Templates are UTILITY → `transactional` purpose (doc 07 §8.2); frequency caps not applied (transactional), soft quiet hours 22:00–08:00 (doc 07 §9.1).
- **We do not cancel orders automatically** in the default playbook: "cancel" tags the order `cod_cancel_requested` and calls the merchant's endpoint if configured; merchant ops cancel in Shopify. `commerce_action: cancel_order` is available only with explicit opt-in (V7) because wrong cancellations cost real money.
- Address change in P1 = tag + ack ("Our team will contact you"); in-chat address capture is P2 (needs inbox/flows).
- Acks are **session messages** (`template_key: "session:*"`) — allowed because the customer just replied, so the 24h window is open (doc 07 §3.8). If somehow closed, gate falls back to skip (no template).
- Timeout: 12h + reminder + 12h = 24h total (DEFAULT). Many merchants ship same/next day; configurable down to 2h.
- `cod_confirmed` emits a goal event that other journeys (COD-to-prepaid) can use.

### 8.3 COD-to-prepaid nudge (payment link)

Trigger: `order_cod_created` (or chained after COD confirmation when `cod_to_prepaid_after_confirm`). Payment link created via store's payment integration (Razorpay/Cashfree payment links or Shopify invoice) [EXT-VERIFY integration APIs; doc 03/04 own]. Goal: `payment_link_paid` → order marked paid (Shopify order transaction / tag) → exit.

```json
{
  "schema_version": "1.0",
  "trigger": { "type": "order_cod_created",
    "filters": { "op": "and", "rules": [
      { "field": "order.total", "operator": "gte", "value": 299 },
      { "field": "order.tags", "operator": "not_contains", "value": "no_prepaid_nudge" } ] } },
  "entry": { "require_channel_reachable": ["whatsapp"] },
  "reentry": { "mode": "always_new", "on_retrigger_while_active": "ignore", "entry_key": "c2p:{{event.order_id}}" },
  "goals": [
    { "id": "g_paid", "event": "payment_link_paid", "match": { "op": "and", "rules": [{ "field": "event.order_id", "operator": "eq", "value": "{{context.order.id}}" }] }, "action": "exit_enrollment", "counts_as_conversion": true },
    { "id": "g_fulfilled", "event": "custom_event", "match": { "op": "and", "rules": [{ "field": "event.name", "operator": "eq", "value": "order_fulfilled" }] }, "action": "exit_enrollment", "counts_as_conversion": false }
  ],
  "nodes": [
    { "id": "n_wait_confirm", "type": "wait_delay", "config": { "duration": "PT10M" } },
    { "id": "n_has_offer", "type": "condition", "config": { "if": { "op": "and", "rules": [ { "field": "workspace.settings.prepaid_incentive_enabled", "operator": "is_true" } ] } } },
    { "id": "n_link_offer", "type": "webhook_call", "label": "Create payment link (internal integration endpoint)",
      "config": { "webhook_endpoint_id": "internal:payment_link", "method": "POST",
        "body_template": { "order_id": "{{context.order.id}}", "amount_rule": "total_minus_incentive" },
        "save_response_to": "context.webhook.paylink", "on_failure": "exit" } },
    { "id": "n_send_offer", "type": "send_whatsapp", "label": "Pay online and save (MARKETING)",
      "config": { "template_key": "cod_to_prepaid_link_offer",
        "variables": {
          "1": { "source": "context.order.name" },
          "2": { "source": "workspace.settings.prepaid_incentive_text" },
          "btn_url_suffix": { "source": "context.webhook.paylink.url", "transform": "short_link" } } } },
    { "id": "n_link_plain", "type": "webhook_call",
      "config": { "webhook_endpoint_id": "internal:payment_link", "method": "POST",
        "body_template": { "order_id": "{{context.order.id}}", "amount_rule": "total" },
        "save_response_to": "context.webhook.paylink", "on_failure": "exit" } },
    { "id": "n_send_plain", "type": "send_whatsapp", "label": "Pay online now (UTILITY)",
      "config": { "template_key": "cod_to_prepaid_link",
        "variables": {
          "1": { "source": "context.order.name" },
          "btn_url_suffix": { "source": "context.webhook.paylink.url", "transform": "short_link" } } } },
    { "id": "n_wait_pay", "type": "wait_until_event", "config": { "event": "payment_link_paid", "timeout": "PT6H" } },
    { "id": "n_mark_paid", "type": "commerce_action", "config": { "action": "add_order_tag", "value": "converted_to_prepaid" } },
    { "id": "n_exit_paid", "type": "exit", "config": { "reason": "converted" } },
    { "id": "n_exit_nopay", "type": "exit", "config": { "reason": "stayed_cod" } }
  ],
  "edges": [
    { "from": "trigger", "to": "n_wait_confirm" },
    { "from": "n_wait_confirm", "to": "n_has_offer" },
    { "from": "n_has_offer", "to": "n_link_offer", "port": "true" },
    { "from": "n_has_offer", "to": "n_link_plain", "port": "false" },
    { "from": "n_link_offer", "to": "n_send_offer" },
    { "from": "n_link_plain", "to": "n_send_plain" },
    { "from": "n_send_offer", "to": "n_wait_pay" },
    { "from": "n_send_plain", "to": "n_wait_pay" },
    { "from": "n_wait_pay", "to": "n_mark_paid", "port": "event" },
    { "from": "n_wait_pay", "to": "n_exit_nopay", "port": "timeout" },
    { "from": "n_mark_paid", "to": "n_exit_paid" }
  ],
  "settings": { "timezone_strategy": "contact", "respect_quiet_hours": true, "respect_frequency_caps": true, "max_enrollment_age": "P2D" }
}
```

Decisions:
- Two variants because the incentive changes the Meta category and therefore consent purpose (doc 07 §3.7.1, §8.2). The offer variant is MARKETING (needs marketing consent; capped); the plain variant is submitted as UTILITY (needs transactional) — Meta may still recategorise [EXT-VERIFY].
- `internal:payment_link` is a reserved internal endpoint (not a merchant webhook) handled by our payments integration; payment-link paid events come back via gateway webhooks into `inbound_events` → `payment_link_paid` event.
- Marking the Shopify order as paid (recording a transaction) is integration-specific [EXT-VERIFY]; P1 DEFAULT = tag + note, with merchant's gateway app handling the financial status where it supports it. OPEN for doc 03.
- Conversion = prepaid conversion count and COD amount converted; doc 14 reports it as "COD→prepaid conversions" and **does not add it to recovered revenue** (the order already existed).

### 8.4 Welcome

Trigger: `marketing_consent_granted` (first marketing opt-in on WhatsApp or email) or `customer_created` with marketing consent.

```json
{
  "schema_version": "1.0",
  "trigger": { "type": "marketing_consent_granted" },
  "reentry": { "mode": "never", "entry_key": "contact:{{enrollment.contact_id}}" },
  "goals": [ { "id": "g_first_order", "event": "order_created", "within": "P14D", "action": "exit_enrollment", "counts_as_conversion": true } ],
  "nodes": [
    { "id": "n_w1", "type": "send_whatsapp", "label": "Welcome + offer",
      "config": { "template_key": "welcome_offer",
        "variables": { "1": { "source": "contact.first_name", "default": "there" },
                       "2": { "source": "workspace.settings.welcome_code", "default": "" },
                       "btn_url_suffix": { "source": "workspace.store_url", "transform": "short_link" } },
        "fallback": { "on": ["not_whatsapp_user", "no_consent_whatsapp"], "send_email_template_key": "email_welcome" },
        "max_delay": "PT12H" } },
    { "id": "n_wait", "type": "wait_delay", "config": { "duration": "P3D" } },
    { "id": "n_ordered", "type": "condition", "config": { "if": { "op": "and", "rules": [ { "field": "contact.orders_count", "operator": "gt", "value": 0 } ] } } },
    { "id": "n_w2", "type": "send_email", "label": "Bestsellers email", "config": { "email_template_key": "email_welcome_bestsellers", "max_delay": "PT12H" } },
    { "id": "n_tag", "type": "update_contact", "config": { "add_tags": ["welcomed"] } },
    { "id": "n_exit", "type": "exit", "config": {} }
  ],
  "edges": [
    { "from": "trigger", "to": "n_w1" },
    { "from": "n_w1", "to": "n_wait" },
    { "from": "n_wait", "to": "n_ordered" },
    { "from": "n_ordered", "to": "n_tag", "port": "true" },
    { "from": "n_ordered", "to": "n_w2", "port": "false" },
    { "from": "n_w2", "to": "n_tag" },
    { "from": "n_tag", "to": "n_exit" }
  ],
  "settings": { "timezone_strategy": "contact", "respect_quiet_hours": true, "respect_frequency_caps": true, "max_enrollment_age": "P14D" }
}
```

### 8.5 Browse abandonment

Trigger: `product_viewed` events from storefront (Shopify Web Pixel extension customer events) [EXT-VERIFY], **only for identified contacts** (logged-in customer, or browser previously identified by our short-link click token / opt-in widget — doc 14 §5). Rule: ≥1 product view, no add-to-cart / checkout / order within 2h.

```json
{
  "schema_version": "1.0",
  "trigger": { "type": "product_viewed",
    "filters": { "op": "and", "rules": [ { "field": "context.contact.identified", "operator": "is_true" } ] } },
  "entry": {
    "conditions": { "op": "and", "rules": [
      { "field": "contact.consent.marketing.whatsapp", "operator": "eq", "value": "granted" } ] },
    "require_channel_reachable": ["whatsapp", "email"] },
  "reentry": { "mode": "after_exit", "cooldown": "P7D", "on_retrigger_while_active": "update_context", "entry_key": "browse:{{enrollment.contact_id}}:{{event.date}}" },
  "goals": [
    { "id": "g_cart", "event": "custom_event", "match": { "op": "and", "rules": [{ "field": "event.name", "operator": "in", "value": ["cart_updated", "checkout_started"] }] }, "action": "exit_enrollment", "counts_as_conversion": false },
    { "id": "g_order", "event": "order_created", "within": "P2D", "action": "exit_enrollment", "counts_as_conversion": true }
  ],
  "nodes": [
    { "id": "n_wait", "type": "wait_delay", "config": { "duration": "PT2H" } },
    { "id": "n_send", "type": "send_whatsapp", "label": "Still thinking about it?",
      "config": { "template_key": "browse_reminder",
        "variables": { "1": { "source": "contact.first_name", "default": "there" },
                       "2": { "source": "context.last_viewed_product.title" },
                       "btn_url_suffix": { "source": "context.last_viewed_product.url", "transform": "short_link" } },
        "fallback": { "on": ["not_whatsapp_user", "no_consent_whatsapp"], "send_email_template_key": "email_browse" },
        "max_delay": "PT12H" } },
    { "id": "n_exit", "type": "exit", "config": {} }
  ],
  "edges": [
    { "from": "trigger", "to": "n_wait" },
    { "from": "n_wait", "to": "n_send" },
    { "from": "n_send", "to": "n_exit" }
  ],
  "settings": { "timezone_strategy": "contact", "respect_quiet_hours": true, "respect_frequency_caps": true, "max_enrollment_age": "P2D", "conversion_window": "P1D" }
}
```

Note: the cooldown of 7 days and one message only are deliberate — browse reminders are the most likely to annoy and drive quality rating down (doc 07 §3.6).

### 8.6 Order and shipping status

One journey with a `fulfillment_status_changed` trigger plus one on `order_created`. Shown here as the shipping one; order confirmation is a single send.

```json
{
  "schema_version": "1.0",
  "trigger": { "type": "fulfillment_status_changed",
    "filters": { "op": "and", "rules": [ { "field": "event.shipment_status", "operator": "in", "value": ["in_transit", "out_for_delivery", "delivered"] } ] } },
  "reentry": { "mode": "always_new", "on_retrigger_while_active": "ignore", "entry_key": "ful:{{event.fulfillment_id}}:{{event.shipment_status}}" },
  "goals": [],
  "nodes": [
    { "id": "n_route", "type": "condition", "label": "Delivered?",
      "config": { "if": { "op": "and", "rules": [ { "field": "event.shipment_status", "operator": "eq", "value": "delivered" } ] } } },
    { "id": "n_ofd_check", "type": "condition", "label": "Out for delivery?",
      "config": { "if": { "op": "and", "rules": [ { "field": "event.shipment_status", "operator": "eq", "value": "out_for_delivery" } ] } } },
    { "id": "n_delivered", "type": "send_whatsapp", "config": { "template_key": "order_delivered", "variables": { "1": { "source": "context.order.name" } } } },
    { "id": "n_ofd", "type": "send_whatsapp", "config": { "template_key": "out_for_delivery", "variables": { "1": { "source": "context.order.name" } } } },
    { "id": "n_shipped", "type": "send_whatsapp",
      "config": { "template_key": "order_shipped",
        "variables": { "1": { "source": "context.order.name" },
                       "2": { "source": "context.fulfillment.tracking_company", "default": "our courier" },
                       "btn_url_suffix": { "source": "context.fulfillment.tracking_url", "transform": "short_link" } } } },
    { "id": "n_exit", "type": "exit", "config": {} }
  ],
  "edges": [
    { "from": "trigger", "to": "n_route" },
    { "from": "n_route", "to": "n_delivered", "port": "true" },
    { "from": "n_route", "to": "n_ofd_check", "port": "false" },
    { "from": "n_ofd_check", "to": "n_ofd", "port": "true" },
    { "from": "n_ofd_check", "to": "n_shipped", "port": "false" },
    { "from": "n_delivered", "to": "n_exit" },
    { "from": "n_ofd", "to": "n_exit" },
    { "from": "n_shipped", "to": "n_exit" }
  ],
  "settings": { "timezone_strategy": "contact", "respect_quiet_hours": false, "respect_frequency_caps": false, "max_enrollment_age": "P1D" }
}
```

Notes: `in_transit` sends once per fulfillment (`entry_key` includes status). Shipment status comes from Shopify fulfillment events (populated by courier apps like Shiprocket/ClickPost) [EXT-VERIFY]; direct courier integrations are P2. Delivery `failure` (NDR) is deliberately excluded from the trigger filter in P1 because it needs merchant-specific copy and actions; an NDR playbook is P2. Order confirmation journey: trigger `order_created`, single `send_whatsapp order_confirmed`, `entry_key: order:{id}`.

### 8.7 Playbook summary

| Playbook | Trigger | Steps | Purpose | Caps | Quiet hrs | Goal / exit | Max age |
|---|---|---|---|---|---|---|---|
| Cart 1/2/3 | checkout_abandoned 30m | 3 sends @ 0 / 24h / 72h from enrollment | marketing | yes | defer, max_delay 12h | order_created / checkout_completed | 7d |
| COD confirmation | order_cod_created | ask → wait 12h → remind → wait 12h → tag | transactional | no | soft 22–08 | order_cancelled / paid | 3d |
| COD→prepaid | order_cod_created (+10m) | link → wait 6h | marketing (offer) or transactional (plain) | offer only | yes | payment_link_paid | 2d |
| Welcome | marketing_consent_granted | WA welcome → 3d → email if no order | marketing | yes | yes | order within 14d | 14d |
| Browse | product_viewed (identified) | 2h → 1 send | marketing | yes | yes | cart/checkout/order | 2d |
| Order/shipping | order_created / fulfillment_status_changed | 1 send per status | transactional | no | no | — | 1d |

---

## 9. Versioning

```mermaid
sequenceDiagram
  participant U as Merchant
  participant J as journeys
  participant V as journey_versions
  participant E as journey_enrollments
  U->>V: create draft v1 (editable)
  U->>V: dry-run + validate
  U->>V: publish v1 (status=published, definition frozen, templates pinned, sha256)
  V->>J: current_version_id = v1; status=active
  Note over E: new enrollments pinned to v1
  U->>V: edit -> creates draft v2 (copy of v1)
  U->>V: publish v2
  V->>V: v1 status=superseded (still executes existing enrollments)
  V->>J: current_version_id = v2
  Note over E: in-flight v1 enrollments finish on v1; new ones use v2
```

Rules:
1. `journey_versions.definition` immutable when status ≠ `draft` (DB trigger, doc 05).
2. Publishing pins `template_version_id` for every send node. If a pinned template is later paused/disabled by Meta, the step fails over to `fallback` or skips with `template_unavailable`; merchant must publish a new version with a new template version.
3. **Enrollments pinned to version** for life. P2: "migrate in-flight enrollments to new version at next wait node" when node ids match (requires mapping UI).
4. Node ids preserved across versions; deleting a node in v2 doesn't affect v1 enrollments.
5. Rollback = publish a copy of an older version as a new version (v3 = copy of v1). History never rewritten.
6. Every publish writes `audit_logs` (`journey.published`, version, sha256, actor).
7. Playbook updates by PLATFORM (in global `playbooks`) never auto-change merchant journeys; we show "a newer playbook version is available" with a diff.

---

## 10. Test mode and dry-run

### 10.1 Dry-run (before publish; also via API/MCP later)

Inspired by Retner's MCP dry-run that returns audience size + cost [DIGEST §2][CONFIRMED].

Inputs: draft version + lookback window (DEFAULT 14 days).
Computation (Trigger.dev task, read-only):
1. **Replay** historical trigger events of the window (checkouts, orders, consent grants) through trigger filters, entry conditions and re-entry rules → expected enrollments/day.
2. For each send node: estimate **reach** = enrollments reaching node × share with required consent on channel × share not suppressed × (1 − historical goal rate before this node, from workspace history or DEFAULT assumptions: 8% recover before step 1, 5% before step 2, 3% before step 3 — ESTIMATE).
3. Apply caps and quiet hours approximately (share of events in quiet hours from history).
4. **Cost** = Σ estimated sends × rate by category from the current `rate_card_version` (HYPOTHESIS planning rates until verified: marketing ₹0.8631, sensitivity ₹0.9926; utility ₹0.145 — doc 00 §5); utility in open window = 0. Show "Paid to Meta directly" under `merchant_direct_meta`.
5. Output stored in `journey_versions.dry_run_report`:

```json
{
  "lookback_days": 14,
  "expected_enrollments_per_day": 142,
  "rejected_at_entry": { "no_reachable_channel": 61, "reentry_cooldown": 9 },
  "per_node": {
    "n_cart1": { "est_sends_per_day": 118, "skipped_no_consent": 20, "category": "MARKETING", "est_cost_inr_per_day": 101.85 },
    "n_cart2": { "est_sends_per_day": 104, "category": "MARKETING", "est_cost_inr_per_day": 89.76 },
    "n_cart3": { "est_sends_per_day": 98, "category": "MARKETING", "est_cost_inr_per_day": 84.58 }
  },
  "est_monthly_cost_inr": { "base": 8285, "sensitivity_high": 9528 },
  "rate_card_version": "HYPOTHESIS-2026-12",
  "warnings": ["Template cart_reminder_2_offer pending approval", "41% of abandoned checkouts lack marketing consent"]
}
```

(Numbers above are illustrative only.)

Recovered revenue is **not** forecast in dry-run (honest-reporting rule, doc 14 §9).

### 10.2 Test mode (live, restricted)

| Feature | Behaviour |
|---|---|
| Default for new/installed journeys | `is_test_mode = true`, inactive for real traffic (Retner pattern [DIGEST §2][CONFIRMED]) |
| Recipients | Only `settings.test_mode.allowed_recipients` (workspace test contacts, max 10); gate rejects others with `test_mode_blocked` |
| Time compression | `time_scale` (e.g. 60 → 1 hour wait = 1 minute) so a 72h cart flow can be tested in ~72 min; quiet hours ignored in test mode |
| Manual trigger | "Send test enrollment" picks a real recent checkout/order as context or a sample payload |
| Simulator (no sends) | Step-through in canvas: renders each message with variables, shows which branch a sample contact takes and gate outcome — no provider calls |
| Costs | Real sends in test mode cost real Meta money (merchant pays Meta); UI says so |
| Analytics | `is_test` enrollments excluded from `daily_metrics` and attribution |

---

## 11. Comparison with competitor builders

| Aspect | PLATFORM plan (P1) | Competitor facts |
|---|---|---|
| Node types | 10 in P1 (wait_delay, wait_until_event, condition, send_whatsapp, send_email, update_contact, commerce_action, webhook_call, exit + trigger); split_random/send_sms P2 | Interakt: 13 node types; webhook node only Advanced/Enterprise; branching flows Advanced only [DIGEST §3][CONFIRMED]. DoubleTick Bot Studio node types + triggers fully documented [DIGEST §11][CONFIRMED]. Kwik flow builder: order trigger → message block [DIGEST §1][THIRD-PARTY] |
| Plan gating of webhook/branching nodes | None — plans differ by volume (doc 00 §5 HYPOTHESIS) | Most gate API/webhooks/branching/RBAC [DIGEST §15.1][CONFIRMED] |
| Abandoned trigger delay | 30 min default, configurable 15m–6h | Interakt 15 min [DIGEST §3][CONFIRMED]; Kwik 30 min [DIGEST §1][CONFIRMED] |
| Journeys per trigger | Multiple, with overlap warning | Interakt: one ongoing campaign per event [DIGEST §3][CONFIRMED] |
| Flow count limits | No count limit per plan (HYPOTHESIS; volume-based plans) | Gallabox flows limit 5/20/100 [DIGEST §9][CONFIRMED]; Bik 20/50 automations [DIGEST §8][CONFIRMED]; Zoko premium flows $5.99/mo each [DIGEST §10][CONFIRMED] |
| Prebuilt flows | 6 playbooks in P1 | Zoko free flows count conflicts 19 / 11 / "64+" [DIGEST §10][CONFIRMED]; Bik 108 journey help articles [DIGEST §8][CONFIRMED]; Kwik playbooks behind lead form [DIGEST §1] |
| Multi-channel in one journey | WhatsApp + email (P1), SMS P2 | Unified Email+SMS+RCS+WA only Kwik, Retner, BiteSpeed [DIGEST §15.6][CONFIRMED]; Wati RCS/SMS only as fallback [DIGEST §4][CONFIRMED] |
| Dry-run / test | Dry-run with audience + cost, test mode, simulator | Retner MCP dry-run returns audience size + cost; new assistants inactive [DIGEST §2][CONFIRMED] |
| Skip-reason transparency | Every skip recorded and shown | Not seen in digest (no claim made about competitors) |
| Webhook node reliability | Signed, retries, failure port | Interakt webhooks auto-disable after 5 failures in 10 min, no retries [DIGEST §3][CONFIRMED]; Zoko webhooks unsigned [DIGEST §10][CONFIRMED] |
| Message limits in nodes | Meta's limits enforced by validator | Interakt: 1,024 chars, 3 buttons, 10 list items [DIGEST §3][CONFIRMED] |

Honest gap list: we will launch with fewer node types than Interakt and far fewer prebuilt flows than Bik/Zoko claim. No inbox, no in-chat address edit, no catalog messages, no AI nodes in P1.

---

## 12. Observability for journeys

- Per journey & node: entered, sent, skipped by reason, deferred, failed by reason, goal reached, average time in node — from `journey_step_runs`, rolled up into `daily_metrics` (doc 14).
- Per enrollment timeline view (support tool): each step, gate decisions, message statuses, Trigger.dev run link (admin console only).
- Alerts (doc 12): runner error rate > 2%; stuck enrollments > 100 per workspace; event-router lag > 2 min; goal-handler lag > 1 min (risk of sending a reminder after purchase).

---

## 13. Failure modes

| # | Failure | Effect | Detection | Mitigation |
|---|---|---|---|---|
| F1 | Shopify order webhook delayed; cart reminder sent after purchase | Annoyed customer, wrong attribution | Compare `orders.created_at` vs message `sent_at` | Pre-send goal recheck in DB; optional Shopify API lookup for orders in last 5 min before cart sends (DEFAULT ON for step 1) [EXT-VERIFY rate limits]; checkouts `completed_at` |
| F2 | Duplicate send due to retry after provider accepted | Double message, double charge | Unique `messages.idempotency_key`, duplicates metric | Write-before-send `sending` row; reconcile, don't resend marketing |
| F3 | Missed send due to crash between steps | Lost recovery | Reconciler cron | Idempotent re-trigger of runner |
| F4 | Template paused by Meta mid-journey | Steps fail | `template_unavailable` outcomes spike | Fallback email; alert; prompt new version |
| F5 | Quiet hours + long deferral bunching at 09:00 | Throughput spike, limiter deferrals | Queue depth | Jitter 0–30 min; per-workspace concurrency |
| F6 | Goal handler race with wait wake-up | Send after goal | Step run after goal timestamp | Cooperative check + gate recheck + interrupt token |
| F7 | Merchant edits template variables → mismatch | Meta param error | 132xxx-like errors [EXT-VERIFY] | Pinned template versions; validator V9 |
| F8 | Event storm (bulk import, Shopify backfill) enrolls thousands into welcome | Unwanted mass messages + cost | Enrollment rate anomaly | Triggers ignore backfilled/historical events (`event.occurred_at` older than 1h → no enroll, DEFAULT); "max enrollments/hour" guard per journey (DEFAULT 2,000) with pause + alert |
| F9 | Button reply after enrollment ended | Confusing silence | Router path D | Polite session reply |
| F10 | Trigger.dev outage | Delays | Health check | Events persist in `inbound_events`; router replays on recovery; transactional SLA alert |
| F11 | Contact merges create duplicate enrollments | Double messages | merge job | §6.4 |
| F12 | Webhook_call node to merchant hangs | Runner blocked | timeout | 5s timeout, retries, failure port |
| F13 | Cost overrun from misconfigured journey | Merchant bill shock | Dry-run vs actual sends | Daily send cap per journey (optional), alert at 2× dry-run estimate |
| F14 | Trigger.dev cost/limits at scale (§5.5) | Margin / throttling | Spike S-J1 | Due-queue fallback |
| F15 | Payment link provider down (COD→prepaid) | Step fails | webhook_call failure | `on_failure: exit`, no message sent without link |

---

## 14. Open questions

| # | Question | Default |
|---|---|---|
| J-Q1 | Trigger.dev cost at 3.5M enrollments/month (spike S-J1) | One run per enrollment until measured |
| J-Q2 | Should cart step 1 do a live Shopify order lookup (API rate limits)? | ON for step 1 only |
| J-Q3 | Auto-cancel on COD "cancel" reply? | OFF (tag + webhook) |
| J-Q4 | Marking order paid after COD→prepaid — which integration owns it? | Doc 03/04 |
| J-Q5 | Migrating in-flight enrollments on new version | P2 |
| J-Q6 | Do COD acknowledgements need templates if window closed (e.g. reply after 24h)? | Not possible — reply opens window |
| J-Q7 | Browse abandonment identity coverage (how many visitors identifiable) | Measure in beta |

### Challenges to doc 00
- Doc 00 lists node needs as "update contact/tag". COD flows also need **order** tags/notes → added `commerce_action` node (tags/notes in P1; cancel behind opt-in). Not a scope change to channels, but a small P1 addition — integrator to confirm.

---

## 15. New tables requested

| Table | Purpose | Columns |
|---|---|---|
| `journey_wait_tokens` | Map enrollments to Trigger.dev waitpoint tokens for interrupt/goal and event waits (lets event-router find tokens without scanning) | `workspace_id uuid NOT NULL`, `id`, `enrollment_id` (composite FK), `node_id text` (null for interrupt token), `kind` (`interrupt|event`), `event_type text`, `match jsonb`, `trigger_token_id text`, `expires_at`, `completed_at`, `created_at`; index `(workspace_id, event_type, completed_at)` |
| `enrollment_short_ids` | Short ids for button payloads | `workspace_id`, `short_id text UNIQUE`, `enrollment_id`, `created_at` (could be a column on `journey_enrollments` instead — Architecture to choose) |

Column additions: see §2.1 (`journey_versions.dry_run_report`, `definition_sha256`, `schema_version`; `journey_enrollments.entry_key`, `context`, `trigger_run_id`, `is_test`; `journey_step_runs.idempotency_key`, `outcome`, `visit`; `journeys.is_test_mode`, `playbook_key`).
