/**
 * Side-effect module: import it FIRST in a spec (before AppModule — ConfigModule validates and freezes the environment
 * when it is first loaded). Sets the emergency off for the core entity cache (CORE_ENTITY_CACHE_ENABLED; the default is
 * on since 1 Jan 2027).
 */
process.env.CORE_ENTITY_CACHE_ENABLED = 'false';

export {};
