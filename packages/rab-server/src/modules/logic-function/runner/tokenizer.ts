import type { Position } from './ast';
import { fail, quote } from './errors';

export type TokenKind = 'name' | 'number' | 'string' | 'template' | 'punct' | 'eof';

export interface Token {
  kind: TokenKind;
  /** Name, punctuator, or the cooked text of a string literal. */
  value: string;
  /** Numeric value of a `number` token. */
  num: number;
  /** Cooked text between the substitutions of a `template` token. */
  quasis: string[];
  /** Tokens of each `${ ... }` substitution, each list ending with an `eof` token. */
  parts: Token[][];
  pos: Position;
  /** A line terminator precedes this token (needed for `return` and statement ends). */
  nl: boolean;
}

/** Longest first. Unsupported operators are still tokenized so the parser can name them in its message. */
const PUNCTUATORS = [
  '>>>=',
  '===',
  '!==',
  '...',
  '**=',
  '<<=',
  '>>=',
  '>>>',
  '&&=',
  '||=',
  '??=',
  '=>',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '?.',
  '++',
  '--',
  '**',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '<<',
  '>>',
  '{',
  '}',
  '(',
  ')',
  '[',
  ']',
  ';',
  ',',
  ':',
  '.',
  '?',
  '+',
  '-',
  '*',
  '/',
  '%',
  '!',
  '<',
  '>',
  '=',
  '&',
  '|',
  '^',
  '~',
  '@',
  '#',
];

const isIdentStart = (c: string): boolean => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c === '$';
const isDigit = (c: string): boolean => c >= '0' && c <= '9';
const isIdentPart = (c: string): boolean => isIdentStart(c) || isDigit(c);
const isLineTerminator = (c: string): boolean => c === '\n' || c === '\r' || c === '\u2028' || c === '\u2029';
const isSpace = (c: string): boolean => c === ' ' || c === '\t' || c === '\v' || c === '\f' || c === '\u00a0' || c === '\ufeff';
const isHex = (c: string): boolean => isDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');

class Lexer {
  private i = 0;
  private line = 1;
  private col = 1;

  constructor(
    private readonly src: string,
    private readonly maxDepth: number,
  ) {}

  private pos(): Position {
    return { line: this.line, column: this.col };
  }

  private ch(offset = 0): string {
    return this.src.charAt(this.i + offset);
  }

  private advance(): string {
    const c = this.src.charAt(this.i++);
    if (c === '\n' || c === '\u2028' || c === '\u2029' || (c === '\r' && this.src.charAt(this.i) !== '\n')) {
      this.line++;
      this.col = 1;
    } else {
      this.col++;
    }
    return c;
  }

  private token(kind: TokenKind, value: string, pos: Position, nl: boolean): Token {
    return { kind, value, num: 0, quasis: [], parts: [], pos, nl };
  }

  /** Skips spaces, line terminators and comments; reports whether a line terminator was crossed. */
  private skipTrivia(): boolean {
    let nl = false;
    while (this.i < this.src.length) {
      const c = this.ch();
      if (isSpace(c)) this.advance();
      else if (isLineTerminator(c)) {
        nl = true;
        this.advance();
      } else if (c === '/' && this.ch(1) === '/') {
        while (this.i < this.src.length && !isLineTerminator(this.ch())) this.advance();
      } else if (c === '/' && this.ch(1) === '*') {
        const start = this.pos();
        this.advance();
        this.advance();
        for (;;) {
          if (this.i >= this.src.length) fail('SYNTAX_ERROR', 'Close the comment with */.', start);
          if (this.ch() === '*' && this.ch(1) === '/') {
            this.advance();
            this.advance();
            break;
          }
          if (isLineTerminator(this.ch())) nl = true;
          this.advance();
        }
      } else break;
    }
    return nl;
  }

  /** Tokenizes until the end of input, or (inside a template substitution) until the matching `}`. */
  run(insideTemplate: boolean, depth: number): Token[] {
    const tokens: Token[] = [];
    let braces = 0;
    for (;;) {
      const nl = this.skipTrivia();
      const pos = this.pos();
      if (this.i >= this.src.length) {
        if (insideTemplate) fail('SYNTAX_ERROR', 'Close the ${ in this template with }.', pos);
        tokens.push(this.token('eof', '', pos, nl));
        return tokens;
      }
      const c = this.ch();
      if (insideTemplate && c === '}' && braces === 0) {
        this.advance();
        tokens.push(this.token('eof', '', pos, nl));
        return tokens;
      }
      if (isIdentStart(c)) tokens.push(this.readName(pos, nl));
      else if (isDigit(c) || (c === '.' && isDigit(this.ch(1)))) tokens.push(this.readNumber(pos, nl));
      else if (c === '"' || c === "'") tokens.push(this.readString(c, pos, nl));
      else if (c === '`') tokens.push(this.readTemplate(pos, nl, depth + 1));
      else {
        const punct = this.readPunct(pos);
        if (punct === '{') braces++;
        else if (punct === '}') braces--;
        tokens.push(this.token('punct', punct, pos, nl));
      }
    }
  }

  private readName(pos: Position, nl: boolean): Token {
    const start = this.i;
    while (this.i < this.src.length && isIdentPart(this.ch())) this.advance();
    if (this.ch() === '\\') fail('SYNTAX_ERROR', 'Escapes are not allowed in names.', this.pos());
    if (this.ch().charCodeAt(0) > 0x7f && /\p{L}/u.test(this.ch())) {
      fail('SYNTAX_ERROR', 'Names use only the letters A to Z, digits, _ and $.', this.pos());
    }
    return this.token('name', this.src.slice(start, this.i), pos, nl);
  }

  private readNumber(pos: Position, nl: boolean): Token {
    const start = this.i;
    let value: number;
    const prefix = this.ch(1).toLowerCase();
    if (this.ch() === '0' && (prefix === 'x' || prefix === 'o' || prefix === 'b')) {
      this.advance();
      this.advance();
      const radix = prefix === 'x' ? 16 : prefix === 'o' ? 8 : 2;
      const digitsStart = this.i;
      while (this.i < this.src.length && isHex(this.ch())) this.advance();
      const digits = this.src.slice(digitsStart, this.i);
      const valid = digits.length > 0 && [...digits].every((d) => parseInt(d, 16) < radix);
      if (!valid) fail('SYNTAX_ERROR', 'Check this number.', pos);
      value = parseInt(digits, radix);
    } else {
      if (this.ch() === '0' && isDigit(this.ch(1))) fail('SYNTAX_ERROR', 'Numbers cannot start with 0. Remove the leading zero.', pos);
      while (isDigit(this.ch())) this.advance();
      if (this.ch() === '.') {
        this.advance();
        while (isDigit(this.ch())) this.advance();
      }
      if (this.ch() === 'e' || this.ch() === 'E') {
        this.advance();
        if (this.ch() === '+' || this.ch() === '-') this.advance();
        if (!isDigit(this.ch())) fail('SYNTAX_ERROR', 'Check the exponent of this number.', pos);
        while (isDigit(this.ch())) this.advance();
      }
      value = Number(this.src.slice(start, this.i));
    }
    if (this.ch() === 'n') fail('UNSUPPORTED_SYNTAX', 'BigInt literals such as 1n are not supported.', pos);
    if (this.ch() === '_') fail('UNSUPPORTED_SYNTAX', 'Numeric separators such as 1_000 are not supported. Write 1000.', pos);
    if (isIdentPart(this.ch())) fail('SYNTAX_ERROR', 'Put a space or an operator after this number.', pos);
    if (!Number.isFinite(value)) fail('SYNTAX_ERROR', 'This number is too large.', pos);
    const token = this.token('number', this.src.slice(start, this.i), pos, nl);
    token.num = value;
    return token;
  }

  /** Reads one escape sequence after a backslash and returns its cooked text. */
  private readEscape(): string {
    const at = this.pos();
    this.advance(); // the backslash
    if (this.i >= this.src.length) fail('SYNTAX_ERROR', 'Finish this escape sequence.', at);
    const c = this.advance();
    switch (c) {
      case 'n':
        return '\n';
      case 't':
        return '\t';
      case 'r':
        return '\r';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case 'v':
        return '\v';
      case '0':
        if (isDigit(this.ch())) fail('SYNTAX_ERROR', 'Octal escapes are not supported.', at);
        return '\0';
      case 'x': {
        const hex = this.src.slice(this.i, this.i + 2);
        if (hex.length !== 2 || !isHex(hex.charAt(0)) || !isHex(hex.charAt(1))) fail('SYNTAX_ERROR', 'Use two hex digits after \\x.', at);
        this.advance();
        this.advance();
        return String.fromCharCode(parseInt(hex, 16));
      }
      case 'u': {
        if (this.ch() === '{') {
          this.advance();
          const startHex = this.i;
          while (isHex(this.ch()) && this.i - startHex < 8) this.advance();
          const hex = this.src.slice(startHex, this.i);
          if (!hex || this.ch() !== '}') fail('SYNTAX_ERROR', 'Check this \\u{...} escape.', at);
          this.advance();
          const code = parseInt(hex, 16);
          if (code > 0x10ffff) fail('SYNTAX_ERROR', 'Check this \\u{...} escape.', at);
          return String.fromCodePoint(code);
        }
        const hex = this.src.slice(this.i, this.i + 4);
        if (hex.length !== 4 || ![...hex].every(isHex)) fail('SYNTAX_ERROR', 'Use four hex digits after \\u.', at);
        for (let k = 0; k < 4; k++) this.advance();
        return String.fromCharCode(parseInt(hex, 16));
      }
      case '\r':
        if (this.ch() === '\n') this.advance();
        return '';
      case '\n':
      case '\u2028':
      case '\u2029':
        return '';
      default:
        if (isDigit(c)) fail('SYNTAX_ERROR', 'Octal escapes are not supported.', at);
        return c;
    }
  }

  private readString(q: string, pos: Position, nl: boolean): Token {
    this.advance();
    let out = '';
    for (;;) {
      if (this.i >= this.src.length || this.ch() === '\n' || this.ch() === '\r') fail('SYNTAX_ERROR', `Close the text with ${q}.`, pos);
      const c = this.ch();
      if (c === q) {
        this.advance();
        break;
      }
      if (c === '\\') out += this.readEscape();
      else out += this.advance();
    }
    return this.token('string', out, pos, nl);
  }

  private readTemplate(pos: Position, nl: boolean, depth: number): Token {
    if (depth > this.maxDepth) fail('TOO_DEEP', 'Nest fewer templates inside each other.', pos);
    this.advance();
    const token = this.token('template', '', pos, nl);
    let cooked = '';
    for (;;) {
      if (this.i >= this.src.length) fail('SYNTAX_ERROR', 'Close the template with `.', pos);
      const c = this.ch();
      if (c === '`') {
        this.advance();
        token.quasis.push(cooked);
        return token;
      }
      if (c === '\\') cooked += this.readEscape();
      else if (c === '$' && this.ch(1) === '{') {
        this.advance();
        this.advance();
        token.quasis.push(cooked);
        cooked = '';
        token.parts.push(this.run(true, depth));
      } else if (c === '\r') {
        this.advance();
        if (this.ch() === '\n') this.advance();
        cooked += '\n';
      } else cooked += this.advance();
    }
  }

  private readPunct(pos: Position): string {
    for (const p of PUNCTUATORS) {
      if (this.src.startsWith(p, this.i)) {
        // `a?.5:b` is a conditional, not optional chaining.
        if (p === '?.' && isDigit(this.ch(2))) continue;
        for (let k = 0; k < p.length; k++) this.advance();
        return p;
      }
    }
    fail('SYNTAX_ERROR', `Unexpected character ${quote(this.ch())}.`, pos);
  }
}

/** Tokenizes a whole source. Runs in linear time; template nesting is bounded by `maxDepth`. */
export function tokenize(source: string, maxDepth: number): Token[] {
  return new Lexer(source, maxDepth).run(false, 0);
}
