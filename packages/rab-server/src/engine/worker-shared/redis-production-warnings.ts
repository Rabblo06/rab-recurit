/**
 * The Worker's entry point for the production Redis boot warnings (owner decision 5d: a private Redis without a password,
 * or with one shorter than 32 characters, warns at start-up). Re-exported from the declared worker surface so the Worker
 * does not deep-import env.validation (tools/check-import-boundaries.cjs, rule worker-deep-import). No logic lives here.
 */
export { redisProductionWarnings } from '../core-modules/environment/env.validation';
