/**
 * Operator sign-in.
 *
 * Off until a node has at least one operator account (add one with `npm run operator -- add`).
 * From then on every API call and the live WebSocket need a session, and the name written to the
 * audit trail is the signed-in operator's, not whatever the browser claims.
 *
 *   accounts   a local table, never replicated: password hashes do not travel through the mesh.
 *              Passwords are stored as scrypt hashes with a per-account salt.
 *   sessions   a signed token (HMAC-SHA256 with a key derived from MESH_SECRET) that carries the
 *              name and an expiry. Nothing is stored for it; on every request the account is
 *              looked up again, so removing an operator or changing a role takes effect at once.
 *   roles      viewer reads; operator also submits, approves, changes data and resolves conflicts;
 *              admin also runs scenarios, uses the fault switch and archives logs.
 *   nodes      one node calling another (the scenario runner) proves it holds MESH_SECRET with a
 *              short-lived signed timestamp.
 *
 * Sessions are only as private as MESH_SECRET. With the development default anyone could forge
 * one, which the node says in its warnings.
 */
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';

export const OPERATOR_ROLES = ['viewer', 'operator', 'admin'];
const RANK = { viewer: 1, operator: 2, admin: 3 };
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{1,39}$/;
const MIN_PASSWORD = 8;
const MAX_FAILURES = 5;
const FAILURE_WINDOW_MS = 5 * 60_000;
const MESH_TOKEN_WINDOW_MS = 60_000;

export class AuthError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(String(password), salt, 64).toString('hex') };
}

const sameText = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** The operator accounts of one node. */
export class OperatorStore {
  constructor(db) {
    this.db = db;
  }

  count() {
    return this.db.prepare('SELECT COUNT(*) AS n FROM operators').get().n;
  }

  list() {
    return this.db.prepare('SELECT name, role, created_at FROM operators ORDER BY name COLLATE NOCASE').all();
  }

  get(name) {
    return this.db.prepare('SELECT name, role, created_at FROM operators WHERE name = ? COLLATE NOCASE').get(String(name ?? '').trim()) ?? null;
  }

  add(name, password, role = 'operator') {
    const clean = String(name ?? '').trim();
    if (!NAME.test(clean)) throw new AuthError(400, 'BAD_NAME', 'A name is 2 to 40 letters, digits, spaces, dots, dashes or underscores, starting with a letter or digit');
    if (!OPERATOR_ROLES.includes(role)) throw new AuthError(400, 'BAD_ROLE', `The role must be one of ${OPERATOR_ROLES.join(', ')}`);
    checkPassword(password);
    if (this.get(clean)) throw new AuthError(409, 'EXISTS', `There is already an operator called ${clean}`);
    const { salt, hash } = hashPassword(password);
    this.db.prepare('INSERT INTO operators (name, role, salt, hash, created_at) VALUES (?, ?, ?, ?, ?)').run(clean, role, salt, hash, new Date().toISOString());
    return this.get(clean);
  }

  setPassword(name, password) {
    checkPassword(password);
    const { salt, hash } = hashPassword(password);
    const changed = this.db.prepare('UPDATE operators SET salt = ?, hash = ? WHERE name = ? COLLATE NOCASE').run(salt, hash, String(name ?? '').trim()).changes;
    if (!changed) throw new AuthError(404, 'NOT_FOUND', `There is no operator called ${name}`);
  }

  setRole(name, role) {
    if (!OPERATOR_ROLES.includes(role)) throw new AuthError(400, 'BAD_ROLE', `The role must be one of ${OPERATOR_ROLES.join(', ')}`);
    const changed = this.db.prepare('UPDATE operators SET role = ? WHERE name = ? COLLATE NOCASE').run(role, String(name ?? '').trim()).changes;
    if (!changed) throw new AuthError(404, 'NOT_FOUND', `There is no operator called ${name}`);
  }

  remove(name) {
    return this.db.prepare('DELETE FROM operators WHERE name = ? COLLATE NOCASE').run(String(name ?? '').trim()).changes > 0;
  }

  /** The account if the password is right, otherwise null. Takes the same time either way. */
  check(name, password) {
    const row = this.db.prepare('SELECT name, role, salt, hash FROM operators WHERE name = ? COLLATE NOCASE').get(String(name ?? '').trim());
    const { hash } = hashPassword(String(password ?? ''), row?.salt ?? 'no-such-operator-salt');
    if (!row || !sameText(hash, row.hash)) return null;
    return { name: row.name, role: row.role };
  }
}

function checkPassword(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) throw new AuthError(400, 'WEAK_PASSWORD', `A password needs at least ${MIN_PASSWORD} characters`);
  if (password.length > 200) throw new AuthError(400, 'WEAK_PASSWORD', 'A password may have at most 200 characters');
}

const b64 = (value) => Buffer.from(value).toString('base64url');
const keyFor = (secret, purpose) => createHmac('sha256', String(secret)).update(`agentic-mesh ${purpose} v1`).digest();
const mac = (key, text) => createHmac('sha256', key).update(text).digest('base64url');

/** What one node sends another to prove it holds the mesh secret: a signed timestamp. */
export function meshCallToken(secret, now = Date.now()) {
  return `${now}.${mac(keyFor(secret, 'node call'), String(now))}`;
}

/** The lowest role that may make this request. */
export function requiredRole(method, path) {
  if (method === 'GET' || method === 'HEAD') return 'viewer';
  if (/^\/api\/(faults|scenarios\/|storage\/archive)/.test(path)) return 'admin';
  return 'operator';
}

const CAN = { viewer: 'only view', operator: 'not run scenarios, use the fault switch or archive logs' };

export function createAuth({ db, secret, sessionHours = 12, now = () => Date.now() }) {
  const store = new OperatorStore(db);
  const sessionKey = keyFor(secret, 'operator session');
  const failures = new Map(); // "name|address" -> [timestamps]

  function issue(operator) {
    const expires = now() + sessionHours * 3_600_000;
    const body = b64(JSON.stringify({ n: operator.name, exp: expires, id: randomBytes(6).toString('hex') }));
    return { token: `${body}.${mac(sessionKey, body)}`, name: operator.name, role: operator.role, expires_at: new Date(expires).toISOString() };
  }

  /** The current account behind a session token, or null. */
  function verify(token) {
    const [body, signature, extra] = String(token ?? '').split('.');
    if (!body || !signature || extra !== undefined || !sameText(signature, mac(sessionKey, body))) return null;
    let payload;
    try {
      payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    } catch {
      return null;
    }
    if (typeof payload?.n !== 'string' || !(payload.exp > now())) return null;
    const account = store.get(payload.n);
    return account ? { name: account.name, role: account.role, expires_at: new Date(payload.exp).toISOString() } : null;
  }

  function verifyMeshToken(token) {
    const [stamp, signature, extra] = String(token ?? '').split('.');
    if (!stamp || !signature || extra !== undefined || !/^\d{10,16}$/.test(stamp)) return false;
    if (Math.abs(now() - Number(stamp)) > MESH_TOKEN_WINDOW_MS) return false;
    return sameText(signature, mac(keyFor(secret, 'node call'), stamp));
  }

  function login(name, password, { address = 'unknown' } = {}) {
    const key = `${String(name ?? '').trim().toLowerCase()}|${address}`;
    const recent = (failures.get(key) ?? []).filter((t) => now() - t < FAILURE_WINDOW_MS);
    if (recent.length >= MAX_FAILURES) {
      throw new AuthError(429, 'TOO_MANY_ATTEMPTS', 'Too many wrong passwords. Wait five minutes and try again');
    }
    const operator = store.check(name, password);
    if (!operator) {
      failures.set(key, [...recent, now()]);
      if (failures.size > 5000) failures.clear();
      throw new AuthError(401, 'BAD_CREDENTIALS', 'The name or the password is not right');
    }
    failures.delete(key);
    return issue(operator);
  }

  /**
   * Who is making this request: { name, role, via } or null.
   * `header` is the Authorization header: "Bearer <session>" or "Mesh <node call token>".
   */
  function authenticate(header, { claimedName = null } = {}) {
    const [scheme, value] = String(header ?? '').split(/\s+/, 2);
    if (/^bearer$/i.test(scheme)) {
      const who = verify(value);
      return who ? { ...who, via: 'session' } : null;
    }
    if (/^mesh$/i.test(scheme) && verifyMeshToken(value)) return { name: claimedName || 'Another node', role: 'admin', via: 'node' };
    return null;
  }

  return {
    store,
    required: () => store.count() > 0,
    issue,
    verify,
    login,
    authenticate,
    allows: (role, method, path) => RANK[role] >= RANK[requiredRole(method, path)],
    refusal: (role) => `Your account (${role}) can ${CAN[role] ?? 'not do this'}`,
    meshToken: () => meshCallToken(secret, now()),
  };
}
