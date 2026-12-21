/**
 * Sign-in for the command-line scripts. When a node has operator accounts, set
 *   MESH_OPERATOR=<name>  MESH_PASSWORD=<password>
 * before running a script and it signs in first. Without accounts nothing is needed.
 */
const sessions = new Map(); // node address -> Promise<headers>

export function sessionHeaders(base) {
  if (!sessions.has(base)) sessions.set(base, signIn(base));
  return sessions.get(base);
}

async function signIn(base) {
  let info;
  try {
    info = await (await fetch(`${base}/api/session`, { signal: AbortSignal.timeout(10_000) })).json();
  } catch {
    return {}; // unreachable: the script's own call reports that properly
  }
  if (!info?.required) return {};
  const name = process.env.MESH_OPERATOR;
  const password = process.env.MESH_PASSWORD;
  if (!name || !password) {
    throw new Error(`${base} needs an operator to sign in. Set MESH_OPERATOR and MESH_PASSWORD for this command.`);
  }
  const headers = { 'content-type': 'application/json' };
  if (process.env.MESH_API_KEY) headers['x-api-key'] = process.env.MESH_API_KEY;
  const res = await fetch(`${base}/api/login`, { method: 'POST', headers, body: JSON.stringify({ name, password }), signal: AbortSignal.timeout(10_000) });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(`Could not sign in to ${base} as ${name}: ${data?.error?.message ?? `HTTP ${res.status}`}`);
  return { authorization: `Bearer ${data.token}` };
}
