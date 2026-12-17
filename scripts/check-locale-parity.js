#!/usr/bin/env node

/**
 * Locale Key Parity Checker
 * 
 * Compares all locale files against en.json to ensure:
 * 1. All locale files have the same keys as en.json (no missing keys)
 * 2. No locale files have extra keys not present in en.json (no orphaned keys)
 */

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const LOCALES_DIR = path.join(__dirname, '../frontend/src/i18n/locales');
const EN_FILE = path.join(LOCALES_DIR, 'en.json');

// Separator that cannot appear in JSON object keys, used to join path segments
// so literal dotted keys (e.g. 'auth.login.title') are never split.
const PATH_SEPARATOR = '\u0000';

/**
 * Recursively collects leaf paths as arrays of actual object keys.
 * Example: { a: { b: 'value' } } => [['a', 'b']]
 * A literal key 'auth.login.title' stays a single segment: [['auth.login.title']]
 */
function collectKeyPaths(obj, prefix = []) {
  const paths = [];

  for (const key of Object.keys(obj)) {
    const pathSegments = [...prefix, key];
    const value = obj[key];

    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      paths.push(...collectKeyPaths(value, pathSegments));
    } else {
      paths.push(pathSegments);
    }
  }

  return paths;
}

/**
 * Flattens nested JSON object into displayable keys joined with a separator
 * that cannot appear in keys, preserving literal dotted keys.
 */
function flattenKeys(obj) {
  return collectKeyPaths(obj).map(segments => segments.join(PATH_SEPARATOR));
}

/**
 * Loads and flattens a locale JSON file
 */
function loadLocaleKeys(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const json = JSON.parse(content);
    return flattenKeys(json);
  } catch (error) {
    console.error(`Error loading ${filePath}:`, error.message);
    process.exit(1);
  }
}

/**
 * Formats a flattened key for display (restores dots between path segments)
 */
function formatKey(key) {
  return key.split(PATH_SEPARATOR).join('.');
}

/**
 * Finds the difference between two arrays
 */
function arrayDiff(arr1, arr2) {
  const set = new Set(arr2);
  return arr1.filter(item => !set.has(item));
}

function main() {
  console.log('🔍 Checking locale key parity...\n');
  
  // Load English (source of truth) keys
  const enKeys = loadLocaleKeys(EN_FILE);
  console.log(`✓ Loaded ${enKeys.length} keys from en.json\n`);
  
  // Get all locale files except en.json
  const localeFiles = fs.readdirSync(LOCALES_DIR)
    .filter(file => file.endsWith('.json') && file !== 'en.json')
    .map(file => ({
      name: file,
      path: path.join(LOCALES_DIR, file),
      locale: file.replace('.json', '')
    }));
  
  let hasErrors = false;
  const results = [];
  
  // Check each locale file
  for (const localeFile of localeFiles) {
    const localeKeys = loadLocaleKeys(localeFile.path);
    const missingKeys = arrayDiff(enKeys, localeKeys);
    const extraKeys = arrayDiff(localeKeys, enKeys);
    
    results.push({
      locale: localeFile.locale,
      name: localeFile.name,
      totalKeys: localeKeys.length,
      missingKeys,
      extraKeys
    });
    
    if (missingKeys.length > 0) {
      hasErrors = true;
      console.log(`❌ ${localeFile.name}: Missing ${missingKeys.length} key(s)`);
      if (missingKeys.length <= 10) {
        missingKeys.forEach(key => console.log(`   - ${formatKey(key)}`));
      } else {
        missingKeys.slice(0, 10).forEach(key => console.log(`   - ${formatKey(key)}`));
        console.log(`   ... and ${missingKeys.length - 10} more`);
      }
      console.log();
    }
    
    if (extraKeys.length > 0) {
      hasErrors = true;
      console.log(`❌ ${localeFile.name}: Extra ${extraKeys.length} key(s) not in en.json`);
      if (extraKeys.length <= 10) {
        extraKeys.forEach(key => console.log(`   - ${formatKey(key)}`));
      } else {
        extraKeys.slice(0, 10).forEach(key => console.log(`   - ${formatKey(key)}`));
        console.log(`   ... and ${extraKeys.length - 10} more`);
      }
      console.log();
    }
    
    if (missingKeys.length === 0 && extraKeys.length === 0) {
      console.log(`✓ ${localeFile.name}: All keys match (${localeKeys.length} keys)`);
    }
  }
  
  console.log('\n' + '='.repeat(60));
  console.log('Summary:');
  console.log('='.repeat(60));
  
  for (const result of results) {
    const status = result.missingKeys.length === 0 && result.extraKeys.length === 0 ? '✓' : '❌';
    console.log(`${status} ${result.name}: ${result.totalKeys} keys (${result.missingKeys.length} missing, ${result.extraKeys.length} extra)`);
  }
  
  if (hasErrors) {
    console.log('\n❌ Locale key parity check failed!');
    process.exit(1);
  } else {
    console.log('\n✅ All locale files have matching keys!');
    process.exit(0);
  }
}

main();
