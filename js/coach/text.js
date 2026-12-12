// Small text rules shared by the listener and the turn logic (from copilot.py).
export const QUESTION_END = /\?["')\]]*\s*$/;
export const PROMPT_START = /\b(walk me through|talk me through|tell me|explain|describe|give me|how would you|what would you|how do you|why do|why does|what is|what's|can you|could you|compare)\b/i;

/** A finished question or prompt: closes the other side's line early at the short pause. */
export function clearQuestion(text) {
  return !!text && (QUESTION_END.test(text) || (text.endsWith('.') && PROMPT_START.test(text)));
}

/** The bare "—" reply (nothing to answer), or nothing at all. */
export function isDash(s) {
  const t = String(s).trim();
  return t === '' || /^[—–-]+$/.test(t);
}

/** True while a reply could still turn out to be the bare "—". */
export function undecided(s) {
  const t = String(s).trim();
  return t === '' || (/^[—–-]+$/.test(t) && t.length <= 2);
}

export const words = s => String(s).trim().split(/\s+/).filter(Boolean);
