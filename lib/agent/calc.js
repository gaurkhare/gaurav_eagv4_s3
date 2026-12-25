// A small arithmetic evaluator for the agent's `calculate` tool.
// Extensions can't use eval() (Chrome blocks it), and running text written by a
// model would be unsafe anyway, so this parses the expression by hand.

const FUNCS = {
  sum: (...a) => a.reduce((x, y) => x + y, 0),
  avg: (...a) => a.reduce((x, y) => x + y, 0) / a.length,
  min: Math.min, max: Math.max, abs: Math.abs, sqrt: Math.sqrt, exp: Math.exp, ln: Math.log, log10: Math.log10,
  ceil: Math.ceil, floor: Math.floor,
  round: (x, digits = 0) => { const f = 10 ** digits; return Math.round(x * f + Number.EPSILON) / f; },
};
const CONSTS = { pi: Math.PI, e: Math.E };
export const CALC_HELP = `Use + - * / ^ ( ) and ${Object.keys(FUNCS).join(", ")}, e.g. "round(sum(12.5, 30) * 1.18, 2)".`;

export function evaluate(expression) {
  const src = String(expression);
  const symbol = src.match(/[₹$£€%=]/);
  if (symbol) throw new Error(`"${symbol[0]}" is not allowed; write plain numbers only (18% is 0.18). ${CALC_HELP}`);
  const tokens = src.match(/\d+\.?\d*(?:e[+-]?\d+)?|\.\d+|[a-z_][a-z_0-9]*|\*\*|[-+*/^(),]|\S/gi) || [];
  let i = 0;
  const peek = () => tokens[i];
  const expect = t => { if (tokens[i++] !== t) throw new Error(`Expected "${t}" in "${src}". ${CALC_HELP}`); };

  function add() {
    let v = mul();
    while (peek() === "+" || peek() === "-") v = tokens[i++] === "+" ? v + mul() : v - mul();
    return v;
  }
  function mul() {
    let v = unary();
    while (peek() === "*" || peek() === "/") {
      if (tokens[i++] === "*") v *= unary();
      else { const d = unary(); if (d === 0) throw new Error("Division by zero. Check the numbers you passed."); v /= d; }
    }
    return v;
  }
  function unary() {
    if (peek() === "-") { i++; return -unary(); }
    if (peek() === "+") { i++; return unary(); }
    return power();
  }
  function power() {
    const base = atom();
    if (peek() === "^" || peek() === "**") { i++; return base ** unary(); }
    return base;
  }
  function atom() {
    const t = tokens[i++];
    if (t === undefined) throw new Error(`The expression "${src}" is incomplete. ${CALC_HELP}`);
    if (t === "(") { const v = add(); expect(")"); return v; }
    if (/^[\d.]/.test(t)) return Number(t);
    const name = t.toLowerCase();
    if (Object.hasOwn(FUNCS, name)) {
      expect("(");
      const args = [add()];
      while (peek() === ",") { i++; args.push(add()); }
      expect(")");
      return FUNCS[name](...args);
    }
    if (Object.hasOwn(CONSTS, name)) return CONSTS[name];
    throw new Error(`I don't understand "${t}" in "${src}". ${CALC_HELP}`);
  }

  const value = add();
  if (i < tokens.length) throw new Error(`Unexpected "${tokens[i]}" in "${src}". Numbers must have no thousands commas or spaces. ${CALC_HELP}`);
  if (!Number.isFinite(value)) throw new Error(`"${src}" does not give a finite number. Check the inputs.`);
  return Number(value.toPrecision(12));
}
