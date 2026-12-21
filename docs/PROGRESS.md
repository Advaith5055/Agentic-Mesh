# Progress log

Newest last. Each entry says what was built, what was checked, and what changed because of it.
Commit ids refer to this repository.

## 2026-12-19 — rebuild from scratch

Starting point: the project brief and the research paper. Earlier copies of the project were
found on this machine but none matched the brief, so the project was rebuilt from scratch in
this folder. Node.js 24 LTS was chosen because better-sqlite3 13 (prebuilt for Windows x64 and
ARM64 through Node-API, so no compiler is needed) requires Node 22 or newer.

### 1. Data layer — `fb48ca0`

- Schema (categories, items, suppliers, item_suppliers and system tables), constraint validator,
  intent resolver (names → ids, relative updates → literal values), parameterised SQL only.
- Causal replication engine: envelopes, vector clocks, hold-back queue, idempotence,
  anti-entropy sync. Rejected-but-ready envelopes advance the clock (a deliberate deviation from
  Algorithm 1, documented in ARCHITECTURE.md §2).
- Tests: validator (9), replication (9).

### 2. Workflow, roles, audit, planner, Ollama — `3e41418`

- Task state machine with approval gate and HMAC approval tokens bound to the plan hash; role
  permission matrix with audited violations; hash-chained audit log.
- Planner: template cache → model with strict JSON schema → speculative validation in a
  savepoint → one repair round. Ollama client with timeouts, bounded retries and latency/token
  recording.
- Tests: workflow, planner, Ollama client (all with a scripted model).

### 3. Networking, node, API, WebSocket — `23ab4d3`

- libp2p transport (TCP, Noise, Yamux, mDNS, GossipSub with the paper's parameters), presence and
  heartbeats, in-memory network for tests, node wiring, Express 5 API, WebSocket push.
- First trial against the real `qwen2.5-coder:1.5b`. It exposed six planning faults (see
  CHECKS.md). Each was fixed in the prompt, the output schema or a deterministic clean-up step,
  and turned into a test. Final trial: 9 of 9 plans correct.
- Tests: 58 passing, including real libp2p over TCP.

### 4. Dashboards and launcher — `c1517ff`

- Planner and executor dashboards (React 19, Vite 8) on one shared design system: overview, task
  composer, workflow board with filters and search, approvals with risk-aware confirmation, task
  detail with plan diff and lifecycle, agent activity, topology, data browser, model status,
  replication (vector clocks, hold-back, conflicts, ledger), executions. Loading, empty,
  disconnected, reconnecting, error and role-mismatch states.
- `scripts/mesh.mjs`: one command for planner + executor + both dashboards, without a shell,
  stopping children over IPC (Windows has no SIGTERM for child processes).
- Browser checks in Chromium found nine layout and keyboard problems; all fixed. The first live
  request failed (model omitted the category on an empty database) → new clean-up rule and a
  clearer repair message.

### 5. Scripts, configuration, more planner fixes — `e63be1f`

- `npm run check:ollama` (manual model check), `npm run demo` (end-to-end through the API),
  `.env.example`, per-laptop examples in `nodes/`.
- The model check failed on a compound request (SKU written into the name field; the correction
  dropped a correct step) → two more clean-up rules with tests. Re-run: 3 of 3, no repairs.
- API key field in the dashboards when `MESH_API_KEY` is set; warnings for a placeholder or short
  `MESH_SECRET`.

### 6. Documentation and restart recovery

- A task left EXECUTING by a stop is now failed at start-up (nothing was written, because the
  commit and the COMPLETED status are one transaction). Test added; 63 passing.
- README, ARCHITECTURE, WINDOWS_SETUP, TROUBLESHOOTING, CHECKS and this log.

### 7. Agent communication layer

- Every node except a router runs an agent with its own brain harness: identity, persona, model,
  tools on its own replica, allowed acts, guardrails, memory and fingerprint. Agents talk over
  `mesh:agents`.
- Plan review: before a plan reaches a person, the planner's agent presents it, and the executor's
  agent checks it on its own copy of the data. The planner re-plans on fixable objections. The
  verdict travels with the task, and a plan without agreement is never auto-approved.
- Discussions started from the dashboard; a summary can become a request.
- Grounded policy, scope check, fact check and echo guard, all added after real-model runs (see
  CHECKS.md).
- Schema v2 (agent tables, `tasks.agent_review`) with an in-place migration, checked on the
  existing mesh databases.
- "Agent mesh" view in both dashboards; the agents' verdict on task and approval pages.
- 78 tests passing.

### 8. Front-end redesign

- Direction from taste-skill's `style` tool ("spotlight": one decision at a time, evidence
  enlarged), with Public Sans (OFL) replacing Figtree.
- Ink navigation rail; one deep-teal accent for the mesh and the main action; lighter panels;
  slim warning bar; connection settings folded into the rail.
- New "Through the mesh" flow on both overviews: five stations (plan, agents review, a person
  decides, execute, replicated) with live counts and the latest request at each. There is also a
  panel showing every node with its agent.
- Approvals rebuilt: the queue is a strip, the request and plan have the width, and the decision
  and the agents' verdict sit together.
- Topology: two nodes face each other, with agent names, live traffic on healthy links and a
  quiet grid. The Agent mesh channel uses the ink rail colour.
- Reviewed against Vercel's web interface guidelines; findings fixed are listed in CHECKS.md.

### 9. Richer data: stock movements, reorder levels, sample week

- Schema version 3: `items.reorder_level` and the insert-only `stock_movements` ledger (sale,
  delivery, waste, return, correction) with a sign check. Version 2 databases migrate on open.
- The resolver pairs every movement with its stock update; direct stock edits and opening stock
  become corrections, so the ledger always explains the stock.
- Planner, templates ("sold 3 X", "12 X were delivered"), risk, prompts and both agents know
  movements and reorder levels. Clean-up rules and agent checks were added for mistakes the real
  model made (a sale recorded as a delivery; a movement for an item the request never named).
- `npm run seed`: a fictional café and grocery with a simulated week, loaded through the mesh.

### 10. Data explorer with history

- Stock view: bars per item with reorder marks, category values, a 7-day movement chart with a
  table view, and "Stock on" to see any of the last seven closes.
- Row history from the replication ledger: every version with node, time, old → new values,
  vector clock, task and cause, plus the row as it was at that version.

### 11. Demo scenarios

- Fault switch on every node (`/api/faults`): drops mesh messages both ways for up to 120 s.
- Scenario runner with live steps over the WebSocket, and a Scenarios view in both dashboards.
- Four scenarios: partition and heal (live mesh), same SKU on two nodes, out-of-order delivery,
  and agents disagreeing on a risky plan (the last three in an in-memory sandbox).

### 12. Overviews and polish

- "Stock to watch" on both overviews; the planner's suggested requests come from live data.
- The executor's idle "Current work" is one line instead of an empty block.
- Fixed: an online peer's "seen … ago" grew stale on a page left open (peers now refresh with
  the 5-second status poll, and "last seen" shows only for peers that are not online).
- Reviewed the new views against Vercel's web interface guidelines and fixed what it found.

### 13. Benchmark and model comparison

- `npm run bench`: causal delivery with envelopes in random order, replication delay, burst
  throughput and catch-up after a partition (in-memory network and real libp2p on one machine),
  template planning, and each installed model on 12 fixed requests with a fixed rule per request
  that decides whether the plan does what was asked. Results go to `bench-results/` as JSON and
  CSV. Figures from two full runs are in [CHECKS.md](CHECKS.md#benchmark-npm-run-bench).
- The planner prompt gained a rule for purchase orders after the first full run, so the model
  figures were measured again with the final prompt. Both runs are reported.

### 14. Conflict resolution

- A person can settle a recorded conflict on any executor or peer: keep this node's row, keep the
  other node's row, or keep both by giving one a new SKU or name (the dialog suggests one).
- The choice travels as repair operations (`PUT`, `REMOVE`) that set a row's state instead of
  describing a change, so every node applies it the same way whatever it held before. If two
  people decide differently, the later choice wins on every node and the other is logged as
  superseded.
- The "same SKU" scenario now ends with a real resolution and identical data on both nodes.

### 15. Purchase orders and reordering

- Schema version 4: `purchase_orders` (ordered, received or cancelled; a closed order cannot
  change). Receiving an order writes the paired delivery movement and the stock update.
- Reorder rule: an item needs an order when stock plus what is on order is at or below its
  reorder level; the quantity brings it to twice the level, or the level plus 14 days of sales.
- The planner's agent drafts the reorder as a normal request ("Ask … to Draft N Orders", or by
  itself with `AUTO_REORDER=true`). The reviewing agent checks every order against its own
  replica, and a person still approves.
- Orders tab in the data view with Receive and Cancel; "on order" in the stock views.

### 16. CSV import and export

- Every table exports as CSV with readable columns. Text that a spreadsheet would run as a
  formula is defused.
- Items import from CSV on an executor or peer: matched by SKU, with a preview of what would
  change, problems reported by line, and all or nothing. Decimal commas are understood.

### 17. Log archiving

- Old agent activity, replication metrics and model calls move to gzip files under
  `DATA_DIR/archive` (`npm run archive`, the Storage panel, or `ARCHIVE_AFTER_DAYS`). Each file is
  read back before its rows are deleted. The replication ledger and the audit trail are never
  archived.

### 18. Operator sign-in

- Optional accounts per node (`npm run operator -- add <name> --role viewer|operator|admin`).
  With at least one account, every call needs a signed session; the dashboards show a sign-in
  screen and the signed-in name is the one written to the audit trail.
- Nodes call each other with a short-lived signature made from `MESH_SECRET`.

### 19. Run sheet

- [RUN_SHEET.md](RUN_SHEET.md): the steps for the Windows laptop and the two-laptop session,
  with what to write down at each step.
- 126 tests passing.

### 20. Questions

- Found on the running mesh: the model turned "How many items are in each category?" into
  writes, and the task failed. Common questions (items per category, low stock, open orders,
  counts, sales or waste today, yesterday or this week, an item's stock, price or suppliers) are
  now answered from the replica without the model. For any other question, changes the model
  proposes are dropped. The task page shows an Answer panel, and a failed task no longer says
  that nothing needed changing.
- Questions go through the mesh: the agent on another node answers the same question from its
  own replica and compares data fingerprints, with no model. The task page's Lifecycle shows the
  check and marks approval and execution as not needed.
- 130 tests passing.

### 21. Agent scenarios and stale plans

- The Scenarios view lists, for each scenario, what should happen and what must never happen;
  a run marks each one held, broken or not reached, with the evidence. Agent scenarios show the
  conversation live, the plan versions under each proposal, and a table of who voted what and
  on what basis (the planner's agent, the executor's agent, the validator, the person).
- Three agent scenarios: *Agents disagree on a risky plan* (rewritten), *A wrong plan is caught,
  fixed and approved* (version 2 agreed, approved, replicated, same fingerprint everywhere) and
  *The model says yes; the rules say no* (the model policy's scripted "agree" overruled by the
  guardrail; the executor refuses the stale plan after approval).
- "Let the agents talk with …" runs a sandbox scenario with the real model wording the
  messages. All three agent scenarios held every expectation with qwen2.5-coder:1.5b.
- Found and fixed: a plan made from a replica that had not yet seen a newer write overwrote that
  write on the executor. Steps now keep the values they were planned from; the executor, the
  reviewing agent and the validator refuse a plan whose rows have changed (`STALE`).
- 134 tests passing.

### 22. Dashboard pass

- Found and fixed: timeline events were drawn as chat bubbles (a shared class name), which made
  Agent activity 31,283 px tall.
- Agent activity: a chart of events over time by group, where a bar filters the list; day
  headings, search, and 60 events at a time.
- Agent mesh: the dark channel between the two agents is now a sequence diagram of the
  conversation, one arrow per turn, linked to the transcript.
- Model: a latency chart of recent calls by purpose, with the median.
- Replication: ledger filters by table, change and status, done on the node, and "Show more".
- A command palette (Ctrl+K or ⌘K) and a System, Light or Dark theme switch.
- Checked with playwright-cli, taste-skill's `look.mjs`, the dataviz palette validator and the
  Vercel guideline list. 135 tests passing.

## Next

1. Work through [RUN_SHEET.md](RUN_SHEET.md) on a Windows 11 laptop, then on two laptops, and
   record the results in CHECKS.md. Nothing has been run on Windows yet.
2. Run `npm run bench` on the laptops used for the demonstration; the figures in CHECKS.md are
   from one macOS machine.
3. Optional: a third model in the comparison (`npm run bench -- --models a,b,c`).
