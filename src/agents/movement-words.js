/**
 * How people describe stock movements, and how requests name items. Shared by the planner's
 * deterministic clean-up and the reviewing agent's scope check, so both read a request the same
 * way. Deliberately small: these are hints that are logged and checked, never silent guesses.
 */

export const REASON_WORDS = {
  sale: /\b(sold|sells?|sales?|selling|bought|purchased by|customers? (?:took|bought))\b/i,
  delivery: /\b(deliver(?:y|ies|ed)?|arriv(?:ed|al|als)|receiv(?:e|ed|ing)|came in|restock(?:ed)?|got in|shipment|order came)\b/i,
  waste: /\b(waste[ds]?|spoil(?:ed|t)?|expired?|went bad|gone off|went off|damaged|broken|thrown (?:away|out)|binned|written off|write off|mouldy|moldy|rotten)\b/i,
  return: /\b(return(?:s|ed)?|refund(?:s|ed)?|brought back)\b/i,
  correction: /\b(stocktake|stock take|recount(?:ed)?|miscount(?:ed)?|count(?:ed)? (?:is|was|shows)|correct(?:ion|ed)?|adjust(?:ment|ed)?)\b/i,
};

/** Movement reasons a request talks about, e.g. ['sale'] for "we sold 4 loaves". */
export function reasonsIn(text) {
  return Object.entries(REASON_WORDS).filter(([, re]) => re.test(String(text))).map(([reason]) => reason);
}

/** Any wording that describes a stock event. */
export const mentionsMovement = (text) => reasonsIn(text).length > 0;

const normalise = (text) => ` ${String(text).toLowerCase().replace(/[^a-z0-9-]+/g, ' ')} `;

/** The words of an item name that identify it: no sizes or counts ("1L", "250g", "(6)"). */
export function nameWords(name) {
  return (String(name).toLowerCase().match(/[a-z][a-z-]{2,}/g) ?? []).filter((w) => !['each', 'the', 'and', 'with'].includes(w));
}

const hasWord = (text, word) => {
  const stem = word.replace(/(es|s)$/, '');
  return text.includes(` ${word} `) || text.includes(` ${word}s `) || text.includes(` ${word}es `) || (stem.length >= 4 && text.includes(` ${stem}`));
};

/**
 * How strongly a request names an item: 'sku' or 'full' (every name word appears), 'partial'
 * (at least one), or null.
 */
export function itemMention(request, item) {
  const text = normalise(request);
  if (item.sku && text.includes(` ${String(item.sku).toLowerCase()} `)) return 'sku';
  const words = nameWords(item.name);
  if (!words.length) return null;
  const found = words.filter((w) => hasWord(text, w)).length;
  if (found === words.length) return 'full';
  return found > 0 ? 'partial' : null;
}
