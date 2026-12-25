/**
 * The complete set of nodes the logic-function language has. The interpreter switches over `Expression['type']`
 * exhaustively; a construct with no node here cannot be expressed, so it cannot run.
 */

export interface Position {
  line: number;
  column: number;
}

export type ParameterType = 'string' | 'number' | 'boolean' | 'object' | 'array';

/** One declared input field (`params: { hours: number; note?: string }`). Drives input validation and AI tool schemas. */
export interface ParameterSpec {
  name: string;
  type: ParameterType;
  required: boolean;
  description: string;
}

export type BinaryOperator = '+' | '-' | '*' | '/' | '%' | '===' | '!==' | '<' | '>' | '<=' | '>=';
export type LogicalOperator = '&&' | '||' | '??';
export type UnaryOperator = '!' | '-';

interface NodeBase {
  pos: Position;
}

export interface StringLiteral extends NodeBase {
  type: 'String';
  value: string;
}
export interface NumberLiteral extends NodeBase {
  type: 'Number';
  value: number;
}
export interface BooleanLiteral extends NodeBase {
  type: 'Boolean';
  value: boolean;
}
export interface NullLiteral extends NodeBase {
  type: 'Null';
}
export interface Identifier extends NodeBase {
  type: 'Identifier';
  name: string;
}
/** `a.b`, `a?.b` and `a[expr]`. `property` is a fixed name, or `computed` holds the key expression. */
export interface Member extends NodeBase {
  type: 'Member';
  object: Expression;
  property: string | null;
  computed: Expression | null;
}
export interface ObjectLiteral extends NodeBase {
  type: 'Object';
  entries: ReadonlyArray<{ key: string; value: Expression }>;
}
export interface ArrayLiteral extends NodeBase {
  type: 'Array';
  elements: readonly Expression[];
}
/** `quasis.length === expressions.length + 1`. */
export interface Template extends NodeBase {
  type: 'Template';
  quasis: readonly string[];
  expressions: readonly Expression[];
}
export interface Conditional extends NodeBase {
  type: 'Conditional';
  test: Expression;
  consequent: Expression;
  alternate: Expression;
}
export interface Binary extends NodeBase {
  type: 'Binary';
  operator: BinaryOperator;
  left: Expression;
  right: Expression;
}
export interface Logical extends NodeBase {
  type: 'Logical';
  operator: LogicalOperator;
  left: Expression;
  right: Expression;
}
export interface Unary extends NodeBase {
  type: 'Unary';
  operator: UnaryOperator;
  argument: Expression;
}
/** `crewflow.read("<lookup>", arg?)`: the only call that exists. `await` around it is accepted and has no node. */
export interface Read extends NodeBase {
  type: 'Read';
  lookup: string;
  argument: Expression | null;
}

export type Expression =
  | StringLiteral
  | NumberLiteral
  | BooleanLiteral
  | NullLiteral
  | Identifier
  | Member
  | ObjectLiteral
  | ArrayLiteral
  | Template
  | Conditional
  | Binary
  | Logical
  | Unary
  | Read;

/** `const name = expr;` or `const { a, b: alias } = expr;` (`key` null for the plain form). */
export interface ConstBinding {
  pos: Position;
  bindings: ReadonlyArray<{ name: string; key: string | null }>;
  init: Expression;
}

export interface Program {
  type: 'Program';
  /** The single parameter's name, or null when `main` takes none. */
  paramName: string | null;
  parameters: readonly ParameterSpec[];
  /** The lookup named by the one `crewflow.read` call, or null. Known statically, before any run. */
  readLookup: string | null;
  statements: readonly ConstBinding[];
  result: Expression;
  /** Expression nodes counted against `Limits.maxAstNodes`. */
  nodeCount: number;
}
