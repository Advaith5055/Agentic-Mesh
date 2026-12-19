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
trade-off is that the two replicas then differ for that row until a person fixes it (see
[Limitations](CHECKS.md#limitations)).

### Schema invariants

All writes, local or remote, pass `validateOperation` first: known tables and columns only,
required fields, types, ranges (`price > 0`, `stock ≥ 0`), patterns (SKU), uniqueness, foreign
keys and `ON DELETE RESTRICT`. SQLite enforces the same rules again with `CHECK`, `UNIQUE` and
foreign keys. `mesh_log` and `audit_events` are append-only (triggers refuse `UPDATE` and `DELETE`).
Only `item_suppliers` rows can be added or removed but not edited.

## 3. Roles

| Role | route | plan | infer | approve | mutate | execute | audit |
| --- | :-: | :-: | :-: | :-: | :-: | :-: | :-: |
| peer | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| router | ✓ | | | | | | |
| planner | | ✓ | ✓ | ✓ | | | |
| executor | | | | | ✓ | ✓ | |
| validator | | | ✓ | | | | ✓ |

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
     compound requests ("… and …", lists).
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
| `GET /api/activity`, `/api/audit` | activity feed; audit chain with integrity check |
| `GET /api/ledger`, `/api/replication`; `POST /api/replication/sync`, `/api/conflicts/:id/resolve` | replication state and actions |
| `GET /api/model`; `POST /api/model/check`, `/api/validator/audit` | model status; checks |
| `WS /ws` | `hello` snapshot, then `task`, `activity`, `peers`, `ledger`, `model` events |

Errors are JSON: `{ "error": { "code", "message", "details" } }`. With `MESH_API_KEY` set, every
POST needs the `x-api-key` header. `x-operator` names the person for the audit trail.

## 9. Dashboards

Two React 19 apps built with Vite (`dashboards/planner`, `dashboards/executor`) share one design
system and data layer (`dashboards/shared`). `MeshProvider` loads a snapshot over REST and then
applies WebSocket events, reconnecting with back-off and re-loading after a reconnect. The
connection state is always shown. The node address is taken from `?node=`, the browser's saved
choice, the page's own origin (when a node serves the built dashboard), or the default for that
dashboard. Filters, tabs and the selected task live in the URL, so views can be bookmarked and
shared. All data shown is the node's real data. The only sample data in the project is in
`scripts/check-ollama.mjs` (an in-memory database) and the clearly named "Demo …" rows that
`npm run demo` creates.

## 10. Project layout

```
index.js                 node entry point (loads .env or --env file)
src/config.js            all settings (see .env.example)
src/db/                  schema, validation, intent resolution, SQL helpers
src/mesh/                replication, vector clocks, roles, workflow, audit
src/agents/              planner, model client and monitor, prompts, templates, risk, validator, activity
src/p2p/                 libp2p and in-memory transports, presence
src/api/, src/websocket/ HTTP API and WebSocket hub
dashboards/              planner and executor apps + shared design system
scripts/                 mesh launcher, model check, end-to-end demo
nodes/                   per-laptop configuration examples
test/                    node:test suites (mocked model; real libp2p over TCP)
docs/                    this document, Windows setup, troubleshooting, checks, progress log
```
