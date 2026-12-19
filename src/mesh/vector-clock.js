/** Vector clock helpers (Definition 1 in the paper). Clocks are plain { nodeId: counter } objects. */

export const ClockOrder = Object.freeze({
  EQUAL: 'EQUAL',
  ANCESTOR: 'ANCESTOR', // a < b
  DESCENDANT: 'DESCENDANT', // a > b
  CONCURRENT: 'CONCURRENT',
});

export function compareVectorClocks(a = {}, b = {}) {
  let less = false;
  let greater = false;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const x = a[key] ?? 0;
    const y = b[key] ?? 0;
    if (x < y) less = true;
    if (x > y) greater = true;
  }
  if (less && greater) return ClockOrder.CONCURRENT;
  if (less) return ClockOrder.ANCESTOR;
  if (greater) return ClockOrder.DESCENDANT;
  return ClockOrder.EQUAL;
}

/**
 * Causal delivery condition (1): the envelope is the sender's next mutation and every mutation
 * it depends on from other nodes has already been applied here.
 */
export function isDeliverable(remote, local, sender) {
  if ((remote[sender] ?? 0) !== (local[sender] ?? 0) + 1) return false;
  for (const [node, count] of Object.entries(remote)) {
    if (node !== sender && count > (local[node] ?? 0)) return false;
  }
  return true;
}

/** True when the envelope's own counter is already covered locally (an old redelivery). */
export function isStale(remote, local, sender) {
  return (remote[sender] ?? 0) <= (local[sender] ?? 0);
}
