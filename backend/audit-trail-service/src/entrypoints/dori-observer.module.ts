import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from '../database/database.module';
import { DoriModule } from '../dori/dori.module';
import { DORI_STATE_LISTENER } from '../dori/dori.tokens';
import { StateChangeListener } from '../dori/dori.types';

/**
 * Makes the observer's state-change listener visible to DoriService (an
 * optional dependency of a module that does not import this one).
 */
export function stateListenerModule(listener: StateChangeListener) {
  @Global()
  @Module({
    providers: [{ provide: DORI_STATE_LISTENER, useValue: listener }],
    exports: [DORI_STATE_LISTENER],
  })
  class DoriStateListenerModule {}
  return DoriStateListenerModule;
}

/**
 * The whole application of the observer process: configuration, the database
 * connection and DoriModule. No HTTP server, no AMQP, no schedulers, none of
 * the audit-trail business modules.
 */
export function createObserverModule(listener: StateChangeListener) {
  @Module({
    imports: [
      ConfigModule.forRoot({ isGlobal: true, envFilePath: '.env' }),
      DatabaseModule,
      stateListenerModule(listener),
      DoriModule,
    ],
  })
  class DoriObserverModule {}
  return DoriObserverModule;
}
