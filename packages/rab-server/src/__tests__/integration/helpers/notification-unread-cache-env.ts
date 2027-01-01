/**
 * Side-effect module: import it FIRST in a spec (before AppModule — ConfigModule validates the environment when it is
 * first loaded). Turns the Step 9 unread-badge cache ON (NOTIFICATION_UNREAD_CACHE_ENABLED; the default is on since 1 Jan 2027, this makes it explicit).
 */
process.env.NOTIFICATION_UNREAD_CACHE_ENABLED = 'true';

export {};
