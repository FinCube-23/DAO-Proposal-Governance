import { LoadedDoriConfig } from './dori.config';

/** Injection token for the parsed DORI configuration (config plus parse errors). */
export const DORI_CONFIG = 'DORI_CONFIG';

export type DoriConfigProvider = LoadedDoriConfig;
