import { LoadedDoriConfig } from './dori.config';

/** Injection token for the parsed DORI configuration (config plus parse errors). */
export const DORI_CONFIG = 'DORI_CONFIG';

export type DoriConfigProvider = LoadedDoriConfig;

/**
 * Optional injection token for a StateChangeListener. The observer entry
 * point provides it (globally); the audit-trail service does not.
 */
export const DORI_STATE_LISTENER = 'DORI_STATE_LISTENER';
