import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * DORI observer storage: dori_events, dori_observations, dori_admissions.
 * Standalone: no dependency on other tables or on PG enum types.
 */
export class Migrations1795875514931 implements MigrationInterface {
  name = 'Migrations1795875514931';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE "dori_events" (
        "event_key" character varying(66) NOT NULL,
        "chain_id" character varying(78) NOT NULL,
        "contract" character varying(42) NOT NULL,
        "tx_hash" character varying(66) NOT NULL,
        "log_index" integer NOT NULL,
        "block_number" bigint NOT NULL,
        "proposal_id" numeric(78,0) NOT NULL,
        "proposal_type" integer NOT NULL,
        "state" character varying(16) NOT NULL,
        "canonical_digest" character varying(66),
        "reject_reason" character varying(32),
        "attempts" integer NOT NULL DEFAULT 0,
        "next_action_at" TIMESTAMP WITH TIME ZONE,
        "first_seen_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "conflict_at" TIMESTAMP WITH TIME ZONE,
        "updated_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_dori_events" PRIMARY KEY ("event_key"),
        CONSTRAINT "CK_dori_events_state" CHECK ("state" IN ('OBSERVED', 'ADMITTED', 'CONFLICT', 'REJECTED'))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX "IDX_dori_events_due" ON "dori_events" ("next_action_at")
      WHERE "state" IN ('OBSERVED', 'CONFLICT') AND "next_action_at" IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE "dori_observations" (
        "id" BIGSERIAL NOT NULL,
        "event_key" character varying(66) NOT NULL,
        "source" character varying(16) NOT NULL,
        "digest" character varying(66) NOT NULL,
        "removed" boolean NOT NULL DEFAULT false,
        "block_number" bigint NOT NULL,
        "observed_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "payload" jsonb NOT NULL,
        CONSTRAINT "PK_dori_observations" PRIMARY KEY ("id"),
        CONSTRAINT "CK_dori_observations_source" CHECK ("source" IN ('ws', 'getlogs', 'subgraph')),
        CONSTRAINT "UQ_dori_observations_key_source_digest_removed" UNIQUE ("event_key", "source", "digest", "removed"),
        CONSTRAINT "FK_dori_observations_event" FOREIGN KEY ("event_key") REFERENCES "dori_events"("event_key")
      )
    `);
    await queryRunner.query(
      `CREATE INDEX "IDX_dori_observations_event" ON "dori_observations" ("event_key")`,
    );

    await queryRunner.query(`
      CREATE TABLE "dori_admissions" (
        "id" BIGSERIAL NOT NULL,
        "event_key" character varying(66) NOT NULL,
        "digest" character varying(66) NOT NULL,
        "via" character varying(16) NOT NULL,
        "q" smallint NOT NULL,
        "sources" jsonb NOT NULL,
        "missing_sources" jsonb NOT NULL,
        "conflict_after_admit" boolean NOT NULL DEFAULT false,
        "canonical_result" jsonb,
        "first_observed_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        "conflict_at" TIMESTAMP WITH TIME ZONE,
        "admitted_at" TIMESTAMP WITH TIME ZONE NOT NULL,
        CONSTRAINT "PK_dori_admissions" PRIMARY KEY ("id"),
        CONSTRAINT "UQ_dori_admissions_event" UNIQUE ("event_key"),
        CONSTRAINT "CK_dori_admissions_via" CHECK ("via" IN ('quorum', 'canonical')),
        CONSTRAINT "CK_dori_admissions_q" CHECK ("q" BETWEEN 1 AND 3),
        CONSTRAINT "FK_dori_admissions_event" FOREIGN KEY ("event_key") REFERENCES "dori_events"("event_key")
      )
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // DROP TABLE removes the secondary indexes and constraints with it.
    await queryRunner.query(`DROP TABLE IF EXISTS "dori_admissions"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "dori_observations"`);
    await queryRunner.query(`DROP TABLE IF EXISTS "dori_events"`);
  }
}
