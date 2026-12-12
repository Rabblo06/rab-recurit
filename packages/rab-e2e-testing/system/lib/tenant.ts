import type { Tenant } from './state';

const IDENT = /^[a-z_][a-z0-9_]*$/;

/**
 * Where a tenant's business rows live, for the superuser evidence queries: its own workspace schema, in both modes since
 * Part C4 (one schema per workspace is the only mode). Always pair it with `scope(t)`.
 */
export function tbl(t: Tenant, table: string): string {
  if (!IDENT.test(table)) throw new Error(`e2e: bad table name ${table}`);
  if (!t.schema || !IDENT.test(t.schema)) throw new Error('e2e: tenant has no workspace schema in its state');
  return `${t.schema}.${table}`;
}

/**
 * The SQL predicate that keeps a `tbl(t, …)` query to tenant `t`: nothing extra, its own schema holds only its rows. (Part
 * C4 removed the HWS-off branch that scoped the shared `core` table by organisation.)
 */
export function scope(_t: Tenant): string {
  return 'true';
}
