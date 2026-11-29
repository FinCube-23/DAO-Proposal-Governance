# ADR 0001: How the DORI observer is switched on

- Status: accepted
- Scope: `backend/audit-trail-service` (`src/dori`, `src/entrypoints`), `eval/dori-observer`
- Refs: ED-2, R1-5
- Detailed design: [low-level design of the observer](../../backend/audit-trail-service/src/dori/README.md)

## Context

The DORI observer (`src/dori`) watches one contract through three sources and
reconciles them by EventKey. It exists for experiments, not for the product:
it must cost nothing in a normal run and must not change the existing flow.

Experiments need two things the product does not:

1. **Per-run configuration.** Quorum `q` (1, 2, 3), the replay server's
   addresses, the backfill range, hold and retry timings change from run to
   run. A run is "this env file, this replay, these tables".
2. **Separate measurement.** The CPU, memory and network of the observer must
   be readable on their own. Inside the audit-trail service they would be mixed
   with the existing listener, cron jobs and AMQP consumers, and a heavy
   observer could distort the very latency the experiment measures.

The first version registered the module from `AppModule` through a hand-written
`DoriModule.register()`. That gave "off by default", but the observer could only
ever run inside the audit-trail process.

## Decision

Two switches that compose, one image.

1. **Conditional module.** `AppModule` imports DoriModule with
   `ConditionalModule.registerWhen(DoriModule, isDoriEnabled)`
   (`@nestjs/config` 3.3.0). With `DORI_ENABLED` unset, empty or `false` the
   module and its providers are never instantiated. `main.ts` is unchanged.
   - The condition is a predicate that accepts only the literal `true`. The
     string form `registerWhen(DoriModule, 'DORI_ENABLED')` is **not** used:
     in 3.3.0 it skips the module only when the value is `false`, so an unset
     variable would load it. A test pins both facts.
2. **A profile-gated observer container.** `src/entrypoints/dori-observer.ts`
   boots a minimal application context (database connection plus DoriModule: no
   HTTP server, no AMQP, no schedulers, OpenTelemetry only with
   `DORI_TRACING=true`). `eval/dori-observer/docker-compose.dori-observer.yml`
   defines the service `dori-observer` under `profiles: ["dori-eval"]`:
   - the same image as the audit-trail service (`audit-trail-service-audit-app`;
     the file never builds),
   - the same network (`fincube23_network`), its own compose project
     (`dori-observer`), its own env file passed by path,
   - dev form of the command (`node -r ts-node/register/transpile-only
     src/entrypoints/dori-observer.ts`) with the current `src` mounted read-only,
     because that image is built with `APP_ENV=DEVELOPMENT` (ts-node present, no
     rebuild after a code change). A production image has no ts-node; there the
     command is `node dist/entrypoints/dori-observer.js`.
   - it does not exist without `--profile dori-eval`.

The entry point validates every `DORI_*` setting against a schema (closed list
of names, value shapes) and exits with code 2 and a clear message on any error.
It then logs one JSON line with the effective configuration (URLs reduced to
scheme and host), the git commit and the EventKey version `DORI-EVENT-v1`,
a `ready` line, one `state_change` line per EventKey transition, and on SIGTERM
flushes the writes in flight and logs `stopped`.

The audit-trail service keeps `DORI_ENABLED=false`. Experiments use the
container.

## Consequences

- **Default off, zero load.** In a normal run no DORI provider exists in the
  audit-trail process, and no observer container exists. Nothing is parsed,
  connected or scheduled.
- **DORI's cost is visible by itself.** `docker stats dori_observer` shows the
  observer's CPU and memory apart from `audit_service_api`.
- **Independent lifecycle.** Starting, stopping and restarting the observer
  cannot restart or signal the audit-trail container, which is in another
  compose project. Each run is reproducible from one env file.
- **One image, one codebase.** No second Dockerfile and no divergence between
  the observer and the code the product ships.
- **Cost: the observer shares the database with the product.** It writes only
  its three `dori_*` tables, but it uses the same PostgreSQL instance. Heavy
  runs add load there; `docker stats` on the database container shows it.
- **Cost: the dev form needs the dev image.** On a production image the compiled
  entry must be used and the image rebuilt after code changes.
- **Cost: two ways to run it.** The in-service module still works with
  `DORI_ENABLED=true`. It is meant for development only; the entry point's
  JSON state-change lines are printed only by the entry point.

## Alternatives considered

1. **`docker exec` into the audit-trail container and start the observer
   there.** Rejected. The observer would share the container's CPU and memory
   accounting with the product (no separate measurement), every run would depend
   on the state of a long-lived container, and an `exec`'d process is not
   managed: it has no restart or stop semantics, no env file per run, and a
   `docker stop` of the service would kill it mid-write without a flush. It also
   makes "the audit-trail container was untouched" unprovable.
2. **An `APP_MODE` switch in `main.ts`** (one entry point, `APP_MODE=dori`
   selects the observer). Rejected. It puts experiment logic in the product's
   entry point, which this work must not change, and it risks the product
   booting in the wrong mode through one environment variable. `main.ts` also
   imports `./tracing` first, which starts OpenTelemetry and a Prometheus
   exporter on a fixed port, so the observer could not be free of tracing by
   default without restructuring `main.ts`.
3. **Always load the module and rely on `DORI_ENABLED` inside the service.**
   Rejected: providers, configuration parsing and a database check would exist
   in every run. The conditional module removes them entirely.
