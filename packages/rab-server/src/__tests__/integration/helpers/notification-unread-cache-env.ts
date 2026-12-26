/**
 * Side-effect module: import it FIRST in a spec (before AppModule — ConfigModule validates the environment when it is
 * first loaded). Turns the Step 9 unread-badge cache ON (NOTIFICATION_UNREAD_CACHE_ENABLED, default off).
 */
process.env.NOTIFICATION_UNREAD_CACHE_ENABLED = 'true';

export {};
