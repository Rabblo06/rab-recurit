/**
 * SPDX licence-expression check for tools/check-licences.mjs. "A OR B" passes if either side passes, "A AND B" needs both;
 * AND binds tighter than OR, and parentheses group. "<id> WITH <exception>" is judged by <id>. Anything that does not
 * parse (an unbalanced parenthesis, a dangling operator, an empty string) is refused: fail closed.
 *
 * Replaces the earlier version, which stripped the parentheses and split on OR first, so
 * "(MIT OR Apache-2.0) AND GPL-3.0-only" passed (security review of PR #492, 2026-12-26).
 */
export function licenceExpressionAllowed(expr, allow) {
  if (typeof expr !== 'string') return false;
  const tokens = expr.match(/\(|\)|[^\s()]+/g) ?? [];
  let i = 0;
  const peekOp = (op) => typeof tokens[i] === 'string' && tokens[i].toUpperCase() === op;
  const isOperand = (t) => typeof t === 'string' && t !== '(' && t !== ')' && !['AND', 'OR', 'WITH'].includes(t.toUpperCase());

  function atom() {
    if (tokens[i] === '(') {
      i += 1;
      const v = or();
      if (tokens[i] !== ')') throw new Error('unbalanced');
      i += 1;
      return v;
    }
    const id = tokens[i];
    if (!isOperand(id)) throw new Error('expected a licence id');
    i += 1;
    if (peekOp('WITH')) {
      i += 1;
      if (!isOperand(tokens[i])) throw new Error('expected an exception id');
      i += 1;
    }
    return allow.includes(id);
  }
  function and() {
    let v = atom();
    while (peekOp('AND')) {
      i += 1;
      const r = atom();
      v = v && r;
    }
    return v;
  }
  function or() {
    let v = and();
    while (peekOp('OR')) {
      i += 1;
      const r = and();
      v = v || r;
    }
    return v;
  }

  try {
    if (tokens.length === 0) return false;
    const v = or();
    return i === tokens.length ? v : false;
  } catch {
    return false;
  }
}
