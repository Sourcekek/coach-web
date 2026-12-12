// Key terms from the prep, for the speech recognizer: the names, company and jargon a call is likely
// to use and a general speech model may mishear. Deepgram takes them as key terms and Chrome's
// on-device recognizer as phrases. First, the items of a terms section in the prep (a heading with
// terms, names, glossary, vocabulary, jargon or keywords in it); then the words the prep itself marks
// as special: acronyms (OTDR), mixed case (PostgreSQL) and capitalized names inside a sentence.
export const MAX_TERMS = 50;

const HEADING = /^\s{0,3}#{1,6}\s+(.*)$/;
const TERMS_HEADING = /\b(terms?|names|glossary|vocabulary|jargon|keywords?|key words)\b/i;
const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+/;
const WORD = /[A-Za-z][A-Za-z0-9&'’+./-]*[A-Za-z0-9+]|[A-Za-z]/g;
const ACRONYM = /^(?=(?:[^A-Z]*[A-Z]){2})[A-Z0-9&+./-]{2,12}$/;
const MIXED = /[a-z][A-Z]|^[A-Z]{2,}[a-z]{2,}/;
const CAPITAL = /^[A-Z][a-z’']+$/;
const SKIP_ACRONYMS = new Set(['AM', 'PM', 'OK', 'TBD', 'FYI', 'ASAP', 'ETA', 'TODO', 'ID', 'NA', 'N/A', 'Q&A']);
const SKIP_WORDS = new Set([
  "I", "I'm", "I've", "I'd", "I'll", 'Mr', 'Mrs', 'Ms', 'Dr', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday',
  'Saturday', 'Sunday', 'January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September',
  'October', 'November', 'December', 'English', 'Yes', 'No', 'Note', 'Notes', 'Example', 'Question', 'Questions',
  'Answer', 'Answers', 'Role', 'Company', 'Team', 'Interview', 'Meeting', 'Prep', 'Call', 'Why', 'What', 'How',
]);

function clean(term) {
  return term.replace(/[*_`"“”]+/g, '').replace(/\s+/g, ' ').replace(/^[\s,.;:()-]+|[\s,.;:()-]+$/g, '');
}

/** Up to `max` key terms, most useful first. */
export function prepTerms(prep, max = MAX_TERMS) {
  const scores = new Map(); // lower-case term -> {term, score, first}
  let order = 0;
  const add = (raw, score) => {
    const term = clean(raw);
    if (term.length < 2 || term.length > 40 || term.split(' ').length > 4) return;
    const k = term.toLowerCase();
    const s = scores.get(k);
    if (s) s.score += score;
    else scores.set(k, { term, score, first: order++ });
  };
  let inTerms = false, inCode = false;
  for (const line of (prep || '').split(/\r?\n/)) {
    if (/^\s*```/.test(line)) { inCode = !inCode; continue; }
    if (inCode) continue;
    const h = HEADING.exec(line);
    if (h) {
      inTerms = TERMS_HEADING.test(h[1]);
      for (const w of h[1].match(WORD) || []) markWord(w, false, add); // headings are title case: only acronyms and mixed case
      continue;
    }
    if (inTerms && line.trim()) {
      const item = line.replace(BULLET, '');
      const head = item.split(/\s[—–-]\s|:\s/)[0]; // "term: what it means" / "term — what it means"
      for (const t of head.split(/[,;]/)) add(t, 100);
      continue;
    }
    for (const sentence of line.replace(BULLET, '').split(/(?<=[.!?])\s+|:\s+/)) scanSentence(sentence, add);
  }
  return [...scores.values()].sort((a, b) => b.score - a.score || a.first - b.first).slice(0, max).map(s => s.term);
}

const norm = w => w.replace(/['’]s$/, '').replace(/[.'’]+$/, ''); // Acme's -> Acme

function markWord(w, capitalOk, add) {
  const word = norm(w);
  if (ACRONYM.test(word)) { if (!SKIP_ACRONYMS.has(word)) add(word, 2); return true; }
  if (MIXED.test(word)) { add(word, 3); return true; }
  return capitalOk && CAPITAL.test(word) && !SKIP_WORDS.has(word);
}

/** Acronyms and mixed case anywhere; runs of capitalized words after the sentence's first word. */
function scanSentence(sentence, add) {
  const words = sentence.replace(/[*_`]+/g, '').match(WORD) || [];
  let run = [];
  const flush = () => { if (run.length) add(run.join(' '), run.length > 1 ? 2 : 1); run = []; };
  words.forEach((w, i) => {
    const special = markWord(w, i > 0, add);
    const n = norm(w);
    if (special === true && i > 0 && (CAPITAL.test(n) || (/^[A-Z]/.test(n) && MIXED.test(n)))) run.push(n); // GitHub Actions
    else flush();
  });
  flush();
}
