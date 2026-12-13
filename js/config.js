// Where the page sends things. On the published site: only Anthropic and Deepgram (the page's
// Content-Security-Policy allows nothing else). On this Mac's dev server with ?mock=1 the page
// talks to the local stand-ins instead; that switch works only on 127.0.0.1/localhost, and the
// published policy would block any other host anyway.
import { DEEPGRAM_URL } from './stt/deepgram.js';

export const BUILD = '98f86ae4225a';
export const ANTHROPIC_URL = 'https://api.anthropic.com';
export const DEV_HOST = ['127.0.0.1', 'localhost'].includes(globalThis.location?.hostname);
export const MOCK = DEV_HOST && new URLSearchParams(globalThis.location?.search || '').get('mock') === '1';

export const MOCK_KEYS = { deepgram: 'mock-deepgram-key', anthropic: 'mock-anthropic-key' };

/** What a copied key can bring along that no key has: spaces, line breaks, and invisible format
 *  characters (zero-width spaces and joiners, direction marks, a byte-order mark, a soft hyphen). */
const STRAY = /[\s\p{Cf}]/gu;
/** Every character either provider's keys have (Anthropic's: sk-ant-, then letters, digits, "-" and
 *  "_"; Deepgram's: 40 hexadecimal characters), and "." for kinds to come. Anything else can't go in
 *  a header or a WebSocket protocol, and the browser's error would repeat the key. */
const KEY_CHARS = /^[A-Za-z0-9._-]+$/;
const PROVIDERS = {
  anthropic: { name: 'Anthropic', a: 'an', shape: 'starts sk-ant-', looks: k => k.startsWith('sk-ant-') },
  deepgram: { name: 'Deepgram', a: 'a', shape: 'is 40 characters of 0–9 and a–f', looks: k => /^[0-9a-f]{40}$/i.test(k) },
};

/** A pasted key without what a copy brings along (see STRAY). */
export const cleanKey = value => String(value ?? '').replace(STRAY, '');

/** The key pasted for `provider` ('anthropic' or 'deepgram'), ready to send: { key }, with key ''
 *  when the box is empty; or { key: '', problem } when it can't be sent: a character no key has, or
 *  the other provider's key in this box. The problem is a fixed sentence that never repeats the key.
 *  Nothing else about a key is judged: any kind of Anthropic key works (sk-ant-api03-, sk-ant-usr-,
 *  sk-ant-sa-, and kinds to come), and the check page asks the provider whether it does. */
export function readKey(value, provider) {
  const key = cleanKey(value), p = PROVIDERS[provider];
  if (!key) return { key: '' };
  if (!KEY_CHARS.test(key)) {
    return { key: '', problem: `The ${p.name} key has a character no key has, so it wasn't sent. Copy it again from ${p.name}'s site and paste it here.` };
  }
  const other = Object.entries(PROVIDERS).find(([id]) => id !== provider)[1];
  if (other.looks(key)) {
    return { key: '', problem: `That is ${other.a} ${other.name} key in the ${p.name} box (${other.a} ${other.name} key ${other.shape}), so it wasn't sent. Paste it in the ${other.name} box.` };
  }
  return { key };
}

/** Keys and passphrases are typed into masked text fields (class "secret"), not password fields, so no
 *  password manager offers to save a key, or a passphrase, or pairs a key with the passphrase as its
 *  user name. A browser that can't mask text gets password fields instead: hidden matters more. */
export function maskSecrets(doc = globalThis.document) {
  if (!doc || globalThis.CSS?.supports?.('-webkit-text-security', 'disc')) return;
  for (const el of doc.querySelectorAll('input.secret')) el.type = 'password';
}

export function endpoints() {
  if (!MOCK) return { deepgram: DEEPGRAM_URL, anthropic: ANTHROPIC_URL, mock: false };
  const ws = location.origin.replace(/^http/, 'ws');
  return { deepgram: `${ws}/mock/deepgram/v1/listen`, anthropic: `${location.origin}/mock/anthropic`, mock: true };
}
