/**
 * Face descriptor similarity, using the same formula as Human.js `match.similarity`
 * (the library that produces the descriptors). Returns 0..1.
 */

export const SAME_PERSON = 0.5; // Human.js documented match threshold
export const DIFFERENT_PERSON = 0.3; // Below this, two faces are confidently not the same

export function faceSimilarity(a, b) {
  if (!a?.length || a.length !== b?.length) return 0;
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += (a[i] - b[i]) ** 2;
  const norm = (1 - Math.sqrt(25 * sum) / 100 - 0.2) / 0.6;
  return Math.max(0, Math.min(1, norm));
}
