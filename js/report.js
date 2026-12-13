// The check page's report: plain text to paste into a chat or an email, so a problem on another
// computer can be read without screenshots. It holds the results, their timings, and the names and
// versions of the browser and the system. It never holds a key, a device's name, or more than one
// line of what was heard.

/** `text` on one line, at most `max` characters. */
export function oneLine(text, max = 100) {
  const t = String(text ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1).trimEnd() + '…' : t;
}

const KEY_SHAPES = [
  /sk-ant-[\w-]{8,}/g, // Anthropic keys
  /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/gi, // Deepgram keys
  /eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}/g, // tokens (JWT)
];

/** `text` with each of `secrets`, and anything shaped like a key, replaced by "[key removed]". */
export function scrubSecrets(text, secrets = []) {
  let out = String(text ?? '');
  for (const s of secrets) {
    const k = String(s ?? '').trim();
    if (k.length >= 8) out = out.split(k).join('[key removed]');
  }
  for (const re of KEY_SHAPES) out = out.replace(re, '[key removed]');
  return out;
}

/** The system's name from the browser's client hints: Windows 11 reports version 13 or later. */
export function osName(platform = '', version = '') {
  const major = parseInt(version, 10);
  if (/^windows$/i.test(platform)) return Number.isFinite(major) ? `Windows ${major >= 13 ? 11 : 10} (${version})` : 'Windows';
  if (/^macos$/i.test(platform)) return version ? `macOS ${version.replace(/(\.0)+$/, '')}` : 'macOS';
  return `${platform} ${version}`.trim() || 'unknown';
}

const MARK = { ok: 'OK', warn: 'check', bad: 'FAILED', dim: '-' };
const FACTS = [['build', 'Coach build'], ['browser', 'Browser'], ['os', 'System'], ['page', 'Page'], ['when', 'When']];

/** The report. facts: {build, browser, os, page, when}. rows: [{name, state, text, report}] in the
 *  page's order, where report is the row's line without names of devices (text when absent).
 *  heard: the words heard, of which only the first line is kept. secrets: the keys pasted on the
 *  page, removed wherever they appear (and so is anything else shaped like a key). */
export function buildReport({ facts = {}, rows = [], heard = '' } = {}, { secrets = [] } = {}) {
  const lines = ['Coach check report'];
  for (const [k, label] of FACTS) if (facts[k]) lines.push(`${label}: ${oneLine(facts[k], 160)}`);
  lines.push('');
  for (const r of rows) lines.push(`${oneLine(r.name, 80)}: ${MARK[r.state] || '-'} · ${oneLine(r.report ?? r.text, 300)}`);
  if (heard) lines.push('', `Words heard (the first line only): ${oneLine(heard, 100)}`);
  return scrubSecrets(lines.join('\n'), secrets);
}
