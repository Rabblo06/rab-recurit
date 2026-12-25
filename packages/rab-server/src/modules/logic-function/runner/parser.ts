import type { ConstBinding, Expression, ParameterSpec, ParameterType, Position, Program } from './ast';
import { fail, quote } from './errors';
import { formatCount, utf8Length } from './limits';
import type { Limits } from './runner.contract';
import { tokenize, type Token } from './tokenizer';
import { FORBIDDEN_KEYS } from './values';

/** The name the one permitted call hangs off. It can never be declared. */
const CREWFLOW = 'crewflow';
/** Lookup names follow the AI tool name pattern. */
const LOOKUP_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const RESERVED = new Set([
  'await',
  'break',
  'case',
  'catch',
  'class',
  'const',
  'continue',
  'debugger',
  'default',
  'delete',
  'do',
  'else',
  'enum',
  'export',
  'extends',
  'false',
  'finally',
  'for',
  'function',
  'if',
  'implements',
  'import',
  'in',
  'instanceof',
  'interface',
  'let',
  'new',
  'null',
  'package',
  'private',
  'protected',
  'public',
  'return',
  'static',
  'super',
  'switch',
  'this',
  'throw',
  'true',
  'try',
  'typeof',
  'var',
  'void',
  'while',
  'with',
  'yield',
]);

const STATEMENT_KEYWORDS: Record<string, string> = {
  let: '“let” is not supported. Use const variables followed by a return statement.',
  var: '“var” is not supported. Use const variables followed by a return statement.',
  if: '“if” statements are not supported. Use a conditional expression (a ? b : c).',
  else: '“else” is not supported. Use a conditional expression (a ? b : c).',
  for: 'Loops are not supported.',
  while: 'Loops are not supported.',
  do: 'Loops are not supported.',
  switch: '“switch” is not supported. Use a conditional expression (a ? b : c).',
  try: '“try” is not supported.',
  throw: '“throw” is not supported.',
  function: 'Functions inside main are not supported.',
  class: 'Classes are not supported.',
  import: 'Imports are not supported.',
  export: 'Export main only once.',
};

const UNSUPPORTED_PUNCT: Record<string, string> = {
  '==': 'Use === instead of ==.',
  '!=': 'Use !== instead of !=.',
  '**': 'The ** operator is not supported. Multiply instead.',
  '++': 'Increment and decrement (++, --) are not supported.',
  '--': 'Increment and decrement (++, --) are not supported.',
  '&': 'Bitwise operators are not supported.',
  '|': 'Bitwise operators are not supported.',
  '^': 'Bitwise operators are not supported.',
  '~': 'Bitwise operators are not supported.',
  '<<': 'Bitwise operators are not supported.',
  '>>': 'Bitwise operators are not supported.',
  '>>>': 'Bitwise operators are not supported.',
  '=': 'Assignment is not supported. Use a new const instead.',
  '+=': 'Assignment is not supported. Use a new const instead.',
  '-=': 'Assignment is not supported. Use a new const instead.',
  '*=': 'Assignment is not supported. Use a new const instead.',
  '/=': 'Assignment is not supported. Use a new const instead.',
  '%=': 'Assignment is not supported. Use a new const instead.',
  '**=': 'Assignment is not supported. Use a new const instead.',
  '&=': 'Assignment is not supported. Use a new const instead.',
  '|=': 'Assignment is not supported. Use a new const instead.',
  '^=': 'Assignment is not supported. Use a new const instead.',
  '<<=': 'Assignment is not supported. Use a new const instead.',
  '>>=': 'Assignment is not supported. Use a new const instead.',
  '>>>=': 'Assignment is not supported. Use a new const instead.',
  '&&=': 'Assignment is not supported. Use a new const instead.',
  '||=': 'Assignment is not supported. Use a new const instead.',
  '??=': 'Assignment is not supported. Use a new const instead.',
  '...': 'Spread (...) is not supported. List each field.',
  '=>': 'Functions inside main are not supported.',
  '@': 'Decorators are not supported.',
  '#': 'Private names are not supported.',
};

const UNSUPPORTED_NAMES: Record<string, string> = {
  in: 'The “in” operator is not supported.',
  instanceof: 'The “instanceof” operator is not supported.',
  as: 'Type assertions (as) are not supported.',
  satisfies: 'Type assertions (satisfies) are not supported.',
  typeof: 'The “typeof” operator is not supported.',
  void: 'The “void” operator is not supported.',
  delete: 'The “delete” operator is not supported.',
  new: '“new” is not supported.',
  this: '“this” is not supported. Use the input parameter.',
  super: '“super” is not supported.',
  yield: '“yield” is not supported.',
  import: 'Imports are not supported.',
  function: 'Functions inside main are not supported.',
  class: 'Classes are not supported.',
};

const SIGNATURE = 'Export one main function with a single input object.';
const ONE_PARAM = 'Use a single parameter such as params.';
const FIELD_TYPES = 'Use string, number, boolean, object or an array.';
const NAMED_FIELDS = 'Use named fields.';

type TypeShape = { kind: 'keyword'; name: string } | { kind: 'literal'; members: ParameterSpec[] } | { kind: 'array' } | { kind: 'other' };

class Parser {
  private tokens: Token[];
  private k = 0;
  private nodes = 0;
  private depth = 0;
  private readonly heights = new WeakMap<Expression, number>();
  private readonly declared = new Set<string>();
  private readLookup: string | null = null;

  constructor(
    tokens: Token[],
    private readonly limits: Limits,
  ) {
    this.tokens = tokens;
  }

  // ---- token helpers -------------------------------------------------------------------------------------------

  private peek(offset = 0): Token {
    return this.tokens[Math.min(this.k + offset, this.tokens.length - 1)];
  }

  private next(): Token {
    const token = this.tokens[this.k];
    if (this.k < this.tokens.length - 1) this.k++;
    return token;
  }

  private isP(value: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'punct' && t.value === value;
  }

  private isN(value: string, offset = 0): boolean {
    const t = this.peek(offset);
    return t.kind === 'name' && t.value === value;
  }

  private eatP(value: string): boolean {
    if (!this.isP(value)) return false;
    this.next();
    return true;
  }

  private expectP(value: string, hint?: string): Token {
    if (!this.isP(value)) this.unexpected(this.peek(), hint ?? `Expected ${quote(value)}.`);
    return this.next();
  }

  /** Fails on `token`, naming the unsupported construct when it is one. */
  private unexpected(token: Token, hint?: string): never {
    const at = token.pos;
    if (token.kind === 'eof') fail('SYNTAX_ERROR', 'The function ends too early. Check for a missing bracket or value.', at);
    if (token.kind === 'punct') {
      if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_PUNCT, token.value)) fail('UNSUPPORTED_SYNTAX', UNSUPPORTED_PUNCT[token.value], at);
      if (token.value === '(') fail('UNSUPPORTED_SYNTAX', 'Only crewflow.read(...) can be called.', at);
      fail('SYNTAX_ERROR', hint ?? `Unexpected ${quote(token.value)}.`, at);
    }
    if (token.kind === 'name' && Object.prototype.hasOwnProperty.call(UNSUPPORTED_NAMES, token.value)) {
      fail('UNSUPPORTED_SYNTAX', UNSUPPORTED_NAMES[token.value], at);
    }
    if (token.kind === 'template') fail('UNSUPPORTED_SYNTAX', 'Tagged templates are not supported.', at);
    fail('SYNTAX_ERROR', hint ?? 'Unexpected value. Check for a missing operator or comma.', at);
  }

  private enter(pos: Position): void {
    if (++this.depth > this.limits.maxAstDepth) fail('TOO_DEEP', 'Nest fewer expressions inside each other.', pos);
  }

  private leave(): void {
    this.depth--;
  }

  private count(pos: Position): void {
    if (++this.nodes > this.limits.maxAstNodes) {
      fail('TOO_COMPLEX', `Use a shorter function: at most ${formatCount(this.limits.maxAstNodes)} expression parts.`, pos);
    }
  }

  /** Registers a new node: counts it and checks the tree height. */
  private mk<T extends Expression>(node: T, children: readonly (Expression | null)[] = []): T {
    this.count(node.pos);
    let height = 1;
    for (const child of children) if (child) height = Math.max(height, (this.heights.get(child) ?? 1) + 1);
    if (height > this.limits.maxAstDepth) fail('TOO_DEEP', 'Nest fewer expressions inside each other.', node.pos);
    this.heights.set(node, height);
    return node;
  }

  private checkKey(key: string, pos: Position): void {
    if (FORBIDDEN_KEYS.has(key)) fail('FORBIDDEN_PROPERTY', `The field name ${quote(key)} is not allowed.`, pos);
  }

  private identifierName(token: Token, hint: string): string {
    if (token.kind !== 'name') this.unexpected(token, hint);
    if (RESERVED.has(token.value)) fail('SYNTAX_ERROR', `${quote(token.value)} cannot be used as a name.`, token.pos);
    return token.value;
  }

  private declare(name: string, pos: Position): void {
    if (name === CREWFLOW) fail('DUPLICATE_NAME', `${quote(CREWFLOW)} is reserved. Choose another name.`, pos);
    if (this.declared.has(name)) fail('DUPLICATE_NAME', `${quote(name)} is already declared. Choose another name.`, pos);
    this.declared.add(name);
  }

  // ---- program ---------------------------------------------------------------------------------------------------

  parseProgram(): Program {
    if (!this.isN('export')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    this.next();
    let fn: { paramName: string | null; parameters: ParameterSpec[]; statements: ConstBinding[]; result: Expression };
    if (this.isN('function') || (this.isN('async') && this.isN('function', 1))) {
      if (this.isN('async')) this.next();
      this.next();
      if (this.isP('*')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
      if (!this.isN('main')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
      this.next();
      const params = this.parseParams();
      if (this.eatP(':')) this.parseType(false);
      if (!this.isP('{')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
      fn = { ...params, ...this.parseBlock() };
    } else if (this.isN('const')) {
      this.next();
      if (!this.isN('main')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
      this.next();
      if (this.eatP(':')) this.parseType(false);
      if (!this.eatP('=')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
      fn = this.parseArrow();
      if (this.isP(',')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    } else {
      fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    }
    while (this.eatP(';'));
    if (this.peek().kind !== 'eof') fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    return {
      type: 'Program',
      paramName: fn.paramName,
      parameters: fn.parameters,
      readLookup: this.readLookup,
      statements: fn.statements,
      result: fn.result,
      nodeCount: this.nodes,
    };
  }

  private parseArrow(): { paramName: string | null; parameters: ParameterSpec[]; statements: ConstBinding[]; result: Expression } {
    if (this.isN('async') && !this.isP('=>', 1)) this.next();
    let params: { paramName: string | null; parameters: ParameterSpec[] };
    if (this.peek().kind === 'name' && this.isP('=>', 1)) {
      const token = this.next();
      const name = this.identifierName(token, ONE_PARAM);
      this.declare(name, token.pos);
      params = { paramName: name, parameters: [] };
    } else if (this.isP('(')) {
      params = this.parseParams();
      if (this.eatP(':')) this.parseType(false);
    } else {
      fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    }
    if (!this.eatP('=>')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    if (this.isP('{')) return { ...params, ...this.parseBlock() };
    const result = this.parseExpression();
    const after = this.peek();
    // Name an unsupported operator or construct left over after the body, rather than a generic signature error.
    if (after.kind === 'template' || (after.kind === 'punct' && after.value !== ';' && after.value !== ',') || (after.kind === 'name' && Object.prototype.hasOwnProperty.call(UNSUPPORTED_NAMES, after.value))) {
      this.unexpected(after);
    }
    return { ...params, statements: [], result };
  }

  private parseParams(): { paramName: string | null; parameters: ParameterSpec[] } {
    this.expectP('(', SIGNATURE);
    if (this.eatP(')')) return { paramName: null, parameters: [] };
    const token = this.peek();
    if (token.kind !== 'name') fail('INVALID_SIGNATURE', ONE_PARAM, token.pos);
    const name = this.identifierName(this.next(), ONE_PARAM);
    this.declare(name, token.pos);
    this.eatP('?');
    let parameters: ParameterSpec[] = [];
    if (this.eatP(':')) {
      const at = this.peek().pos;
      const shape = this.parseType(true);
      if (shape.kind === 'literal') parameters = shape.members;
      else if (!(shape.kind === 'keyword' && (shape.name === 'object' || shape.name === 'any'))) {
        fail('INVALID_SIGNATURE', 'Describe your input fields inline.', at);
      }
    }
    if (this.isP('=')) fail('INVALID_SIGNATURE', ONE_PARAM, this.peek().pos);
    this.eatP(',');
    if (!this.isP(')')) fail('INVALID_SIGNATURE', SIGNATURE, this.peek().pos);
    this.next();
    return { paramName: name, parameters };
  }

  // ---- types (accepted and ignored, except the parameter's field list) -------------------------------------------

  private parseType(collect: boolean): TypeShape {
    this.enter(this.peek().pos);
    this.eatP('|');
    let shape = this.parseTypeOperand(collect);
    while (this.isP('|') || this.isP('&')) {
      this.next();
      this.parseTypeOperand(false);
      shape = { kind: 'other' };
    }
    this.leave();
    return shape;
  }

  private parseTypeOperand(collect: boolean): TypeShape {
    const token = this.peek();
    let shape: TypeShape;
    if (this.isP('{')) shape = { kind: 'literal', members: this.parseTypeMembers(collect) };
    else if (this.isP('(')) {
      this.next();
      this.parseType(false);
      this.expectP(')');
      shape = { kind: 'other' };
    } else if (this.isP('[')) {
      this.next();
      if (!this.isP(']')) {
        this.parseType(false);
        while (this.eatP(',')) this.parseType(false);
      }
      this.expectP(']');
      shape = { kind: 'other' };
    } else if (token.kind === 'string' || token.kind === 'number') {
      this.next();
      shape = { kind: 'other' };
    } else if (token.kind === 'name') {
      this.next();
      shape = ['string', 'number', 'boolean', 'object', 'any'].includes(token.value) && !this.isP('<') && !this.isP('.') ? { kind: 'keyword', name: token.value } : { kind: 'other' };
      while (this.eatP('.')) {
        if (this.next().kind !== 'name') this.unexpected(this.peek(), FIELD_TYPES);
      }
      if (this.eatP('<')) {
        this.parseType(false);
        while (this.eatP(',')) this.parseType(false);
        this.closeAngle();
      }
    } else {
      this.unexpected(token, FIELD_TYPES);
    }
    while (this.isP('[') && this.isP(']', 1)) {
      this.next();
      this.next();
      shape = { kind: 'array' };
    }
    return shape;
  }

  /** Consumes one `>`, splitting `>>` / `>>>` / `>=` so nested generics close. */
  private closeAngle(): void {
    const token = this.peek();
    if (token.kind === 'punct' && token.value.startsWith('>')) {
      if (token.value === '>') {
        this.next();
        return;
      }
      this.tokens[this.k] = { ...token, value: token.value.slice(1), pos: { line: token.pos.line, column: token.pos.column + 1 } };
      return;
    }
    this.unexpected(token, 'Close the type with >.');
  }

  private parseTypeMembers(collect: boolean): ParameterSpec[] {
    this.expectP('{');
    const members: ParameterSpec[] = [];
    const seen = new Set<string>();
    while (!this.isP('}')) {
      const token = this.peek();
      if (this.isN('readonly') && (this.peek(1).kind === 'name' || this.peek(1).kind === 'string')) this.next();
      const keyToken = this.next();
      if (keyToken.kind !== 'name' && keyToken.kind !== 'string') fail(collect ? 'UNSUPPORTED_SYNTAX' : 'SYNTAX_ERROR', NAMED_FIELDS, token.pos);
      const optional = this.eatP('?');
      if (!this.isP(':')) fail(collect ? 'INVALID_SIGNATURE' : 'SYNTAX_ERROR', FIELD_TYPES, this.peek().pos);
      this.next();
      const typePos = this.peek().pos;
      const shape = this.parseType(false);
      if (collect) {
        this.checkKey(keyToken.value, keyToken.pos);
        if (seen.has(keyToken.value)) fail('DUPLICATE_NAME', `The input field ${quote(keyToken.value)} is declared twice.`, keyToken.pos);
        seen.add(keyToken.value);
        let type: ParameterType;
        if (shape.kind === 'array') type = 'array';
        else if (shape.kind === 'keyword' && shape.name !== 'any') type = shape.name as ParameterType;
        else fail('INVALID_SIGNATURE', FIELD_TYPES, typePos);
        members.push({ name: keyToken.value, type, required: !optional, description: `Input for ${keyToken.value}.` });
      }
      if (!this.eatP(';') && !this.eatP(',') && !this.isP('}') && !this.peek().nl) this.unexpected(this.peek(), 'Separate fields with ;.');
    }
    this.next();
    return members;
  }

  // ---- statements ------------------------------------------------------------------------------------------------

  private parseBlock(): { statements: ConstBinding[]; result: Expression } {
    this.expectP('{');
    const statements: ConstBinding[] = [];
    for (;;) {
      while (this.eatP(';'));
      const token = this.peek();
      if (this.isN('const')) {
        statements.push(...this.parseConst());
        continue;
      }
      if (this.isN('return')) {
        this.next();
        if (this.isP(';') || this.isP('}') || this.peek().kind === 'eof') fail('SYNTAX_ERROR', 'Return a value: end your function with return and a value.', token.pos);
        if (this.peek().nl) fail('SYNTAX_ERROR', 'Put the returned value on the same line as return.', token.pos);
        const result = this.parseExpression();
        while (this.eatP(';'));
        if (!this.isP('}')) {
          const after = this.peek();
          if (after.kind === 'name' || (after.kind === 'punct' && after.value === '{')) {
            fail('UNSUPPORTED_SYNTAX', 'Return must be the last statement. Use const variables followed by a return statement.', after.pos);
          }
          this.unexpected(after, 'Return must be the last statement.');
        }
        this.next();
        return { statements, result };
      }
      if (this.isP('}')) fail('SYNTAX_ERROR', 'End your function with a return statement.', token.pos);
      if (token.kind === 'name' && Object.prototype.hasOwnProperty.call(STATEMENT_KEYWORDS, token.value)) {
        fail('UNSUPPORTED_SYNTAX', STATEMENT_KEYWORDS[token.value], token.pos);
      }
      if (token.kind === 'eof') this.unexpected(token);
      fail('UNSUPPORTED_SYNTAX', 'Use const variables followed by a return statement.', token.pos);
    }
  }

  private parseConst(): ConstBinding[] {
    this.next();
    const out: ConstBinding[] = [];
    do {
      const pos = this.peek().pos;
      let bindings: { name: string; key: string | null }[];
      if (this.isP('{')) bindings = this.parseObjectPattern();
      else if (this.isP('[')) fail('UNSUPPORTED_SYNTAX', 'Array destructuring is not supported. Use const first = list[0].', pos);
      else bindings = [{ name: this.identifierName(this.next(), 'Choose a name for each variable.'), key: null }];
      if (this.eatP(':')) this.parseType(false);
      if (!this.eatP('=')) fail('SYNTAX_ERROR', 'Give each const a value.', pos);
      const init = this.parseExpression();
      // Names are visible only after their own initializer, as in JavaScript.
      for (const b of bindings) this.declare(b.name, pos);
      out.push({ pos, bindings, init });
    } while (this.eatP(','));
    if (!this.isP(';') && !this.isP('}') && !this.peek().nl) this.unexpected(this.peek(), 'End the statement with ;.');
    return out;
  }

  private parseObjectPattern(): { name: string; key: string | null }[] {
    const start = this.next();
    const list: { name: string; key: string | null }[] = [];
    while (!this.isP('}')) {
      const token = this.peek();
      if (this.isP('...')) fail('UNSUPPORTED_SYNTAX', 'Rest patterns (...) are not supported.', token.pos);
      if (this.isP('[') || token.kind === 'number') fail('UNSUPPORTED_SYNTAX', NAMED_FIELDS, token.pos);
      if (token.kind !== 'name' && token.kind !== 'string') this.unexpected(token, NAMED_FIELDS);
      this.next();
      this.checkKey(token.value, token.pos);
      let alias: string;
      if (this.eatP(':')) {
        if (this.isP('{') || this.isP('[')) fail('UNSUPPORTED_SYNTAX', 'Nested destructuring is not supported. Destructure in a second const.', this.peek().pos);
        alias = this.identifierName(this.next(), 'Choose a name for each variable.');
      } else {
        alias = this.identifierName(token, 'Choose a name for each variable.');
      }
      if (this.isP('=')) fail('UNSUPPORTED_SYNTAX', 'Default values are not supported. Use ?? instead.', this.peek().pos);
      list.push({ name: alias, key: token.value });
      if (!this.eatP(',')) break;
    }
    this.expectP('}', 'Close the pattern with }.');
    if (list.length === 0) fail('SYNTAX_ERROR', 'Choose a name for each variable.', start.pos);
    return list;
  }

  // ---- expressions -----------------------------------------------------------------------------------------------

  parseExpression(): Expression {
    this.enter(this.peek().pos);
    const test = this.parseShortCircuit();
    let result: Expression = test;
    if (this.eatP('?')) {
      const consequent = this.parseExpression();
      this.expectP(':', 'Add : and the value to use otherwise.');
      const alternate = this.parseExpression();
      result = this.mk({ type: 'Conditional', pos: test.pos, test, consequent, alternate }, [test, consequent, alternate]);
    }
    const after = this.peek();
    if (after.kind === 'punct' && (after.value === '=' || (after.value.endsWith('=') && UNSUPPORTED_PUNCT[after.value]?.startsWith('Assignment')))) {
      fail('UNSUPPORTED_SYNTAX', UNSUPPORTED_PUNCT['='], after.pos);
    }
    this.leave();
    return result;
  }

  /** `??` cannot be mixed with `||` / `&&` without parentheses, as in JavaScript. */
  private parseShortCircuit(): Expression {
    let left = this.parseEquality();
    if (this.isP('??')) {
      while (this.isP('??')) {
        this.next();
        const right = this.parseEquality();
        left = this.mk({ type: 'Logical', operator: '??', pos: left.pos, left, right }, [left, right]);
      }
      if (this.isP('||') || this.isP('&&')) fail('SYNTAX_ERROR', 'Use parentheses when mixing ?? with || or &&.', this.peek().pos);
      return left;
    }
    left = this.parseAndRest(left);
    while (this.isP('||')) {
      this.next();
      const right = this.parseAndRest(this.parseEquality());
      left = this.mk({ type: 'Logical', operator: '||', pos: left.pos, left, right }, [left, right]);
    }
    if (this.isP('??')) fail('SYNTAX_ERROR', 'Use parentheses when mixing ?? with || or &&.', this.peek().pos);
    return left;
  }

  private parseAndRest(first: Expression): Expression {
    let left = first;
    while (this.isP('&&')) {
      this.next();
      const right = this.parseEquality();
      left = this.mk({ type: 'Logical', operator: '&&', pos: left.pos, left, right }, [left, right]);
    }
    return left;
  }

  private parseEquality(): Expression {
    let left = this.parseRelational();
    while (this.isP('===') || this.isP('!==')) {
      const operator = this.next().value as '===' | '!==';
      const right = this.parseRelational();
      left = this.mk({ type: 'Binary', operator, pos: left.pos, left, right }, [left, right]);
    }
    return left;
  }

  private parseRelational(): Expression {
    let left = this.parseAdditive();
    while (this.isP('<') || this.isP('>') || this.isP('<=') || this.isP('>=')) {
      const operator = this.next().value as '<' | '>' | '<=' | '>=';
      const right = this.parseAdditive();
      left = this.mk({ type: 'Binary', operator, pos: left.pos, left, right }, [left, right]);
    }
    return left;
  }

  private parseAdditive(): Expression {
    let left = this.parseMultiplicative();
    while (this.isP('+') || this.isP('-')) {
      const operator = this.next().value as '+' | '-';
      const right = this.parseMultiplicative();
      left = this.mk({ type: 'Binary', operator, pos: left.pos, left, right }, [left, right]);
    }
    return left;
  }

  private parseMultiplicative(): Expression {
    let left = this.parseUnary();
    while (this.isP('*') || this.isP('/') || this.isP('%')) {
      const operator = this.next().value as '*' | '/' | '%';
      const right = this.parseUnary();
      left = this.mk({ type: 'Binary', operator, pos: left.pos, left, right }, [left, right]);
    }
    return left;
  }

  private parseUnary(): Expression {
    const token = this.peek();
    if (this.isP('!') || this.isP('-')) {
      this.enter(token.pos);
      this.next();
      const argument = this.parseUnary();
      this.leave();
      return this.mk({ type: 'Unary', operator: token.value as '!' | '-', pos: token.pos, argument }, [argument]);
    }
    if (this.isN('await')) {
      this.enter(token.pos);
      this.next();
      this.count(token.pos);
      const argument = this.parseUnary();
      this.leave();
      return argument;
    }
    if (this.isP('+')) fail('UNSUPPORTED_SYNTAX', 'Unary + is not supported. Write the number directly.', token.pos);
    if (token.kind === 'name' && (token.value === 'typeof' || token.value === 'void' || token.value === 'delete')) this.unexpected(token);
    if (token.kind === 'punct' && (token.value === '~' || token.value === '++' || token.value === '--')) this.unexpected(token);
    return this.parsePostfix();
  }

  private parsePostfix(): Expression {
    if (this.isN(CREWFLOW)) return this.parsePostfixTail(this.parseRead());
    return this.parsePostfixTail(this.parsePrimary());
  }

  private parsePostfixTail(start: Expression): Expression {
    let e = start;
    for (;;) {
      const token = this.peek();
      if (this.isP('.') || (this.isP('?.') && !this.isP('[', 1) && !this.isP('(', 1))) {
        this.next();
        const name = this.next();
        if (name.kind !== 'name') this.unexpected(name, 'Write a field name after the dot.');
        this.checkKey(name.value, name.pos);
        e = this.mk({ type: 'Member', pos: token.pos, object: e, property: name.value, computed: null }, [e]);
      } else if (this.isP('[') || (this.isP('?.') && this.isP('[', 1))) {
        if (this.isP('?.')) this.next();
        this.next();
        const key = this.parseExpression();
        this.expectP(']', 'Close the field access with ].');
        if (key.type === 'String') this.checkKey(key.value, key.pos);
        e = this.mk({ type: 'Member', pos: token.pos, object: e, property: null, computed: key }, [e, key]);
      } else if (this.isP('(') || (this.isP('?.') && this.isP('(', 1))) {
        fail('UNSUPPORTED_SYNTAX', `Calling ${quote(this.calleeText(e))} is not supported. Only crewflow.read(...) can be called.`, token.pos);
      } else if (token.kind === 'template') {
        fail('UNSUPPORTED_SYNTAX', 'Tagged templates are not supported.', token.pos);
      } else if (this.isP('!') && !token.nl) {
        fail('UNSUPPORTED_SYNTAX', 'Non-null assertions (!) are not supported.', token.pos);
      } else {
        return e;
      }
    }
  }

  private calleeText(e: Expression): string {
    if (e.type === 'Identifier') return e.name;
    if (e.type === 'Member' && e.property !== null) return `${this.calleeText(e.object)}.${e.property}`;
    return 'this expression';
  }

  private parseRead(): Expression {
    const start = this.next();
    if (this.isP('.') && this.peek(1).kind === 'name' && this.isP('(', 2)) {
      this.next();
      const method = this.next().value;
      if (method !== 'read') fail('INVALID_READ', `crewflow.${method} is not available. Use crewflow.read with an available action name.`, start.pos);
      this.next();
      if (this.readLookup !== null) fail('INVALID_READ', 'Use one crewflow.read call per function.', start.pos);
      const first = this.peek();
      if (first.kind !== 'string') fail('INVALID_READ', 'Name the action as text, for example crewflow.read("search_staff").', first.pos);
      this.next();
      if (!LOOKUP_NAME.test(first.value)) fail('INVALID_READ', 'Use an available action name such as search_staff.', first.pos);
      // Claimed before the argument is parsed, so a nested crewflow.read in the argument is refused too.
      this.readLookup = first.value;
      let argument: Expression | null = null;
      if (this.eatP(',') && !this.isP(')')) {
        if (this.isP('...')) fail('INVALID_READ', undefined, this.peek().pos);
        argument = this.parseExpression();
        this.eatP(',');
      }
      if (!this.isP(')')) fail('INVALID_READ', 'Pass crewflow.read an action name and at most one value.', this.peek().pos);
      this.next();
      return this.mk({ type: 'Read', pos: start.pos, lookup: first.value, argument }, [argument]);
    }
    if (this.isP('.') || this.isP('?.') || this.isP('[')) fail('INVALID_READ', undefined, start.pos);
    fail('UNKNOWN_VARIABLE', 'Unknown variable “crewflow”. Call crewflow.read("<action>") to look up Crewflow data.', start.pos);
  }

  private parsePrimary(): Expression {
    const token = this.peek();
    switch (token.kind) {
      case 'number':
        this.next();
        return this.mk({ type: 'Number', pos: token.pos, value: token.num });
      case 'string':
        this.next();
        return this.mk({ type: 'String', pos: token.pos, value: token.value });
      case 'template':
        return this.parseTemplate();
      case 'name':
        return this.parseName();
      case 'punct':
        if (token.value === '(') return this.parseParenthesized();
        if (token.value === '{') return this.parseObject();
        if (token.value === '[') return this.parseArray();
        if (token.value === '/') fail('UNSUPPORTED_SYNTAX', 'Regular expressions are not supported.', token.pos);
        return this.unexpected(token, 'Expected a value.');
      default:
        return this.unexpected(token, 'Expected a value.');
    }
  }

  private parseName(): Expression {
    const token = this.peek();
    const v = token.value;
    if (v === 'true' || v === 'false') {
      this.next();
      return this.mk({ type: 'Boolean', pos: token.pos, value: v === 'true' });
    }
    if (v === 'null') {
      this.next();
      return this.mk({ type: 'Null', pos: token.pos });
    }
    if (this.isP('=>', 1) || (v === 'async' && (this.isP('(', 1) || this.peek(1).kind === 'name'))) {
      fail('UNSUPPORTED_SYNTAX', 'Functions inside main are not supported.', token.pos);
    }
    if (Object.prototype.hasOwnProperty.call(UNSUPPORTED_NAMES, v)) this.unexpected(token);
    if (RESERVED.has(v)) fail('SYNTAX_ERROR', `Unexpected ${quote(v)}.`, token.pos);
    if (!this.declared.has(v)) fail('UNKNOWN_VARIABLE', `Unknown variable ${quote(v)}.`, token.pos);
    this.next();
    return this.mk({ type: 'Identifier', pos: token.pos, name: v });
  }

  /** Whether the `(` at the cursor opens an arrow function's parameter list: its matching `)` is followed by `=>`. */
  private parenStartsArrow(): boolean {
    let depth = 0;
    for (let i = this.k; i < this.tokens.length; i++) {
      const t = this.tokens[i];
      if (t.kind === 'eof') return false;
      if (t.kind !== 'punct') continue;
      if (t.value === '(') depth++;
      else if (t.value === ')' && --depth === 0) {
        const after = this.tokens[i + 1];
        return after !== undefined && after.kind === 'punct' && after.value === '=>';
      }
    }
    return false;
  }

  private parseParenthesized(): Expression {
    const open = this.peek();
    if (this.parenStartsArrow()) fail('UNSUPPORTED_SYNTAX', 'Functions inside main are not supported.', open.pos);
    this.next();
    if (this.isP(')')) fail('SYNTAX_ERROR', 'Put a value inside the parentheses.', open.pos);
    const inner = this.parseExpression();
    if (this.isP(',')) fail('UNSUPPORTED_SYNTAX', 'Comma expressions are not supported.', this.peek().pos);
    this.expectP(')', 'Close the parentheses with ).');
    return inner;
  }

  private parseTemplate(): Expression {
    const token = this.next();
    const expressions: Expression[] = [];
    for (const part of token.parts) {
      if (part[0].kind === 'eof') fail('SYNTAX_ERROR', 'Put a value inside ${ }.', part[0].pos);
      const saved = { tokens: this.tokens, k: this.k };
      this.tokens = part;
      this.k = 0;
      const e = this.parseExpression();
      if (this.peek().kind !== 'eof') this.unexpected(this.peek(), 'Close the ${ with }.');
      this.tokens = saved.tokens;
      this.k = saved.k;
      expressions.push(e);
    }
    return this.mk({ type: 'Template', pos: token.pos, quasis: token.quasis, expressions }, expressions);
  }

  private parseObject(): Expression {
    const open = this.next();
    const entries: { key: string; value: Expression }[] = [];
    while (!this.isP('}')) {
      const token = this.peek();
      if (this.isP('...')) this.unexpected(token);
      if (this.isP('[') || token.kind === 'number') fail('UNSUPPORTED_SYNTAX', NAMED_FIELDS, token.pos);
      if (token.kind !== 'name' && token.kind !== 'string') this.unexpected(token, NAMED_FIELDS);
      this.next();
      const key = token.value;
      this.checkKey(key, token.pos);
      let value: Expression;
      if (this.eatP(':')) value = this.parseExpression();
      else if (this.isP('(') || (token.kind === 'name' && (key === 'get' || key === 'set' || key === 'async') && this.peek().kind === 'name')) {
        fail('UNSUPPORTED_SYNTAX', 'Methods are not supported in objects.', token.pos);
      } else {
        if (token.kind !== 'name') fail('SYNTAX_ERROR', 'Add : and a value after this field name.', token.pos);
        if (key === CREWFLOW) fail('UNKNOWN_VARIABLE', 'Unknown variable “crewflow”.', token.pos);
        if (RESERVED.has(key)) fail('SYNTAX_ERROR', `Add : and a value after ${quote(key)}.`, token.pos);
        if (!this.declared.has(key)) fail('UNKNOWN_VARIABLE', `Unknown variable ${quote(key)}.`, token.pos);
        if (this.isP('=')) fail('SYNTAX_ERROR', 'Use : to give a field its value.', this.peek().pos);
        value = this.mk({ type: 'Identifier', pos: token.pos, name: key });
      }
      entries.push({ key, value });
      if (!this.eatP(',')) break;
    }
    this.expectP('}', 'Separate fields with commas and close the object with }.');
    return this.mk(
      { type: 'Object', pos: open.pos, entries },
      entries.map((e) => e.value),
    );
  }

  private parseArray(): Expression {
    const open = this.next();
    const elements: Expression[] = [];
    while (!this.isP(']')) {
      if (this.isP(',')) fail('UNSUPPORTED_SYNTAX', 'Empty array slots are not supported.', this.peek().pos);
      if (this.isP('...')) this.unexpected(this.peek());
      elements.push(this.parseExpression());
      if (!this.eatP(',')) break;
    }
    this.expectP(']', 'Separate values with commas and close the list with ].');
    return this.mk({ type: 'Array', pos: open.pos, elements }, elements);
  }
}

/** Parses a source into a Program. Throws RunnerError; `runner.parse` wraps it. */
export function parseProgram(source: string, limits: Limits): Program {
  if (typeof source !== 'string') fail('INVALID_SIGNATURE', SIGNATURE, { line: 1, column: 1 });
  if (utf8Length(source) > limits.maxSourceBytes) {
    fail('SOURCE_TOO_LARGE', `Keep the function under ${formatCount(limits.maxSourceBytes)} bytes.`);
  }
  const tokens = tokenize(source, limits.maxAstDepth);
  return new Parser(tokens, limits).parseProgram();
}
