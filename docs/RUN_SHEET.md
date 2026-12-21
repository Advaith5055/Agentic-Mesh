# Run sheet: first run on Windows 11, and the two-laptop test

Everything else in this project was checked on one Mac (see [CHECKS.md](CHECKS.md)). These two
checks need hardware only you have. Work down the page, tick each box, and write what you saw
where it asks. Afterwards, copy the results into CHECKS.md under "Still to check on Windows", so
the report can say what was verified and on what.

**Nothing on this page has been run on Windows yet.** If a step does not behave as written, that
is a finding, not your mistake: write down the exact message and carry on with the next step
where you can. [TROUBLESHOOTING.md](TROUBLESHOOTING.md) covers the likely ones.

You need:

- Part A: one Windows 11 laptop, about 45 minutes, an internet connection for the downloads.
- Part B: a second laptop on the same Wi-Fi (Windows, or the Mac), about 45 minutes.

Use PowerShell for every command. The commands are the ones from
[WINDOWS_SETUP.md](WINDOWS_SETUP.md); keep it open next to this page.

---

## Part A. One Windows laptop

Write down first:

| | |
| --- | --- |
| Laptop model, processor, RAM | |
| Windows edition and version (`winver`) | |
| Date | |

### A1. Install

- [ ] `winget install OpenJS.NodeJS.LTS`, `winget install Git.Git`, `winget install Ollama.Ollama`
      all finish. Reopen PowerShell.
- [ ] `node --version` prints: ____________ (needs v22.14 or newer)
- [ ] `ollama pull qwen2.5-coder:1.5b` finishes.
- [ ] The project is in a folder that OneDrive does not sync (for example `C:\dev\agentic-mesh`).
- [ ] `npm install` finishes **without** any `node-gyp` or Visual Studio message.
      If such a message appears, copy it here: ____________

### A2. Tests

- [ ] `npm test` ends with `pass 126` and `fail 0`.
      Passed: ______ Failed: ______ Time: ______
      Names of any failing tests: ____________
- [ ] If Windows Firewall asked about Node.js during the tests, you chose **Allow** on private
      networks. Did it ask? ______
- [ ] `npm run check:ollama` passes. First call: ______ s. Later calls: ______ s.

### A3. Start, use, stop

- [ ] `npm run mesh` prints the four addresses, and each line of output starts with a node's name.
- [ ] <http://localhost:5173> (planner) and <http://localhost:5174> (executor) both open and show
      "Live" at the top right.
- [ ] In a second PowerShell window: `npm run seed` adds the sample café. The planner overview
      then lists "Stock to watch".
- [ ] In the planner dashboard, send the first suggested request, approve it under Approvals, and
      see it complete. The item's stock is the same in both dashboards (Data → Stock).
- [ ] `npm run demo` (second window) ends with a pass.
- [ ] Press **Ctrl+C once** in the mesh window. It stops within a few seconds. Then
      `Get-Process node` shows no node process left (an error saying none was found is the good
      result). Leftover processes: ______
- [ ] Start `npm run mesh` again, then close the PowerShell **window** instead of pressing
      Ctrl+C. In another window, `Get-Process node` shows: ____________
- [ ] Start once more. There is no "port in use" error.

### A4. The newer features

With the mesh running and the sample data loaded:

- [ ] **Purchase orders.** Planner overview → "Ask Strategist to Draft … Orders". A request opens
      with one order per low item. After the executor's agent has answered, approve it. Executor
      dashboard → Data → Orders lists the orders. Press **Receive** on one: its stock goes up by
      the ordered quantity in both dashboards.
- [ ] **CSV.** Executor → Data → Items → **Export CSV** saves a file. Open it in Excel, change one
      price, save as CSV, and use **Import CSV…**: the preview shows exactly that one change.
      Import it. The planner dashboard shows the new price.
      Did Excel keep the file readable (commas, no extra quotes)? ______
- [ ] **Scenarios.** Planner → Scenarios → run "Network partition and heal". All steps finish.
      Time taken: ______ s.
- [ ] **Benchmark.** Stop the mesh first, then `npm run bench -- --no-model` (about a minute).
      Replication delay, median: ______ ms. Catch-up for 1000 writes: ______ ms.
      If there is time, `npm run bench` (adds the model, several minutes).
      Requests planned as asked: ______ of 12. Median planning time: ______ s.
- [ ] **Sign-in (optional).** With the mesh running: `npm run operator -- add yourname --role admin`
      asks for a password twice. Reload a dashboard: it asks you to sign in, and afterwards the
      sidebar shows your name. `npm run operator -- remove yourname` turns sign-in off again.
      Did the password prompt hide what you typed? ______

### A5. Paths (10 minutes, optional)

- [ ] Copy the project to a folder with a space in its name (for example `C:\dev\my mesh`), run
      `npm install` and `npm run mesh` there. It starts, and data appears in `data\planner`.

---

## Part B. Two laptops

Laptop A runs the planner, laptop B the executor. Follow
[WINDOWS_SETUP.md, section 5](WINDOWS_SETUP.md#5-run-on-several-laptops) for the setup; the boxes
below are what to check and record.

| | Laptop A (planner) | Laptop B (executor) |
| --- | --- | --- |
| Model and operating system | | |
| IPv4 address (`ipconfig`) | | |
| Network (home Wi-Fi, hotspot, university) | | |

### B1. Connect

- [ ] Both laptops: network set to Private and the firewall rules added (section 5.2).
- [ ] Both laptops: the **same** `MESH_SECRET`, and `PEERS` pointing at the other laptop
      (section 5.3).
- [ ] Both laptops: `npm run build`, then `node index.js --env nodes\planner.env` on A and
      `node index.js --env nodes\executor.env` on B.
- [ ] From laptop A, both `http://<A>:3001/` and `http://<B>:3002/` open.
- [ ] Topology shows both nodes online. Seconds until they saw each other: ______
- [ ] Try once with `PEERS=` left empty on both (automatic discovery). Did they still find each
      other? ______ (University and guest networks often block this. "No" is a normal answer;
      write it down.)

### B2. Work across the two laptops

- [ ] On B's dashboard: load the sample data with `npm run seed -- --url http://<B>:3002` from
      either laptop. A's dashboard shows the same 39 items.
- [ ] On A: send a request and approve it. It runs on B, and Data → Stock matches on both.
- [ ] Replication page on A: "Replication delay" shows ______ ms. (This compares the two
      laptops' clocks, so a few hundred milliseconds can simply be clock difference.)

### B3. Pull the plug

- [ ] Turn **Wi-Fi off on laptop A**. Within about 30 seconds B's Topology shows A as offline.
- [ ] On B (its dashboard still works at `http://localhost:3002/`): receive a purchase order, or
      import a CSV with one changed price.
- [ ] Turn Wi-Fi on again. Seconds until A shows B online: ______. Seconds until A's data
      matches B's: ______
- [ ] Replication page on both: no open conflicts, and the vector clocks are equal.
- [ ] Close the lid of laptop B for a minute and open it again. It reconnects and catches up
      without restarting anything. Yes / no: ______

### B4. A real conflict, resolved once (optional, 15 minutes)

A planner and an executor cannot conflict, because only one of them writes. For this test set
`NODE_ROLE=peer` in **both** env files and restart both nodes.

- [ ] Turn Wi-Fi off on laptop A.
- [ ] On each laptop, import a one-line CSV that adds the **same SKU** with a different name:

      ```
      sku,name,category,price,stock
      LAMP-01,Desk Lamp,Lighting,24,5
      ```

      (use "Reading Lamp" and 19 on the other laptop).
- [ ] Turn Wi-Fi on. Both Replication pages list a conflict.
- [ ] On **one** laptop press **Resolve…**, choose **Keep both**, accept `LAMP-02`, and press
      **Resolve on Every Node**.
- [ ] The other laptop's conflict closes by itself, and both list Desk Lamp `LAMP-01` and Reading
      Lamp `LAMP-02`. Yes / no: ______

Set the roles back to planner and executor afterwards.

---

## What to bring back

- This page with the boxes ticked and the blanks filled in.
- The newest files in `bench-results\` from each laptop.
- Any error text that appeared, copied exactly.
- Screenshots of Topology with both laptops online and of the Replication page after B3.
