import { Module } from '@nestjs/common';
import { loadDoriConfig } from './dori.config';
import { DoriRepository } from './dori.repository';
import { DoriService } from './dori.service';
import { DORI_CONFIG } from './dori.tokens';

/**
 * DORI observer. A plain module: it is switched on by the importer, not by
 * itself.
 *
 * - In the audit-trail service, AppModule imports it through
 *   `ConditionalModule.registerWhen(DoriModule, isDoriEnabled)`. With
 *   DORI_ENABLED unset or false the module and its providers are never
 *   instantiated: no configuration is parsed, no connection or timer exists.
 * - In the observer entry point (src/entrypoints/dori-observer.ts) it is
 *   imported directly next to the database connection.
 *
 * It provides three things only: the parsed configuration, the raw-SQL
 * repository (it uses the application's existing DataSource, no TypeORM
 * entities) and the DoriService composition root.
 *
 * Deliberately NOT imported: TransactionUpdateModule, RabbitMQ, the schedule
 * module. The observer publishes nothing and shares no timers with the
 * existing listener and cron jobs.
 */
@Module({
  providers: [
    // Read when the module is instantiated, i.e. after ConfigModule has
    // loaded .env into process.env.
    { provide: DORI_CONFIG, useFactory: () => loadDoriConfig(process.env) },
    DoriRepository,
    DoriService,
  ],
})
export class DoriModule {}
