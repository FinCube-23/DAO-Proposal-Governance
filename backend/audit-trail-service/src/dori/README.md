# DORI observer

A minimal observer inside `audit-trail-service` for **multi-source reconciliation** of
`ProposalAdded(uint8 indexed proposalType, uint256 indexed proposalId, bytes data)` logs.
It watches one contract through three independent sources, reconciles them per **EventKey**,
and records what it saw and when. It exists to measure source disagreement and missed
notifications without touching the existing flow.

- **Off by default.** With `DORI_ENABLED=false` (or unset) the module is not loaded at all
  (`ConditionalModule` in `AppModule`): no providers, no connections, no timers, no writes.
- **Writes only to its own tables** `dori_observations`, `dori_events`, `dori_admissions`.
- **Publishes nothing.** No RabbitMQ, no `SchedulerRegistry`, no use of `TransactionUpdateService`.
- **Independent of the existing listener and cron jobs.** Own WebSocket, own HTTP clients, own timers.

## Identity and evidence

All three sources are normalised to one event (lowercase hashes and addresses, integer
block number and log index, `proposalId` as a decimal string) before hashing.
`data` is the **value** of the event's `bytes data` parameter. An RPC log carries it
ABI-encoded (offset word, length word, padded payload), so the WebSocket, `eth_getLogs` and the
canonical lookup decode it; the subgraph already stores the decoded value (`event.params.data`).
A log whose data is not the canonical encoding of one `bytes` value is dropped and counted
(`dropped_malformed`). Without this, every RPC source would hash different bytes than the subgraph
for the same event (checked live in `live-logindex.spec.ts`).

```
EventKey = keccak256( utf8("DORI-EVENT-v1") || abi.encode(uint256 chainId, address contract,
                                                         bytes32 txHash, uint256 logIndex) )   // paper Eq. (5)
Digest   = keccak256( abi.encode(uint256 blockNumber, bytes32 txHash, uint256 logIndex,
                                 uint256 proposalId, uint256 proposalType, bytes32 keccak256(data)) )
```

`txHash` and `logIndex` are inside the EventKey, so a source that gets either wrong produces a
**different key** (a phantom seen by one source). A **digest conflict** on one key can only come
from `blockNumber`, `proposalId`, `proposalType` or `data`.

The subgraph entity id is `txHash (32 bytes) || logIndex (uint32, little-endian)` (the mapping
builds it with `transaction.hash.concatI32(logIndex)`). The log index is block-wide, not
per-transaction; `live-logindex.spec.ts` checks this against the real RPC.

## Sources

| Source | How | Bounded by |
|---|---|---|
| `ws` | `eth_subscribe("logs")` on `DORI_WS_URL`. Reconnects with backoff, ping/pong stall detection. | Events above the head are held until the head reaches their block (`DORI_WS_BOUND_BY_HEAD`). |
| `getlogs` | `eth_getLogs` on `DORI_RPC_URL` in chunks of at most `DORI_BACKFILL_MAX_RANGE`. Periodic, and **immediately after a WebSocket reconnect or stall**, from the last block the WebSocket saw. | `min(head - DORI_BACKFILL_CONFIRMATIONS, DORI_BACKFILL_TO_BLOCK)` |
| `subgraph` | Paginated `proposalAddeds` query by block range on `DORI_SUBGRAPH_URL`. | `min(head, _meta.block.number)` |

The **head** is `eth_blockNumber` on `DORI_HEAD_RPC_URL`. In an experiment it is the simulated
head of the replay server, so the subgraph (which already holds the whole dataset) cannot show
events "from the future". Watermarks and cursors are **in memory only**: after a restart the
scan starts again at `DORI_BACKFILL_FROM_BLOCK`; observations are idempotent, so this is safe.

**Filter parity.** `DORI_PROPOSAL_TYPE` is applied identically to the WebSocket topics, the
`eth_getLogs` topics and the subgraph `where` clause, and re-checked on every returned log.
The existing listener only reacts to `proposalType` 0, so `0` is the matching setting. An
observation whose `log.address` is not the configured contract is dropped and counted.

## Reconciliation

State per EventKey in `dori_events`: `OBSERVED`, `ADMITTED`, `CONFLICT`, `REJECTED`.

- **Quorum.** A key is admitted (`via = quorum`) when `DORI_Q` distinct sources (1, 2 or 3)
  report **one** digest and no other digest exists for the key.
- **Strict rule (paper Eq. 8-9, admission requires no conflict).** Any second digest moves the key
  to `CONFLICT`. It is resolved by the **canonical lookup**: `eth_getTransactionReceipt` on
  `DORI_CANONICAL_RPC_URL`, **never** the replay server. The digest rebuilt from the receipt log
  is admitted (`via = canonical`); `canonical_result` records which sources dissented.
- **Missed notification.** A key seen by fewer than `DORI_Q` sources for `DORI_HOLD_MS` also goes
  to the canonical lookup.
- **`q = 1`.** The first observation admits. A later dissenting observation is stored and sets
  `conflict_after_admit` (and `conflict_at`) on the admission, so false admissions can be counted.
  An admitted key is never un-admitted.
- **Canonical outcomes.** Reverted tx, no such log, a log of another event or an out-of-scope
  proposal type: `REJECTED` (reason in `dori_events.reject_reason`). A null receipt or an RPC
  error: retried with backoff (`DORI_CANONICAL_BACKOFF_MS`, doubling) up to
  `DORI_CANONICAL_MAX_ATTEMPTS`, then every `DORI_UNRESOLVED_RETRY_MS`. The key stays in
  `CONFLICT`; it is never silently dropped.
- **Removed logs.** Recorded. A key that is not yet admitted moves to `REJECTED`.
- **`missing_sources`.** The enabled sources that had not reported **at admission time** although
  their `covers(block)` claims the block. A source never counts as missing for a block it does
  not cover: the subgraph only covers up to its last successful `min(head, _meta)`, the backfill
  only up to its watermark, the WebSocket from the head at its first subscription. The WebSocket
  keeps claiming coverage during a gap on purpose: a block it failed to deliver **is** a missed
  notification.

## Tables

Created by one standalone migration (`db/migrations/1795875514931-migrations.ts`): `varchar` with
`CHECK` (no enum types), `timestamptz`, named constraints. `synchronize` stays `false`.

| Table | Content |
|---|---|
| `dori_events` | One row per EventKey: state, canonical digest, reject reason, attempts, `next_action_at`, `first_seen_at`, `conflict_at`. |
| `dori_observations` | One row per `(event_key, source, digest, removed)` with `observed_at` and the normalised payload. |
| `dori_admissions` | One row per admitted key: `digest`, `via`, `q`, `sources`, `missing_sources`, `conflict_after_admit`, `canonical_result`, `first_observed_at`, `conflict_at`, `admitted_at`. |

Recovery time of a key = `admitted_at - first_observed_at`. WebSocket logs carry no timestamp,
so for the time from the event itself use the replay server's emit time.

```bash
cd backend/audit-trail-service
npm run typeorm:migrate        # applies pending migrations on localhost:5434
```

The observer refuses to start (and logs why) if the three tables are missing.

## Configuration

Every variable, with its default and a comment, is in `.env.example` (section "DORI observer").
Required when `DORI_ENABLED=true`: `DORI_CHAIN_ID`, a head (`DORI_HEAD_RPC_URL` or `DORI_RPC_URL`),
`DORI_CANONICAL_RPC_URL`, and the URL of each enabled source (`getlogs` also needs
`DORI_BACKFILL_FROM_BLOCK`). `DORI_Q` must not exceed the number of enabled sources. Contract,
topic and subgraph URL fall back to `DAO_CONTRACT_ADDRESS`, `PROPOSAL_TOPIC` and
`SUBGRAPH_QUERY_ENDPOINT`. A bad configuration is logged and the observer stays down; it never
stops the application. URLs are never logged beyond scheme and host.

## Running it: the observer container

Experiments run the observer as a process of its own, not inside the audit-trail service. The
decision and the alternatives are in `docs/adr/0001-dori-observer-mode.md`.

- Entry point: `src/entrypoints/dori-observer.ts` (database connection + `DoriModule`, nothing else).
- Container: `eval/dori-observer/docker-compose.dori-observer.yml`, service `dori-observer`, profile
  `dori-eval`, the audit-trail image, its own compose project, its own env file
  (`eval/dori-observer/dori-observer.env.example`).
- It validates every `DORI_*` setting (unknown names are errors) and exits with code 2 on any problem.
  Output is JSON lines: `config` (effective configuration, URLs as scheme and host, git commit,
  `eventKeyVersion`), `ready`, one `state_change` per EventKey transition (`from`, `to`, `reason`,
  `via`, `q`, `sources`, `missingSources`), `stopping` and `stopped` (with the counters).
- `DORI_TRACING=true` starts OpenTelemetry in the observer process; the default is off.

```bash
cd backend/audit-trail-service
npm run dori:observer:start -- /path/to/dori-observer.env   # docker compose --profile dori-eval up -d
npm run dori:observer:stop                                   # SIGTERM, flush, "stopped"
npm run dori:observer:reset                                  # truncate the three dori_* tables (observer stopped)
npm run dori:observer:smoke -- /path/to/dori-observer.env    # 20 s against a minimal replay server
docker stats dori_observer                                   # the observer's own CPU and memory
```

`smoke` uses `eval/dori-observer/smoke/replay-server.js`, a minimal stand-in for the replay server
(it replays 1200 blocks of the dataset from the local subgraph). It is for the smoke run only; the
experiments use the replay server in `performance-testing`.

## Using it in an experiment

Run a replay server that speaks JSON-RPC and point three variables at it:

| Variable | Replay server must implement |
|---|---|
| `DORI_WS_URL` | `eth_subscribe("logs", {address, topics})` returning a subscription id, then `eth_subscription` notifications |
| `DORI_RPC_URL` | `eth_getLogs` |
| `DORI_HEAD_RPC_URL` | `eth_blockNumber` (the simulated head) |

Keep `DORI_CANONICAL_RPC_URL` on the real Sepolia RPC and `DORI_SUBGRAPH_URL` on the local
graph-node (`web3/subgraph`). Typical settings for the dataset: `DORI_CHAIN_ID=11155111`,
`DORI_PROPOSAL_TYPE=0`, `DORI_BACKFILL_FROM_BLOCK=8982308`, `DORI_BACKFILL_TO_BLOCK=9010600`
(the subgraph's `endBlock`; it reports `_meta` 9010608 once done), `DORI_BACKFILL_MAX_RANGE=10`
on Alchemy's free tier.

Run `DORI_Q=1`, `2` and `3` with the same replay to compare admission latency and false
admissions. Drop or corrupt notifications in the replay server to create missed notifications
and source disagreement.

### Counters

The service logs an in-memory counter snapshot every minute (`DORI counters {...}`), keys are
`name` or `name{source}`:

- Observations: `observation`, `duplicate_observation`, `observation_after_rejected`,
  `removed_after_admit`
- Admission: `admitted_quorum`, `admitted_canonical`, `conflict`, `conflict_after_admit`,
  `hold_expired`, `rejected_removed`, `rejected_canonical{reason}`
- Canonical: `canonical_retry`, `canonical_unresolved`, `canonical_error`, `resolve_error`
- Dropped input: `dropped_address_mismatch`, `dropped_chain_mismatch`, `dropped_filter_mismatch`,
  `dropped_malformed`
- Source health: `ws_disconnect`, `ws_stall`, `ws_subscribe_error`, `ws_held_overflow`,
  `ws_delivery_overflow`, `getlogs_error`, `getlogs_no_head`, `subgraph_error`, `subgraph_no_head`,
  `head_error`, `sink_error`, `ingest_error`, `sweep_error`

## Known limits

- A removed log rejects a key that is not yet admitted, and `REJECTED` is terminal: a log
  re-mined after a reorg with the same txHash and logIndex is ignored
  (`observation_after_rejected`). Admitted keys are never un-admitted.
- The WebSocket hands the backfill the highest block it had seen before a reconnect or stall. If more than
  10000 events are parked above the head the oldest are dropped (`ws_held_overflow`); the other
  sources still supply them.
- `missing_sources` is a snapshot at admission time. With `q = 1` that is usually every other
  source; use `dori_observations` for the final picture.
- Observation payload size is bounded (`data` at most 64 KiB) but an observer-side cap on the
  number of distinct digests per key is not enforced.

## Tests

```bash
npx jest --testPathPattern 'src/dori/'      # offline, no network except 127.0.0.1 servers
```

(Use `src/dori/` as the pattern: a bare `dori` also matches the repository path.) The live check
is skipped unless both `DORI_LIVE_RPC_URL` (an Ethereum Sepolia HTTP RPC) and
`DORI_LIVE_SUBGRAPH_URL` are set.
