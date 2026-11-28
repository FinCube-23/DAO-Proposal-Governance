import { DynamicModule, Module } from '@nestjs/common';
import { loadDoriConfig } from './dori.config';
import { DoriRepository } from './dori.repository';
import { DoriService } from './dori.service';
import { DORI_CONFIG } from './dori.tokens';

/**
 * DORI observer. `register()` returns an EMPTY module (no providers, nothing
 * imported, no connections, no timers) unless DORI_ENABLED is exactly "true".
 * When enabled it registers three providers only: the parsed configuration,
 * the raw-SQL repository (which uses the application's existing DataSource,
 * no TypeORM entities) and the DoriService composition root.
 *
 * Deliberately NOT imported: TransactionUpdateModule, RabbitMQ, the schedule
 * module. The observer publishes nothing and shares no timers with the
 * existing listener and cron jobs.
 */
@Module({})
export class DoriModule {
  static register(
    env: Record<string, string | undefined> = process.env,
  ): DynamicModule {
    const loaded = loadDoriConfig(env);
    if (!loaded.config.enabled) {
      return { module: DoriModule };
    }
    return {
      module: DoriModule,
      providers: [
        { provide: DORI_CONFIG, useValue: loaded },
        DoriRepository,
        DoriService,
      ],
    };
  }
}
