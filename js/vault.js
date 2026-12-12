// "Remember on this device": the keys, the prep and a few settings, encrypted with a passphrase and
// kept in this site's localStorage. Off by default; with it off, nothing is ever written.
//
// The passphrase is never stored. PBKDF2-SHA-256 (600,000 rounds, a random 16-byte salt) turns it
// into an AES-GCM-256 key, which stays in this tab's memory as a non-extractable CryptoKey while the
// tab is open, so later changes can be saved without asking again. Each save uses a fresh 12-byte IV,
// and the stored header (version, KDF, rounds, salt) is bound to the ciphertext as additional data,
// so editing it makes the passphrase fail rather than weakening anything. Someone with a copy of the
// browser profile sees only ciphertext; how long it resists guessing depends on the passphrase.
export const VAULT_ITEM = 'coach-web.remembered';
export const KDF_ROUNDS = 600_000;
export const MIN_PASSPHRASE = 10;

const enc = new TextEncoder();
const dec = new TextDecoder();

export class VaultError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
  }
}

/** Base64 without spreading a large array into a call (a prep can be megabytes). */
export function toB64(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
export function fromB64(text) {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

async function deriveKey(passphrase, salt, rounds) {
  const base = await crypto.subtle.importKey('raw', enc.encode(passphrase.normalize('NFKC')), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: rounds }, base,
    { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

const headerOf = (rounds, salt) => ({ v: 1, kdf: 'PBKDF2-SHA-256', rounds, cipher: 'AES-GCM-256', salt: toB64(salt) });
const aad = head => enc.encode(JSON.stringify([head.v, head.kdf, head.rounds, head.cipher, head.salt]));

export class Vault {
  /** storage: a Storage (localStorage by default); rounds: PBKDF2 rounds for a new passphrase;
   *  minRounds: the fewest a saved record may claim (lower only in tests); events: where the browser
   *  reports other tabs' changes to storage (the window); onLock(): called when this tab locks
   *  because what is saved here was forgotten, or saved under another passphrase, in another tab. */
  constructor({ storage = globalThis.localStorage, rounds = KDF_ROUNDS, minRounds = 100_000, events = globalThis, onLock = () => {} } = {}) {
    this.storage = storage;
    this.rounds = rounds;
    this.minRounds = minRounds;
    this.onLock = onLock;
    this.key = null;
    this.head = null;
    this.epoch = 0; // counts forgets and locks: work begun before one never writes after it
    events?.addEventListener?.('storage', e => {
      if (this.key && (e.key === VAULT_ITEM || e.key === null) && !this._isThis(e.newValue)) this._lock();
    });
  }

  /** Whether `raw` (a stored record) is this vault's: the same salt, so the same passphrase's key. */
  _isThis(raw, salt = this.head?.salt) {
    try { return !!raw && !!salt && JSON.parse(raw)?.salt === salt; } catch { return false; }
  }

  _stored() {
    try { return this.storage.getItem(VAULT_ITEM); } catch { return null; }
  }

  /** Lock because another tab forgot or replaced what is saved here. */
  _lock() {
    this.key = null;
    this.head = null;
    this.epoch += 1;
    try { this.onLock(); } catch {}
  }

  /** Whether something is saved here (locked or not). */
  exists() {
    try { return !!this.storage?.getItem(VAULT_ITEM); } catch { return false; }
  }

  get unlocked() { return !!this.key; }

  /** Start remembering with a new passphrase, saving `data` at once. */
  async create(passphrase, data) {
    if ((passphrase || '').normalize('NFKC').length < MIN_PASSPHRASE) {
      throw new VaultError(`Use a passphrase of at least ${MIN_PASSPHRASE} characters (four random words work well)`, 'short');
    }
    const epoch = this.epoch;
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const key = await deriveKey(passphrase, salt, this.rounds);
    if (this.epoch !== epoch) throw new VaultError('Turned off before it was saved: nothing is saved', 'forgotten');
    this.key = key;
    this.head = headerOf(this.rounds, salt);
    let saved = false;
    try {
      saved = await this.save(data, { first: true });
    } catch (e) {
      if (this.epoch === epoch) { this.key = null; this.head = null; }
      throw e;
    }
    if (!saved) throw new VaultError('Turned off before it was saved: nothing is saved', 'forgotten');
  }

  /** Open what is saved here. Returns the saved data; keeps the key for later saves. */
  async unlock(passphrase) {
    const rec = this.read();
    const epoch = this.epoch;
    let key, plain;
    try {
      key = await deriveKey(passphrase || '', fromB64(rec.salt), rec.rounds);
      plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(rec.iv), additionalData: aad(rec) }, key, fromB64(rec.data));
    } catch {
      throw new VaultError("That passphrase doesn't open what is saved here", 'wrong');
    }
    if (this.epoch !== epoch || !this._isThis(this._stored(), rec.salt)) {
      throw new VaultError('What was saved here was forgotten while it was opening', 'forgotten');
    }
    this.key = key;
    this.head = headerOf(rec.rounds, fromB64(rec.salt));
    return JSON.parse(dec.decode(plain));
  }

  /** Encrypt `data` with a fresh IV and store it, replacing what was there. Resolves true once
   *  stored; false, storing nothing, when it was forgotten or locked while encrypting, or when what
   *  is saved here is no longer this vault (forgotten or replaced in another tab: then it locks).
   *  `first`: the save that creates the record. */
  async save(data, { first = false } = {}) {
    const { key, head, epoch } = this;
    if (!key) throw new VaultError('Unlock first', 'locked');
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad(head) }, key, enc.encode(JSON.stringify(data)));
    if (this.epoch !== epoch) return false;
    if (!first && !this._isThis(this._stored())) { this._lock(); return false; }
    const record = JSON.stringify({ ...head, iv: toB64(iv), data: toB64(new Uint8Array(ct)) });
    try {
      this.storage.setItem(VAULT_ITEM, record);
    } catch {
      throw new VaultError("This browser wouldn't save it (storage is full or blocked)", 'storage');
    }
    return true;
  }

  /** The stored record, checked for shape. */
  read() {
    let raw = null, rec = null;
    try { raw = this.storage.getItem(VAULT_ITEM); } catch { raw = null; }
    if (!raw) throw new VaultError('Nothing is saved on this device', 'none');
    try { rec = JSON.parse(raw); } catch { rec = null; }
    const ok = rec && rec.v === 1 && rec.kdf === 'PBKDF2-SHA-256' && rec.cipher === 'AES-GCM-256' && Number.isInteger(rec.rounds)
      && rec.rounds >= this.minRounds && [rec.salt, rec.iv, rec.data].every(x => typeof x === 'string');
    if (!ok) throw new VaultError("What is saved here isn't in a format this page reads", 'format');
    return rec;
  }

  /** Remove what is saved here and drop the key. Final: a save, create or unlock under way writes
   *  nothing after it. */
  forget() {
    try { this.storage?.removeItem(VAULT_ITEM); } catch {}
    this.key = null;
    this.head = null;
    this.epoch += 1;
  }
}
