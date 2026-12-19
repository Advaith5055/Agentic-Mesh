# Node configuration files

One file per node, for running nodes on separate laptops (or several nodes by hand on one).
Copy an example, remove `.example`, and edit the addresses:

```powershell
Copy-Item nodes\planner.env.example nodes\planner.env
node index.js --env nodes\planner.env
```

The copies (`nodes/*.env`) are ignored by git because they hold `MESH_SECRET`.
Settings not listed in a file fall back to `.env` and then to the defaults; see `.env.example`
for every setting with an explanation.

| File | Laptop | API | P2P | Dashboard |
| --- | --- | --- | --- | --- |
| `planner.env.example` | A (runs Ollama) | 3001 | 4001 | planner, port 5173 |
| `executor.env.example` | B | 3002 | 4002 | executor, port 5174 |
| `validator.env.example` | C (optional, runs Ollama) | 3003 | 4003 | either |

The example addresses `192.168.1.20` / `.21` / `.22` are placeholders: replace them with each
laptop's real IPv4 address (`ipconfig` in PowerShell, look for "IPv4 Address").
