/**
 * One row of `core.logic_function` as node-postgres returns it (LogicFunctionSchema1786724600000). Not a TypeORM entity on
 * purpose: every statement is explicit, parameterised SQL in LogicFunctionRepository (no ORM save/merge can mass-assign a
 * column), and the table stays out of the entity metadata the rest of the server loads.
 */
export interface LogicFunctionRow {
  id: string;
  organisation_id: string;
  workspace_id: string;
  owner_user_id: string;
  version: number | string;
  name: string;
  description: string;
  timeout_seconds: number | string;
  mode: string;
  source: string;
  guided: unknown;
  triggers: unknown;
  ai_tool_enabled: boolean;
  ai_parameters: unknown;
  created_at: Date | string;
  updated_at: Date | string;
  deleted_at: Date | string | null;
}
