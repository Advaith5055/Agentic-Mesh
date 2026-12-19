# Troubleshooting

Commands are for PowerShell on Windows 11; macOS/Linux equivalents are noted where they differ.
Every node logs to the window it runs in, and the dashboards show the same problems as notices
at the top of each page. **Agent activity** in the dashboard shows the step where a task went wrong.

## Installing

### `npm` cannot be loaded because running scripts is disabled

PowerShell blocks `npm.ps1` under the default execution policy. Either allow locally created
scripts for your user (no administrator rights needed):

```powershell
Set-ExecutionPolicy -Scope CurrentUser -ExecutionPolicy RemoteSigned
```

or call `npm.cmd` instead of `npm` (for example `npm.cmd run mesh`).

### `npm install` fails while installing better-sqlite3

better-sqlite3 includes a prebuilt Windows binary, and this project tells npm not to run its
install script (`allowScripts` in `package.json`), so nothing should be compiled. If you see
`node-gyp`, `gyp ERR!` or "Visual Studio" messages:

1. Check `node --version` is **22.14 or newer**. With older Node the prebuilt binary cannot load.
2. Check you are on 64-bit Windows on x64 or ARM (`$env:PROCESSOR_ARCHITECTURE` shows `AMD64` or
   `ARM64`). Other platforms have no prebuilt binary.
3. Delete `node_modules` and run `npm install` again.

### `Error: The module ... was compiled against a different Node.js version`

`node_modules` was installed with a different Node version (or copied from another computer).
Delete it and reinstall on this machine:

```powershell
Remove-Item -Recurse -Force node_modules
npm install
```

## Starting

### Port already in use

The node says `API port 3001 is already in use` or `P2P port 4001 is already in use`; Vite says
`Port 5173 is already in use`. Usually an earlier run is still going (another window, or a closed
window whose process survived). Find and stop it:

```powershell
Get-NetTCPConnection -LocalPort 3001 -State Listen | Select-Object LocalPort, OwningProcess
Get-Process -Id <OwningProcess>          # check it is node.exe before stopping it
Stop-Process -Id <OwningProcess>
```

To stop **every** Node.js process on the machine (this also stops unrelated Node programs):
`Stop-Process -Name node`.

macOS/Linux: `lsof -i :3001` then `kill <pid>`.

Or use different ports; see [Changing ports](WINDOWS_SETUP.md#6-changing-ports).

### `Configuration error: NODE_ROLE must be one of ...`

`NODE_ROLE` in `.env` or the `--env` file has a typo. Valid values: `peer`, `router`, `planner`,
`executor`, `validator`.

### `Environment file not found`

The path after `--env` is relative to the folder you run the command in. Run it from the project
folder, e.g. `node index.js --env nodes\planner.env`.

### The dashboard says "MESH_SECRET is the development default"

Set `MESH_SECRET` (in `.env` or the node's `--env` file) to the same long random value on every
node. Until then the mesh works, but anyone with this code could create valid approval tokens.

## The model (Ollama)

Run `npm run check:ollama` first: it checks each of the following and prints the fix.

| Message | Cause | Fix |
| --- | --- | --- |
| `Ollama is not running at http://127.0.0.1:11434` | Ollama is not started | Start "Ollama" from the Start menu, or run `ollama serve` |
| `Model "qwen2.5-coder:1.5b" is not installed` | model not downloaded | `ollama pull qwen2.5-coder:1.5b` |
| `The model did not answer within 90 s` | slow laptop, or the first call while the model loads | Submit again (the model stays loaded for `OLLAMA_KEEP_ALIVE`, so later calls are much faster); raise `OLLAMA_TIMEOUT_MS`; close other heavy programs |
| `The model reply did not contain a JSON object` | unreadable reply | Retried automatically (`OLLAMA_MAX_RETRIES`); if it keeps happening, reword the request |
| `The model's answer was cut off at 512 tokens` | the model started repeating itself, or the plan is very long | Shorter or simpler request; for genuinely long plans raise `OLLAMA_NUM_PREDICT` |
| Task fails with `The model could not produce a valid plan for this request` | the 1.5B model could not plan it even after one correction round | Split the request into simpler ones, or use a larger model (`OLLAMA_MODEL=qwen2.5-coder:3b`, after `ollama pull`) |

Executor and router nodes never call the model; their Model view says so.

## Nodes do not see each other

Symptoms: Topology shows only "this node", or other nodes stay "reconnecting"/"offline";
approved tasks stay "Approved" with no executor.

Check in this order:

1. **Same network.** All laptops on the same Wi-Fi/LAN. Guest and university networks often
   isolate devices from each other ("client isolation"); a phone hotspot or a small router works.
2. **Addresses.** `ipconfig` on each laptop; `PEERS` on every node must list the *other* nodes'
   current IPv4 and `P2P_PORT`. DHCP addresses can change after a reconnect.
3. **Reachability.** From laptop A, test laptop B's ports:
   ```powershell
   Test-NetConnection 192.168.1.21 -Port 4002   # P2P
   Test-NetConnection 192.168.1.21 -Port 3002   # API
   ```
   `TcpTestSucceeded : False` means a firewall or the network is blocking it. On laptop B, check
   the network is **Private** and the firewall rules exist
   ([setup step 5.2](WINDOWS_SETUP.md#52-mark-the-network-as-private-and-open-the-ports-once-per-laptop)).
   Third-party antivirus firewalls need their own rule.
4. **Same secret.** Nodes with different `MESH_SECRET` values connect, but executors refuse each
   other's approvals ("The approval token does not match this plan").
5. **Unique ids.** A log line `Two nodes claim NODE_ID "x"` means two nodes share a `NODE_ID`.
6. **mDNS is optional.** If you rely on automatic discovery and it does not work, set `PEERS`.
   Nodes redial `PEERS` every 10 seconds, so the order in which laptops start does not matter.

## Dashboard problems

### "Cannot reach the node at http://localhost:3001"

The dashboard is not connected to a running node. Check the node's window for errors, and check
**Node address** at the bottom of the sidebar points to the right node (the dashboard remembers
the last address per browser). On another laptop use the node's IPv4, not `localhost`.

### Actions fail with "This node needs its API key for changes"

The node sets `MESH_API_KEY`. Enter the same value in the **API key** field in the sidebar.

### Requests from a dev dashboard on another laptop are blocked (CORS error in the browser console)

Add that dashboard's exact address (e.g. `http://192.168.1.30:5173`) to `CORS_ORIGINS` on the
node, and restart the node. Dashboards served by the node itself (`npm run build`, then
`http://<ip>:<API_PORT>/`) need no CORS settings.

### "The ... console is meant for ..." notice

The planner dashboard is connected to an executor node, or the other way round. Change
**Node address**, or open the other dashboard.

## Replication

### A task stays "Approved" and never runs

The planner has no online executor to hand it to. It retries automatically when an executor comes
online; check Topology. If the executor was online but missed the request, press **Execute** on
the task.

### An executor shows open conflicts

Two nodes made changes that cannot both be kept (for example the same new SKU while the network
was split). Each node keeps its own row and records the other node's write under
**Replication → Conflicts**. Decide which row is right, fix the data with a new request, then
press **Mark Reviewed**. See [Limitations](CHECKS.md#limitations).

### Starting over

Stop all nodes, then delete the data folders (this removes every task, change and log entry on
that laptop):

```powershell
Remove-Item -Recurse -Force data
```

Delete them on **every** laptop, or the old data will replicate back from the others.
