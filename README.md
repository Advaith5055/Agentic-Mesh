# Agentic Mesh

A peer-to-peer replicated SQLite database with an AI planning layer, running entirely on local
machines. Nodes connect directly over libp2p: there is no master node, no central server and no
cloud service.

You describe a change in plain language, for example *"We sold 4 Sourdough Loaf and 12 Butter
Croissant today"*. The planner turns it into a checked, structured plan. Two AI agents on
different nodes discuss the plan, and a person approves it. Then an executor commits it, and every
node's copy of the database receives it. Every step is shown live in two dashboards and recorded
in a tamper-evident audit trail.

The sample data is a small café and grocery: items, categories, suppliers, a stock-movement
ledger and purchase orders.

## How a request travels through the mesh

```
 Planner node                                     Executor node
 ────────────                                     ─────────────
 1. Request in plain language
 2. Plan: a template, or the local model
    (Qwen 2.5 Coder via Ollama)
 3. Plan checked against the schema and
    tried on the real data, then rolled back
 4. Planner's agent presents the plan  ───────►   Executor's agent checks it on its own copy
                                       ◄───────   agrees, or objects and the planner revises it
 5. A person approves (signed token)
 6. Approved plan handed over          ───────►   re-checked, committed in one transaction
 7. Every copy updated                 ◄───────   changes replicated over libp2p
```

A **question** (*"How many items are in each category?"*) changes nothing. The planner answers
it, and the executor's agent answers the same question from its own copy and compares the two
answers and the two copies' data fingerprints. Nothing is approved, executed or replicated.

## What it does

**Replication without a master**
- Every node keeps a full copy of the database in SQLite.
- Writes travel over libp2p (TCP, Noise encryption, GossipSub) with vector clocks. They are
  applied in causal order, applied only once if delivered twice, and caught up after a
  disconnect.
- An append-only ledger records every change: which node made it, when, and with which clock.
- When two disconnected nodes make conflicting changes (the same new SKU on both, say),
  replication keeps going. A person later resolves the conflict on either node: keep one
  version, the other, or both. That decision repairs every node.

**AI that never writes SQL**
- The model returns structured operations under a strict JSON schema, never SQL.
- Plans are validated against the schema and tried inside a rolled-back savepoint before a
  person sees them.
- Common requests and common questions are handled by templates in milliseconds, without the
  model.
- Deterministic clean-up rules fix the model mistakes seen in testing, and each fix is logged
  for the person approving.
- A question can never turn into a change: any change the model proposes for a question is
  dropped.

**Two agents with their own brains**
- Each node runs an agent with its own identity, model settings, tools, memory and guardrails.
- The agents review plans together, and can hold open discussions about the stock. The
  conversation is shown live in the Agent mesh view, as a sequence diagram of who said what and
  as the full transcript.
- By default the agents' tools decide the verdict, and the model only words it. This keeps a
  small model from agreeing to a plan that fails its checks.

**Inventory features**
- A stock-movement ledger (sale, delivery, waste, return, correction) explains every stock
  level.
- Reorder levels and a "Stock to watch" list.
- Purchase orders. The planner's agent can draft orders for everything that is low, and
  receiving an order is a delivery in the ledger.
- A data explorer with row history and "stock on any of the last seven days".
- CSV export of every table, and a checked CSV import of items.
- Archiving of old diagnostic logs.

**Two dashboards**
- A planner console and an executor console, updated live over WebSockets.
- Charts of activity over time and of model latency, each with a table view.
- A command palette (Ctrl+K, or ⌘K on a Mac) to find views, requests, items and conversations,
  or to send a new request.
- Light and dark themes, keyboard use throughout, and layouts down to 320 px wide.

**Control and safety**
- Roles are enforced on every request. A planner never writes data, and an executor never plans.
- Approvals are signed (HMAC over the exact plan), so a plan changed after approval is refused.
- A hash-chained audit trail.
- Optional operator accounts with viewer, operator and admin roles.

**Demonstrations and measurement**
- A Scenarios view runs scripted demonstrations step by step:
  - a network partition and heal on the live mesh;
  - a duplicate SKU and out-of-order delivery, in a sandbox;
  - three agent stories in a sandbox: two agents disagreeing, a wrong plan fixed in version 2,
    and a model's "agree" overruled by a guardrail. Each shows the conversation as it happens,
    who voted what and why, and a list of what should happen and what must never happen, marked
    held or broken. The agents can word their messages with the real model.
- `npm run bench` measures replication and compares models on 12 fixed requests.

## Built with

| Part | Technology |
| --- | --- |
| Nodes | Node.js 24 (ES modules), Express, WebSockets |
| Storage | SQLite through better-sqlite3 (prebuilt binaries, no compiler needed) |
| Networking | libp2p: TCP, Noise, Yamux, GossipSub, mDNS discovery |
| Model | Ollama with `qwen2.5-coder:1.5b` by default |
| Dashboards | React 19 and Vite |
| Tests | Node's built-in test runner |

## Getting started

You need **Node.js 24 LTS** (22.14 or newer) and, for planning with the model, **Ollama**.

```sh
ollama pull qwen2.5-coder:1.5b
npm install
npm test              # 135 tests, no Ollama needed
npm run mesh          # planner + executor nodes and both dashboards
```

Then open:

| | Dashboard | Node API | libp2p |
| --- | --- | --- | --- |
| Planner | <http://localhost:5173> | 3001 | 4001 |
| Executor | <http://localhost:5174> | 3002 | 4002 |

Press **Ctrl+C** once in that terminal to stop everything.

**Optional:** in a second terminal, load the sample shop with a week of sales:

```sh
npm run seed
```

**Windows 11** is the deployment target. Follow [docs/WINDOWS_SETUP.md](docs/WINDOWS_SETUP.md),
which covers PowerShell, the firewall and several laptops. The Windows steps have **not yet been
run on a Windows machine**. [docs/RUN_SHEET.md](docs/RUN_SHEET.md) is the checklist for that
first run and for the two-laptop test.

## A first tour

1. **Ask a question.** In the planner dashboard, type *"What is low on stock?"* and open the
   task. The answer comes from the data. Under Lifecycle, the executor's agent has checked it
   against its own copy.
2. **Make a change.** Try *"We sold 3 Butter Croissant"*. Open Agent mesh to watch the two agents
   review the plan, then approve it under Approvals. The executor commits it. The planner's
   Replication view shows the change arriving, and its Data view shows the new stock.
3. **Reorder.** On the planner's overview, ask the agent to draft orders for everything that is
   low. Approve the plan, then receive an order in the executor's Data view, on the Orders tab.
4. **Break the network.** Under Scenarios, run *Network partition and heal*. One node is cut
   off, the other keeps writing, and the cut-off node catches up after reconnecting.
5. **Watch the agents argue.** Under Scenarios, run *The model says yes; the rules say no*. Read
   the conversation, the votes and the "Right and wrong" list: the model agrees to a plan made
   from old numbers, a guardrail overrules it, and the executor refuses it even after approval.
6. **Look back.** In Data, open any item to see every version of its row, which node changed it,
   and its stock on earlier days.

## Commands

| Command | What it does |
| --- | --- |
| `npm run mesh` | Planner and executor nodes plus both dev dashboards. `-- --nodes planner,executor,validator`, `-- --no-dashboards`, `-- --built` |
| `npm start` | One node, configured by `.env` |
| `node index.js --env nodes/planner.env` | One node with a specific configuration file |
| `npm run dev:planner` / `npm run dev:executor` | One dev dashboard (5173 / 5174) |
| `npm run build` | Build both dashboards into `dist/`; each node then serves its dashboard on its API port |
| `npm test` | All automated tests, with a scripted model and real libp2p over TCP |
| `npm run check:ollama` | Check Ollama and plan three sample requests with the real model |
| `npm run demo` | One request from submission to completion against running nodes |
| `npm run seed` | Load the sample shop through the running executor (`--dry-run`, `--url`). Running it again adds nothing |
| `npm run bench` | Replication and model benchmark; writes `bench-results/`. `-- --quick`, `-- --no-model`, `-- --models a,b` |
| `npm run operator -- add <name>` | Add an operator account, which turns sign-in on. Also `list`, `password`, `role`, `remove`; `--role admin\|operator\|viewer` |
| `npm run archive -- --days 30` | Move diagnostic logs older than 30 days into `data/<node>/archive/`. Without `--days` it only reports sizes |

## Configuration

Copy `.env.example` to `.env`. Every setting is explained in that file. For several laptops,
start from the files in [nodes/](nodes/README.md). The settings you are most likely to change:

| Setting | Default | Meaning |
| --- | --- | --- |
| `NODE_ROLE` | `planner` | `planner`, `executor`, `validator`, `router` or `peer` (all-in-one) |
| `MESH_SECRET` | development value | Shared by every node; signs approvals and node-to-node calls. **Set a long random value of your own** |
| `PEERS` | empty | Other nodes as `host:port`, when mDNS discovery is not enough |
| `OLLAMA_MODEL` | `qwen2.5-coder:1.5b` | The local model used for planning and the agents |
| `AUTO_APPROVE_LOW_RISK` | `false` | Skip the person for plans that only add rows |
| `AGENT_DIALOGUE` | `true` | Agents review plans and cross-check answers before a person decides |
| `AUTO_REORDER` | `false` | The planner's agent drafts reorders by itself |
| `ARCHIVE_AFTER_DAYS` | `0` (off) | Archive diagnostic logs automatically |

### Node roles

| Role | Can |
| --- | --- |
| planner | plan, use the model, approve, take part in agent conversations. Never writes data |
| executor | commit approved plans and direct changes, review plans. Never plans |
| validator | read-only auditor: re-checks proposals |
| router | forwards requests to a planner or an executor |
| peer | everything, on one node |

## Checked so far

The full record, with machine, versions and dates, is in [docs/CHECKS.md](docs/CHECKS.md).

- **Tests:** 135 automated tests pass on macOS. They need no Ollama, because a scripted client
  replays real recorded model replies, including faulty ones.
- **Benchmark:** two nodes over real libp2p on one machine (loopback, no physical network).
  - Replication delay: median 2 ms.
  - Burst throughput: about 800 writes per second.
  - Catch-up after missing 1,000 writes: about 0.7 s.
  - No conflicts and no lost writes.
- **Model:** `qwen2.5-coder:1.5b` produced a valid plan for 11 of 12 benchmark requests in two
  runs, with a median of about 2.8 s per plan. `qwen3.5:4b` also managed 11 of 12, at about 35 s
  per plan.
- **Dashboards:** checked in Chromium with the real nodes and the real model.

**Not checked yet:**
- Windows 11.
- Two or more physical laptops.
- Browsers other than Chromium, and screen readers.

## Limitations

- The default 1.5B model is small. Long, vague or many-part requests can fail to plan. **The plan
  shown for approval is the safeguard**: read the steps, not the model's summary.
- Conflicting writes are not merged automatically; a person resolves them, row by row.
- The replication ledger and the audit trail grow without limit (only diagnostic logs are
  archived).
- All nodes share one `MESH_SECRET`, and the dashboards and API use plain HTTP. The mesh is meant
  for a trusted local network.

[docs/CHECKS.md](docs/CHECKS.md#limitations) has the full list.

## Documentation

- [Architecture](docs/ARCHITECTURE.md): how the design maps onto the code, and where the code
  differs from the research paper.
- [Windows setup](docs/WINDOWS_SETUP.md): install, configure, run on one or several laptops,
  change ports, stop.
- [Run sheet](docs/RUN_SHEET.md): the first Windows run and the two-laptop test, step by step.
- [Checks and limitations](docs/CHECKS.md): what was tested, how, and with what result.
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Progress log](docs/PROGRESS.md)

## Project layout

```
index.js            node entry point
src/
  db/               schema, validation, intent resolver, history, reorder rule, CSV, archiving
  mesh/             replication, vector clocks, task workflow, conflict resolution, roles, audit
  agents/           planner, templates, questions, prompts, risk, agent brains and conversations
  p2p/              libp2p transport and presence
  api/              REST API and operator sign-in
  websocket/        live updates to the dashboards
  scenarios/        scripted demonstrations
  demo/             sample shop data
dashboards/         planner and executor dashboards (React + Vite), shared views in shared/
scripts/            mesh launcher, model check, demo, seeder, benchmark, archiving, operator accounts
nodes/              per-laptop configuration examples
test/               automated tests
docs/               documentation
bench-results/      output of npm run bench
```

## Credits

Dashboard typeface: [Public Sans](https://github.com/uswds/public-sans), © 2015 The Public Sans
Project Authors, SIL Open Font License 1.1 (`dashboards/shared/fonts/OFL.txt`).
