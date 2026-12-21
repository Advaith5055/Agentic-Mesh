#!/usr/bin/env node
/**
 * Operator accounts for dashboard sign-in. Sign-in is off until a node has at least one account.
 *
 *   npm run operator -- add <name> [--role admin|operator|viewer]   asks for a password
 *   npm run operator -- list
 *   npm run operator -- password <name>                             set a new password
 *   npm run operator -- role <name> <admin|operator|viewer>
 *   npm run operator -- remove <name>
 *
 * By default the change is made on every node that has a database under data/ on this machine
 * (data/planner, data/executor, ...). Use --node <id> for one node, or --data-dir <folder>.
 * Accounts are local to each node and are never sent through the mesh; on a second laptop, run
 * the same command there. Nodes may be running: the change applies to the next request.
 *
 *   viewer    reads everything
 *   operator  also submits requests, approves, changes data, imports, resolves conflicts
 *   admin     also runs scenarios, uses the fault switch and archives logs
 *
 * For scripts, the password can come from the OPERATOR_PASSWORD environment variable instead.
 */
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openDatabase } from '../src/db/database.js';
import { OperatorStore, OPERATOR_ROLES } from '../src/api/auth.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(`--${name}`);
  if (i < 0) return null;
  const [, value] = args.splice(i, 2);
  return value ?? '';
};
const nodeId = flag('node');
const dataDir = flag('data-dir');
const role = flag('role') ?? 'operator';
const [command, name, extra] = args;

function usage(message) {
  if (message) console.error(`${message}\n`);
  console.error(fs.readFileSync(fileURLToPath(import.meta.url), 'utf8').split('*/')[0].replace(/^#!.*\n\/\*\*?/, '').replace(/^ \* ?/gm, '').trim());
  process.exit(message ? 1 : 0);
}

function databases() {
  if (dataDir) return [path.resolve(dataDir, 'mesh.db')];
  if (nodeId) return [path.join(ROOT, 'data', nodeId, 'mesh.db')];
  const base = path.join(ROOT, 'data');
  const found = fs.existsSync(base)
    ? fs.readdirSync(base).map((d) => path.join(base, d, 'mesh.db')).filter((f) => fs.existsSync(f))
    : [];
  if (!found.length) usage('No node database found under data/. Start the mesh once (npm run mesh), or name one with --node <id>.');
  return found;
}

function ask(question, { hidden = false } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (text) => rl.output.write(text.includes(question) ? text : '');
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer);
    });
  });
}

async function readPassword() {
  if (process.env.OPERATOR_PASSWORD) return process.env.OPERATOR_PASSWORD;
  if (!process.stdin.isTTY) usage('No terminal to ask for a password. Set OPERATOR_PASSWORD for this command.');
  const first = await ask('Password (at least 8 characters): ', { hidden: true });
  const second = await ask('Repeat the password: ', { hidden: true });
  if (first !== second) {
    console.error('The two passwords are not the same. Nothing was changed.');
    process.exit(1);
  }
  return first;
}

if (!command || command === 'help' || args.includes('--help')) usage();
if (!['add', 'list', 'password', 'role', 'remove'].includes(command)) usage(`Unknown command "${command}".`);
if (command !== 'list' && !name) usage(`"${command}" needs a name.`);
if (command === 'add' && !OPERATOR_ROLES.includes(role)) usage(`The role must be one of ${OPERATOR_ROLES.join(', ')}.`);
if (command === 'role' && !OPERATOR_ROLES.includes(extra)) usage(`Give the new role: one of ${OPERATOR_ROLES.join(', ')}.`);

const password = command === 'add' || command === 'password' ? await readPassword() : null;
let failed = false;
for (const file of databases()) {
  const label = path.relative(ROOT, path.dirname(file)) || file;
  const db = openDatabase(file);
  const store = new OperatorStore(db);
  try {
    if (command === 'list') {
      const rows = store.list();
      console.log(`${label}: ${rows.length ? '' : 'no operators, so sign-in is off'}`);
      for (const r of rows) console.log(`  ${r.name.padEnd(24)} ${r.role.padEnd(9)} added ${r.created_at.slice(0, 10)}`);
    } else if (command === 'add') {
      store.add(name, password, role);
      console.log(`${label}: added ${name} (${role})`);
    } else if (command === 'password') {
      store.setPassword(name, password);
      console.log(`${label}: new password set for ${name}`);
    } else if (command === 'role') {
      store.setRole(name, extra);
      console.log(`${label}: ${name} is now ${extra}`);
    } else if (command === 'remove') {
      console.log(store.remove(name) ? `${label}: removed ${name}` : `${label}: there is no operator called ${name}`);
    }
    if (command !== 'list') {
      const rows = store.list();
      if (rows.length === 0) console.log(`  ${label} has no operators left, so sign-in is off there.`);
      else if (!rows.some((r) => r.role === 'admin')) console.log(`  Note: ${label} has no admin, so nobody there can run scenarios or archive logs.`);
    }
  } catch (error) {
    failed = true;
    console.error(`${label}: ${error.message}`);
  } finally {
    db.close();
  }
}
process.exit(failed ? 1 : 0);
