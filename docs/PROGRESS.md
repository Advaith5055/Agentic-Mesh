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

## Next

1. Run the [Windows checklist](CHECKS.md#still-to-check-on-windows) on a Windows 11 laptop and
   record the results in CHECKS.md.
2. Run the mesh on two or more physical laptops.
3. Optional: try `qwen2.5-coder:3b` with `npm run check:ollama` and compare planning time and
   reliability with the 1.5B model.
