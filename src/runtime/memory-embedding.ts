/**
 * A dependency-free embedding for memory recall.
 *
 * The Runtime may not add a model dependency just to rank twelve memories, and
 * a remote embedding call on every turn would add latency and cost to the one
 * path that must stay fast. So embedding is local, deterministic, and cheap:
 * hashed character n-grams projected into a fixed vector, compared by cosine.
 *
 * Character n-grams, not word tokens, because this product is used in Chinese
 * and English at once — words are not whitespace-delimited in the former, and
 * subword overlap still catches "部署" inside "周五部署窗口".
 *
 * It is weaker than a trained model on synonyms ("release" vs "部署" share
 * nothing). It is much stronger than recency, and it is explainable: the same
 * text always yields the same vector.
 */
export const EMBEDDING_DIMENSIONS = 256;

function hash(value: string): number {
  // FNV-1a: small, fast, and stable across runs and platforms.
  let hashValue = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hashValue ^= value.charCodeAt(index);
    hashValue = Math.imul(hashValue, 0x01000193) >>> 0;
  }
  return hashValue;
}

/** Normalizes case and whitespace so "Deploy  Friday" and "deploy friday" agree. */
function normalize(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

export function embedText(text: string): Float64Array {
  const vector = new Float64Array(EMBEDDING_DIMENSIONS);
  const normalized = normalize(text);
  if (normalized.length === 0) return vector;
  const padded = ` ${normalized.replaceAll(' ', '_')} `;
  for (let size = 2; size <= 4; size += 1) {
    // Longer n-grams are more specific, so they weigh more.
    const weight = size - 1;
    for (let index = 0; index + size <= padded.length; index += 1) {
      const gram = padded.slice(index, index + size);
      const bucket = hash(gram) % EMBEDDING_DIMENSIONS;
      vector[bucket] = (vector[bucket] ?? 0) + weight;
    }
  }
  return vector;
}

export function cosineSimilarity(left: Float64Array, right: Float64Array): number {
  let dot = 0;
  let leftNorm = 0;
  let rightNorm = 0;
  for (let index = 0; index < EMBEDDING_DIMENSIONS; index += 1) {
    const a = left[index] ?? 0;
    const b = right[index] ?? 0;
    dot += a * b;
    leftNorm += a * a;
    rightNorm += b * b;
  }
  if (leftNorm === 0 || rightNorm === 0) return 0;
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm));
}
