/**
 * Role permission matrix (Section IV / invariants 1, 2 and 10). A node's role comes only from
 * its own server configuration; anything a client claims about roles is ignored.
 */
export const PERMISSIONS = Object.freeze({
  peer: ['route', 'plan', 'infer', 'approve', 'mutate', 'execute', 'audit'],
  router: ['route'],
  planner: ['plan', 'infer', 'approve'],
  executor: ['mutate', 'execute'],
  validator: ['infer', 'audit'],
});

export const ROLE_DESCRIPTIONS = Object.freeze({
  peer: 'All-in-one node: plans, approves, executes and stores data.',
  router: 'Ingress gateway: forwards requests to a planner or executor.',
  planner: 'Turns requests into validated plans. Never writes data.',
  executor: 'Re-validates approved plans and commits them. Runs no model.',
  validator: 'Read-only auditor: checks proposals and reviews the schema.',
});

export const can = (role, action) => (PERMISSIONS[role] ?? []).includes(action);

export class RoleError extends Error {
  constructor(role, action) {
    super(`A ${role} node is not allowed to ${action}`);
    this.status = 403;
    this.code = 'ROLE_FORBIDDEN';
    this.role = role;
    this.action = action;
  }
}

export function assertCan(role, action) {
  if (!can(role, action)) throw new RoleError(role, action);
}
