/**
 * Secrets Scanner
 * 
 * Scans codebase for accidentally committed secrets, API keys, and credentials
 */

import { createRequire } from 'module';
const require = createRequire(import.meta.url);
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.join(__dirname, '..');

// Patterns to detect secrets
const SECRET_PATTERNS = [
  {
    name: 'AWS Access Key',
    pattern: /AKIA[0-9A-Z]{16}/g,
    severity: 'HIGH',
  },
  {
    name: 'AWS Secret Key',
    pattern: /aws_secret_access_key\s*=\s*['"]?[A-Za-z0-9/+=]{40}['"]?/gi,
    severity: 'HIGH',
  },
  {
    name: 'GitHub Token',
    pattern: /gh[pousr]_[A-Za-z0-9_]{36,255}/g,
    severity: 'HIGH',
  },
  {
    name: 'GitHub Fine-grained PAT',
    pattern: /github_pat_[A-Za-z0-9_]{22,}/g,
    severity: 'HIGH',
  },
  {
    name: 'Stripe API Key',
    pattern: /sk_live_[0-9a-zA-Z]{24,}/g,
    severity: 'HIGH',
  },
  {
    name: 'Stripe Test Key',
    pattern: /sk_test_[0-9a-zA-Z]{24,}/g,
    severity: 'MEDIUM',
  },
  {
    name: 'Twilio API Key',
    pattern: /SK[0-9a-fA-F]{32}/g,
    severity: 'HIGH',
  },
  {
    name: 'SendGrid API Key',
    pattern: /SG\.[A-Za-z0-9_-]{22}\.[A-Za-z0-9_-]{43}/g,
    severity: 'HIGH',
  },
  {
    name: 'Heroku API Key',
    pattern: /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g,
    severity: 'MEDIUM',
  },
  {
    name: 'Slack Token',
    pattern: /xox[baprs]-[0-9a-zA-Z]{10,48}/g,
    severity: 'HIGH',
  },
  {
    name: 'Slack Webhook',
    pattern: /https:\/\/hooks\.slack\.com\/services\/T[A-Z0-9]+\/B[A-Z0-9]+\/[A-Za-z0-9]+/g,
    severity: 'MEDIUM',
  },
  {
    name: 'Private Key',
    pattern: /-----BEGIN (RSA |EC |DSA )?PRIVATE KEY-----/g,
    severity: 'CRITICAL',
  },
  {
    name: 'JWT Token',
    pattern: /eyJ[A-Za-z0-9-_]+\.eyJ[A-Za-z0-9-_]+\.[A-Za-z0-9-_]+/g,
    severity: 'MEDIUM',
  },
  {
    name: 'Database URL',
    pattern: /(?:postgres|mysql|mongodb):\/\/[^:]+:[^@]+@[^/]+\/[^?]+/gi,
    severity: 'HIGH',
  },
  {
    name: 'Stellar Secret Key',
    pattern: /S[A-Z2-7]{55}/g,
    severity: 'CRITICAL',
    validator: isValidStellarSecretSeed,
  },
  {
    name: 'Environment Variable with Secret',
    pattern: /(?:SECRET|PASSWORD|TOKEN|KEY|CREDENTIAL)\s*=\s*['"]?[^\s'"]{8,}['"]?/gi,
    severity: 'HIGH',
  },
];

// Base32 alphabet used by Stellar StrKey encoding
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

// Version byte for Stellar secret seeds (StrKey)
const STELLAR_SEED_VERSION_BYTE = 0x90;

/**
 * Decode a base32 string into a Buffer (RFC 4648, no padding).
 * Returns null if the input contains invalid characters.
 */
function base32Decode(input) {
  let bits = 0;
  let value = 0;
  const bytes = [];

  for (const char of input) {
    const idx = BASE32_ALPHABET.indexOf(char);
    if (idx === -1) {
      return null;
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }

  return Buffer.from(bytes);
}

/**
 * Compute the CRC16-XModem checksum used by Stellar StrKey.
 */
function crc16Xmodem(buffer) {
  let crc = 0x0000;
  for (const byte of buffer) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc & 0xffff;
}

/**
 * Validate a candidate Stellar secret seed (StrKey) by base32-decoding it
 * and verifying the version byte and CRC16 checksum.
 */
export function isValidStellarSecretSeed(candidate) {
  if (typeof candidate !== 'string' || candidate.length !== 56) {
    return false;
  }
  if (!candidate.startsWith('S')) {
    return false;
  }

  const decoded = base32Decode(candidate);
  if (!decoded || decoded.length !== 35) {
    return false;
  }

  const versionByte = decoded[0];
  if (versionByte !== STELLAR_SEED_VERSION_BYTE) {
    return false;
  }

  const payload = decoded.subarray(0, 33);
  const checksum = decoded.readUInt16LE(33);
  return crc16Xmodem(payload) === checksum;
}

// Directories to exclude from scanning
const EXCLUDE_DIRS = [
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  'test-reports',
  'reports',
  '__snapshots__',
  'migration-logs',
];

// File extensions to scan
const SCAN_EXTENSIONS = [
  '.js',
  '.ts',
  '.jsx',
  '.tsx',
  '.json',
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  '.yml',
  '.yaml',
  '.md',
  '.txt',
  '.config',
  '.conf',
];

async function scanFile(filePath) {
  try {
    const content = await fs.readFile(filePath, 'utf-8');
    const findings = [];

    for (const { name, pattern, severity, validator } of SECRET_PATTERNS) {
      const matches = content.match(pattern);
      if (matches) {
        for (const match of matches) {
          if (validator && !validator(match)) {
            continue;
          }

          // Get line number
          const lines = content.split('\n');
          const lineNumber = lines.findIndex(line => line.includes(match)) + 1;

          findings.push({
            file: filePath,
            line: lineNumber,
            secret: name,
            severity,
            match: match.substring(0, 20) + '...',
          });
        }
      }
    }

    return findings;
  } catch (error) {
    console.error(`Error scanning ${filePath}:`, error.message);
    return [];
  }
}

async function scanDirectory(dirPath) {
  const findings = [];

  try {
    const entries = await fs.readdir(dirPath, { withFileTypes: true });

    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);

      if (entry.isDirectory()) {
        if (!EXCLUDE_DIRS.includes(entry.name)) {
          const subFindings = await scanDirectory(fullPath);
          findings.push(...subFindings);
        }
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name);
        if (SCAN_EXTENSIONS.includes(ext)) {
          const fileFindings = await scanFile(fullPath);
          findings.push(...fileFindings);
        }
      }
    }
  } catch (error) {
    console.error(`Error scanning directory ${dirPath}:`, error.message);
  }

  return findings;
}

async function generateReport(findings) {
  const reportDir = path.join(PROJECT_ROOT, 'security', 'reports');
  await fs.mkdir(reportDir, { recursive: true });

  const report = {
    timestamp: new Date().toISOString(),
    scanType: 'secrets',
    summary: {
      total: findings.length,
      critical: findings.filter(f => f.severity === 'CRITICAL').length,
      high: findings.filter(f => f.severity === 'HIGH').length,
      medium: findings.filter(f => f.severity === 'MEDIUM').length,
      low: findings.filter(f => f.severity === 'LOW').length,
    },
    findings: findings.map(f => ({
      file: path.relative(PROJECT_ROOT, f.file),
      line: f.line,
      secret: f.secret,
      severity: f.severity,
      match: f.match,
    })),
  };

  const reportPath = path.join(reportDir, 'secrets-scan.json');
  await fs.writeFile(reportPath, JSON.stringify(report, null, 2));

  return report;
}

async function main() {
  console.log('='.repeat(60));
  console.log('Secrets Scanner');
  console.log('='.repeat(60));
  console.log(`Scanning: ${PROJECT_ROOT}`);
  console.log('');

  const findings = await scanDirectory(PROJECT_ROOT);
  const report = await generateReport(findings);

  console.log('');
  console.log('='.repeat(60));
  console.log('Scan Results:');
  console.log('='.repeat(60));
  console.log(`Total findings: ${report.summary.total}`);
  console.log(`Critical: ${report.summary.critical}`);
  console.log(`High: ${report.summary.high}`);
  console.log(`Medium: ${report.summary.medium}`);
  console.log(`Low: ${report.summary.low}`);
  console.log('');

  if (report.summary.critical > 0 || report.summary.high > 0) {
    console.log('⚠️  CRITICAL/HIGH severity secrets found!');
    console.log('');
    console.log('Findings:');
    report.findings
      .filter(f => f.severity === 'CRITICAL' || f.severity === 'HIGH')
      .forEach(f => {
        console.log(`  - ${f.secret} (${f.severity})`);
        console.log(`    File: ${f.file}:${f.line}`);
        console.log(`    Match: ${f.match}`);
        console.log('');
      });
    
    process.exit(1);
  } else if (report.summary.total > 0) {
    console.log('⚠️  Potential secrets found. Please review.');
    console.log('');
    console.log('Findings:');
    report.findings.forEach(f => {
      console.log(`  - ${f.secret} (${f.severity})`);
      console.log(`    File: ${f.file}:${f.line}`);
      console.log('');
    });
    
    process.exit(0);
  } else {
    console.log('✅ No secrets found!');
    process.exit(0);
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch(error => {
    console.error('Scan failed:', error);
    process.exit(1);
  });
}
