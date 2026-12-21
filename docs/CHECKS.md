# Checks, open Windows checks, and limitations

This is the record of what was actually checked, on what, and with what result. Anything not
listed here has not been checked.

## Where the checks ran

| | |
| --- | --- |
| Machine | macOS 26.0.1, Intel Core i9-9880H (x64) |
| Node.js | 24.24.0 (better-sqlite3 also loaded on 22.21.0) |
| SQLite | 3.54.1 (bundled with better-sqlite3 13.2.0) |
| Ollama | 0.40.24 with `qwen2.5-coder:1.5b` (1.5B parameters, Q4_K_M); `qwen3.5:4b` for the benchmark comparison only |
| Browser | Chromium through `@playwright/cli` 0.1.27 |
| Date | 2026-12-19 |

**No check has been run on Windows.** See [Still to check on Windows](#still-to-check-on-windows).

## Automated tests (`npm test`)

135 tests, 135 passing. They need no Ollama: the model is replaced by a scripted client
that returns real recorded replies, including the faulty ones listed below.

| Suite | Tests | Covers |
| --- | --: | --- |
| `validator.test.js` | 9 | every schema rule (types, ranges, SKU pattern, required, foreign keys, uniqueness, RESTRICT, read-only columns); name→id resolution; relative updates; validation time per insert |
| `replication.test.js` | 9 | vector-clock orderings; one clock step per operation; batch rollback; causal hold-back; idempotent redelivery (Prop. 2); anti-entropy replay (Prop. 3); convergence (Prop. 1); a UNIQUE conflict is logged and **does not block** later writes; append-only triggers |
| `resolution.test.js` | 5 | keep both (one row gets a new SKU, both nodes end with both rows and their movements); keep mine and keep theirs; two people resolving the same conflict in opposite ways at once (the later choice wins everywhere); a category deleted on one node while the other adds an item to it; repair operations refused as ordinary changes, and a planner cannot resolve |
| `workflow.test.js` | 12 | full lifecycle and the events seen; 409 on invalid transitions; terminal states; approval token and plan-hash checks (tampered plan → 401); role guards and audit of violations; read-only requests; rollback of a failing plan; recovery of an execution cut off by a restart; a plan made from out-of-date data refused at execution with nothing written |
| `planner.test.js` | 14 | template cache and when it must not fire; speculative validation across steps; exactly one repair round; model errors become clear failures; context size; each clean-up rule, built from real model mistakes; risk reasons for inserts, a single update and deletes |
| `questions.test.js` | 4 | questions told apart from requests for a change; common questions answered from the data with exact numbers and no model call; the model's real reply that turned a question into writes is dropped and nothing is written; on two nodes, the executor's agent answers the same question from its replica (same answer, same fingerprint), compares the data for a model-only answer, and reports a copy that differs |
| `ollama.test.js` | 7 | latency and token recording; retry of malformed replies; unavailable, not-installed and timeout errors (and which are retried); JSON extraction |
| `mesh.test.js` | 7 | three nodes on an in-memory network: end to end; planner write refused (invariant 1); reordered delivery; partition and heal; executor that comes online late; validator vote; presence going offline |
| `api.test.js` | 8 | REST lifecycle; direct-change fast path with 422 reasons; 403 by role; input errors; `MESH_API_KEY`; WebSocket events; row history and inventory over REST; ledger filters by table, change and status with the matching total, unknown filter values ignored |
| `movements.test.js` | 11 | a movement resolves to its ledger row plus the stock update; movements add up to the stock; ledger validation (direction, zero, reason, no edits); replication and cascade on delete; risk counts a movement once; out-of-scope movements dropped; reorder levels and weekly sales in the agents' facts; v2 → v3 migration; the sample week loads, matches its simulation and is idempotent; reason and item fixes from real model mistakes; the reviewer's movement check |
| `history.test.js` | 4 | every version of a row with origin, changes and clock; a refused concurrent insert and rows removed with their parent; stock at a past time from the ledger; days grouped by the viewer's local calendar |
| `scenarios.test.js` | 8 | same SKU (ending with "keep both" and the same two rows on both nodes), out-of-order and the three agent scenarios end as described with every expectation held (votes, the version 2 fix and its replication, the guardrail overruling a scripted "agree", the executor refusing a stale plan); the stale-plan scenario at the dashboard's own pace; expectations not reached stay pending and an unknown one is an error; a failing step fails the run and frees the runner; over REST on two nodes: fault switch, 404/409, and the live partition scenario healing and cleaning up on both |
| `agents.test.js` | 16 | distinct brains (identity, tools, acts, fingerprint) and profiles in heartbeats; plan review agreed and replicated with memory; objection → re-plan → agreement on v2; guardrail against agreeing to a failing plan (grounded and model policy); rules-only review; no-reply timeout; restart while PLANNED; scope check (plan-created categories, item names inside category names); echo guard; early stop when re-planning cannot help; fact check without a model; discussions with summary and request; stop rules; REST routes and audit |
| `orders.test.js` | 9 | an order leaves stock alone and receiving it is a delivery; orders received together stack; a closed order cannot change; the reorder rule; the three order templates; the planner's agent drafting, the reviewing agent checking each order on its own replica, the executor writing; an order that is not needed is flagged; received on one node and cancelled on another becomes one conflict; REST; `AUTO_REORDER` drafts once |
| `csv.test.js` | 5 | quotes, commas, line breaks and a BOM round-trip; formulas defused; decimal commas; every table exports and the items file imports back with no changes; new and changed rows and new categories; every problem reported by line with nothing planned; REST: dry run, import, replication, planner refused |
| `archive.test.js` | 2 | old diagnostic rows move to gzip files that read back; open tasks' activity, the ledger and the audit trail stay; REST and audit; an in-memory node refuses |
| `auth.test.js` | 4 | scrypt hashes with a salt per account; signed, expiring sessions tied to the account as it is now; slowed down after wrong passwords; REST: open without accounts, session and role required with one; node-to-node calls; the warning when sign-in runs on the development secret |
| `libp2p.test.js` | 1 | two nodes replicate a write over **real** libp2p (TCP, Noise, Yamux, GossipSub) on this machine |

## Benchmark (`npm run bench`)

Two full runs on the machine above, on 2026-12-19, with nothing else running on the mesh. The raw
figures are in `bench-results/bench-2026-12-19T12-19-29` and `bench-2026-12-19T12-52-25` (JSON and
CSV). Both nodes of each experiment ran in one process on one machine, so the delays below contain
no real network, and timestamps have 1 ms resolution.

**Causal delivery.** 2001 envelopes delivered to one replica in random order: all applied, 0
conflicts or foreign-key failures, the hold-back queue peaked at 1958 and ended empty, and
delivering everything a second time changed 0 rows. Apply rate 1480 and 1313 writes/s.

**Replication between two nodes**

| | In-memory network | libp2p over TCP (loopback) |
| --- | --: | --: |
| Replication delay, 200 steady writes: median / p95 / max | 1 / 2 / 4–5 ms | 2 / 3 / 15–16 ms |
| Burst of 1000 writes, applied on the peer | 1219 and 1048 writes/s | 807 and 827 writes/s |
| Catch-up after a partition, 10 writes behind | 9.4 and 9.2 ms | 11.7 and 11.6 ms |
| Catch-up, 100 writes behind | 46.5 and 50.6 ms | 53.9 and 54.9 ms |
| Catch-up, 1000 writes behind | 402 and 378 ms | 713 and 756 ms |
| Conflicts on the peer afterwards | 0 | 0 |

Where two numbers are given they are the first and the second run. On libp2p, one write
(validate, commit, publish) took a median of 0.76 and 0.75 ms (p95 1.02 and 1.01 ms), about 1200
writes/s one at a time; one batch of 50 writes took 21.3 and 21.9 ms.

**Planning: templates and two models.** 12 fixed requests per model with templates switched off,
against the sample data. The plans are produced and validated but not executed. A fixed rule per
request decides whether the plan does exactly what was asked. The first run used the planner prompt before the purchase-order rule
was added; the second used the final prompt.

| | Valid plan | As asked | Median | p95 | Correction rounds | First call (loads the model) |
| --- | --: | --: | --: | --: | --: | --: |
| Templates (4 requests) | 4 of 4 | 4 of 4 | 0.83 and 1.11 ms | | | |
| `qwen2.5-coder:1.5b`, run 1 | 11 of 12 | 10 of 12 | 2.9 s | 10.5 s | 2 | 0.8 s (already loaded) |
| `qwen2.5-coder:1.5b`, run 2 | 11 of 12 | 11 of 12 | 2.7 s | 6.3 s | 1 | 14.0 s |
| `qwen3.5:4b`, run 1 | 11 of 12 | 11 of 12 | 35.2 s | 72.9 s | 0 | 64.4 s |
| `qwen3.5:4b`, run 2 | 11 of 12 | 11 of 12 | 35.3 s | 69.4 s | 0 | 69.4 s |

What failed:

- `qwen2.5-coder:1.5b`, run 1: *"24 Orange Juice 1L arrived and 3 Hass Avocado went bad"* got no
  valid plan (stock would have gone below 0, and the correction did not fix it). *"Restock 24 Oat
  Drink 1L"* got a valid plan after a correction round that did not do exactly what was asked.
- `qwen2.5-coder:1.5b`, run 2: *"Set the reorder level of Rolled Oats 1kg to 8"* got no valid plan
  (the model invented the SKU `ROL-605`). The two requests that failed in run 1 were as asked.
- `qwen3.5:4b`, both runs: *"How many items are in each category?"* got no plan, because the
  answer was cut off at the 512-token limit after about 70 s. Its other 11 plans needed no
  correction and no clean-up.

What this supports, and what it does not: the small model's failures move from run to run, so 12
requests twice is too few to rank the two models on reliability. The difference in time is clear
on this machine: about 13 times longer per plan for the 4B model. Four of the five failures were
refused before approval. The fifth, a valid plan that was not what was asked, would have reached
a person for approval, and the benchmark does not measure whether they would have caught it.

## Checks against the real model

### Planner trial (nine requests, approved through the API)

A peer node with an empty database, requests sent one by one through the HTTP API:

- A category with an item; renaming an item; changing a supplier's email; another category with
  items; "make all beverages 10% more expensive"; adding a supplier and linking it to an item;
  a stock change (answered by the template cache); a read-only question ("how many items…"); and
  removing an item, which was correctly rated **high** risk.
- All nine plans were correct. Eight were approved and committed, one was rejected. The data
  matched what was asked, and the audit chain verified over 35 entries.
- Model calls: 8 of 8 succeeded, median 3.56 s, p95 8.8 s, about 981 prompt tokens per call,
  about 21 tokens/s.

Earlier runs of this trial found problems that are now fixed and covered by tests: an update with
no changes, an empty "corrected" plan that counted as success, wrong counts in a read-only answer
(the model had no item counts), a repetition loop up to the token limit (53 s for one call; fixed
by the strict output schema), a "+10%" step sent twice, and supplier links copied from the
prompt's examples.

### `npm run check:ollama`

Three requests through the real planner on a throwaway database. Final run: all three passed with
no repair rounds (4.7 s, 4.2 s, 1.1 s). The run before it **failed** on *"Make all beverages 10%
more expensive and rename Black Coffee to House Coffee"*: the model put the SKU `COF-01` in the
name field, and its correction re-sent only the rename and dropped the price change. Both
behaviours are now handled (see the planner clean-up in [ARCHITECTURE.md](ARCHITECTURE.md#4-task-lifecycle))
and covered by tests.

### `npm run demo` against `npm run mesh`

Planner and executor as separate processes, connected over libp2p on this machine. The request
was planned by the model (5.7 s), approved by the script, executed on the executor, and replicated
back: both item tables were identical and both audit chains verified. Total 6.7 s.

### Agent dialogue (two agents, real model)

Script with a planner and an executor node on an in-memory network, both using
`qwen2.5-coder:1.5b`. Two plan reviews and one discussion took about 60 to 75 s in all.

- First run, with the model deciding: the reviewer invented an objection although its check
  passed, a revision dropped a requested step, and the agents repeated each other. This led to
  the grounded policy, the scope check and the echo guard.
- The next run showed that the reviewer's plan check rejected every UPDATE. Stored plan steps are
  already resolved (keys and generated ids), but the check sent them through the intent resolver.
  It also showed that the scope check could not see item names. Both are fixed, with tests.
- Final runs:
  - "Make all beverages 10% more expensive": **agreed** in 2 turns.
  - "Set the stock of green tea to 0 and delete black coffee": the reviewer raised the high risk
    once, the planner answered that the request asks for exactly this, and the reviewer then
    **agreed** and noted the risk for the person approving.
  - Discussion: the agents stayed with the real numbers. The planner model still suggested
    restocking items that were not low. The reviewer's fact check now states the real stock in
    that case.
- Through `npm run mesh` (two processes, real libp2p): "Set the stock of green tea to 40" was
  **agreed** in 2 turns. A discussion ran to its summary and showed live in both dashboards.

Limits: with a 1.5B model the discussion content is often shallow, and the model rarely fills
in a suggested request. The person can still turn any summary into a request.

### Sample data and stock movements (real model, `npm run mesh`)

- `npm run seed` against the running executor: 974 operations, all replicated. Planner and
  executor data hashes identical, 0 conflicts. 7 items at or below their reorder level
  afterwards. A second run added nothing. Version 2 databases from earlier runs migrated on start.
- Requests mixing sales and deliveries showed four model mistakes: a croissant sale recorded as a
  delivery, an orange juice delivery booked to English Breakfast Tea, the reviewer agreeing with
  the wrong plan, and a re-plan dropping a requested step. After the clean-up rules and the
  reviewer's movement check, the same requests produced corrected plans with the fixes logged,
  the agents agreed, and after approval both nodes held the same 447 movements.

### Demo scenarios on the running mesh

Each scenario was run through the API from both nodes on `npm run mesh` (real libp2p), and the
partition scenario also from the planner dashboard:
- Partition and heal: planner cut off, executor wrote 5 operations, the planner was 5 changes
  behind and caught up 0.7 s after reconnecting (12–15 s for the whole run). The scenario's item
  and category were removed on both nodes. Audit shows `FAULT_ISOLATE` and `FAULT_HEAL`.
- Same SKU, out-of-order and agents-disagree completed in 3–4 s each in the sandbox, with the
  results the scenario describes. The running nodes' data was not touched.
- The three agent scenarios, run from the planner with "Let the agents talk with
  qwen2.5-coder:1.5b" checked (2026-12-19), held all their expectations: *A wrong plan is caught,
  fixed and approved* (8 of 8, 33 s; four messages worded by the model in 7–9 s each), *Agents
  disagree on a risky plan* (7 of 7, 35 s) and *The model says yes; the rules say no* (6 of 6,
  13–14 s). In the first, the model's opening message mentioned only two of the plan's three
  changes and called the plan aligned with the request; the plan block under it showed all three
  steps, and the other agent's check caught them. In the third, the guardrail correction and the
  executor's refusal appeared as described.
- Found while building these: a plan made from a replica that had not yet seen a newer write
  applied cleanly on the executor and overwrote that write (plans hold absolute values). Fixed:
  steps keep the values they were planned from, and the executor, the reviewing agent and the
  validator refuse a plan whose rows have changed since. Also found: the first version of the
  stale-plan scenario held back only the executor's link to the planner, and at the dashboard's
  pace the sale reached the planner through the validator. It now holds every link into the
  planner, and its test runs at that pace.

## Dashboard checks (browser)

With `npm run mesh` running, both dashboards were driven in Chromium through `playwright-cli`,
using real nodes and the real model:

- Submitted a request from the planner composer with Ctrl+Enter. The first attempt **failed**
  (the model left the category off a new item in an empty database). The failure was shown
  correctly in the board's "Stopped" column with its reason, then fixed in the planner. The same
  request then planned in 4.0 s.
- Approved it from the Approvals view **with the keyboard only** (focus, Enter). The task
  completed on the executor and the row appeared in the planner's replica.
- Looked at: planner overview, workflow board, approvals, topology; executor overview and
  replication. No console errors.
- At 1440×900 and 390×844 (phone). On the phone layout: Tab reaches the skip link first, then
  the menu button. Enter opens the menu and moves focus into it. Esc closes it and returns focus to
  the button. While the menu is closed its links are out of the Tab order.

Problems found and fixed during these checks: the menu button showing on desktop; units touching
their numbers; the search icon above its field; the fifth board column cut off at 1440 px; a
visible shadow from the hidden skip link; "Planner Planner"-style repeated labels; a duplicate
connection per peer in topology; the closed mobile menu still reachable with Tab.

Agent mesh view, in both consoles at 1440×1000 and 390×844, with a live plan review and a live
discussion:

- the "Thinking…" state and the channel direction update live;
- the transcript shows tool evidence and harness corrections;
- the agents' verdict appears next to Approve, with a link to the conversation;
- the conversation is the same on both nodes.

Problems found and fixed: tool-name separators wrapping to the start of a line; the channel
placed below both brains on phones.

Redesign, checked with taste-skill's `look` tool (1440, 1024, 768, 390 and 320 px; dark theme,
reduced motion, and 32 px default type) and against Vercel's web interface guidelines:

- Overview (planner and executor), Approvals, Agent mesh and Topology were checked in Chromium on
  the running mesh. Workflow, Model and Replication were looked at. No console errors.
- Fixed: a heading id shared by two dialogs; a small tap target on "What it looked at"; the
  page growing wider than a 320 px screen at large text sizes (buttons and labels could not
  wrap); a long word in the warning bar that could not break; form fields without `name` or
  `autocomplete`.
- Fixed: the risk reason "Only adds new rows" was shown for single updates (test added).
- Left as is: at 320 px with 32 px type, timestamps and hashes may break inside the value.
  Headings use sentence case; the guidelines ask for Title Case, which is kept for buttons only.
  The animated topology link loops while visible; the agent mesh's "waiting" arrow moves only
  while an agent is due to reply. Both stop under reduced motion.

Data explorer and Scenarios view (Chromium via `playwright-cli`, and taste-skill's `look.mjs` at
1440, 1024, 768, 390 and 320 px in the dark theme with reduced motion):
- Data: stock bars, category values, the movement chart (hover, keyboard, table view, click a
  day to go back to it), "Stock on" for an earlier day (38 items, 11 low), an item's history
  sheet with the stock line and an earlier version selected. No console errors.
- Fixed from those checks: the category table overflowed at 320 px; a link button's tap area was
  small; an empty reading cell on phones; chart day labels overlapped on phones (they now show
  the day number only when narrow).
- Scenarios: a live partition started from the planner dashboard, watched step by step to the
  end; while the planner was cut off, the shell showed one notice with "Reconnect now". The
  completed trace of each sandbox scenario. No console errors.
- Overviews (after adding "Stock to watch" and live suggestions): both reloaded on the running
  mesh; 7 of 44 items listed as low; a row opens that item's history; `look.mjs` at all five
  widths. Three of the five live suggestions resolve through templates without the model (checked
  against the planner's database); the price change and the question go to the model.
- Vercel guideline review of the Scenarios view, the overview panel and the shell notice. Fixed:
  the whole step list was a live region (re-read on every update; now one status sentence); the
  run picker had no `name`; overview stock rows navigated with buttons (now links); the cut-off
  notice was not announced (now `role="status"`).
- `look.mjs` reports the page weight (about 9 MB); that is the Vite dev server's unbundled
  modules, not the built dashboard.

Dashboard pass of 2026-12-20 (Chromium via `playwright-cli` on the running mesh, both themes,
1440 and 390 px; taste-skill's `look.mjs` on Activity, Agent mesh and Model at five widths;
dataviz's `validate_palette.js`; the Vercel guideline list):
- Found: every timeline event was drawn as a chat bubble, because the timeline's text used the
  `msg` class that agent messages also use. Agent activity was 31,283 px tall with 300 events.
  The class is renamed; with the new chart and 60 events at a time the page is about 5,000 px.
- Activity chart: 300 events in 30-minute slots; selecting the busiest slot listed exactly its 59
  events, and the chip in the panel head cleared it. No console errors.
- Agent mesh: a 6-turn plan review without agreement reads as v1, objection, v2, objection,
  answer, objection, then "No agreement. Plan v2 goes to a person, marked disputed."
- Model: the latency chart of the last 20 calls; plan prompts averaged 2,291 tokens against 529
  for agent messages (computed from the calls shown).
- Ledger on the executor filtered to `items`: 1,561 of 3,074 entries.
- Command palette: Ctrl/⌘K opened it with focus in the search; "oat" listed four items; arrow
  keys moved the selection; Esc closed it.
- Chart palette (`#00b894`, `#257de0`, `#f47230`; dark `#00a888`, `#338ced`, `#e76624`): all
  checks pass on the dark surface; on white, two colours sit under 3:1, so every chart has a
  legend and a table view.
- Fixed from the reviews: empty chart slots were exposed as buttons; activity bars were too
  narrow to tap on a phone (now at most 24 slots there); the palette's search had no accessible
  name; the browser's theme colour ignored a chosen theme; executor timelines showed task ids
  instead of the request.

Conflict dialog, orders, CSV, storage and sign-in (Chromium via `playwright-cli`):
- **Reorder, on the running mesh with the real model.** The planner overview offered "Ask
  Strategist to Draft 7 Orders". The plan came from the `reorder-low-stock` template (7 orders,
  low risk), the executor's agent reviewed it with the model and agreed, and after approval the
  executor's Orders tab listed 7 orders. "Receive" on one of them (51 units) raised that item's
  stock to 59 on both nodes. No console errors.
- **Conflict dialog, on two temporary in-memory peers.** The same SKU was created on both while
  they were apart. The dialog showed both versions and the three choices; "Keep both" with the
  suggested `LAMP-02` left both nodes with both rows and no open conflicts.
- **CSV, on the running executor.** A file with a bad row was refused with the line and the
  reason, and nothing was imported. A clean file showed its preview, imported, and replicated to
  the planner. Export returned the expected header and rows. The test item and category were
  deleted afterwards (they remain in the ledger's history).
- **Sign-in, on a temporary in-memory node with two accounts.** The sign-in screen appeared; a
  wrong password was refused ("The name or the password is not right"); a viewer
  could read and saw the live feed, and "Sync Now" was refused with the reason; Sign Out
  returned to the sign-in screen; an admin signed in. The only console error was the expected
  403. The Storage panel was seen on this node, where it says an in-memory node has nowhere to
  archive to.

**Question turned into writes (found by the user on the running mesh).** *"How many items are in
each category?"*, one of the planner's own suggested requests, **failed**: `qwen2.5-coder:1.5b`
proposed inserting all eight existing categories again with a made-up `reason` column, and its
correction repeated the same plan. The task page then said "This request did not need any
changes" for the failed task. Fixed: common questions are now answered from the replica without
the model, any other question that the model turns into changes has those changes dropped
(logged), and a failed task's plan panel says that planning stopped. After restarting the mesh
the same question completed in 12 ms with exact counts; both pages were checked in Chromium with
no console errors.

**Answer check, on the running mesh.** After the user pointed out that a question skipped the
whole process, questions are now cross-checked by the executor's agent. "How many items are in
each category?" on the planner: answered from the data, the executor's agent Operator gave the
same answer from its own replica, and both data fingerprints matched (`a5380e754304008f`, 552
rows). The task page's Lifecycle shows Answered, Checked on executor, Approval and Execution "Not
needed", Finished; the exchange shows as an answer check in the executor's Agent mesh view. No
console errors.

Not checked in a browser: archiving to real files from the Storage panel (covered by the test
and the command line only); the Receive and Cancel dialogs with the keyboard only; the sign-in
screen at phone width; a session expiring while a dashboard is open.

Not checked: Firefox, Safari, Edge (Edge uses the same engine as Chromium); a screen reader; the
model, activity and executions views in detail; "Reconnect now" clicked during a running
partition scenario (expected: the scenario reports that the partition did not hold).

## Launcher checks (`npm run mesh`, macOS)

- Starts two nodes and two Vite servers with labelled output; nodes find each other through `PEERS`.
- SIGINT (what Ctrl+C sends) → both nodes log "Received launcher shutdown", every child exits,
  launcher exit code 0, no node processes left.

## Still to check on Windows

Nothing in this list has been run on Windows. Each item says what to look for.

1. **Install without build tools.** `npm install` on a clean Windows 11 x64 machine with Node 24
   LTS and no Visual Studio. Expect no `node-gyp` output; `node -e "require('better-sqlite3')"`
   prints nothing.
2. **Tests.** `npm test` → 135 passing. In particular the quoted test glob through `cmd.exe`, and
   the libp2p test (Windows Firewall may prompt the first time).
3. **Launcher.** `npm run mesh` in PowerShell: output appears with labels; both dashboards open.
   **Ctrl+C once** stops everything: afterwards `Get-Process node` shows no leftover processes.
4. **Closing the window.** Closing the PowerShell window running the mesh: check with
   `Get-Process node` from another window that no `node.exe` is left.
5. **Single node stop.** `node index.js` and Ctrl+C, and Ctrl+Break: the node logs a shutdown
   and the next start has no "port in use" error.
6. **Ollama for Windows.** `npm run check:ollama` passes, and the first-call and later-call times
   are recorded in the Model view.
7. **End to end.** `npm run demo` passes.
8. **Two or more laptops.** With the firewall rules from the setup guide and `PEERS` set:
   Topology shows all nodes online within about 10 s; a task planned on laptop A executes on
   laptop B; both replicas match; pulling the network cable or turning off Wi-Fi on one laptop,
   making changes, and reconnecting ends with the replicas matching again.
9. **mDNS on Windows.** Whether automatic discovery works alongside Windows' own mDNS service on
   UDP 5353, without `PEERS`. If not, document `PEERS` as required.
10. **Paths.** The project in a folder with spaces in its path (e.g. `C:\Users\<name>\My Projects`)
    and under a user name with non-English letters: nodes start and data lands in `data\<node>`.
11. **Documented commands.** The `winget` package ids, the firewall and network-profile commands,
    `Get-NetTCPConnection`, and `Set-ExecutionPolicy` as written in the guides.
12. **Windows on ARM.** Same as 1–3 on an ARM64 laptop (a prebuilt binary exists, untested).
13. **Sleep and wake.** A laptop that sleeps and wakes reconnects and catches up.

## Limitations

**Replication and data**

- **Conflicting writes are not reconciled automatically; a person settles them.** If two
  partitioned nodes make conflicting changes (the same new SKU, or deleting a category that the
  other node just used), each node keeps its own version and records the other node's write as a
  conflict. Replication continues (see the [Algorithm 1 deviation](ARCHITECTURE.md#deviation-from-the-paper-rejected-writes-still-advance-the-clock)).
  The rows differ between nodes until someone resolves the conflict on an executor or peer
  (keep mine, keep theirs, or keep both). A planner node can see conflicts but cannot resolve them.
- Resolution works on whole rows. It does not merge two versions column by column.
- An order received on one node and cancelled on another is one conflict. Choosing the cancelled
  version does not take the delivery back out of stock; that needs a correction afterwards.
- `mesh_log` and `audit_events` grow without limit. Archiving covers only the diagnostic logs
  (agent activity, replication metrics, model calls), and archived rows are no longer shown in
  the dashboards.
- The replication delay figure compares the sender's clock with the receiver's clock, so on
  separate laptops it includes any difference between their system clocks.
- The hold-back queue keeps at most 10 000 envelopes; beyond that new early arrivals are dropped
  and recovered later by anti-entropy sync.

**Model and planning**

- The default 1.5B model is small. Simple and moderately compound requests worked in the checks
  above. Long, vague or many-part requests can fail ("could not produce a valid plan") or, rarely,
  plan less than was asked. **The plan shown for approval is the safeguard:** a person should read
  the steps, not the model's summary. Agent messages worded by the model can describe a plan
  inaccurately too (seen in the agent scenarios); the steps shown under each proposal are the
  real ones. The dashboard labels the summary as the model's and treats
  the generated step descriptions as authoritative.
- The clean-up rules cover the mistakes seen in testing, not every possible mistake.
- Questions are recognised by their wording. A question phrased in an unusual way can still go to
  the model as a request for a change; the plan is then shown for approval as usual. Answers
  written by the model (questions no fixed form covers) can have wrong figures.
- With more than 40 items, the prompt lists only the items relevant to the request plus the most
  recent ones, so a request about an unlisted item depends on its name or SKU appearing in it.
- A plan whose rows changed after it was made is refused at execution and has to be planned
  again, even when the change does not matter to it (for example a price changed since a plan
  that sets the same price). This is deliberate: the executor cannot tell which changes matter.

**Security**

- `MESH_SECRET` is shared by all nodes. Anyone who has it can produce valid approvals.
- Operator sign-in is off until an account is added. Without it, operator names are typed by the
  person and not verified, `MESH_API_KEY` is the only (shared) protection for writes, and reads
  are open to anyone on the network.
- Accounts are local to each node and are not replicated, so they are added on every node.
- Sessions are signed with a key made from `MESH_SECRET`. With the default development secret
  anyone could forge one; the node warns about this.
- The dashboards and the API use plain HTTP. On a network you do not trust, passwords and
  sessions could be read in transit.
- A node-to-node call signed with `MESH_SECRET` is treated as an admin.
- Any node that can reach the mesh and runs this code can join. Replicated writes from a peer are
  accepted if they pass schema validation; libp2p message signing proves which peer sent a
  message, but roles are not cryptographically enforced between nodes. The mesh is meant for a
  trusted local network.

**Operations**

- A lost execution request (the executor was reachable but did not receive it) is not retried
  automatically; press **Execute** on the task.
- CSV import covers items only, up to 1000 rows per file. Other tables can be exported but not
  imported.
- The benchmark figures are from one machine. Its two nodes share a CPU and a clock, so the
  replication delay does not include a real network.
- Multi-laptop operation has only been exercised as separate processes on one machine (real
  libp2p over loopback TCP), not across physical machines.
- Windows: see the list above.
