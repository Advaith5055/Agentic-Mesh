# Architecture

Agentic Mesh is a masterless, peer-to-peer replicated SQLite database with an AI planning layer.
A person asks for a change in plain language; a **planner** node turns it into a checked,
structured plan with a small local model; a person approves it; an **executor** node commits it
in one transaction; and every node's copy of the database receives the change over libp2p
GossipSub. No node is a master, and no cloud service is involved at runtime.

This document maps the research paper's design onto the code and records where the code
differs from the paper.

## 1. Components

```
          planner dashboard (5173)                 executor dashboard (5174)
                  │ REST + WebSocket                        │ REST + WebSocket
┌─────────────────▼────────────────────┐   ┌────────────────▼─────────────────────┐
│ planner node (API 3001)              │   │ executor node (API 3002)             │
│  TaskService ── Planner ── Ollama    │   │  TaskService ── executeTask          │
│      │            │                  │   │      │                               │
│      │        speculative validation │   │  Replicator (commit + apply)         │
│  Replicator (apply only)             │   │      │                               │
│  SQLite (WAL): data + mesh_log +     │   │  SQLite (WAL): same schema           │
│  vector_clock + tasks + audit chain  │   │                                      │
└──────────────┬───────────────────────┘   └───────────────┬──────────────────────┘
               │      libp2p: TCP + Noise + Yamux + GossipSub (+ mDNS)              │
               └──────────────── mesh:transactions · mesh:sync · mesh:control ──────┘
```

| Paper concept | Code |
| --- | --- |
| Per-node SQLite with WAL, foreign keys, `synchronous=NORMAL` | `src/db/database.js` |
| Application schema (categories, items, suppliers, item_suppliers) and system tables | `src/db/schema.js` |
| Constraint validation before any write | `src/db/validator.js` |
| Transaction envelopes, vector clocks, causal delivery (Algorithm 1) | `src/mesh/replication.js`, `src/mesh/vector-clock.js` |
| Anti-entropy catch-up (Propositions 1–3) | `Replicator.buildSyncRequest / buildSyncResponse / applySyncResponse` |
| GossipSub topics and parameters | `src/p2p/libp2p-transport.js` |
| Roles and permission matrix | `src/mesh/roles.js` |
| Task state machine and approval tokens | `src/mesh/workflow.js` |
| Hash-chained audit trail | `src/mesh/audit.js` |
| Planner agent: template cache, model, speculative validation, repair round | `src/agents/planner.js`, `templates.js`, `prompts.js`, `speculative.js` |
| Validator agent | `src/agents/validator-agent.js` |
| Wiring of one node | `src/node.js` |
| HTTP API and WebSocket push | `src/api/server.js`, `src/websocket/hub.js` |

## 2. Data and replication

### Envelopes

Every committed row change becomes one envelope:

```json
{ "type": "TRANSACTION", "tx_id": "<uuid>", "origin": "executor", "ts": "<ISO time>",
  "clock": { "executor": 12, "planner": 0 }, "op": { "op": "INSERT", "table": "items", "data": { … } },
  "task_id": "<task uuid or null>" }
```

`op` is always concrete (ids resolved, relative updates such as "+10%" already computed), so every
replica applies exactly the same values. The originating node increments its own clock entry, and
writes the row, the `mesh_log` entry and its new clock value in **one SQLite transaction**, then
publishes the envelope on `mesh:transactions`.

### Delivery (Algorithm 1)

`Replicator.processEnvelope` on the receiving node:

1. **Duplicate**: the `tx_id` is already in `mesh_log`, or the envelope is the node's own → ignore
   (idempotence, Proposition 1).
2. **Not yet deliverable**: `clock[origin] ≠ local[origin] + 1`, or the envelope depends on a
   write from another node not yet seen → hold it back (at most 10 000 envelopes).
   If it is older than what is already applied, it is **stale** and dropped.
3. **Deliverable** → validate against the local schema and apply in one transaction with the
   `mesh_log` entry and the clock update; then re-check the hold-back queue, which may now release
   held envelopes in causal order.

A node that was offline asks a peer for everything after its own clock (`SYNC_REQUEST` on
`mesh:sync`, also every `SYNC_INTERVAL_MS`) and applies the answer through the same path, so
catch-up obeys the same ordering and idempotence rules (Propositions 2–3).

### Deviation from the paper: rejected writes still advance the clock

In Algorithm 1 as written, an envelope that is causally ready but fails validation is not
applied, so the receiver's clock for that origin never advances, and **every later write from that
origin is held back forever**. A single conflict (for example two partitioned nodes creating the
same SKU) would stop replication from that node permanently.

The code instead:

- logs the envelope in `mesh_log` with `status = 'rejected'`,
- records it in `mesh_conflicts` with the reason and the envelope's clock,
- **advances** `vector_clock[origin]`, so the following writes from that origin are delivered.

The rejected write is visible under **Replication → Conflicts** in the executor dashboard. The
trade-off is that the two replicas then differ for that row until a person resolves it.

### Conflict resolution: one decision repairs every node

A conflict means two nodes hold different data for one row, and each recorded that it refused
the other's change. `src/mesh/resolution.js` turns one person's decision, made on either node,
into the same end state everywhere:

- **What the other node has** is rebuilt from the rejected entries this node kept in `mesh_log`
  (the refused insert plus any refused updates and dependent rows such as stock movements).
- **The choices** are computed for that conflict: keep this node's row, keep the other node's, or
  (when two rows clash on a unique value such as a SKU) keep both and give one a new value, with
  a suggestion (`LAMP-01` → `LAMP-02`). A choice that cannot work yet says why (for example
  "items still reference this category").
- **The decision travels as repair operations**, a second kind of envelope produced only by
  resolution: `PUT` (the whole row; insert or overwrite) and `REMOVE` (delete if present). They
  set a row's state instead of changing it, so they give the same result on a replica that has
  the row, has a different version of it, or does not have it. `/api/mutations` and plans cannot
  send them.
- **Two people resolving the same row differently at the same moment** still converge: each row
  remembers its latest repair (`mesh_repairs`), all operations of one resolution share one
  timestamp, and a replica skips a repair older than the one it already applied (logged as
  `superseded`). The later decision wins on every node.
- A repair closes the open conflicts for that row and its dependent rows on every node that
  applies it, so nobody resolves the same thing twice. The decision is in the audit trail
  (`CONFLICT_RESOLVED`) with who made it.

The same-SKU scenario ends with such a resolution. What stays manual by design is the decision
itself: the mesh never picks a winner on its own.

### Schema invariants

All writes, local or remote, pass `validateOperation` first: known tables and columns only,
required fields, types, ranges (`price > 0`, `stock ≥ 0`), patterns (SKU), uniqueness, foreign
keys and `ON DELETE RESTRICT`. SQLite enforces the same rules again with `CHECK`, `UNIQUE` and
foreign keys. `mesh_log` and `audit_events` are append-only (triggers refuse `UPDATE` and `DELETE`).
Only `item_suppliers` rows can be added or removed but not edited.

### Stock movements (schema version 3)

Every change to an item's stock is also a row in `stock_movements`: the change (never zero), a
reason (`sale`, `delivery`, `waste`, `return` or `correction`), the stock afterwards, a note and
the business time it happened (`occurred_at`). The ledger is insert-only, and its rows go when
their item is deleted (`ON DELETE CASCADE`). A `CHECK` ties the sign to the reason: sales and
waste take stock out, deliveries and returns put it in, corrections go either way.

The resolver keeps the ledger and `items.stock` in step, so the planner never has to:

- a movement intent ("sold 3 green tea") becomes the movement row **and** the `items.stock`
  update, as two envelopes; a sale larger than the stock is refused before anything is written;
- a direct stock edit ("set the stock of X to 40") adds a `correction` movement;
- a new item with stock adds an "Opening stock" correction.

So for every item created under version 3, its movements add up to its stock. Each item also has
a `reorder_level` (default 5): "low stock" means `stock <= reorder_level`, for the agents and the
dashboards alike. Databases from version 2 gain the column and the table when they open.

### Purchase orders and reordering (schema version 4)

`purchase_orders` holds an order for one item: quantity, supplier (the item's own supplier
unless one is named), a status and when it was placed and closed. An order is `ordered`, then
`received` or `cancelled`, and a closed order cannot change again; that rule is in the validator,
so every replica enforces it. Orders are a record: they are never deleted on their own, a
supplier with orders cannot be deleted, and deleting an item removes its orders.

Placing an order does not change stock. **Receiving** one is resolved into the order's update
plus a `delivery` movement and the stock update it implies, so stock still only ever changes
through the movement ledger. If one node receives an order while another, cut off, cancels it,
both record a conflict and a person settles it once (see above).

`src/db/reorder.js` holds the reorder rule, with no model involved:

- an item needs an order when `stock + units on order <= reorder level`;
- the order brings it up to `max(2 × reorder level, reorder level + units sold in 14 days)`.

**The planner's agent drafts the orders.** "Ask Strategist to draft orders" (or, with
`AUTO_REORDER=true`, the agent's own check every minute) submits the request "Reorder everything
that is low on stock" under the agent's name. A template turns it into one purchase order per
low item straight from the data, at most 12 per request. From there it is an ordinary task: the
executor's agent reviews it, and for a reorder its scope check compares every order with its
**own** replica (is the item really low here, with nothing already on order?); a person approves;
the executor writes it. The agent never writes data and never approves its own draft.

`npm run seed` loads a sample café and grocery (6 categories, 5 fictional suppliers with
`.example` addresses, 39 items) and a simulated week of movements built from a fixed random
seed. It posts them to `/api/mutations` like any other direct change, so the data is validated,
replicated and in the ledger like everything else. Running it again adds nothing.

### Row history and stock at a past time

`src/db/history.js` answers two questions from data the mesh already keeps:

- **History of a row** (`GET /api/data/:table/:id/history`): every `mesh_log` entry for that row
  in this node's apply order, with the node that made it, when, the old → new value of each
  column, the vector clock, the task, the movement that caused a stock change, and rejected
  versions (conflicts). An expression index on the row id keeps this fast.
- **Stock at a past time** (`GET /api/inventory?at=`): the `stock_after` of each item's last
  movement at or before that time, with low-stock flags, category totals and the 7-day movement
  chart grouped by the viewer's local day. This is business time (when the sale happened), not
  replication time.

## 3. Roles

| Role | route | plan | infer | approve | mutate | execute | audit | deliberate |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| peer | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| router | ✓ | | | | | | | |
| planner | | ✓ | ✓ | ✓ | | | | ✓ |
| executor | | | | | ✓ | ✓ | | ✓ |
| validator | | | ✓ | | | | ✓ | ✓ |

`deliberate` means the node runs an agent that takes part in conversations (section 5.1). It
grants no right to write data or to approve anything.

Every entry point checks the role (`assertCan`). A refused action returns HTTP 403
`ROLE_FORBIDDEN`, is written to the audit chain as `ROLE_VIOLATION`, and appears in the activity
feed. A **router** forwards `TASK_SUBMIT` to a planner and `MUTATION_REQUEST` to an executor. A
planner never writes application data: its copy changes only by replication.

## 4. Task lifecycle

```
QUEUED ──plan──► PLANNED ──► AWAITING_APPROVAL ──approve──► APPROVED ──execute──► EXECUTING ──► COMPLETED
  │                 │               │                          │                      │
  ├──► FAILED       ├──► COMPLETED  ├──reject──► REJECTED      └──cancel──► CANCELLED └──► FAILED (rolled back)
  └──► CANCELLED    │   (read-only  └──cancel──► CANCELLED
                    │    question)
                    └──► CANCELLED
```

An APPROVED task with no reachable executor does not fail; it waits (see Dispatch below).

- **Planning** (`Planner.plan`) runs in this order:
  1. **Template cache.** Common single-step requests ("set the stock of TEA-01 to 25",
     "increase the price of green tea by 10%", "add category Snacks") are matched with patterns,
     with no model call. A template is used only if its target row exists, and never for
     compound requests ("… and …", lists). Common **questions** are answered the same way, from
     the replica ("how many items are in each category?", what is low or on order, sales or
     waste today, an item's stock, price or suppliers; `src/agents/questions.js`).
  2. **Model.** Ollama `/api/chat` with `format` set to a strict JSON schema
     (`PLAN_SCHEMA`), which Ollama turns into a grammar, so the reply is always well-formed JSON in
     the allowed shape. The prompt holds the schema, three worked examples and a compact view
     of the current data (all items up to 40, otherwise the relevant and most recent ones).
  3. **Deterministic clean-up** of the model's operations, each change logged to the activity
     feed: updates without changes are dropped; exact repeats are dropped (a repeated "+10%"
     would apply twice); supplier steps are dropped when the request never mentions suppliers;
     a new item with no category joins the one category the same plan adds; an item looked up
     by SKU in the name field (or the reverse) is matched by the right field, but only when that
     is unambiguous.
  4. **Speculative validation.** The plan is applied inside `SAVEPOINT speculative_val` to the
     node's real data and always rolled back. Later steps can refer to rows created by earlier
     ones.
  5. **One repair round** if validation fails. The model gets the errors with a concrete hint per
     field. If it re-sends only the fixed step, the steps that had already passed are kept around
     it. If the plan still fails, the task FAILS with the reason; there is no further looping.
- **Questions.** A request worded as a question that asks for no change never writes data: if
  the model proposes changes for it, they are dropped and logged, without a repair round. While
  the task is PLANNED, the planner's agent opens an **answer check** with the agent on another
  node, which answers the same question from its own replica (or, for an answer only the model
  could give, compares the data it was read from) and compares data fingerprints: a SHA-256 over
  every replicated table, rows in key order (`src/db/fingerprint.js`). No model runs on either
  side. The task then COMPLETES with the answer and the check's result; there is nothing to
  approve, execute or replicate. Without an online peer the check is skipped and recorded so.
- **Risk** (`assessRisk`): deletes, more than 5 updates, or a price change over 50% are
  **high**; any other update, a price change, a stock set to 0, or more than 8 steps are
  **medium**; plans that only add rows are **low**. High-risk approvals ask for confirmation in the dashboard.
  `AUTO_APPROVE_LOW_RISK=true` skips the person for low-risk plans; it is off by default.
- **Approval** records the operator name and note in the audit chain and creates an approval
  token: `HMAC-SHA256(MESH_SECRET, task_id + plan_hash)`, where `plan_hash` is the SHA-256 of
  the exact concrete operations.
- **Dispatch.** The planner sends `EXECUTION_REQUEST` (task snapshot and token) to an online
  executor (`EXECUTOR_NODE_ID` if set). If none is online, the task waits and is sent when one
  comes online.
- **Execution** (`executeTask`). The executor checks its role, that the task is APPROVED, that
  the plan still hashes to `plan_hash`, and that the token matches. A plan edited after approval,
  or one approved with another secret, is refused (HTTP 401). It then re-validates and commits
  all steps in **one SQLite transaction**, together with the COMPLETED status. Any failing step
  rolls back the whole plan (FAILED, with per-step status `failed` or `rolled_back`).
- **Stale plans are refused.** Plans hold absolute values (a stock of 5, not "minus 15"), so a
  plan made from a replica that had not yet seen a newer write would overwrite it. Each step
  therefore stores `before`: the old values of the columns an update changes, or the whole row a
  delete removes. Inside the same transaction, the executor compares these with its own rows and
  refuses the plan if any differ (`STALE`: `"Oat Milk" changed after the plan was made: stock is
  5 on this copy, the plan expected 20. Plan the request again`). The reviewing agent's plan check
  and the validator's vote apply the same test, so a stale plan is usually disputed before anyone
  approves it.
- **Restart behaviour.** QUEUED tasks are planned again. APPROVED tasks waiting for an executor
  are dispatched again. A task left EXECUTING by a stop is marked FAILED, which is safe because its
  commit and its COMPLETED status are the same transaction, so nothing was written.

Task state travels as `TASK_UPDATE` snapshots on `mesh:control`. A node accepts a snapshot only if
its `revision` is newer, and never moves a terminal task back. Only the task's origin node can
approve, reject or cancel it (HTTP 409 `NOT_OWNER` elsewhere).

## 5. Agents and observability

- **Activity feed** (`agent_events`): every step of every agent, replicated to all nodes over
  `AGENT_EVENT`. Model calls include latency, token counts, attempts and the raw reply (up to
  2000 characters).
- **Validator agent**: when a validator node sees a proposal from another node, it re-runs
  speculative validation on **its own** replica and records a *pass* or *concern* vote. The vote
  is advisory and does not block approval. It can also ask the model for a normal-form review of
  the schema (on request, or every `VALIDATOR_AUDIT_INTERVAL_MS`).
- **Audit chain** (`audit_events`): each entry stores the SHA-256 of the previous entry; `GET
  /api/audit` re-verifies the whole chain and reports where it breaks.
- **Model monitor**: health check every `OLLAMA_HEALTH_INTERVAL_MS`; every call is recorded in
  `model_calls` (latency p50/p95, tokens per second, success rate).
- **Presence**: heartbeats every `HEARTBEAT_MS` carry role, clock, counts, model status,
  connections and hold-back size; the topology and vector-clock views are built from them.

### 5.1 Agent layer: two brains in conversation

Every node except a router runs one **agent** (`src/agents/brain.js`), and agents talk to each
other over their own GossipSub topic, `mesh:agents` (`src/agents/comms.js`). The messages are
signed and checked like every other mesh message.

**The brain harness.** Each agent is built from its node's role and settings:

| Part | Planner agent (default "Strategist") | Reviewing agent (executor "Operator", validator "Auditor") |
| --- | --- | --- |
| Identity, persona, job | plans changes, defends or revises them | checks plans before a person sees them; cannot change a plan |
| Brain | the node's Ollama model, or rules only when there is none | same |
| Tools (read-only, own replica) | inventory overview, item lookup, recent changes, plan check, scope check, re-plan | plan check, scope check, fact check, inventory overview, item lookup, recent changes |
| Allowed acts in a plan review | answer, revise | agree, concern, question |
| Allowed acts in a discussion | idea, question, answer, agree, done | idea, answer, agree, concern, done |

`AGENT_NAME`, `AGENT_PERSONA` and `AGENT_TEMPERATURE` override the defaults per node. A
fingerprint (SHA-256 of identity, persona, model, tools, acts and instructions) shows whether two
agents would think alike. Each agent keeps a short memory of finished conversations in its own
`agent_memory` table. Discussions see the last few discussion notes. Plan reviews see none, so
every plan is judged on its own.

**Tools give the facts, the model gives the words.** Before an agent speaks, the harness runs its
tools and passes their output to the model as plain sentences:

- *Plan check* applies the plan's resolved operations to the agent's **own** replica inside a
  rolled-back SAVEPOINT and rates the risk.
- *Scope check* compares the plan with the request. It flags a step that changes a row the
  request never mentions (`scope_extra`), and a row the request names that no step changes
  (`scope_missing`).
- *Fact check* looks up every item the other agent mentions and states its real stock and price.

With `AGENT_POLICY=grounded` (the default), the tool results decide the verdict and the model only
words it. A reviewing agent may say *agree* only when both checks pass, and must say *concern*
when either fails. A high-risk plan is raised once and may then be accepted. A planner agent must
*revise* when the objection is fixable (failed check or scope issue), and otherwise *answers*.
With `AGENT_POLICY=model`, the model chooses among the allowed acts, but the guardrails below
still apply.

**Guardrails** (`#guard`), each counted as a correction in the agent's stats and shown on the
message:

- A reply with an act the agent may not use is replaced by the rule-based reply.
- An agent may not agree to a plan that fails on its own replica; "agree" becomes "concern".
- A reply that repeats an earlier message (word overlap ≥ 0.6), or repeats every one of its
  sentences, is replaced. Single repeated sentences are dropped. Summaries are exempt.
- The model's output is constrained by a JSON schema (act enum, message ≤ 500 characters).

**Protocol.** There are three message types on `mesh:agents`:

- `CONVERSATION` carries the conversation record. Only its initiator changes it, and replicas keep
  the highest revision.
- `AGENT_MESSAGE` carries one turn, addressed to one agent and stored once (`INSERT OR IGNORE`).
- `AGENT_STATE` carries an agent's state: thinking or idle.

The initiator runs the conversation and the responder answers only when addressed, so turns
strictly alternate. Both nodes store the full transcript in `agent_conversations` and
`agent_messages`.

**Plan review.** After a planner node has a validated plan with at least one write (state
PLANNED), its agent opens a plan review with the first online reviewing agent (an executor first).

1. The planner agent proposes plan v1.
2. The reviewer checks it on its own replica and agrees or raises a concern.
3. On a fixable concern the planner re-plans. The objection goes to the planner model as feedback,
   and plan v2 replaces the task's steps (`PLAN_REVISED` in the audit chain). Then the review
   continues.

The review ends with one of these outcomes:

- **agreed**
- **disagreed**: the turn limit (`AGENT_MAX_TURNS`) was reached, or the review got stuck: the same
  issues came back and the last revision could not change them.
- **no-reply**: the reviewer did not answer within `AGENT_REPLY_TIMEOUT_MS`.
- **interrupted**: the node restarted during the review.

The outcome is stored on the task as `agent_review` and shown next to the Approve button. Only
then does the task move to AWAITING_APPROVAL. **A person still decides.** A plan without
agreement is never auto-approved, even when `AUTO_APPROVE_LOW_RISK` is on. Set
`AGENT_DIALOGUE=false` to skip plan reviews.

**Discussion.** A person can start a discussion on any topic (`POST /api/conversations`). The two
agents take turns using their own observations, and the initiator writes a summary. When they
agree on a concrete change, the summary may carry a suggested request. A discussion never plans
or writes anything: the person turns the summary into a request, which then goes through the
normal workflow.

## 6. Model failure handling

| Failure | Detection | Handling |
| --- | --- | --- |
| Ollama not running | connection refused | `MODEL_UNAVAILABLE`, retried; then the task fails with the fix in the message |
| Ollama server error | HTTP 5xx | `MODEL_HTTP`, retried |
| Model not installed | HTTP 404 "not found" | `MODEL_NOT_INSTALLED: … Run: ollama pull <model>`, not retried |
| Too slow | `AbortSignal.timeout(OLLAMA_TIMEOUT_MS)` | `MODEL_TIMEOUT`, not retried (a retry would double an already long wait) |
| Not JSON / no object | parse failure | `MALFORMED_RESPONSE`, retried at a slightly higher temperature (0.3) to leave a bad path |
| Cut off | `done_reason = "length"` and no JSON | `MODEL_TRUNCATED`, not retried (usually a repetition loop that would recur) |
| Valid JSON, wrong plan | speculative validation | clean-up, then one repair round, then FAILED |

"Retried" means up to `OLLAMA_MAX_RETRIES` extra attempts (default 1, capped at 3). Every attempt
is timed and stored in `model_calls`. The strict output schema is what keeps malformed and
runaway replies rare: in early real runs without it, the 1.5B model sometimes repeated a key
until it hit the token limit (53 s for one call).

## 7. Networking

libp2p with TCP, Noise (encryption and peer authentication), Yamux, identify, optional mDNS, and
GossipSub with the paper's parameters (D = 6, Dlo = 4, Dhi = 12, Dscore = 0, flood publish, no
self-delivery, StrictSign). Each node keeps its Ed25519 key in `DATA_DIR/peer-key.bin`, so its
peer id survives restarts. `PEERS` entries (`host:port`) are dialled at start and every 10
seconds. A partition heals by itself: the anti-entropy sync on reconnect fills the gap.

Tests use `MemoryNetwork`, an in-process transport with the same interface that can delay,
reorder and partition messages; `test/libp2p.test.js` exercises the real libp2p stack over TCP.

## 8. HTTP API (summary)

| Method and path | Purpose |
| --- | --- |
| `GET /api/health`, `/api/status`, `/api/peers` | liveness; node status and warnings; mesh members |
| `GET/POST /api/tasks`, `GET /api/tasks/:id` | list, create (201; 202 when a router forwards), detail with activity and audit |
| `POST /api/tasks/:id/approve · reject · cancel · execute` | decisions (origin node only) and manual dispatch |
| `POST /api/mutations` | direct structured changes (fast path, no model; executor/peer) |
| `GET /api/data`, `/api/data/:table` | read the replica |
| `GET /api/reorders`, `POST /api/reorders/draft` | what needs ordering, open and closed orders, the pending draft; have the planner's agent draft the orders (201; 409 when one is already waiting or nothing is low) |
| `GET /api/export/<table>.csv`, `POST /api/import/items` | download any application table; item import as `{ "csv", "dryRun" }`: a dry run (the default) returns the plan and every problem by line, `dryRun: false` commits the whole file or nothing |
| `GET /api/storage`, `POST /api/storage/archive` | log sizes and archive files; move diagnostic rows older than `{ "days" }` to archive files (`dryRun` to count only) |
| `GET /api/session`, `POST /api/login` | whether sign-in is on and who is signed in; exchange a name and password for a session token |
| `GET /api/data/:table/:id/history`, `GET /api/inventory?at=&category=` | every version of one row from the ledger; stock at a past time with category totals and the 7-day movement chart |
| `GET/POST /api/faults` | fault switch: `{ "isolate": seconds }` (1–120) cuts this node off from the mesh, `{ "heal": true }` reconnects it |
| `GET /api/scenarios`, `POST /api/scenarios/:id/run`, `GET /api/scenarios/runs/:id` | demo scenarios: list with recent runs; start one (202; 409 while another runs); one run's steps |
| `GET /api/activity`, `/api/audit` | activity feed; audit chain with integrity check |
| `GET /api/ledger`, `/api/replication`; `POST /api/replication/sync` | replication state; ask peers for anything missing. The ledger takes `limit` and optional `table`, `op` and `status` filters, and returns the matching `total` |
| `GET /api/conflicts/:id`, `POST /api/conflicts/:id/resolve` | both versions of a conflict and the choices; resolve it on every node (`{ "choice": "mine" \| "theirs" \| "both", "rename" }`), or only mark it reviewed (`{ "note" }`) |
| `GET /api/model`; `POST /api/model/check`, `/api/validator/audit` | model status; checks |
| `GET /api/agents` | this node's agent profile, the other agents (from heartbeats), their states, memory |
| `GET/POST /api/conversations`, `GET /api/conversations/:id`, `POST /api/conversations/:id/stop` | list (`?task=`), start a discussion (202), transcript, stop (initiator only, else 409) |
| `WS /ws` | `hello` snapshot, then `task`, `activity`, `peers`, `ledger`, `model`, `conversation`, `agent_message`, `agent_state`, `scenario`, `faults` events |

Errors are JSON: `{ "error": { "code", "message", "details" } }`. With `MESH_API_KEY` set, every
POST needs the `x-api-key` header. `x-operator` names the person for the audit trail, unless
operator sign-in is on, in which case the name comes from the session.

### Operator sign-in

Sign-in is off until a node has an operator account (`npm run operator -- add <name>`), so a
fresh checkout behaves as before. From the first account on:

- every `/api` call except `health`, `session` and `login` needs `Authorization: Bearer <session>`,
  and the WebSocket needs `?token=`; the dashboards show a sign-in screen first;
- the audit trail records the signed-in name, whatever the browser sends in `x-operator`;
- the account's role decides what it may do: a **viewer** reads; an **operator** also submits,
  approves, changes data, imports and resolves conflicts; an **admin** also runs scenarios, uses
  the fault switch and archives logs. This is separate from the node's role (planner, executor,
  …), which still applies: an admin on a planner node still cannot write data.

Accounts live in a local table that is never replicated, so password hashes (scrypt, one salt
per account) do not travel through the mesh; add the account on each machine. A session is a
token signed with a key derived from `MESH_SECRET` that carries the name and an expiry
(`SESSION_HOURS`, default 12). Nothing is stored for it: every request looks the account up
again, so removing an operator or changing a role applies at once. Five wrong passwords for one
name from one address pause sign-in for five minutes. Sign-ins, failures and refused actions
are audited. One node calling another (the partition scenario) proves it belongs to the mesh
with a signed timestamp made from `MESH_SECRET`. The command-line scripts sign in with
`MESH_OPERATOR` and `MESH_PASSWORD`.

Sessions are only as private as `MESH_SECRET`: with the development default, anyone could make
one, and the node says so in its warnings. The traffic itself is plain HTTP on the local
network; see [Limitations](CHECKS.md#limitations).

### CSV and log archiving

`src/db/csv.js` exports every application table with readable columns (names and SKUs instead
of ids). Text a spreadsheet would run as a formula is prefixed with an apostrophe. The items
file can be edited and imported again: rows are matched by SKU, a new SKU is added, an existing
item gets only the values that differ, a changed stock becomes a `correction` movement, and
unknown categories are created. The import is planned first; the dashboard shows the plan and
every problem by line, and a file with any problem imports nothing. The changes are ordinary
operations, so they are validated, audited (`CSV_IMPORT`) and replicated like any other.

`src/db/archive.js` moves diagnostic rows (the activity feed, replication timings, model call
records) older than a chosen number of days into gzip JSON Lines files under
`DATA_DIR/archive`, reading each file back before deleting its rows. Activity of requests still
in progress stays. Two logs are never archived: the replication ledger, because late or
long-offline nodes catch up from it and row history and conflict resolution read it, and the
audit trail, because it is a hash chain. `npm run archive -- --days 30` does it for running
nodes; `ARCHIVE_AFTER_DAYS` makes a node do it by itself.

## 9. Dashboards

Two React 19 apps built with Vite (`dashboards/planner`, `dashboards/executor`) share one design
system and data layer (`dashboards/shared`). `MeshProvider` loads a snapshot over REST and then
applies WebSocket events, reconnecting with back-off and re-loading after a reconnect. The
connection state is always shown. The node address is taken from `?node=`, the browser's saved
choice, the page's own origin (when a node serves the built dashboard), or the default for that
dashboard. Filters, tabs and the selected task live in the URL, so views can be bookmarked and
shared. The **Agent mesh** view (`#/agents`, in both dashboards) has three parts:

- both agents' brains side by side, with the selected conversation between them as a sequence
  diagram: one lifeline per agent, one arrow per turn labelled with the act and plan version
  ("Proposes v1", "Objects", "Agrees"), who is thinking, and how it ended. Selecting a turn
  jumps to that message;
- each conversation as a transcript, with acts, plan versions, tool evidence, think time, the
  model or rules source, and any harness corrections;
- a discussion composer.

**Agent activity** (`#/activity`) charts the loaded events over time, stacked by group (agent
reasoning, workflow, network) in slots that fit the time range (at most 48, or 24 on a phone).
Selecting a bar lists only that slot's events. The timeline below it has day headings, search,
group and node filters, and shows 60 events at a time before asking the node for older ones. The
**Model** view adds a dot chart of the recent calls' latency by purpose with the median, next to
the table of the same calls. **Replication** filters the ledger by table, change and status on
the node, and loads more on request.

The **command palette** (Ctrl+K, or ⌘K on a Mac, or "Jump to…" in the top bar) finds views,
requests, items and conversations. On a node that can plan, it also sends what was typed as a
new request, which is planned, reviewed and waits for approval like any other. The sidebar has
a **theme** switch (System, Light, Dark), kept in the browser; `index.html` applies it before
the first paint. Chart colours are checked for colour-blind separation on both themes.

The **Data** view (`#/data`) opens on stock: one bar per item scaled to its weekly peak, with
its reorder level marked and low or empty items labelled. Category values sit next to it, along
with a 7-day chart of deliveries, sales and waste that also has a table view. "Stock on" moves
the whole view to the close of an earlier day, and clicking a chart day does the same. Clicking
any row opens its history: a stock line, every version with the node, time, changed values and
vector clock, and the state of the row at whichever version is selected.

Both **overviews** show "Stock to watch": the items at or below their reorder level, with last
week's sales, each linking to its history. The planner's suggested requests are written from
the node's own data (the most urgent restock, the best seller, a real category), in phrasings
the planner's templates handle without the model where possible.

The **Orders** tab of the Data view lists what needs ordering with the numbers behind each
suggestion, and the purchase orders. On a planner it offers the agent's draft; on a node that
may write, each open order has "Receive" and "Cancel". Table tabs have "Export CSV", and Items
has "Import CSV…". **Replication** opens a conflict in a dialog with both versions side by
side and the choices, and ends with a Storage panel for archiving.

The **Scenarios** view (`#/scenarios`) lists the six demo scenarios, runs one, and shows its
steps as they happen, with earlier runs selectable. Each scenario lists what should happen and
what must never happen, and a run marks each one held, broken or not reached, with the evidence.
Agent scenarios show the conversation as it happens and a table of who voted what and why. An
option lets the agents word their messages with the real model. While the fault switch has a node cut off,
every page of that node's dashboard shows it, with a "Reconnect now" button.

All data shown is the node's real data. Sample data comes only from places that say so:
`npm run seed` (the fictional café and grocery above), the clearly named "Demo …" rows that
`npm run demo` creates, the "Scenario …" rows the partition scenario adds and removes, and the
in-memory databases of `scripts/check-ollama.mjs` and the scenario sandbox.

## 10. Demo scenarios

`src/scenarios/` runs scripted stories and reports each step live (WebSocket `scenario`), for a
demonstration of what the paper claims. Each step's text and facts come from what the nodes
report at that moment. A step fails when the mesh does not behave as described, and the run then
shows that failure. Clean-up steps run either way. One scenario runs at a time per node; runs are
kept in memory only.

| Scenario | Where | What happens |
| --- | --- | --- |
| Network partition and heal | live mesh | The fault switch cuts the planner (or the other node) off; the executor writes a clearly named "Scenario" item and a sale; the clocks drift apart; on reconnect anti-entropy sync brings the other node level. The item and category are deleted at the end. |
| Two nodes create the same SKU | sandbox | Two peers, split by a partition, both add `LAMP-01`. On reconnect each refuses the other's insert and records a conflict; the clocks still converge. One "keep both" decision on Alpha then gives Bravo's lamp `LAMP-02`, and both nodes end identical with no open conflicts. |
| Out-of-order delivery is held back | sandbox | The network delays a new category; the item that depends on it arrives first, waits in the hold-back queue, and is applied right after the category. |
| Agents disagree on a risky plan | sandbox | A scripted planner reply changes every beverage price by 90% for "Make green tea 10% cheaper". The executor's agent objects with its real checks, re-planning returns the same plan, and the task reaches a person marked as disputed. Nothing is written. |
| A wrong plan is caught, fixed and approved | sandbox | The first plan cuts all three beverage prices for a request about green tea. The executor's agent names the two extra steps, the planner's agent sends version 2 with only green tea, both agents and the validator agree on it, and a person approves. Only green tea changes, and all three nodes end with the same data fingerprint. |
| The model says yes; the rules say no | sandbox | The executor sells 15 Oat Milk while replication into the planner is held back, so the planner plans waste from the old stock. The executor's agent uses the model policy, and its model's reply is scripted to agree (a deliberate mistake). The guardrail turns that into a concern, the validator also objects, and when a person approves anyway the executor refuses the stale plan. When the hold is released, every node has stock 5 and no waste record. |

**The fault switch** (`node.faults`) makes a node drop every mesh message it sends or receives,
in both directions, as if its cable were pulled. The HTTP API and dashboard keep working. It turns
itself off after at most 120 s, and on reconnecting the node sends a heartbeat and a sync
request. Both actions are in the audit trail (`FAULT_ISOLATE`, `FAULT_HEAL`).

**The sandbox** (`src/scenarios/sandbox.js`) starts real nodes (`createMeshNode`) on an
in-memory network with in-memory databases inside the running node, for situations a
planner-and-executor mesh cannot produce on its own (two writers, a controlled delay). Plans are
always scripted, so a scenario can show a particular mistake. By default the agents word their
messages with their rules. With "Let the agents talk with …" checked, they use the real model
through a separate client (the node's model statistics are not touched), and the tools still
decide each verdict. A model reply a scenario scripts is labelled "Scripted model reply" in the
conversation. The scenario text says what is scripted.

## 11. Project layout

```
index.js                 node entry point (loads .env or --env file)
src/config.js            all settings (see .env.example)
src/db/                  schema, validation, intent resolution, SQL helpers, row history, reorder rule, CSV, log archiving
src/mesh/                replication, vector clocks, roles, workflow, audit, conflict resolution
src/agents/              planner, model client and monitor, prompts, templates, risk, validator, activity
src/scenarios/           demo scenarios, their runner and the in-memory sandbox
src/demo/                sample café and grocery data and its simulated week (npm run seed)
src/p2p/                 libp2p and in-memory transports, presence
src/api/, src/websocket/ HTTP API, operator sign-in and WebSocket hub
dashboards/              planner and executor apps + shared design system
scripts/                 mesh launcher, model check, end-to-end demo, sample data seeder, benchmark, archiving, operator accounts
nodes/                   per-laptop configuration examples
test/                    node:test suites (mocked model; real libp2p over TCP)
docs/                    this document, Windows setup, troubleshooting, checks, run sheet, progress log
bench-results/           output of npm run bench (JSON and CSV per run)
```
