# Checks, open Windows checks, and limitations

This is the record of what was actually checked, on what, and with what result. Anything not
listed here has not been checked.

## Where the checks ran

| | |
| --- | --- |
| Machine | macOS 26.0.1 |
| Node.js | 24.24.0 (better-sqlite3 also loaded on 22.21.0) |
| SQLite | 3.54.1 (bundled with better-sqlite3 13.2.0) |
| Ollama | 0.40.24 with `qwen2.5-coder:1.5b` (1.5B parameters, Q4_K_M) |
| Browser | Chromium through `@playwright/cli` 0.1.27 |
| Date | 2026-12-19 |

**No check has been run on Windows.** See [Still to check on Windows](#still-to-check-on-windows).

## Automated tests (`npm test`)

63 tests, 63 passing (about 10 s). They need no Ollama: the model is replaced by a scripted client
that returns real recorded replies, including the faulty ones listed below.

| Suite | Tests | Covers |
| --- | --: | --- |
| `validator.test.js` | 9 | every schema rule (types, ranges, SKU pattern, required, foreign keys, uniqueness, RESTRICT, read-only columns); name→id resolution; relative updates; validation time per insert |
| `replication.test.js` | 9 | vector-clock orderings; one clock step per operation; batch rollback; causal hold-back; idempotent redelivery (Prop. 2); anti-entropy replay (Prop. 3); convergence (Prop. 1); a UNIQUE conflict is logged and **does not block** later writes; append-only triggers |
| `workflow.test.js` | 11 | full lifecycle and the events seen; 409 on invalid transitions; terminal states; approval token and plan-hash checks (tampered plan → 401); role guards and audit of violations; read-only requests; rollback of a failing plan; recovery of an execution cut off by a restart |
| `planner.test.js` | 13 | template cache and when it must not fire; speculative validation across steps; exactly one repair round; model errors become clear failures; context size; each clean-up rule, built from real model mistakes |
| `ollama.test.js` | 7 | latency and token recording; retry of malformed replies; unavailable, not-installed and timeout errors (and which are retried); JSON extraction |
| `mesh.test.js` | 7 | three nodes on an in-memory network: end to end; planner write refused (invariant 1); reordered delivery; partition and heal; executor that comes online late; validator vote; presence going offline |
| `api.test.js` | 6 | REST lifecycle; direct-change fast path with 422 reasons; 403 by role; input errors; `MESH_API_KEY`; WebSocket events |
| `libp2p.test.js` | 1 | two nodes replicate a write over **real** libp2p (TCP, Noise, Yamux, GossipSub) on this machine |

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

Not checked: Firefox, Safari, Edge (Edge uses the same engine as Chromium); a screen reader; the
dark theme in a real browser (the theme exists, but was not looked at); the data, model, activity
and executions views in detail.

## Launcher checks (`npm run mesh`, macOS)

- Starts two nodes and two Vite servers with labelled output; nodes find each other through `PEERS`.
- SIGINT (what Ctrl+C sends) → both nodes log "Received launcher shutdown", every child exits,
  launcher exit code 0, no node processes left.

## Still to check on Windows

Nothing in this list has been run on Windows. Each item says what to look for.

1. **Install without build tools.** `npm install` on a clean Windows 11 x64 machine with Node 24
   LTS and no Visual Studio. Expect no `node-gyp` output; `node -e "require('better-sqlite3')"`
   prints nothing.
2. **Tests.** `npm test` → 63 passing. In particular the quoted test glob through `cmd.exe`, and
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

- **Conflicting writes are not reconciled automatically.** If two partitioned nodes make
  conflicting changes (the same new SKU, or deleting a category that the other node just used),
  each node keeps its own version and records the other node's write as a conflict. Replication
  continues (see the [Algorithm 1 deviation](ARCHITECTURE.md#deviation-from-the-paper-rejected-writes-still-advance-the-clock)),
  but those rows differ between nodes until a person fixes them with a new request. **Mark
  Reviewed** only records that someone looked at the conflict.
- `mesh_log`, `agent_events` and `audit_events` grow without limit; there is no compaction or
  archiving.
- The replication delay figure compares the sender's clock with the receiver's clock, so on
  separate laptops it includes any difference between their system clocks.
- The hold-back queue keeps at most 10 000 envelopes; beyond that new early arrivals are dropped
  and recovered later by anti-entropy sync.

**Model and planning**

- The default 1.5B model is small. Simple and moderately compound requests worked in the checks
  above. Long, vague or many-part requests can fail ("could not produce a valid plan") or, rarely,
  plan less than was asked. **The plan shown for approval is the safeguard:** a person should read
  the steps, not the model's summary. The dashboard labels the summary as the model's and treats
  the generated step descriptions as authoritative.
- The clean-up rules cover the mistakes seen in testing, not every possible mistake.
- With more than 40 items, the prompt lists only the items relevant to the request plus the most
  recent ones, so a request about an unlisted item depends on its name or SKU appearing in it.

**Security**

- `MESH_SECRET` is shared by all nodes. Anyone who has it can produce valid approvals.
- Operator names are typed by the person and not verified; there are no user accounts.
- `MESH_API_KEY` is optional and the same for everyone; reads are always open on the network.
- Any node that can reach the mesh and runs this code can join. Replicated writes from a peer are
  accepted if they pass schema validation; libp2p message signing proves which peer sent a
  message, but roles are not cryptographically enforced between nodes. The mesh is meant for a
  trusted local network.

**Operations**

- A lost execution request (the executor was reachable but did not receive it) is not retried
  automatically; press **Execute** on the task.
- Multi-laptop operation has only been exercised as separate processes on one machine (real
  libp2p over loopback TCP), not across physical machines.
- Windows: see the list above.
