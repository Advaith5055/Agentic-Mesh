/**
 * Role permission matrix (Section IV / invariants 1, 2 and 10). A node's role comes only from
 * its own server configuration; anything a client claims about roles is ignored.
 */
/*
 * `deliberate` (an extension to the paper's matrix): the node's agent may take part in
 * agent-to-agent dialogue and call the model for that purpose only. It grants no planning and no
 * writes: an executor's agent can question or object to a plan but never produce one.
 */
export const PERMISSIONS = Object.freeze({
  peer: ['route', 'plan', 'infer', 'approve', 'mutate', 'execute', 'audit', 'deliberate'],
  router: ['route'],
  planner: ['plan', 'infer', 'approve', 'deliberate'],
  executor: ['mutate', 'execute', 'deliberate'],
  validator: ['infer', 'audit', 'deliberate'],
});

export const ROLE_DESCRIPTIONS = Object.freeze({
  peer: 'All-in-one node: plans, approves, executes and stores data.',
  router: 'Ingress gateway: forwards requests to a planner or executor.',
  planner: 'Turns requests into validated plans and argues for them with other agents. Never writes data.',
  executor: 'Reviews plans in dialogue, then re-validates approved plans and commits them. Never plans.',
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
