# DORI observer: low-level design

Low-level design of the DORI observer in `backend/audit-trail-service/src/dori`, derived from the code on
branch `dori-v2-eval/feat-dori-observer`. Identifiers, columns and settings are written exactly as in the
code; file references are relative to this directory unless they start with `backend/`, `db/` or `eval/`.

Related: [ADR 0001: how the observer is switched on](../../../../docs/adr/0001-dori-observer-mode.md),
[eval/dori-observer/README.md](../../../../eval/dori-observer/README.md) (running experiments).

**About the paper.** The paper is not in this repository. The equation numbers and names used in this
document (Eq. 5 to Eq. 11) come from the design brief and from the decision notes in the commit messages;
section 11 maps them to the code and says what is not implemented. Nothing in this document draws a paper
element as implemented unless the code has it.

Contents: [1 Purpose](#1-purpose-and-scope) · [2 Components](#2-component-view) ·
[3 Deployment](#3-deployment-view) · [4 Classes](#4-class-view) · [5 Identity and evidence](#5-identity-and-evidence) ·
[6 State machine](#6-state-machine) · [7 Sequences](#7-sequence-diagrams) · [8 Data model](#8-data-model) ·
[9 Configuration](#9-configuration) · [10 Logging](#10-logging) · [11 Paper mapping](#11-paper-mapping) ·
[12 Tests](#12-tests) · [13 Limitations](#13-known-limitations-and-risks) · [14 Operations](#14-operations)

---

## 1. Purpose and scope

**What it does.** The observer watches one contract (`DORI_CONTRACT_ADDRESS`) for one event,
`ProposalAdded(uint8 indexed proposalType, uint256 indexed proposalId, bytes data)`, through three
independent sources (`ws`, `getlogs`, `subgraph`; type `SourceId` in [dori.types.ts](dori.types.ts)). Every
observation is normalised ([normalize.ts](normalize.ts)), given an EventKey and an evidence digest
([event-key.ts](event-key.ts)) and reconciled per EventKey by `ReconcilerService`
([reconciler.service.ts](reconciler.service.ts)). The outcome is stored in three tables of its own
(`dori_events`, `dori_observations`, `dori_admissions`) so that source disagreement and missed notifications
can be measured: which sources saw a key, when, whether they agreed, and how the key was settled
(`quorum` of `DORI_Q` sources, or a `canonical` lookup of the transaction receipt).

**What it deliberately does not do.**

- It publishes nothing: no RabbitMQ/AMQP, no outbox, no calls into `TransactionUpdateService`. `DoriModule`
  imports none of those modules ([dori.module.ts](dori.module.ts)); the entry point imports only
  configuration, the database and `DoriModule` ([dori-observer.module.ts](../entrypoints/dori-observer.module.ts)).
- It has no `PUB` state, no finality tracking and no compensation (`COMP`) or revision records.
- It never un-admits: a key in `ADMITTED` stays `ADMITTED` even if a node later reports its log as
  `removed` (counter `removed_after_admit`, [reconciler.service.ts:176-181](reconciler.service.ts#L176-L181)).
- It does not persist cursors: watermarks are in memory; a restart rescans from
  `DORI_BACKFILL_FROM_BLOCK` and relies on idempotent observations.
- It does not touch existing tables and does not change the existing flow.

**Off by default.** In the audit-trail service `DoriModule` is imported through
`ConditionalModule.registerWhen(DoriModule, isDoriEnabled)`
([../app.module.ts:37](../app.module.ts#L37)); `isDoriEnabled` accepts only the literal `true` of
`DORI_ENABLED` ([dori.config.ts:71-73](dori.config.ts#L71-L73)). With the variable unset, empty or `false`,
the module, its providers and its configuration parsing never exist. Experiments run the observer as a
separate container (section 3).

---

## 2. Component view

`DoriService` is the composition root. Only `DORI_CONFIG`, `DoriRepository` and `DoriService` are Nest
providers; everything else is constructed inside `DoriService.start()`
([dori.service.ts:74-167](dori.service.ts#L74-L167)).

```mermaid
flowchart TB
  subgraph LOAD["Loading"]
    AM["AppModule app.module.ts:37"]
    COND{"ConditionalModule.registerWhen DoriModule, isDoriEnabled"}
    NONE["not loaded: no providers, no timers"]
    EP["entry point dori-observer.ts"]
    OM["DoriObserverModule"]
    CM["ConfigModule"]
    DBM["DatabaseModule with DataSource"]
    LSM["DoriStateListenerModule DORI_STATE_LISTENER"]
  end

  subgraph DM["DoriModule dori.module.ts, three providers"]
    CFG["DORI_CONFIG from loadDoriConfig"]
    REPO["DoriRepository raw SQL"]
    SVC["DoriService composition root"]
  end

  subgraph RT["Built in DoriService.start, not Nest providers"]
    HEAD["HeadService"]
    WS["WsJsonRpcSource ws"]
    GL["GetLogsBackfillSource getlogs"]
    SG["SubgraphSource subgraph"]
    REC["ReconcilerService"]
    CAN["CanonicalResolverImpl"]
    MET["InMemoryMetrics"]
  end

  subgraph EXT["External systems"]
    XWS["WebSocket JSON-RPC DORI_WS_URL"]
    XLOG["eth_getLogs RPC DORI_RPC_URL"]
    XHEAD["head RPC DORI_HEAD_RPC_URL"]
    XSG["subgraph GraphQL DORI_SUBGRAPH_URL"]
    XCAN["canonical RPC DORI_CANONICAL_RPC_URL"]
    XPG[("PostgreSQL dori_events, dori_observations, dori_admissions")]
  end

  AM --> COND
  COND -- "DORI_ENABLED is true" --> DM
  COND -- "unset or false" --> NONE
  EP --> OM
  OM --> CM
  OM --> DBM
  OM --> LSM
  OM --> DM
  LSM -. "optional listener" .-> SVC

  SVC --> CFG
  SVC --> REPO
  SVC --> HEAD
  SVC --> WS
  SVC --> GL
  SVC --> SG
  SVC --> REC
  SVC --> CAN

  HEAD -- "fetchHead, lastHead" --> WS
  HEAD -- "fetchHead" --> GL
  HEAD -- "fetchHead" --> SG
  WS -- "EventSink" --> REC
  GL -- "EventSink" --> REC
  SG -- "EventSink" --> REC
  WS -. "onGap lastSeenBlock" .-> GL
  REC -. "covers block, for missing_sources" .-> WS
  REC --> REPO
  REC --> CAN
  REC -. "inc" .-> MET

  WS --> XWS
  GL --> XLOG
  HEAD --> XHEAD
  SG --> XSG
  CAN --> XCAN
  REPO --> XPG
  DBM --> XPG
```

Notes.

- `DoriStateListenerModule` is provided only by the entry point; `DoriService` takes the listener as an
  optional dependency ([dori.service.ts:47-54](dori.service.ts#L47-L54)), so the audit-trail service never has one.
- `HeadService` is the only component that calls `eth_blockNumber`; every source is bounded by it
  (section 7b).
- `JsonRpcHttpClient` ([rpc.client.ts](rpc.client.ts)) is created per URL inside `start()` for the head, the
  canonical RPC and `eth_getLogs`.

---

## 3. Deployment view

Normal run: only the audit-trail service exists and `DoriModule` is not loaded. Experiment run: the
`dori-observer` container is started with `--profile dori-eval`; it shares the image with the audit-trail
service but lives in its own compose project, so starting or stopping it cannot touch `audit_service_api`
([eval/dori-observer/docker-compose.dori-observer.yml](../../../../eval/dori-observer/docker-compose.dori-observer.yml)).

```mermaid
flowchart LR
  IMG["image audit-trail-service-audit-app"]

  subgraph HOST["Mac host"]
    RS["replay server: ws, eth_getLogs, eth_blockNumber"]
  end

  subgraph NET["Docker network fincube23_network"]
    subgraph P1["compose project audit-trail-service"]
      AUD["audit_service_api: DoriModule not loaded, DORI_ENABLED=false"]
    end
    subgraph P2["compose project dori-observer, profile dori-eval"]
      OBS["dori_observer: entry point dori-observer.ts"]
    end
    PG[("audit-trail-pgsqldb: existing tables and dori_*")]
    GN["fincube-graph-node: subgraph fincube-dori-sepolia"]
    RMQ["rabbitmq"]
  end

  subgraph WAN["Internet"]
    SEP["real Sepolia RPC: canonical lookups"]
  end

  IMG -.-> AUD
  IMG -.-> OBS
  AUD --> PG
  AUD --> RMQ
  OBS -- "writes only dori_*" --> PG
  OBS -- "host.docker.internal: WebSocket, eth_getLogs, head" --> RS
  OBS -- "GraphQL, same network" --> GN
  OBS -- "eth_getTransactionReceipt" --> SEP
```

- The replay server runs on the host; the container reaches it through `host.docker.internal`
  (`extra_hosts: host.docker.internal:host-gateway` in the compose file). In the smoke run
  `eval/dori-observer/smoke/replay-server.js` plays that role; experiments use the replay server of
  `performance-testing`.
- `DORI_CANONICAL_RPC_URL` must point at a real node. The configuration has no fallback to the replay
  server for it ([dori.config.ts:145](dori.config.ts#L145)).
- The observer container does not use RabbitMQ; the audit-trail service keeps its own Alchemy connection
  for the existing listener, unrelated to DORI.
- Command form: dev (`node -r ts-node/register/transpile-only src/entrypoints/dori-observer.ts`) with `src`
  mounted read-only, because the image is built with `APP_ENV=DEVELOPMENT`; the compiled form for a
  production image is `node dist/entrypoints/dori-observer.js`.

---

## 4. Class view

Only the classes and interfaces that carry the design; private members and helpers are left out.

```mermaid
classDiagram
  class DoriModule {
    +provider DORI_CONFIG
    +provider DoriRepository
    +provider DoriService
  }
  class DoriService {
    -metrics DoriMetrics
    -sources EventSource[]
    +onApplicationBootstrap() void
    +ready() Promise~boolean~
    +start() Promise~boolean~
    +stop() Promise~void~
    +counters() Record
  }
  class DoriConfig {
    <<interface>>
    +enabled boolean
    +q number
    +chainId string
    +contract string
    +topic0 string
    +proposalType number
    +sources SourceId[]
    +holdMs number
    +canonicalMaxAttempts number
    +backfillConfirmations number
  }
  class EventSource {
    <<interface>>
    +id SourceId
    +start() Promise~void~
    +stop() Promise~void~
    +covers(blockNumber) boolean
  }
  class WsJsonRpcSource {
    +id ws
    +setOnGap(cb) void
  }
  class GetLogsBackfillSource {
    +id getlogs
    +watermark() number
    +requestScan(fromBlock) void
  }
  class SubgraphSource {
    +id subgraph
  }
  class HeadProvider {
    <<interface>>
    +fetchHead() Promise~number~
    +lastHead() number
  }
  class HeadSource {
    <<interface>>
    +onAdvance(listener) void
  }
  class HeadService {
    +start() void
    +stop() void
  }
  class ReconcilerService {
    +sink() EventSink
    +start() void
    +stop() Promise~void~
    +ingest(ev) Promise~void~
    +sweep() Promise~void~
    +resolveKey(eventKey) Promise~void~
  }
  class CanonicalResolver {
    <<interface>>
    +resolve(request) Promise~CanonicalResult~
  }
  class CanonicalResolverImpl {
    +resolve(request) Promise~CanonicalResult~
  }
  class DoriStore {
    <<interface>>
    +recordObservation(event, eventKey, digest, now, holdMs)
    +getEvent(eventKey)
    +listObservations(eventKey)
    +getAdmission(eventKey)
    +transition(eventKey, from, patch, now)
    +admit(eventKey, from, admission)
    +flagConflictAfterAdmit(eventKey, now)
    +dueEvents(now, limit)
  }
  class DoriRepository {
    -dataSource DataSource
  }
  class JsonRpcHttpClient {
    +call(method, params) Promise
  }
  class DoriMetrics {
    <<interface>>
    +inc(name, source, by) void
    +snapshot() Record
  }
  class InMemoryMetrics

  DoriModule --> DoriService : provides
  DoriModule --> DoriRepository : provides
  DoriService --> DoriConfig : reads
  DoriService --> ReconcilerService : creates
  DoriService --> HeadService : creates
  DoriService --> CanonicalResolverImpl : creates
  DoriService --> EventSource : creates and starts
  EventSource <|.. WsJsonRpcSource
  EventSource <|.. GetLogsBackfillSource
  EventSource <|.. SubgraphSource
  HeadProvider <|-- HeadSource
  HeadSource <|.. HeadService
  WsJsonRpcSource --> HeadSource : bounded by
  GetLogsBackfillSource --> HeadProvider : bounded by
  SubgraphSource --> HeadProvider : bounded by
  WsJsonRpcSource ..> ReconcilerService : EventSink
  GetLogsBackfillSource ..> ReconcilerService : EventSink
  SubgraphSource ..> ReconcilerService : EventSink
  WsJsonRpcSource ..> GetLogsBackfillSource : onGap triggers requestScan
  ReconcilerService --> DoriStore : persists
  ReconcilerService --> CanonicalResolver : resolves conflicts
  ReconcilerService ..> EventSource : covers
  CanonicalResolver <|.. CanonicalResolverImpl
  DoriStore <|.. DoriRepository
  CanonicalResolverImpl --> JsonRpcHttpClient : uses
  HeadService --> JsonRpcHttpClient : uses
  GetLogsBackfillSource --> JsonRpcHttpClient : uses
  DoriMetrics <|.. InMemoryMetrics
  DoriService --> DoriMetrics : counters
```

Contracts: `EventSource`, `EventSink`, `HeadProvider`, `HeadSource`, `CanonicalResolver`, `DoriMetrics`
are in [dori.types.ts](dori.types.ts); `DoriStore` and the row types are in [dori.store.ts](dori.store.ts).
`DoriStore` has two implementations: `DoriRepository` ([dori.repository.ts](dori.repository.ts)) and the
in-memory `FakeStore` of the reconciler tests.

---

## 5. Identity and evidence

### 5.1 Formulas

Implemented in [event-key.ts](event-key.ts) with `defaultAbiCoder` (`@ethersproject/abi`) and `keccak256`.

```
EventKey = keccak256( utf8("DORI-EVENT-v1")                       // EVENT_KEY_DOMAIN, 13 bytes
                      || abi.encode(uint256 chainId, address contract,
                                    bytes32 txHash, uint256 logIndex) )          // event-key.ts:34-45

Digest   = keccak256( abi.encode(uint256 blockNumber, bytes32 txHash, uint256 logIndex,
                                 uint256 proposalId, uint256 proposalType,
                                 bytes32 keccak256(data)) )                       // event-key.ts:54-67
```

- The domain prefix is the raw 13 bytes `0x444f52492d4556454e542d7631`, concatenated before the 128-byte ABI
  encoding (no length prefix, no padding).
- `txHash` and `logIndex` are inside the EventKey. A source that gets either wrong therefore produces a
  different key (a phantom seen by one source). A digest conflict on one key can only come from
  `blockNumber`, `proposalId`, `proposalType` or `data`.
- `logIndex` is the **block-wide** log index (the one `eth_getTransactionReceipt` reports), not a
  transaction-local one; checked live (section 12).
- `evidenceOf(event)` returns both ([event-key.ts:70-83](event-key.ts#L70-L83)); the reconciler calls it
  once per observation.

### 5.2 Normalisation per source

Every source produces a `NormalizedEvent` (`source`, `chainId`, `contract`, `txHash`, `logIndex`,
`blockNumber`, `proposalId`, `proposalType`, `data`, `removed`). A malformed input throws inside the
normaliser; the source drops it and counts `dropped_malformed`.

| Field | ws and getlogs (`normalizeRpcLog`, [normalize.ts:192](normalize.ts#L192)) | subgraph (`normalizeSubgraphEntity`, [normalize.ts:204](normalize.ts#L204)) | canonical (`normalizeRpcLogBody` on a receipt log) |
|---|---|---|---|
| `chainId` | `DORI_CHAIN_ID` | `DORI_CHAIN_ID` | `DORI_CHAIN_ID` |
| `contract` | `log.address`, lowercased (must be 20-byte hex) | the configured `DORI_CONTRACT_ADDRESS` (the entity has no address) | `log.address`, lowercased; must equal the configured contract |
| `txHash` | `log.transactionHash`, lowercased | `transactionHash`, lowercased; must equal the hash inside `id` | `log.transactionHash` |
| `logIndex` | `log.logIndex`, hex or decimal, via `parseQuantity` | decoded from `id`: bytes 32..35, **uint32 little-endian** (`decodeSubgraphId`, [normalize.ts:136](normalize.ts#L136)) | `log.logIndex`; the log is picked by `logIndex` |
| `blockNumber` | `log.blockNumber`, hex or decimal | `blockNumber` (BigInt string) | `log.blockNumber`, else `receipt.blockNumber` |
| `proposalType` | `topics[1]` as a number | `proposalType` (Int) | `topics[1]` |
| `proposalId` | `topics[2]` as a decimal string (`parseUint256`) | `proposalId` (BigInt string) | `topics[2]` |
| `data` | `decodeLogDataBytes(log.data)` | `data`, already the decoded value | `decodeLogDataBytes(log.data)` |
| `removed` | `log.removed === true` | always `false` | always `false` |

Rules common to all:

- Hashes and addresses are lowercased; `data` is lowercased hex; `proposalId` is a decimal string
  (uint256); block number and log index are safe integers. Checksummed vs lowercase addresses, hex vs
  decimal quantities and upper vs lower case hashes give the same event.
- **Log data is decoded before hashing.** An RPC log carries the `bytes data` parameter ABI-encoded (offset
  word, length word, padded payload); the subgraph stores the decoded value (`event.params.data`).
  `decodeLogDataBytes` ([normalize.ts:71-88](normalize.ts#L71-L88)) decodes it and is strict: the input must be
  exactly the canonical encoding of one `bytes` value, otherwise the log is dropped. Without this decoding the
  RPC sources would hash different bytes than the subgraph for the same event.
- Pending logs (null block number, transaction hash or log index) and logs with fewer than three topics are
  rejected ([normalize.ts:165-190](normalize.ts#L165-L190)).
- Bounds ([normalize.ts:10-13](normalize.ts#L10-L13)): `MAX_LOG_INDEX` = 2147483647, `MAX_PROPOSAL_TYPE` = 255,
  `MAX_DATA_BYTES` = 65536 (checked on the decoded value, and the raw log is bounded before decoding).

### 5.3 Filter parity

`DORI_PROPOSAL_TYPE` and the event signature are applied identically so that no source sees a wider set
than another:

| Place | How |
|---|---|
| WebSocket subscription | `eth_subscribe("logs", {address, topics})`, `topics = [topic0, pad32(proposalType)]` when set ([ws-jsonrpc.source.ts:139-158](sources/ws-jsonrpc.source.ts#L139-L158)) |
| `eth_getLogs` | same `address` and `topics` per chunk ([getlogs-backfill.source.ts:216-230](sources/getlogs-backfill.source.ts#L216-L230)) |
| Subgraph | `where: {..., proposalType: N}` in `pageQuery` ([subgraph.source.ts:184-202](sources/subgraph.source.ts#L184-L202)) |
| Local re-check | ws and getlogs re-check `topics[0]` and `proposalType` on every returned log; the subgraph re-checks `proposalType`; mismatches count `dropped_filter_mismatch` |
| Canonical | a receipt log of another proposal type gives `absent` with reason `out_of_scope` ([canonical.resolver.ts:100-105](canonical.resolver.ts#L100-L105)) |
| Reconciler | an observation whose `contract` differs from the configuration counts `dropped_address_mismatch`, a different `chainId` counts `dropped_chain_mismatch` ([reconciler.service.ts:118-132](reconciler.service.ts#L118-L132)) |

### 5.4 Worked example: the first dataset event

Event at block 8982349, transaction
`0x327b2b2883cbf6caefffebe5fe31f3135964c527c04f08e5470410f23e41512b`, `proposalType` 0, `proposalId` 1,
chain 11155111, contract `0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf`.

Inputs as the sources report them:

| Source | `logIndex` | `data` |
|---|---|---|
| subgraph | `id` = `0x327b…512b` + `2a000000` (little-endian uint32) = 42 | `0x8152f498e91df80be19a28c83d8596f59fba80bd` (20 bytes) |
| ws and getlogs | `"0x2a"` = 42 | `0x` + `…0020` + `…0014` + `8152f498e91df80be19a28c83d8596f59fba80bd` + 12 zero bytes (96 bytes) |

After normalisation all three give `logIndex` 42 and `data` `0x8152f498e91df80be19a28c83d8596f59fba80bd`.

EventKey, `abi.encode(uint256, address, bytes32, uint256)` (128 bytes):

```
word 0  chainId   0x…0000aa36a7   (11155111)
word 1  contract  0x…5202ca1edcbb5a8869d27ae02b5ec41f7f37facf
word 2  txHash    0x327b2b2883cbf6caefffebe5fe31f3135964c527c04f08e5470410f23e41512b
word 3  logIndex  0x…2a          (42)
prefix  0x444f52492d4556454e542d7631  ("DORI-EVENT-v1")
EventKey = keccak256(prefix || words) = 0x6fbdd8fe116993f0644a2fb0a40979fa9d582a72912b6c407f8e80a434cf51f3
```

Digest, `abi.encode(uint256, bytes32, uint256, uint256, uint256, bytes32)` (192 bytes):

```
word 0  blockNumber            0x…890f4d   (8982349)
word 1  txHash                 0x327b2b28…512b
word 2  logIndex               0x…2a
word 3  proposalId             0x…01
word 4  proposalType           0x…00
word 5  keccak256(data)        0x077829c205addbc96adcb3bce4ff19eeefb2c2dbbc2acecb93e5efcb3443178c
Digest = keccak256(words) = 0x3508367325c8e05e5b458715dd08973d5aa804fb24eeef534d6f97836469e5b9
```

Both values were computed with `computeEventKey` / `computeDigest`, recomputed independently with `js-sha3`
and hand-built ABI words, and found in `dori_events.event_key` and `dori_admissions.digest` after a smoke run
(section 8). The sample rows in section 8 are this event.

---

## 6. State machine

State per EventKey is `dori_events.state`, constrained to exactly four values by `CK_dori_events_state`:
`OBSERVED`, `CONFLICT`, `ADMITTED`, `REJECTED` (type `EventState`, [dori.types.ts](dori.types.ts)). Every
transition is a compare-and-set in the store (`transition(eventKey, from, patch, now)` and `admit(...)`
apply only if the current state is in `from`), under a per-key lock in the reconciler
(`withLock`, [reconciler.service.ts:627](reconciler.service.ts#L627)).

```mermaid
stateDiagram-v2
  [*] --> OBSERVED : first observation, row inserted with next_action_at = now + holdMs
  OBSERVED --> ADMITTED : quorum, at least q distinct sources report one digest
  OBSERVED --> CONFLICT : a second distinct digest arrives
  OBSERVED --> CONFLICT : hold expired below q, sweep
  OBSERVED --> REJECTED : removed log
  CONFLICT --> ADMITTED : canonical found, via canonical
  CONFLICT --> ADMITTED : late observation reaches q with one digest, via quorum
  CONFLICT --> REJECTED : canonical absent, reverted or log_missing or log_mismatch or out_of_scope
  CONFLICT --> REJECTED : removed log
  CONFLICT --> CONFLICT : canonical no_receipt or error, attempts + 1, retry later
  ADMITTED --> ADMITTED : dissenting digest, conflict_after_admit set
  ADMITTED --> ADMITTED : removed log ignored
  REJECTED --> REJECTED : later observations ignored
  ADMITTED --> [*]
  REJECTED --> [*]
```

Guards, as implemented:

| Transition | Guard | Code |
|---|---|---|
| `[*]` to `OBSERVED` | first observation of a key; `recordObservation` inserts the `dori_events` row (`state` `OBSERVED`, `first_seen_at` = now, `next_action_at` = now + `DORI_HOLD_MS`) and the observation in one transaction | [dori.repository.ts:70-102](dori.repository.ts#L70-L102), emit at [reconciler.service.ts:230-237](reconciler.service.ts#L230-L237) |
| `OBSERVED` to `ADMITTED` (`via` `quorum`) | among non-removed observations exactly one digest exists, and the number of **distinct sources** reporting it is at least `DORI_Q` | [reconciler.service.ts:268-312](reconciler.service.ts#L268-L312) |
| `OBSERVED` to `CONFLICT` (`digest_conflict`) | two or more distinct digests among non-removed observations of the key, from any sources (even the same source twice); `next_action_at` = now | [reconciler.service.ts:239-266](reconciler.service.ts#L239-L266) |
| `OBSERVED` to `CONFLICT` (`hold_expired`) | the sweep finds the key due (`next_action_at` <= now) and still `OBSERVED`: fewer than `q` sources reported within `DORI_HOLD_MS` (a missed notification) | `sweepRow`, [reconciler.service.ts:349-383](reconciler.service.ts#L349-L383) |
| `OBSERVED` or `CONFLICT` to `REJECTED` (`removed`) | an observation with `removed: true`; `next_action_at` = null | [reconciler.service.ts:202-222](reconciler.service.ts#L202-L222) |
| `CONFLICT` to `ADMITTED` (`via` `canonical`) | the canonical lookup returns `found`; the admitted digest is the canonical one (it can differ from every observed digest) | `applyLocked`, [reconciler.service.ts:480-533](reconciler.service.ts#L480-L533) |
| `CONFLICT` to `ADMITTED` (`via` `quorum`) | a key that entered `CONFLICT` by `hold_expired` has one digest; a late observation brings the distinct sources to `q` | same quorum block, `from` = `['OBSERVED','CONFLICT']` |
| `CONFLICT` to `REJECTED` | canonical `absent` with reason `reverted` (receipt status `0x0`), `log_missing`, `log_mismatch` or `out_of_scope`; the reason is stored in `reject_reason` | [reconciler.service.ts:535-560](reconciler.service.ts#L535-L560), [canonical.resolver.ts:60-118](canonical.resolver.ts#L60-L118) |
| `CONFLICT` to `CONFLICT` | canonical `no_receipt` or `error`: `attempts` + 1 and `next_action_at` = now + `retryDelay(attempts)`; the key is never dropped | [reconciler.service.ts:562-586](reconciler.service.ts#L562-L586) |
| `ADMITTED` to `ADMITTED` (`conflict_after_admit`) | an observation with a digest different from `dori_admissions.digest`; `flagConflictAfterAdmit` sets `conflict_after_admit` and `conflict_at` once; state and digest unchanged | [reconciler.service.ts:176-200](reconciler.service.ts#L176-L200) |
| `ADMITTED` or `REJECTED`, later observations | stored in `dori_observations`; no transition (`observation_after_rejected`, `removed_after_admit`) | [reconciler.service.ts:171-181](reconciler.service.ts#L171-L181) |

Retry schedule: `retryDelay(attempts)` is `DORI_CANONICAL_BACKOFF_MS` x 2^(attempts - 1) while
`attempts` < `DORI_CANONICAL_MAX_ATTEMPTS`, and `DORI_UNRESOLVED_RETRY_MS` afterwards
([reconciler.service.ts:467-471](reconciler.service.ts#L467-L471)); reaching the limit counts
`canonical_unresolved` and logs a warning, nothing else changes.

`q = 1`: the first observation satisfies the quorum, so the key goes from `OBSERVED` to `ADMITTED` on its
first observation; a later dissent is the `conflict_after_admit` loop above (section 7d).

---

## 7. Sequence diagrams

Participant names: `Source` is one of `WsJsonRpcSource`, `GetLogsBackfillSource`, `SubgraphSource`;
`Reconciler` is `ReconcilerService`; `Store` is `DoriRepository` on PostgreSQL; `Listener` is the optional
state-change listener (the entry point prints it as a `state_change` JSON line).

### 7a. Normal admission by quorum (q = 2)

```mermaid
sequenceDiagram
  participant WS as WsJsonRpcSource
  participant SG as SubgraphSource
  participant GL as GetLogsBackfillSource
  participant R as ReconcilerService
  participant S as DoriRepository
  participant L as Listener

  WS->>R: ingest(ev) digest A
  R->>R: evidenceOf(ev) gives eventKey and digest
  R->>S: recordObservation (one transaction)
  Note over S: insert dori_events row if new, insert dori_observations row
  R->>S: getEvent, listObservations
  R->>L: state_change null to OBSERVED
  SG->>R: ingest(ev) digest A
  R->>S: recordObservation
  R->>S: getEvent, listObservations
  Note over R: one digest, 2 distinct sources, q = 2
  R->>S: admit(from OBSERVED or CONFLICT), one transaction
  Note over S: state ADMITTED, next_action_at null, insert dori_admissions via quorum
  R->>L: state_change OBSERVED to ADMITTED via quorum
  GL->>R: ingest(ev) digest A, later
  R->>S: recordObservation
  Note over R: state is ADMITTED and digest equals the admission, nothing else happens
```

`missing_sources` in the admission lists the enabled sources that had not reported **and** whose
`covers(block)` is true at that moment (`missing`, [reconciler.service.ts:606-625](reconciler.service.ts#L606-L625)).

### 7b. Missed WebSocket notification recovered by backfill and by the subgraph

```mermaid
sequenceDiagram
  participant N as Node or replay server
  participant WS as WsJsonRpcSource
  participant GL as GetLogsBackfillSource
  participant SG as SubgraphSource
  participant H as HeadService
  participant R as ReconcilerService
  participant S as DoriRepository

  N--xWS: eth_subscription lost, never delivered
  H->>N: eth_blockNumber every DORI_HEAD_POLL_MS
  N-->>H: head
  GL->>H: fetchHead
  Note over GL: upper = min(head - DORI_BACKFILL_CONFIRMATIONS, DORI_BACKFILL_TO_BLOCK)
  loop chunks of at most DORI_BACKFILL_MAX_RANGE blocks from the watermark
    GL->>N: eth_getLogs fromBlock, toBlock, address, topics
    N-->>GL: logs
    GL->>R: ingest(ev) for each log
  end
  SG->>H: fetchHead
  SG->>SG: query _meta, upper = min(head, _meta.block.number)
  SG->>R: ingest(ev) for each entity in [cursor + 1, upper]
  R->>S: recordObservation, listObservations
  Note over R: getlogs and subgraph agree, 2 distinct sources, q = 2
  R->>S: admit via quorum, missing_sources lists ws, because ws covers the block
  alt only one of getlogs or subgraph is enabled
    Note over R: key stays OBSERVED until next_action_at = first observation + DORI_HOLD_MS
    R->>S: sweep, transition OBSERVED to CONFLICT, hold_expired
    R->>R: resolveCore, canonical lookup (see 7c)
  end
```

The subgraph and the backfill never run past the head, so a replay with a simulated head cannot show events
"from the future". WebSocket events above the head are held until `HeadService.onAdvance` releases them
(`DORI_WS_BOUND_BY_HEAD`).

### 7c. Digest disagreement resolved by canonical lookup

```mermaid
sequenceDiagram
  participant WS as WsJsonRpcSource
  participant GL as GetLogsBackfillSource
  participant R as ReconcilerService
  participant S as DoriRepository
  participant C as CanonicalResolverImpl
  participant X as canonical RPC

  WS->>R: ingest(ev) digest A
  R->>S: recordObservation, state OBSERVED
  GL->>R: ingest(ev) digest B, same EventKey
  R->>S: recordObservation, listObservations
  Note over R: two distinct digests
  R->>S: transition OBSERVED to CONFLICT, digest_conflict, next_action_at = now
  R-->>R: ingest returns the key, kickResolve schedules resolveKey after the lock is released
  R->>S: phase 1 under the key lock, getEvent, check state and next_action_at, mark resolving
  R->>C: phase 2 without the lock, resolve(eventKey, txHash, logIndex)
  C->>X: eth_getTransactionReceipt(txHash)
  X-->>C: receipt
  Note over C: status, log at logIndex, address, topic0, EventKey and proposalType must match
  C-->>R: found with digest and event
  R->>S: phase 3 under the lock, listObservations
  R->>S: admit(from CONFLICT) via canonical, canonical_result
  Note over S: canonical_result holds status, digest, blockNumber, attempts and dissenting sources
  alt receipt is null or the call fails
    C-->>R: no_receipt or error
    R->>S: transition CONFLICT, attempts + 1, next_action_at = now + retryDelay
  else tx reverted, no such log, other event or out of scope
    C-->>R: absent with a reason
    R->>S: transition CONFLICT to REJECTED, reject_reason
  end
```

The key lock is never held across the network call: phases 1 and 3 take it, phase 2 does not
([reconciler.service.ts:404-436](reconciler.service.ts#L404-L436)).

### 7d. q = 1 admission followed by a dissenting observation

```mermaid
sequenceDiagram
  participant WS as WsJsonRpcSource
  participant GL as GetLogsBackfillSource
  participant R as ReconcilerService
  participant S as DoriRepository
  participant L as Listener

  WS->>R: ingest(ev) digest A
  R->>S: recordObservation, listObservations
  Note over R: one digest, 1 distinct source, q = 1
  R->>S: admit via quorum
  R->>L: state_change OBSERVED to ADMITTED via quorum
  GL->>R: ingest(ev) digest B, same EventKey
  R->>S: recordObservation, the dissenting observation is stored
  R->>S: getEvent, state is ADMITTED
  R->>S: getAdmission, digest B differs from the admitted digest A
  R->>S: flagConflictAfterAdmit, conflict_after_admit = true, conflict_at = now
  R->>L: state_change ADMITTED to ADMITTED, reason conflict_after_admit
  Note over R,S: state stays ADMITTED, the admitted digest is unchanged, no canonical lookup
```

A redelivery of the same dissent does not flag twice (`adm.conflictAfterAdmit` is checked,
[reconciler.service.ts:182-200](reconciler.service.ts#L182-L200)).

### 7e. WebSocket disconnect or stall, reconnect, backfill from the last seen block

```mermaid
sequenceDiagram
  participant N as Node or replay server
  participant WS as WsJsonRpcSource
  participant DS as DoriService wiring
  participant GL as GetLogsBackfillSource
  participant R as ReconcilerService

  Note over WS: lastSeenBlock = highest block seen by the ws
  alt stall
    WS->>N: ping every DORI_WS_STALL_MS / 2
    Note over WS: no frame for more than DORI_WS_STALL_MS, counter ws_stall
    WS->>DS: onGap(lastSeenBlock)
    DS->>GL: requestScan(lastSeenBlock)
    WS->>WS: handleDown, close the socket, ws_disconnect
  else close or error
    N--xWS: socket closed or error, ws_disconnect
  end
  WS->>WS: scheduleReconnect, delay doubles from DORI_WS_RECONNECT_MIN_MS up to DORI_WS_RECONNECT_MAX_MS
  Note over GL: requestScan lowers the watermark to max(fromBlock - 1, DORI_BACKFILL_FROM_BLOCK - 1) if it is higher, never raises it
  GL->>N: eth_getLogs chunks from the lowered watermark up to the bound
  GL->>R: ingest(ev), duplicates are recorded as duplicate_observation and re-evaluated
  WS->>N: connect, eth_subscribe logs
  N-->>WS: subscription id
  Note over WS: onSubscribed, resubscribed, backoff reset
  WS->>DS: onGap(lastSeenBlock before the reconnect)
  DS->>GL: requestScan(lastSeenBlock)
  GL->>N: eth_getLogs again from the lowered watermark
```

`DoriService.start()` wires the gap callback only when both `ws` and `getlogs` are enabled
([dori.service.ts:132-134](dori.service.ts#L132-L134)). On a plain close the callback fires once, after
the resubscription; on a stall it fires at the stall and again after the resubscription. A scan already
running is not interrupted: `epoch` is bumped, the walk restarts from the lowered watermark
([getlogs-backfill.source.ts:79-108,173-190](sources/getlogs-backfill.source.ts#L79-L108)).

### 7f. Observer start and stop

```mermaid
sequenceDiagram
  participant P as Container process
  participant E as dori-observer.ts
  participant V as validateDoriEnv
  participant N as Nest application context
  participant D as DoriService
  participant S as DoriRepository

  P->>E: node src/entrypoints/dori-observer.ts
  E->>E: loadDotenv(.env), real environment wins
  E->>V: validateDoriEnv(process.env)
  alt invalid, or DORI_ENABLED is not true
    E-->>P: JSON line config_invalid, message on stderr, exit 2
  else valid
    opt DORI_TRACING is true
      E->>E: require tracing, starts OpenTelemetry
    end
    E-->>P: JSON line config, effective configuration, gitCommit, eventKeyVersion
    E->>N: createApplicationContext(DoriObserverModule)
    N->>D: onApplicationBootstrap, start() begins
    D->>S: tablesExist, expects the three dori tables
    D->>D: build head, canonical, reconciler, sources, wire onGap
    D->>D: head.start, reconciler.start, source.start for each source
    E->>D: ready()
    alt started
      E-->>P: JSON line ready
    else configuration or tables problem
      E-->>P: JSON line not_ready, shutdown, exit 1
    end
  end
  Note over E,D: running, one state_change JSON line per transition
  P->>E: SIGTERM
  E-->>P: JSON line stopping
  E->>N: app.close()
  N->>D: onModuleDestroy, stop()
  D->>D: stop metrics timer, stop each source, ws drains up to 2000 ms
  D->>D: reconciler.stop, wait for ingests, resolutions and the sweep in flight
  D->>D: head.stop
  N->>N: close the database connection
  E-->>P: JSON line stopped with counters, exit 0
```

Sources are stopped before the reconciler, and the reconciler refuses new ingests once stopped
(`ingest_after_stop`, [reconciler.service.ts:103-116](reconciler.service.ts#L103-L116)), so after `stopped`
no write is in flight. The database connection closes after `onModuleDestroy`
([dori-observer.ts:90-105](../entrypoints/dori-observer.ts#L90-L105)). `uncaughtException` and
`unhandledRejection` log a `fatal` line and run the same shutdown with exit code 1.

---

## 8. Data model

Created by one standalone migration, `Migrations1795875514931`
([db/migrations/1795875514931-migrations.ts](../../db/migrations/1795875514931-migrations.ts)): `varchar`
columns with `CHECK` constraints (no PostgreSQL enum types), `timestamptz`, named constraints. `synchronize`
stays `false`. There are no TypeORM entities; [dori.repository.ts](dori.repository.ts) uses raw SQL with query
parameters. The observer refuses to start if the three tables are missing
(`tablesExist`, [dori.service.ts:200](dori.service.ts#L200)).

```mermaid
erDiagram
  dori_events ||--o{ dori_observations : "event_key"
  dori_events ||--o| dori_admissions : "event_key"

  dori_events {
    varchar event_key PK "varchar 66"
    varchar chain_id "varchar 78, not null"
    varchar contract "varchar 42, not null"
    varchar tx_hash "varchar 66, not null"
    integer log_index "not null"
    bigint block_number "not null"
    numeric proposal_id "numeric 78,0, not null"
    integer proposal_type "not null"
    varchar state "varchar 16, CK_dori_events_state, not null"
    varchar canonical_digest "varchar 66, nullable"
    varchar reject_reason "varchar 32, nullable"
    integer attempts "not null, default 0"
    timestamptz next_action_at "nullable"
    timestamptz first_seen_at "not null"
    timestamptz conflict_at "nullable"
    timestamptz updated_at "not null"
  }

  dori_observations {
    bigserial id PK
    varchar event_key FK "varchar 66, FK_dori_observations_event"
    varchar source "varchar 16, CK_dori_observations_source, not null"
    varchar digest "varchar 66, not null"
    boolean removed "not null, default false"
    bigint block_number "not null"
    timestamptz observed_at "not null"
    jsonb payload "not null"
  }

  dori_admissions {
    bigserial id PK
    varchar event_key FK "varchar 66, UQ_dori_admissions_event, FK_dori_admissions_event"
    varchar digest "varchar 66, not null"
    varchar via "varchar 16, CK_dori_admissions_via, not null"
    smallint q "CK_dori_admissions_q, not null"
    jsonb sources "not null"
    jsonb missing_sources "not null"
    boolean conflict_after_admit "not null, default false"
    jsonb canonical_result "nullable"
    timestamptz first_observed_at "not null"
    timestamptz conflict_at "nullable"
    timestamptz admitted_at "not null"
  }
```

### 8.1 Constraints and indexes

| Table | Constraint or index | Definition |
|---|---|---|
| `dori_events` | `PK_dori_events` | primary key (`event_key`) |
| `dori_events` | `CK_dori_events_state` | `state` in `'OBSERVED'`, `'ADMITTED'`, `'CONFLICT'`, `'REJECTED'` |
| `dori_events` | `IDX_dori_events_due` | partial index on (`next_action_at`) where `state` in (`'OBSERVED'`,`'CONFLICT'`) and `next_action_at` is not null; serves `dueEvents` |
| `dori_observations` | `PK_dori_observations` | primary key (`id`) |
| `dori_observations` | `CK_dori_observations_source` | `source` in `'ws'`, `'getlogs'`, `'subgraph'` |
| `dori_observations` | `UQ_dori_observations_key_source_digest_removed` | unique (`event_key`, `source`, `digest`, `removed`); makes observations idempotent (`ON CONFLICT ... DO NOTHING`) |
| `dori_observations` | `FK_dori_observations_event` | (`event_key`) references `dori_events` (`event_key`) |
| `dori_observations` | `IDX_dori_observations_event` | index on (`event_key`) |
| `dori_admissions` | `PK_dori_admissions` | primary key (`id`) |
| `dori_admissions` | `UQ_dori_admissions_event` | unique (`event_key`): at most one admission per key |
| `dori_admissions` | `CK_dori_admissions_via` | `via` in `'quorum'`, `'canonical'` |
| `dori_admissions` | `CK_dori_admissions_q` | `q` between 1 and 3 |
| `dori_admissions` | `FK_dori_admissions_event` | (`event_key`) references `dori_events` (`event_key`) |

Column meaning that is not obvious from the name:

- `dori_events.next_action_at`: when the sweep should look at the key next; hold deadline for `OBSERVED`,
  retry time for `CONFLICT`, null once settled.
- `dori_events.conflict_at`: first time the key entered `CONFLICT`.
- `dori_events.attempts`: canonical lookups attempted so far.
- `dori_events.canonical_digest`: set only when admitted via `canonical`.
- `dori_events.reject_reason`: `removed`, `reverted`, `log_missing`, `log_mismatch` or `out_of_scope`.
- `dori_observations.payload`: the `NormalizedEvent` as JSON.
- `dori_admissions.sources`: sources whose observation matched the admitted digest;
  `missing_sources`: enabled sources that covered the block but had not reported at admission time.
- Recovery time of a key is `admitted_at - first_observed_at`.

### 8.2 Sample rows

From a smoke run (q = 2, all three sources), first dataset event; `payload` abbreviated.

`dori_events`

| column | value |
|---|---|
| `event_key` | `0x6fbdd8fe116993f0644a2fb0a40979fa9d582a72912b6c407f8e80a434cf51f3` |
| `chain_id` | `11155111` |
| `contract` | `0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf` |
| `tx_hash` | `0x327b2b2883cbf6caefffebe5fe31f3135964c527c04f08e5470410f23e41512b` |
| `log_index` | `42` |
| `block_number` | `8982349` |
| `proposal_id` | `1` |
| `proposal_type` | `0` |
| `state` | `ADMITTED` |
| `canonical_digest` | null |
| `reject_reason` | null |
| `attempts` | `0` |
| `next_action_at` | null |
| `first_seen_at` | `2026-11-29 05:55:19.751+00` |
| `conflict_at` | null |
| `updated_at` | `2026-11-29 05:55:19.775+00` |

`dori_observations` (three rows for this key, ids 749 to 751)

| id | event_key | source | digest | removed | block_number | observed_at | payload |
|---|---|---|---|---|---|---|---|
| 749 | `0x6fbdd8fe…51f3` | `ws` | `0x35083673…e5b9` | false | 8982349 | `2026-11-29 05:55:19.751+00` | `{"data": "0x8152f498…80bd", "source": "ws", "txHash": "0x327b2b28…512b", "chainId": "11155111", "removed": false, "contract": "0x5202ca1e…facf", "logIndex": 42, "proposalId": "1", "blockNumber": 8982349, "proposalType": 0}` |
| 750 | `0x6fbdd8fe…51f3` | `subgraph` | `0x35083673…e5b9` | false | 8982349 | `2026-11-29 05:55:19.775+00` | same with `"source": "subgraph"` |
| 751 | `0x6fbdd8fe…51f3` | `getlogs` | `0x35083673…e5b9` | false | 8982349 | `2026-11-29 05:55:20.764+00` | same with `"source": "getlogs"` |

`dori_admissions`

| column | value |
|---|---|
| `id` | `200` |
| `event_key` | `0x6fbdd8fe116993f0644a2fb0a40979fa9d582a72912b6c407f8e80a434cf51f3` |
| `digest` | `0x3508367325c8e05e5b458715dd08973d5aa804fb24eeef534d6f97836469e5b9` |
| `via` | `quorum` |
| `q` | `2` |
| `sources` | `["subgraph", "ws"]` |
| `missing_sources` | `[]` |
| `conflict_after_admit` | `false` |
| `canonical_result` | null |
| `first_observed_at` | `2026-11-29 05:55:19.751+00` |
| `conflict_at` | null |
| `admitted_at` | `2026-11-29 05:55:19.775+00` |

The `getlogs` observation arrived after the admission (it is in `dori_observations` but not in `sources`),
and `missing_sources` is empty because `getlogs` had not yet covered the block when the key was admitted
(`covers(block)` is false until its watermark passes the block). A `canonical_result` looks like
`{"status": "found", "digest": "0x…", "blockNumber": 8982349, "attempts": 1, "dissenting": [{"source": "getlogs", "digest": "0x…"}]}`
(built in `applyLocked`, [reconciler.service.ts:480-533](reconciler.service.ts#L480-L533)); this shape is from the code, it
did not occur in the smoke run.

---

## 9. Configuration

Parsed by `loadDoriConfig` ([dori.config.ts:75](dori.config.ts#L75)), which never throws and returns
`{config, errors}`. The observer entry point additionally runs `validateDoriEnv`
([dori.env-schema.ts](dori.env-schema.ts)): the list of names is closed (an unknown `DORI_*` name is an error with
a did-you-mean hint), URL schemes are checked (`ws://` or `wss://` for `DORI_WS_URL`, `http://` or `https://`
for the others), address and topic shapes, and `true` / `false` for booleans. With `DORI_ENABLED=true` the
required settings are checked by `validateEnabled` ([dori.config.ts:171-222](dori.config.ts#L171-L222)).
Every variable is documented with a comment in `.env.example`.

| Setting | Default | Unit / range | Read by |
|---|---|---|---|
| `DORI_ENABLED` | `false` | only `true` enables | `isDoriEnabled` (`AppModule`, `loadDoriConfig`), entry point |
| `DORI_TRACING` | `false` | boolean | entry point (OpenTelemetry in the observer process) |
| `DORI_Q` | `2` | 1 to 3, at most the number of sources | `ReconcilerService` |
| `DORI_CHAIN_ID` | none, required | decimal | `ReconcilerService` (guard), all normalisers, `CanonicalResolverImpl` |
| `DORI_CONTRACT_ADDRESS` (fallback `DAO_CONTRACT_ADDRESS`) | none, required | 20-byte address | `ReconcilerService` (guard), `WsJsonRpcSource`, `GetLogsBackfillSource`, `SubgraphSource`, `CanonicalResolverImpl` |
| `DORI_TOPIC0` (fallback `PROPOSAL_TOPIC`) | none, required | 32-byte topic | `WsJsonRpcSource`, `GetLogsBackfillSource`, `CanonicalResolverImpl` |
| `DORI_PROPOSAL_TYPE` | unset (any type) | integer >= 0 | `WsJsonRpcSource`, `GetLogsBackfillSource`, `SubgraphSource`, `CanonicalResolverImpl` |
| `DORI_SOURCES` | `ws,getlogs,subgraph` | list of `ws`, `getlogs`, `subgraph` | `DoriService` |
| `DORI_WS_URL` | none | `ws://` or `wss://`; required for `ws` | `WsJsonRpcSource` |
| `DORI_RPC_URL` | none | `http(s)://`; serves `eth_getLogs`; required for `getlogs` | `GetLogsBackfillSource` (and the head fallback) |
| `DORI_HEAD_RPC_URL` | `DORI_RPC_URL` | `http(s)://`; serves `eth_blockNumber` | `HeadService` |
| `DORI_CANONICAL_RPC_URL` | none, required, no fallback | `http(s)://`; serves `eth_getTransactionReceipt`; never the replay server | `CanonicalResolverImpl` |
| `DORI_SUBGRAPH_URL` (fallback `SUBGRAPH_QUERY_ENDPOINT`) | none | `http(s)://`; required for `subgraph` | `SubgraphSource` |
| `DORI_HEAD_POLL_MS` | `1000` | ms, >= 100 | `HeadService` |
| `DORI_REQUEST_TIMEOUT_MS` | `10000` | ms, >= 100 | `JsonRpcHttpClient` (whole request), `WsJsonRpcSource` (handshake, subscribe), `SubgraphSource`, `GetLogsBackfillSource` (deadline = 3 x) |
| `DORI_WS_BOUND_BY_HEAD` | `true` | boolean | `WsJsonRpcSource` |
| `DORI_WS_RECONNECT_MIN_MS` | `1000` | ms, >= 10 | `WsJsonRpcSource` |
| `DORI_WS_RECONNECT_MAX_MS` | `30000` | ms, >= 10, not below min | `WsJsonRpcSource` |
| `DORI_WS_STALL_MS` | `30000` | ms, `0` disables stall detection | `WsJsonRpcSource` |
| `DORI_BACKFILL_FROM_BLOCK` | none; required for `getlogs` | block >= 0 | `GetLogsBackfillSource`, `SubgraphSource` (start of the range and lower bound of `covers`) |
| `DORI_BACKFILL_TO_BLOCK` | none (no upper bound) | block >= 0, not below from | `GetLogsBackfillSource` |
| `DORI_BACKFILL_MAX_RANGE` | `10` | blocks per `eth_getLogs`, >= 1 | `GetLogsBackfillSource` |
| `DORI_BACKFILL_INTERVAL_MS` | `15000` | ms, >= 100 | `GetLogsBackfillSource` |
| `DORI_BACKFILL_CONFIRMATIONS` | `0` | blocks, >= 0 | `GetLogsBackfillSource` (upper = head - confirmations) |
| `DORI_SUBGRAPH_POLL_MS` | `5000` | ms, >= 100 | `SubgraphSource` |
| `DORI_SUBGRAPH_PAGE_SIZE` | `500` | entities, 1 to 1000 | `SubgraphSource` |
| `DORI_HOLD_MS` | `30000` | ms, >= 0 | `ReconcilerService` (via `recordObservation`: `next_action_at`) |
| `DORI_CANONICAL_MAX_ATTEMPTS` | `5` | attempts, >= 1 | `ReconcilerService` |
| `DORI_CANONICAL_BACKOFF_MS` | `2000` | ms, >= 0, doubles per attempt | `ReconcilerService` |
| `DORI_UNRESOLVED_RETRY_MS` | `60000` | ms, >= 100 | `ReconcilerService` |
| `DORI_SWEEP_MS` | `2000` | ms, >= 100 | `ReconcilerService` |

Fixed constants: sweep batch 100 keys and concurrency 8 ([reconciler.service.ts:23-24](reconciler.service.ts#L23-L24));
WebSocket `MAX_HELD` and `MAX_PENDING` 10000, `MAX_PAYLOAD` 4 MiB, `STOP_DRAIN_MS` 2000
([ws-jsonrpc.source.ts:13-17](sources/ws-jsonrpc.source.ts#L13-L17)); response size limit 32 MiB for RPC and
subgraph calls; counter snapshot logged every 60 s ([dori.service.ts:27](dori.service.ts#L27)).

---

## 10. Logging

The entry point writes **JSON lines on stdout** ([../entrypoints/json-logger.ts](../entrypoints/json-logger.ts),
[../entrypoints/dori-observer.ts](../entrypoints/dori-observer.ts)): one object per line with `ts` (ISO 8601)
and `event`. Every Nest log line is also JSON (`event: "log"`). URLs are reduced to scheme and host
(`redactUrl`, [dori.config.ts:229](dori.config.ts#L229)); no credential is printed. Examples below are real lines from a
smoke run unless marked.

**`config`**: once, after validation and before Nest boots. `config` is the effective configuration (the
`DoriConfig` fields), `gitCommit` is `GIT_COMMIT` (or `git rev-parse`, else `unknown`),
`eventKeyVersion` is `EVENT_KEY_DOMAIN`.

```json
{"ts":"2026-11-29T05:55:18.708Z","event":"config","service":"dori-observer","gitCommit":"2a4f738c","eventKeyVersion":"DORI-EVENT-v1","config":{"enabled":true,"q":2,"chainId":"11155111","contract":"0x5202ca1edcbb5a8869d27ae02b5ec41f7f37facf","topic0":"0xa7111a86c2f98a3baf7875ce595b4575567bb709a32769f65176d6e1cbed526e","proposalType":0,"sources":["ws","getlogs","subgraph"],"wsUrl":"ws://host.docker.internal:18545/…","rpcUrl":"http://host.docker.internal:18545/…","headRpcUrl":"http://host.docker.internal:18545/…","canonicalRpcUrl":"https://eth-sepolia.g.alchemy.com/…","subgraphUrl":"http://fincube-graph-node:8000/…","headPollMs":1000,"requestTimeoutMs":10000,"wsBoundByHead":true,"wsReconnectMinMs":1000,"wsReconnectMaxMs":30000,"wsStallMs":30000,"backfillFromBlock":8982308,"backfillToBlock":8983508,"backfillMaxRange":10,"backfillIntervalMs":2000,"backfillConfirmations":0,"subgraphPollMs":1000,"subgraphPageSize":500,"holdMs":30000,"canonicalMaxAttempts":5,"canonicalBackoffMs":2000,"unresolvedRetryMs":60000,"sweepMs":2000,"tracing":false}}
```

**`ready`**: after `DoriService.start()` succeeded.

```json
{"ts":"2026-11-29T05:55:18.739Z","event":"ready","q":2,"sources":["ws","getlogs","subgraph"]}
```

**`state_change`**: one per EventKey transition (type `StateChange`, [dori.types.ts](dori.types.ts)). `from` is
null for the first observation. Optional fields: `reason`, `via`, `q`, `source`, `sources`, `missingSources`.

```json
{"ts":"2026-11-29T05:55:19.763Z","event":"state_change","eventKey":"0x6fbdd8fe116993f0644a2fb0a40979fa9d582a72912b6c407f8e80a434cf51f3","from":null,"to":"OBSERVED","source":"ws"}
{"ts":"2026-11-29T05:55:19.781Z","event":"state_change","eventKey":"0x6fbdd8fe116993f0644a2fb0a40979fa9d582a72912b6c407f8e80a434cf51f3","from":"OBSERVED","to":"ADMITTED","via":"quorum","q":2,"sources":["subgraph","ws"],"missingSources":[]}
```

The other shapes, built from the `emit` calls in [reconciler.service.ts](reconciler.service.ts) (not captured in a
run; the key is only illustrative):

```json
{"ts":"…","event":"state_change","eventKey":"0x6fbdd8fe…51f3","from":"OBSERVED","to":"CONFLICT","reason":"digest_conflict","source":"getlogs"}
{"ts":"…","event":"state_change","eventKey":"0x6fbdd8fe…51f3","from":"OBSERVED","to":"CONFLICT","reason":"hold_expired"}
{"ts":"…","event":"state_change","eventKey":"0x6fbdd8fe…51f3","from":"CONFLICT","to":"ADMITTED","via":"canonical","q":2,"sources":["ws"],"missingSources":[]}
{"ts":"…","event":"state_change","eventKey":"0x6fbdd8fe…51f3","from":"CONFLICT","to":"REJECTED","reason":"log_missing"}
{"ts":"…","event":"state_change","eventKey":"0x6fbdd8fe…51f3","from":"OBSERVED","to":"REJECTED","reason":"removed","source":"ws"}
{"ts":"…","event":"state_change","eventKey":"0x6fbdd8fe…51f3","from":"ADMITTED","to":"ADMITTED","reason":"conflict_after_admit","source":"getlogs"}
```

**`log`**: every Nest log message (`level` is `info`, `warn`, `error`, `debug`, `verbose` or `fatal`).

```json
{"ts":"2026-11-29T05:35:42.614Z","event":"log","level":"info","context":"WsJsonRpcSource","message":"ws source stopped (ws://host.docker.internal:18545/…)"}
```

**`stopping`** and **`stopped`**: on `SIGTERM` or `SIGINT`. `stopped` carries the in-memory counters and the
exit code.

```json
{"ts":"2026-11-29T05:35:42.613Z","event":"stopping","reason":"SIGTERM"}
{"ts":"2026-11-29T05:35:42.616Z","event":"stopped","exitCode":0,"counters":{"observation{ws}":61,"observation{subgraph}":61,"admitted_quorum":61,"observation{getlogs}":61}}
```

**Failure lines**: `config_invalid` (then exit 2), `not_ready` (then exit 1), `error` (shutdown failure), `fatal`
(`kind` is `startup`, `uncaughtException` or `unhandledRejection`).

```json
{"ts":"2026-11-29T05:33:08.025Z","event":"config_invalid","errors":["DORI_TYPO is not a DORI setting","DORI_CHAIN_ID is required (decimal)"]}
```

(the real line lists every problem; two are shown.)

**Counters** (`InMemoryMetrics`, keys `name` or `name{source}`; a snapshot is logged every 60 s as a `log` line
`DORI counters {...}` and at `stopped`):

- Observations and admission: `observation`, `duplicate_observation`, `observation_after_rejected`,
  `removed_after_admit`, `admitted_quorum`, `admitted_canonical`, `conflict`, `conflict_after_admit`,
  `hold_expired`, `rejected_removed`, `rejected_canonical{reason}`.
- Canonical: `canonical_retry`, `canonical_unresolved`, `canonical_error`, `resolve_error`.
- Dropped input: `dropped_address_mismatch`, `dropped_chain_mismatch`, `dropped_filter_mismatch`,
  `dropped_malformed`, `ingest_after_stop`.
- Source health: `ws_disconnect`, `ws_stall`, `ws_subscribe_error`, `ws_held_overflow`,
  `ws_delivery_overflow`, `getlogs_error`, `getlogs_no_head`, `subgraph_error`, `subgraph_no_head`,
  `head_error`, `sink_error`, `ingest_error`, `sweep_error`.

---

## 11. Paper mapping

The paper text is not in this repository; the left column uses the names given in the design brief. "Status"
is judged against the code on this branch only.

| Paper element | Implementation (file, identifier) | Status | Notes |
|---|---|---|---|
| Eq. (5) EventKey | [event-key.ts:34-45](event-key.ts#L34-L45) `computeEventKey`, `EVENT_KEY_DOMAIN` = `"DORI-EVENT-v1"` | implemented | `keccak256(utf8("DORI-EVENT-v1") \|\| abi.encode(uint256 chainId, address contract, bytes32 txHash, uint256 logIndex))`; block-wide `logIndex`; section 5. |
| Eq. (6) evidence set | `dori_observations` rows per key (`source`, `digest`, `removed`, `payload`), `ObservationRow`, `listObservations`; digest [event-key.ts:54-67](event-key.ts#L54-L67) `computeDigest` | implemented | The set is the non-removed observations of the key; each is summarised by a digest of `blockNumber`, `txHash`, `logIndex`, `proposalId`, `proposalType`, `keccak256(data)`. |
| Eq. (7) Rec_q | [reconciler.service.ts:268-312](reconciler.service.ts#L268-L312) | implemented | `agreeing.size >= this.cfg.q` over **distinct sources** with one digest; `q` is `DORI_Q`, 1 to 3. |
| Eq. (8) Conf | [reconciler.service.ts:239-266](reconciler.service.ts#L239-L266) | implemented | Strict: any second distinct digest on the key, from any source (also the same source twice), moves it to `CONFLICT`. |
| Eq. (9) Admit: validity | normalisation and bounds ([normalize.ts](normalize.ts)), filter parity, address and chain guards (section 5) | partly | Structural and filter validity only. There is no check of the contract's event ABI beyond `topic0`, the topic count and `proposalType`. |
| Eq. (9) Admit: canonicality | `CanonicalResolverImpl` ([canonical.resolver.ts](canonical.resolver.ts)), `eth_getTransactionReceipt` on `DORI_CANONICAL_RPC_URL` | partly | Consulted **only** for `CONFLICT` keys (digest conflict, hold expiry). A key admitted by quorum is never checked against the canonical RPC. The check trusts the node's receipt; there is no block-hash or inclusion proof. |
| Eq. (9) Admit: finality | `DORI_BACKFILL_CONFIRMATIONS` in `GetLogsBackfillSource` ([getlogs-backfill.source.ts:161-164](sources/getlogs-backfill.source.ts#L161-L164)) | partly (approximation) | `upper = min(head - confirmations, DORI_BACKFILL_TO_BLOCK)`, default 0. It bounds only the `getlogs` source; `ws` and the subgraph deliver up to the head, and no admission waits for a depth. Not finality in the paper's sense. |
| Eq. (9) Admit: no conflict | `digests.size === 1` before `admit` ([reconciler.service.ts:268-296](reconciler.service.ts#L268-L296)); `admit` is a compare-and-set | implemented, with one deliberate exception | With `q = 1` the first observation admits and a later dissent only sets `conflict_after_admit` (section 7d): the admission is not withdrawn. |
| Eq. (10) state `OBS` | `OBSERVED` | implemented | Created by `recordObservation`. |
| Eq. (10) state `REC` | none persisted | partly | Reaching the quorum is evaluated in `ingestLocked` and goes directly to `ADMITTED`; there is no stored `REC` state. |
| Eq. (10) state `ADM` | `ADMITTED`, `dori_admissions` | implemented | `via` is `quorum` or `canonical`. |
| Eq. (10) state `PUB` | none | **not implemented** | Nothing is published: no AMQP, no outbox. |
| Eq. (10) state `CONFLICT` | `CONFLICT` | implemented | Left by canonical `found`, `absent`, or a late quorum; retried while `no_receipt` or `error`. |
| Eq. (10) state `REVERTED` | `REJECTED` with `reject_reason` | partly | `REJECTED` covers an unadmitted key whose log was `removed`, whose tx `reverted`, and also `log_missing`, `log_mismatch`, `out_of_scope`. An **admitted** key is never moved to `REVERTED` or anywhere else. |
| Eq. (11) FINAL invariant | see finality above | **not implemented** | No state or column records that an event is final. |
| Eq. (11) COMP invariant | none | **not implemented** | No compensation or revision records; no un-admitting after a reorg. |

Summary: implemented: Eq. (5), (6), (7), (8), the no-conflict part of (9), states `OBS`, `ADM`, `CONFLICT`.
Partly: validity, canonicality and finality of (9), states `REC` and `REVERTED`. Not implemented: state `PUB`,
the `FINAL` and `COMP` invariants of (11).

**Places where the code and the paper (as described in the brief) disagree or go beyond it**

1. **`q = 1`**: admission before any second source can disagree, then `conflict_after_admit`; the paper's Admit
   requires no conflict, which can only hold at admission time here.
2. **No `REC`, no `REVERTED` as states**; `REJECTED` is an implementation state that merges several outcomes.
3. **Canonicality is checked only for conflicts**, not for every admission.
4. **Finality is approximated** by an optional confirmation depth on one source.
5. **A removed log after admission is ignored** (no `REVERTED` after `ADM`, no `COMP`).
6. **`DORI_HOLD_MS`** (a key seen by fewer than `q` sources for too long goes to the canonical lookup) is an
   implementation mechanism for missed notifications; it is not among the equations listed in the brief.
7. **The admitted digest of a canonical admission can match no source** (`sources` can be empty).

---

## 12. Tests

Offline: `npx jest --testPathPattern 'src/dori/|src/entrypoints/'` (13 suites; 1 live suite skipped without
URLs). Use `src/dori/` as the pattern: a bare `dori` also matches the repository path.

| File | Covers |
|---|---|
| [event-key.spec.ts](event-key.spec.ts) | EventKey and digest: golden vectors, checksummed vs lowercase address, hex vs decimal numbers, each input changes the output, `evidenceOf` |
| [normalize.spec.ts](normalize.spec.ts) | hash, address, hex, quantity parsing; subgraph id decoding (little-endian); RPC log and subgraph entity normalisation; `decodeLogDataBytes` strictness; cross-source agreement on a real event (RPC 96-byte data vs subgraph 20-byte data, and that raw hashing would split them); storage bounds |
| [dori.module.spec.ts](dori.module.spec.ts) | `ConditionalModule` behaviour: with `DORI_ENABLED` unset, empty, `false` or `1` no provider resolves; the string form would load the module (why `isDoriEnabled` is a predicate); `AppModule` uses the predicate; enabled providers; start refused on bad configuration, missing tables or unreachable database; `loadDoriConfig` |
| [dori.env-schema.spec.ts](dori.env-schema.spec.ts) | `validateDoriEnv`: unknown names with suggestions, URL schemes, shapes, booleans, all problems at once; `describeConfig` prints no URL path; schema in step with `dori.config.ts` and `.env.example` |
| [reconciler.service.spec.ts](reconciler.service.spec.ts) | table-driven with fake timers and an in-memory store: quorum 2 and 3, hold expiry then canonical, digest conflict, canonical absent and retries with backoff, observation after admission, duplicates, redelivery after store failure, `q = 1` and `conflict_after_admit`, `missing_sources` and `covers`, dropped observations, removed logs, per-key serialisation, failures never escape, stop with flush, ingest after stop, state-change listener |
| [canonical.resolver.spec.ts](canonical.resolver.spec.ts) | `found`, `absent` (`reverted`, `log_missing`, `log_mismatch`, `out_of_scope`), `no_receipt`, `error`, malformed receipts |
| [head.service.spec.ts](head.service.spec.ts) | `fetchHead`, `onAdvance`, single flight, start and stop |
| [rpc.client.spec.ts](rpc.client.spec.ts) | JSON-RPC client against a local server: errors never contain the URL, whole-request deadline |
| [sources/ws-jsonrpc.source.spec.ts](sources/ws-jsonrpc.source.spec.ts) | subscription request, notifications, head bound, reconnect and gap, stall detection, stop, `covers`, hardening (against a local WebSocket server) |
| [sources/getlogs-backfill.source.spec.ts](sources/getlogs-backfill.source.spec.ts) | chunking by `DORI_BACKFILL_MAX_RANGE`, watermark, bounds, `requestScan` lowering, failures; with fake timers and against a local RPC server |
| [sources/subgraph.source.spec.ts](sources/subgraph.source.spec.ts) | `_meta` and head bound, pagination, filter, `covers`, failures |
| [../entrypoints/dori-observer.spec.ts](../entrypoints/dori-observer.spec.ts) | the real entry point as a child process: invalid configuration exits 2 with every problem named, `DORI_ENABLED` required, no secret printed |
| [../entrypoints/json-logger.spec.ts](../entrypoints/json-logger.spec.ts) | one JSON line per message, level and context mapping |
| [live-logindex.spec.ts](live-logindex.spec.ts) | **live**, skipped unless `DORI_LIVE_RPC_URL` (real Sepolia) and `DORI_LIVE_SUBGRAPH_URL` are set: for 10 real events the logIndex decoded from the subgraph id equals the one in `eth_getTransactionReceipt` and is block-wide, and the EventKey and digest of the receipt log and of the subgraph entity are equal |

Not in the jest suite:

- **Smoke run**: `npm run dori:observer:smoke` runs the container against a minimal replay server for 20 s and
  prints the state counts; it exercises the entry point, the repository, the migration and all three sources
  end to end (61 of 61 events admitted via `quorum`).
- **Repository and migration**: there are no committed tests for `DoriRepository` or the migration. They were
  verified during development with a scratch script against a scratch PostgreSQL database (not committed) and by
  the smoke run.

---

## 13. Known limitations and risks

- **`REJECTED` is terminal.** A log re-mined after a reorg with the same `txHash` and `logIndex` is ignored
  (`observation_after_rejected`). Admitted keys are never un-admitted, so a reorg after admission is invisible
  in the state (only in `dori_observations`).
- **No finality.** Admission by quorum does not wait for confirmations; `DORI_BACKFILL_CONFIRMATIONS` is 0 by default and
  affects only `getlogs`. Sources that share one node (for example `ws` and `getlogs` on the same provider)
  agree because they share a failure mode, not because they are independent.
- **Canonical lookup only for conflicts.** A key that two sources wrongly agree on is admitted without a
  canonical check.
- **`missing_sources` is a snapshot at admission time.** With `q = 1` that is usually every other source; use
  `dori_observations` for the final picture. The WebSocket keeps claiming coverage during a gap on purpose (a
  block it failed to deliver is a missed notification).
- **WebSocket overflow.** More than 10000 events held above the head drops the oldest (`ws_held_overflow`);
  more than 10000 pending deliveries drop new ones (`ws_delivery_overflow`). The other sources still supply them.
- **Watermarks are in memory.** A restart rescans from `DORI_BACKFILL_FROM_BLOCK`; correct but not free on a long
  range. The first `eth_getLogs` can wait one `DORI_BACKFILL_INTERVAL_MS` when the head is still before the range.
- **No per-key cap** on distinct digests or observations; a hostile source could grow the tables (payload is
  bounded to 64 KiB per observation).
- **A key stuck on `no_receipt` or `error` is retried forever** every `DORI_UNRESOLVED_RETRY_MS` once the attempts
  are used up; it is never dropped and stays `CONFLICT`.
- **Shared database.** The observer writes only `dori_*` tables but uses the audit-trail PostgreSQL instance; heavy
  runs add load there.
- **Dev command form.** The container runs TypeScript through ts-node (`transpile-only`, no type check at start);
  type safety comes from the build and the tests.
- **Persistence is untested in the repository** (section 12), and the `DORI_ENABLED=true` path inside the
  audit-trail service (as opposed to the observer container) is covered by unit tests only.
- **Existing issues not caused by this work:** two non-DORI specs fail on the base branch
  (`app.controller.spec.ts`, `transactions.service.spec.ts`); the first migration references enum types it never
  creates.

---

## 14. Operations

Running the observer as a container, the four npm commands and the experiment setup.

```bash
cd backend/audit-trail-service
npm run dori:observer:start -- /path/to/dori-observer.env   # docker compose --profile dori-eval up -d
npm run dori:observer:stop                                   # SIGTERM, flush, "stopped"
npm run dori:observer:reset                                  # truncate the three dori_* tables (observer stopped)
npm run dori:observer:smoke -- /path/to/dori-observer.env    # 20 s against a minimal replay server
docker stats dori_observer                                   # the observer's own CPU and memory
```

Typical settings for the dataset: `DORI_CHAIN_ID=11155111`, `DORI_PROPOSAL_TYPE=0`,
`DORI_BACKFILL_FROM_BLOCK=8982308`, `DORI_BACKFILL_TO_BLOCK=9010600` (the subgraph's `endBlock`; it reports
`_meta` 9010608 once done), `DORI_BACKFILL_MAX_RANGE=10` on Alchemy's free tier. Keep
`DORI_CANONICAL_RPC_URL` on the real Sepolia RPC and `DORI_SUBGRAPH_URL` on the local graph-node
(`web3/subgraph`). The replay server must implement:

| Variable | Replay server must implement |
|---|---|
| `DORI_WS_URL` | `eth_subscribe("logs", {address, topics})` returning a subscription id, then `eth_subscription` notifications |
| `DORI_RPC_URL` | `eth_getLogs` |
| `DORI_HEAD_RPC_URL` | `eth_blockNumber` (the simulated head) |

Run `DORI_Q=1`, `2` and `3` with the same replay to compare admission latency and false admissions. Drop or
corrupt notifications in the replay server to create missed notifications and source disagreement. Recovery
time of a key is `admitted_at - first_observed_at`; WebSocket logs carry no timestamp, so for the time from the
event itself use the replay server's emit time. Migration: `npm run typeorm:migrate`. Decision record:
[ADR 0001](../../../../docs/adr/0001-dori-observer-mode.md).
