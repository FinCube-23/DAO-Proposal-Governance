# DORI observer: experiment runner

Files to run the DORI observer as a container of its own for experiments. The observer is off by default
everywhere; nothing here runs unless you start it.

| Path | What it is |
|---|---|
| `docker-compose.dori-observer.yml` | service `dori-observer`, profile `dori-eval`, the audit-trail image, its own compose project |
| `dori-observer.env.example` | template of the env file passed by path (the real file holds credentials and is git-ignored: `eval/dori-observer/*.env`) |
| `scripts/` | `start.sh`, `stop.sh`, `reset.sh`, `smoke.sh`, wrapped by the npm scripts below |
| `sql/reset_dori.sql` | truncates the three `dori_*` tables and nothing else |
| `sql/state_counts.sql` | the state counts the smoke run prints |
| `smoke/replay-server.js` | a minimal stand-in for the replay server, for the smoke run only |

```bash
cd backend/audit-trail-service
npm run dori:observer:start -- /path/to/dori-observer.env
npm run dori:observer:stop
npm run dori:observer:reset
npm run dori:observer:smoke -- /path/to/dori-observer.env
docker stats dori_observer
```

Experiments themselves (the matrix of runs, the real replay server) live in `performance-testing`, not here.

## Design

- Low-level design of the observer (components, deployment, classes, identity and evidence, state machine,
  sequences, data model, configuration, logging, mapping to the paper, tests, limitations):
  [backend/audit-trail-service/src/dori/README.md](../../backend/audit-trail-service/src/dori/README.md)
- Why the observer is a profile-gated container and how the module is loaded:
  [docs/adr/0001-dori-observer-mode.md](../../docs/adr/0001-dori-observer-mode.md)
