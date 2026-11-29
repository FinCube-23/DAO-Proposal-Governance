import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import {
  AdmissionRow,
  DoriStore,
  EventPatch,
  EventRow,
  ObservationRow,
} from './dori.store';
import { EventState, NormalizedEvent } from './dori.types';

/**
 * Raw-SQL implementation of DoriStore. Tables are created by the migration
 * db/migrations/*-migrations.ts (dori_events, dori_observations,
 * dori_admissions). Every value goes through a query parameter.
 */

const EVENT_COLUMNS = `"event_key", "chain_id", "contract", "tx_hash", "log_index", "block_number", "proposal_id", "proposal_type", "state", "canonical_digest", "reject_reason", "attempts", "next_action_at", "first_seen_at", "conflict_at", "updated_at"`;

const SQL = {
  insertEvent: `INSERT INTO "dori_events"
    ("event_key", "chain_id", "contract", "tx_hash", "log_index", "block_number", "proposal_id", "proposal_type", "state", "attempts", "next_action_at", "first_seen_at", "updated_at")
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'OBSERVED', 0, $9, $10, $10)
    ON CONFLICT ("event_key") DO NOTHING`,
  insertObservation: `INSERT INTO "dori_observations"
    ("event_key", "source", "digest", "removed", "block_number", "observed_at", "payload")
    VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)
    ON CONFLICT ON CONSTRAINT "UQ_dori_observations_key_source_digest_removed" DO NOTHING
    RETURNING "id"`,
  getEvent: `SELECT ${EVENT_COLUMNS} FROM "dori_events" WHERE "event_key" = $1`,
  listObservations: `SELECT "event_key", "source", "digest", "removed", "block_number", "observed_at"
    FROM "dori_observations" WHERE "event_key" = $1 ORDER BY "id" ASC`,
  getAdmission: `SELECT "event_key", "digest", "via", "q", "sources", "missing_sources", "conflict_after_admit", "canonical_result", "first_observed_at", "conflict_at", "admitted_at"
    FROM "dori_admissions" WHERE "event_key" = $1`,
  markAdmitted: `UPDATE "dori_events" SET
      "state" = 'ADMITTED',
      "next_action_at" = NULL,
      "canonical_digest" = CASE WHEN $4 THEN $5 ELSE "canonical_digest" END,
      "updated_at" = $3
    WHERE "event_key" = $1 AND "state" = ANY($2)
    RETURNING "event_key"`,
  insertAdmission: `INSERT INTO "dori_admissions"
    ("event_key", "digest", "via", "q", "sources", "missing_sources", "conflict_after_admit", "canonical_result", "first_observed_at", "conflict_at", "admitted_at")
    VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7, $8::jsonb, $9, $10, $11)`,
  flagConflictAfterAdmit: `UPDATE "dori_admissions"
    SET "conflict_after_admit" = true, "conflict_at" = COALESCE("conflict_at", $2)
    WHERE "event_key" = $1`,
  dueEvents: `SELECT ${EVENT_COLUMNS} FROM "dori_events"
    WHERE "state" IN ('OBSERVED', 'CONFLICT') AND "next_action_at" IS NOT NULL AND "next_action_at" <= $1
    ORDER BY "next_action_at" ASC LIMIT $2`,
};

/** EventPatch key -> column name. The only columns transition() may set. */
const PATCH_COLUMNS: ReadonlyArray<[keyof EventPatch, string]> = [
  ['state', 'state'],
  ['canonicalDigest', 'canonical_digest'],
  ['rejectReason', 'reject_reason'],
  ['attempts', 'attempts'],
  ['nextActionAt', 'next_action_at'],
  ['conflictAt', 'conflict_at'],
];

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

@Injectable()
export class DoriRepository implements DoriStore {
  constructor(private readonly dataSource: DataSource) {}

  async recordObservation(
    event: NormalizedEvent,
    eventKey: string,
    digest: string,
    now: Date,
    holdMs: number,
  ): Promise<{ inserted: boolean }> {
    const nextActionAt = new Date(now.getTime() + holdMs);
    return this.dataSource.transaction(async (em) => {
      await em.query(SQL.insertEvent, [
        eventKey,
        event.chainId,
        event.contract,
        event.txHash,
        event.logIndex,
        event.blockNumber,
        event.proposalId,
        event.proposalType,
        nextActionAt,
        now,
      ]);
      const rows: Row[] = await em.query(SQL.insertObservation, [
        eventKey,
        event.source,
        digest,
        event.removed,
        event.blockNumber,
        now,
        JSON.stringify(event),
      ]);
      return { inserted: Array.isArray(rows) && rows.length > 0 };
    });
  }

  async getEvent(eventKey: string): Promise<EventRow | null> {
    const rows: Row[] = await this.dataSource.query(SQL.getEvent, [eventKey]);
    return rows.length > 0 ? this.toEventRow(rows[0]) : null;
  }

  async listObservations(eventKey: string): Promise<ObservationRow[]> {
    const rows: Row[] = await this.dataSource.query(SQL.listObservations, [
      eventKey,
    ]);
    return rows.map((r) => ({
      eventKey: r.event_key,
      source: r.source,
      digest: r.digest,
      removed: r.removed,
      blockNumber: Number(r.block_number),
      observedAt: r.observed_at,
    }));
  }

  async getAdmission(eventKey: string): Promise<AdmissionRow | null> {
    const rows: Row[] = await this.dataSource.query(SQL.getAdmission, [
      eventKey,
    ]);
    if (rows.length === 0) return null;
    const r = rows[0];
    return {
      eventKey: r.event_key,
      digest: r.digest,
      via: r.via,
      q: Number(r.q),
      sources: r.sources,
      missingSources: r.missing_sources,
      conflictAfterAdmit: r.conflict_after_admit,
      canonicalResult: r.canonical_result ?? null,
      firstObservedAt: r.first_observed_at,
      conflictAt: r.conflict_at ?? null,
      admittedAt: r.admitted_at,
    };
  }

  async transition(
    eventKey: string,
    from: EventState[],
    patch: EventPatch,
    now: Date,
  ): Promise<boolean> {
    // $1 = event_key, $2 = allowed states, $3 = updated_at; patch values follow.
    const params: unknown[] = [eventKey, from, now];
    const sets: string[] = [];
    for (const [key, column] of PATCH_COLUMNS) {
      const value = patch[key];
      if (value === undefined) continue;
      params.push(value);
      sets.push(`"${column}" = $${params.length}`);
    }
    sets.push(`"updated_at" = $3`);
    const sql = `UPDATE "dori_events" SET ${sets.join(', ')}
      WHERE "event_key" = $1 AND "state" = ANY($2) RETURNING "event_key"`;
    const rows = await this.dataSource.query(sql, params);
    return this.returnedRows(rows) > 0;
  }

  async admit(
    eventKey: string,
    from: EventState[],
    admission: AdmissionRow,
  ): Promise<boolean> {
    return this.dataSource.transaction(async (em) => {
      const updated = await em.query(SQL.markAdmitted, [
        eventKey,
        from,
        admission.admittedAt,
        admission.via === 'canonical',
        admission.digest,
      ]);
      if (this.returnedRows(updated) === 0) return false;
      await em.query(SQL.insertAdmission, [
        eventKey,
        admission.digest,
        admission.via,
        admission.q,
        JSON.stringify(admission.sources),
        JSON.stringify(admission.missingSources),
        admission.conflictAfterAdmit,
        admission.canonicalResult === null ||
        admission.canonicalResult === undefined
          ? null
          : JSON.stringify(admission.canonicalResult),
        admission.firstObservedAt,
        admission.conflictAt ?? null,
        admission.admittedAt,
      ]);
      return true;
    });
  }

  async flagConflictAfterAdmit(eventKey: string, now: Date): Promise<void> {
    await this.dataSource.query(SQL.flagConflictAfterAdmit, [eventKey, now]);
  }

  async dueEvents(now: Date, limit: number): Promise<EventRow[]> {
    const rows: Row[] = await this.dataSource.query(SQL.dueEvents, [
      now,
      limit,
    ]);
    return rows.map((r) => this.toEventRow(r));
  }

  /**
   * Number of rows an `UPDATE ... RETURNING` produced. TypeORM's postgres
   * driver returns `[rows, rowCount]` for UPDATE and DELETE, and a plain row
   * array for SELECT and INSERT; both shapes are accepted (a plain row array
   * never has an array as its first element).
   */
  private returnedRows(result: unknown): number {
    if (!Array.isArray(result)) return 0;
    if (
      result.length === 2 &&
      Array.isArray(result[0]) &&
      typeof result[1] === 'number'
    ) {
      return result[0].length;
    }
    return result.length;
  }

  private toEventRow(r: Row): EventRow {
    return {
      eventKey: r.event_key,
      chainId: r.chain_id,
      contract: r.contract,
      txHash: r.tx_hash,
      logIndex: Number(r.log_index),
      blockNumber: Number(r.block_number),
      proposalId: String(r.proposal_id),
      proposalType: Number(r.proposal_type),
      state: r.state,
      canonicalDigest: r.canonical_digest ?? null,
      rejectReason: r.reject_reason ?? null,
      attempts: Number(r.attempts),
      nextActionAt: r.next_action_at ?? null,
      firstSeenAt: r.first_seen_at,
      conflictAt: r.conflict_at ?? null,
      updatedAt: r.updated_at,
    };
  }
}
