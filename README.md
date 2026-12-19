# Agentic Mesh

A masterless, peer-to-peer replicated SQLite database with an AI planning layer that runs
entirely on local machines.

You describe a change in plain language. A **planner** node turns it into a checked, structured
plan with a small local model (Qwen 2.5 Coder through Ollama). A person approves it. An
**executor** node commits it in one transaction, and every node's copy of the database receives
it over libp2p, with causal ordering, idempotent delivery and catch-up after a disconnect. Every
step is visible live in two dashboards and recorded in a tamper-evident audit trail.

- No master node and no cloud service at runtime.
- The model never writes SQL. It produces structured operations that are validated against the
  schema, tried against the real data inside a rolled-back savepoint, and shown to a person
  before anything changes.
- Roles (planner, executor, validator, router, peer) are enforced on every request.

## Quick start

Needs **Node.js 24 LTS** (22.14 or newer) and, for planning, **Ollama** with the model:

```sh
ollama pull qwen2.5-coder:1.5b
npm install
npm test              # 63 tests, no Ollama needed
npm run check:ollama  # optional: checks Ollama and plans three sample requests
npm run mesh          # planner + executor nodes and both dashboards
```

Then open the planner dashboard at <http://localhost:5173> and the executor dashboard at
<http://localhost:5174>. In a second terminal, `npm run demo` runs one request from submission
to completion through the API. Press **Ctrl+C** once to stop the mesh.

**Windows 11:** follow [docs/WINDOWS_SETUP.md](docs/WINDOWS_SETUP.md). It covers installation in
PowerShell, configuration, several laptops, ports and stopping. The Windows steps have not yet
been run on a Windows machine; [docs/CHECKS.md](docs/CHECKS.md#still-to-check-on-windows) lists what
to check on the first run.

## Commands

| Command | What it does |
| --- | --- |
| `npm run mesh` | Planner (API 3001) and executor (3002) nodes plus both dev dashboards. `-- --nodes planner,executor,validator`, `-- --no-dashboards`, `-- --built` |
| `npm start` | One node, configured by `.env` |
| `node index.js --env nodes/planner.env` | One node with a specific configuration file |
| `npm run dev:planner` / `dev:executor` | One dev dashboard (5173 / 5174) |
| `npm run build` | Build both dashboards into `dist/`; every node then serves its dashboard on its API port |
| `npm test` | Automated tests with a scripted model, plus real libp2p over TCP |
| `npm run check:ollama` | Manual check of Ollama and the model |
| `npm run demo` | End-to-end request against running nodes |

## Configuration

Copy `.env.example` to `.env`. Every setting is explained there. For several laptops, start from
the files in [`nodes/`](nodes/README.md). At minimum set the same long random `MESH_SECRET` on every
node.

## Documentation

- [Windows setup](docs/WINDOWS_SETUP.md): install, configure, run on one or several laptops,
  change ports, stop.
- [Troubleshooting](docs/TROUBLESHOOTING.md)
- [Architecture](docs/ARCHITECTURE.md): how the paper's design maps onto the code, including
  where the code differs from the paper.
- [Checks and limitations](docs/CHECKS.md): what was tested, on what, with what result, and what
  is still open.
- [Progress log](docs/PROGRESS.md)

## Project layout

```
index.js        node entry point
src/            database, replication, workflow, agents, networking, API
dashboards/     planner and executor dashboards (React + Vite)
scripts/        mesh launcher, model check, demo
nodes/          per-laptop configuration examples
test/           automated tests
docs/           documentation
```

## Credits

Dashboard typeface: [Figtree](https://github.com/erikdkennedy/figtree), © 2022 The Figtree Project Authors, SIL Open
Font License 1.1 (`dashboards/shared/fonts/OFL.txt`).
