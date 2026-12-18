/**
 * Fuzzy string matching utilities for sanctions screening.
 * Provides phonetic matching and Levenshtein distance calculation.
 */
import DoubleMetaphone from 'double-metaphone';
import levenshtein from 'fast-levenshtein';

/**
 * Normalize a string for comparison.
 * - Converts to lowercase
 * - Removes diacritics
 * - Removes non-alphanumeric characters
 * - Collapses whitespace
 *
 * @param {string} str - Input string
 * @returns {string}
 */
export function normalizeString(str) {
  if (typeof str !== 'string') return '';

  return (
    str
      .toLowerCase()
      // Remove diacritics (normalize to NFD, then remove combining marks)
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      // Keep only alphanumeric and spaces
      .replace(/[^a-z0-9\s]/g, '')
      // Collapse multiple spaces
      .replace(/\s+/g, ' ')
      .trim()
  );
}

/**
 * Generate phonetic representation of a string using Double Metaphone algorithm.
 * Returns the primary phonetic code.
 *
 * @param {string} str - Input string
 * @returns {string}
 */
export function metaphone(str) {
  if (typeof str !== 'string' || !str.trim()) return '';

  const normalized = normalizeString(str);
  const words = normalized.split(' ');

  // For multi-word strings, combine metaphone codes of all words
  const codes = words.map((word) => {
    if (!word) return '';
    const [primary] = DoubleMetaphone(word);
    return primary || '';
  });

  return codes.filter(Boolean).join('_');
}

/**
 * Calculate Levenshtein distance between two strings.
 * Returns the minimum number of single-character edits (insertions, deletions, substitutions)
 * required to change one string into the other.
 *
 * @param {string} str1 - First string
 * @param {string} str2 - Second string
 * @returns {number}
 */
export function levenshteinDistance(str1, str2) {
  return levenshtein.get(str1, str2);
}

/**
 * Calculate similarity score between two strings (0-1, where 1 is identical).
 * Based on Levenshtein distance.
 *
 * @param {string} str1 - First string
 * @param {string} str2 - Second string
 * @returns {number}
 */
export function similarity(str1, str2) {
  const maxLen = Math.max(str1.length, str2.length);
  if (maxLen === 0) return 1.0;

  const distance = levenshteinDistance(str1, str2);
  return 1 - distance / maxLen;
}

/**
 * Check if two strings are phonetically similar.
 *
 * @param {string} str1 - First string
 * @param {string} str2 - Second string
 * @returns {boolean}
 */
export function arePhoneticallySimilar(str1, str2) {
  const phone1 = metaphone(str1);
  const phone2 = metaphone(str2);

  return phone1 === phone2 && phone1.length > 0;
}

export default {
  normalizeString,
  metaphone,
  levenshteinDistance,
  similarity,
  arePhoneticallySimilar,
};
