# Running Agentic Mesh on Windows 11

Every command below is for **PowerShell** (Start menu → "Terminal" or "PowerShell").
Nothing here needs WSL, Visual Studio or a C++ compiler.

> **Status:** these steps were written for Windows 11 and use only cross-platform code paths,
> but at the time of writing they have **not yet been run on a Windows machine**. Everything
> was checked on macOS. [CHECKS.md](CHECKS.md#still-to-check-on-windows) lists what to confirm on
> the first Windows run.

## 1. Install the prerequisites (once per laptop)

| What | Why | Command |
| --- | --- | --- |
| Node.js 24 LTS (22.14 or newer works) | runs the nodes and dashboards | `winget install OpenJS.NodeJS.LTS` |
| Git | to fetch the project | `winget install Git.Git` |
| Ollama | runs the local model. **Required** on laptops with a **planner** or **validator** node. **Recommended** on **executor** laptops: their agent then words its plan reviews with the model, and without it the agent answers with rule-based replies | `winget install Ollama.Ollama` |

Close and reopen PowerShell afterwards so the new commands are found, then check:

```powershell
node --version     # v24.x (or v22.14+)
npm --version
ollama --version   # only where Ollama is installed
```

On laptops with Ollama, download the model (about 1 GB, once):

```powershell
ollama pull qwen2.5-coder:1.5b
```

Ollama starts in the background after installation (llama icon by the clock). If
`ollama list` says it cannot connect, start "Ollama" from the Start menu.

## 2. Get the project and install dependencies

Put the project in a folder that is **not synced by OneDrive**. On many Windows 11 laptops the
Desktop and Documents folders are inside OneDrive, and syncing a live SQLite database can lock or
corrupt it. A short path such as `C:\dev` is safest.

```powershell
mkdir C:\dev -Force
cd C:\dev
git clone <repository-url> agentic-mesh     # or copy the project folder here
cd agentic-mesh
npm install
```

`npm install` downloads a ready-made SQLite binary for Windows (better-sqlite3 ships one for
`win32-x64` and `win32-arm64`), so no build tools are needed. If PowerShell refuses to run `npm`
with "running scripts is disabled on this system", see
[Troubleshooting](TROUBLESHOOTING.md#npm-cannot-be-loaded-because-running-scripts-is-disabled).

Check everything works before going further:

```powershell
npm test                 # 135 tests, no Ollama needed; all should pass
npm run check:ollama     # only on a laptop with Ollama: plans three sample requests
```

## 3. Configure

```powershell
Copy-Item .env.example .env
notepad .env
```

For a first run on one laptop the defaults are fine. Set at least `MESH_SECRET` to a long random
value; this prints one:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Every setting is explained in [`.env.example`](../.env.example).

## 4. Run everything on one laptop

```powershell
npm run mesh
```

This starts a **planner** node (API port 3001), an **executor** node (3002) and both dashboards,
and prints:

```
Agentic Mesh is starting. Open:
  planner   dashboard  http://localhost:5173/   (talks to planner on :3001)
  executor  dashboard  http://localhost:5174/   (talks to executor on :3002)
```

Open both addresses in a browser. In the planner dashboard type a request such as
*"Add a Bakery category with Sourdough Loaf (SKU BRD-01) at 3.75, 15 in stock"*, approve the plan
under **Approvals**, and watch it run in the executor dashboard.

Or, in a **second** PowerShell window while the mesh runs, let a script do the same:

```powershell
npm run demo
```

Options:

```powershell
npm run mesh -- --nodes planner,executor,validator   # add a validator node (API 3003)
npm run mesh -- --no-dashboards                      # nodes only
npm run build; npm run mesh -- --built               # no Vite: each node serves its dashboard on its API port
```

### Stopping

Press **Ctrl+C once** in the window running `npm run mesh`. The launcher asks each node to shut
down cleanly and exits within a few seconds. If a window was closed instead, or a port is still
in use afterwards, see [Troubleshooting](TROUBLESHOOTING.md#port-already-in-use).

Data is kept in `data\planner` and `data\executor` between runs. To start again with empty
databases, stop the mesh and delete those folders:

```powershell
Remove-Item -Recurse -Force data\planner, data\executor
```

## 5. Run on several laptops

Each laptop runs one node. All laptops must be on the same network (the same Wi-Fi or a switch)
and be able to reach each other.

### 5.1 Find each laptop's address

```powershell
ipconfig
```

Use the "IPv4 Address" of the Wi-Fi or Ethernet adapter, e.g. `192.168.1.20`. The examples below
use:

| Laptop | Node | IPv4 | API | P2P |
| --- | --- | --- | --- | --- |
| A | planner (needs Ollama) | 192.168.1.20 | 3001 | 4001 |
| B | executor (Ollama recommended) | 192.168.1.21 | 3002 | 4002 |
| C (optional) | validator (needs Ollama) | 192.168.1.22 | 3003 | 4003 |

### 5.2 Mark the network as Private and open the ports (once per laptop)

Windows blocks incoming connections on "Public" networks. In an **Administrator** PowerShell
(right-click Terminal → Run as administrator):

```powershell
Get-NetConnectionProfile                                   # shows each network and its category
Set-NetConnectionProfile -InterfaceAlias "Wi-Fi" -NetworkCategory Private   # use the alias shown above

New-NetFirewallRule -DisplayName "Agentic Mesh" -Direction Inbound -Protocol TCP `
  -LocalPort 3001-3005,4001-4005 -Action Allow -Profile Private
New-NetFirewallRule -DisplayName "Agentic Mesh mDNS" -Direction Inbound -Protocol UDP `
  -LocalPort 5353 -Action Allow -Profile Private
```

The first time Node.js listens on the network, Windows may also show a firewall prompt:
choose **Allow** for private networks. To remove the rules later:
`Remove-NetFirewallRule -DisplayName "Agentic Mesh*"`.

### 5.3 Configure each laptop

On each laptop copy the matching example and replace the placeholder addresses with the real ones
from 5.1, and `MESH_SECRET` with the **same** secret on every laptop:

```powershell
Copy-Item nodes\planner.env.example nodes\planner.env      # laptop A
Copy-Item nodes\executor.env.example nodes\executor.env    # laptop B
Copy-Item nodes\validator.env.example nodes\validator.env  # laptop C
notepad nodes\planner.env
```

The important lines are:

- `PEERS` lists the **other** laptops' `IPv4:P2P_PORT`. Peers on the same network can also find
  each other through mDNS, but many university and guest networks block it; `PEERS` always works
  if the ports are open.
- `PUBLIC_API_URL` is this laptop's own `http://IPv4:API_PORT`.
- `CORS_ORIGINS` lists the dev-dashboard addresses (port 5173/5174) on other laptops that will
  talk to this node. Dashboards the node serves itself (step 5.4) do not need it.

### 5.4 Build the dashboards and start the nodes

On each laptop:

```powershell
npm run build
node index.js --env nodes\planner.env        # laptop A (executor.env on B, validator.env on C)
```

Each node serves its dashboard on its API port, so from **any** laptop on the network open:

- planner dashboard: `http://192.168.1.20:3001/`
- executor dashboard: `http://192.168.1.21:3002/`

Within about 10 seconds each dashboard's **Topology** view should show the other nodes as
online. If not, see
[Troubleshooting](TROUBLESHOOTING.md#nodes-do-not-see-each-other).

Stop a node with **Ctrl+C** in its window.

### Using the Vite dev dashboards across laptops

The dev dashboards (`npm run dev:planner`, `npm run dev:executor`) listen on this machine only.
To open them from another laptop, allow it and point them at a node:

```powershell
$env:DASHBOARD_HOST = "0.0.0.0"
$env:DASHBOARD_NODE_URL = "http://192.168.1.20:3001"
npm run dev:planner
```

and add `http://<this laptop's IPv4>:5173` to `CORS_ORIGINS` on that node. Any dashboard can also
switch nodes at runtime: change **Node address** at the bottom of its sidebar, or open it with
`?node=http://192.168.1.21:3002` in the address.

## 6. Changing ports

| Port | Setting | Default |
| --- | --- | --- |
| Node HTTP API, WebSocket and built dashboard | `API_PORT` | 3001 (`npm run mesh`: 3001 planner, 3002 executor, 3003 validator) |
| Peer-to-peer replication | `P2P_PORT` | 4001 (mesh: 4001, 4002, 4003) |
| Planner dev dashboard | `$env:DASHBOARD_PORT` before `npm run dev:planner` | 5173 |
| Executor dev dashboard | `$env:DASHBOARD_PORT` before `npm run dev:executor` | 5174 |
| Ollama | `OLLAMA_HOST` | `http://127.0.0.1:11434` |

When you change a port also update:

- `PEERS` on the **other** nodes, if you changed `P2P_PORT`;
- `PUBLIC_API_URL`, and the **Node address** in the dashboard, if you changed `API_PORT`;
- `CORS_ORIGINS`, and the firewall rule, if you changed a dashboard port.

`npm run mesh` uses fixed ports per node role (table above). For other ports, start nodes yourself
with `node index.js --env <file>`.

## 7. Next

- [Troubleshooting](TROUBLESHOOTING.md)
- [Architecture](ARCHITECTURE.md)
- [Checks and limitations](CHECKS.md)
