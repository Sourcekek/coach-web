// Coach's arithmetic check (copilot.py check_arithmetic), ported line for line: deterministic and
// instant, no extra model call. It recomputes every "a op b = c" an answer wrote and reports the
// mismatches. It skips anything ambiguous so it never cries wolf: product names like MPO-24 or
// 400G, percentages, unit conversions, ranges, and the middle steps of a chain such as
// "a × b = c ÷ d = e" (the chain's last step is still checked).

const EQ_RESULT = /=\s*(≈|~|about\s+)?\s*\$?\s*(\d[\d,]*(?:\.\d+)?)(?![\d.,A-Za-z]|\s*[%/])\s*([A-Za-z]+)?/g;
const EXPR_TOKEN = /(?<![A-Za-z\-._\d])\d[\d,]*(?:\.\d+)?(?![A-Za-z\d])|[×*·÷/+()−]|(?<=\s)[x-](?=\s)|[A-Za-z_]+/g;
const UNIT_GROUPS = [
  new Set(['s', 'sec', 'second', 'min', 'minute', 'h', 'hr', 'hour', 'day', 'week', 'shift']),
  new Set(['in', 'inch', 'ft', 'foot', 'feet', 'm', 'meter', 'metre', 'km', 'mi', 'mile']),
];
const SCALED_UNIT = /^([kmgtp]?)(bps|b|bit|byte|w|wh|va|hz)s?$/; // Gb, Tb/s, kW, MWh, GHz …
const CONTINUES = /\s*(?:[×*·÷+−–]|[x-](?=\s))/y; // an operator or a range dash after the number
const SPLIT_LEFT = /\.\s|;\s|:\s|\n|•|▶|⚠|—|=/;
const isDigit = c => c >= '0' && c <= '9';

function unitOf(word) {
  let w = (word || '').toLowerCase();
  if (w.length > 2 && w.endsWith('s')) w = w.slice(0, -1);
  return w;
}

/** The same unit with different SI prefixes (Gb/s and Tb/s, W and kW): a conversion, not checked. */
function prefixConversion(aWord, bWord) {
  const [a, b] = [aWord, bWord].map(w => SCALED_UNIT.exec((w || '').toLowerCase().split('_per_')[0]));
  return !!(a && b && a[2] === b[2] && a[1] !== b[1]);
}

/** Python's round(): halves go to the even neighbour. */
function pyRound(x) {
  const f = Math.floor(x), d = x - f;
  if (d < 0.5) return f;
  if (d > 0.5) return f + 1;
  return f % 2 === 0 ? f : f + 1;
}

/** Numbers, + - × ÷, unary minus and parentheses, as Python's ast would take them. Returns
 *  [value, number of binary operations]; throws on anything else (as Coach's _evaluate does). */
function evaluate(expr) {
  const toks = expr.split(' ').filter(Boolean);
  let i = 0, ops = 0;
  const peek = () => toks[i];
  const number = t => {
    // Python refuses integer literals with leading zeros ("05"); "00" and "05.5" are fine
    if (!t.includes('.') && t.length > 1 && t[0] === '0' && /[1-9]/.test(t)) throw new SyntaxError(t);
    return Number(t);
  };
  function factor() {
    const t = toks[i++];
    if (t === undefined) throw new SyntaxError('end');
    if (t === '-') return -factor();
    if (t === '(') {
      const v = sum();
      if (toks[i++] !== ')') throw new SyntaxError('(');
      return v;
    }
    if (isDigit(t[0])) return number(t);
    throw new SyntaxError(t);
  }
  function product() {
    let v = factor();
    while (peek() === '*' || peek() === '/') {
      const op = toks[i++], b = factor();
      ops++;
      if (op === '/' && b === 0) throw new RangeError('division by zero');
      v = op === '*' ? v * b : v / b;
    }
    return v;
  }
  function sum() {
    let v = product();
    while (peek() === '+' || peek() === '-') {
      const op = toks[i++], b = product();
      ops++;
      v = op === '+' ? v + b : v - b;
    }
    return v;
  }
  const value = sum();
  if (i !== toks.length) throw new SyntaxError(toks[i]);
  return [value, ops];
}

function withCommas(s) {
  const [int, frac] = s.split('.');
  const neg = int.startsWith('-');
  const digits = (neg ? int.slice(1) : int).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + digits + (frac !== undefined ? `.${frac}` : '');
}

const stripZeros = s => (s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s);

/** |x| as an exact decimal string: a double's binary value always ends in decimal, and toFixed
 *  gives its exact digits (within 100 places, which covers every number an answer writes). */
const exactDigits = x => Math.abs(x).toFixed(100);

/** A non-negative decimal string rounded to d places, halves to even, as Python formats numbers. */
function roundDecimal(s, d) {
  const [ip, fp = ''] = s.split('.');
  let n = BigInt(ip + fp.slice(0, d).padEnd(d, '0'));
  const rest = fp.slice(d), first = rest[0] || '0';
  if (first > '5' || (first === '5' && (/[1-9]/.test(rest.slice(1)) || n % 2n === 1n))) n += 1n;
  const str = n.toString().padStart(d + 1, '0');
  return d ? `${str.slice(0, -d)}.${str.slice(-d)}` : str;
}

/** Python's f"{x:,.2f}" without trailing zeros. */
function fmtFixed2(x) {
  return (x < 0 ? '-' : '') + stripZeros(withCommas(roundDecimal(exactDigits(x), 2)));
}

/** Python's f"{x:.3g}" for 0 < |x| < 1. */
function fmtG3(x) {
  const sign = x < 0 ? '-' : '';
  const s = exactDigits(x);
  const lead = s.split('.')[1].search(/[1-9]/);
  const r = roundDecimal(s, lead + 3); // three significant digits
  const [ri, rf = ''] = r.split('.');
  const exp = ri !== '0' ? ri.length - 1 : -(rf.search(/[1-9]/) + 1);
  if (exp < -4 || exp >= 3) {
    const sig = (ri + rf).replace(/^0+/, '').slice(0, 3);
    return `${sign}${stripZeros(`${sig[0]}.${sig.slice(1)}`)}e${exp < 0 ? '-' : '+'}${String(Math.abs(exp)).padStart(2, '0')}`;
  }
  return sign + stripZeros(r);
}

/** Coach's _fmt: whole numbers with thousands separators, small numbers to 3 significant digits,
 *  others to 2 decimals without trailing zeros. */
export function fmtNumber(x) {
  if (Math.abs(x - pyRound(x)) < 1e-9) return withCommas(String(pyRound(x)));
  return Math.abs(x) < 1 ? fmtG3(x) : fmtFixed2(x);
}

/** The mismatches in a text, as "expr = right, not written" lines (deduplicated, in order). */
export function checkArithmetic(text) {
  const issues = [];
  for (const m of text.matchAll(EQ_RESULT)) {
    const [, approx, resultS, rightUnit] = m;
    const end = m.index + m[0].length;
    CONTINUES.lastIndex = end;
    if (CONTINUES.test(text) || (['x', 'to'].includes((rightUnit || '').toLowerCase()) && /^\s*\d/.test(text.slice(end, end + 8)))) {
      continue; // "a × b = c ÷ d …", "= 380–420" or "= 2 x 12": not a final result
    }
    let left = text.slice(Math.max(0, m.index - 160), m.index);
    left = left.split(SPLIT_LEFT).at(-1);
    if (left.includes('%')) continue;
    left = left.replace(/(?<=[A-Za-z])\/(?=[A-Za-z])/g, '_per_'); // dB/km is a unit, not a division
    const items = [];
    let leftUnit = null;
    for (const [t] of ` ${left} `.matchAll(EXPR_TOKEN)) {
      if (isDigit(t[0])) { items.push(t.replaceAll(',', '')); leftUnit = null; }
      else if (['×', '*', '·', 'x'].includes(t)) items.push('*');
      else if (t === '÷' || t === '/') items.push('/');
      else if (t === '−' || t === '-') items.push('-');
      else if (t === '+' || t === '(' || t === ')') items.push(t);
      else if (items.length && (isDigit(items.at(-1)[0]) || items.at(-1) === ')') && leftUnit === null) leftUnit = t; // the number's unit
    }
    let found = null;
    for (let i = 0; i < items.length; i++) { // the longest valid tail that contains at least one operation
      if (!(isDigit(items[i][0]) || items[i] === '(')) continue;
      let value, ops;
      try { [value, ops] = evaluate(items.slice(i).join(' ')); } catch { continue; }
      if (ops) found = [items.slice(i).join(' '), value];
      break;
    }
    if (!found) continue;
    const a = unitOf(leftUnit), b = unitOf(rightUnit);
    if ((a && b && a !== b && UNIT_GROUPS.some(g => g.has(a) && g.has(b))) || prefixConversion(leftUnit, rightUnit)) {
      continue; // a unit conversion such as minutes to hours or Gb/s to Tb/s: not checked
    }
    const [expr, value] = found;
    const result = Number(resultS.replaceAll(',', ''));
    if (Number.isInteger(result) && Math.abs(value - result) < 1 && (result === Math.ceil(value) || result === pyRound(value))) {
      continue; // rounded to a whole number (for example 15.2 -> 16 techs)
    }
    const tol = Math.max(Math.abs(value) * (approx ? 0.03 : 0.012), 0.006);
    if (Math.abs(value - result) > tol) {
      const pretty = expr.replaceAll('*', '×').replaceAll('/', '÷').replaceAll('( ', '(').replaceAll(' )', ')');
      issues.push(`${pretty} = ${fmtNumber(value)}, not ${resultS}`);
    }
  }
  return [...new Set(issues)];
}
