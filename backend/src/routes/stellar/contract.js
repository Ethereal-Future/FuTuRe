import express from 'express';
import { body } from 'express-validator';
import * as StellarSDK from '@stellar/stellar-sdk';
import { validate } from '../../middleware/validate.js';
import { getConfig } from '../../config/env.js';
import logger from '../../config/logger.js';
import { createCircuitBreaker } from '../../services/circuitBreaker.js';
import { queryContractEvents } from '../../services/sorobanIndex/index.js';

const router = express.Router();

// Independent circuit breaker so a Soroban RPC outage doesn't trip (or get
// masked by) the Horizon breaker in services/stellar.js. See issue #956.
const sorobanCircuitBreaker = createCircuitBreaker('Soroban RPC');

let sorobanServerUrl;
let sorobanServer;

/**
 * Return a cached Soroban rpc.Server instance, re-creating it if the
 * configured URL has changed. Mirrors getHorizonServer() in services/stellar.js.
 * @returns {import('@stellar/stellar-sdk').rpc.Server}
 */
function getSorobanServer() {
  const { sorobanRpcUrl } = getConfig().stellar;
  if (!sorobanServer || sorobanRpcUrl !== sorobanServerUrl) {
    sorobanServerUrl = sorobanRpcUrl;
    sorobanServer = new StellarSDK.rpc.Server(sorobanRpcUrl);
  }
  return sorobanServer;
}

/** Timeout (ms) for Soroban RPC calls. Reads SOROBAN_TIMEOUT_MS env var, default 10 000. */
function getSorobanTimeout() {
  return parseInt(process.env.SOROBAN_TIMEOUT_MS ?? '10000', 10);
}

/**
 * Run a Soroban RPC call with a timeout and circuit breaker. Throws a
 * timeout-tagged error on timeout, or a circuit-open error when tripped.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withSorobanTimeout(fn) {
  const ms = getSorobanTimeout();
  return sorobanCircuitBreaker.call(() => {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error('Soroban RPC request timed out');
        err.isTimeout = true;
        reject(err);
      }, ms);
    });
    return Promise.race([fn(), timeout]).finally(() => clearTimeout(timer));
  });
}

const SOROBAN_RETRY_BACKOFFS = [500, 1000, 2000];

function isTransientSorobanError(err) {
  const status = err?.response?.status ?? err?.status;
  if (status === 400 || status === 404) return false;
  if (status === 429 || status === 503) return true;
  if (err?.isTimeout) return true;
  const code = err?.code;
  if (
    code === 'ECONNREFUSED' ||
    code === 'ENOTFOUND' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNRESET'
  )
    return true;
  return false;
}

/**
 * Run a Soroban RPC call with timeout, circuit breaker, and exponential
 * backoff retry. Retries on 429, 503, and network timeouts (max 3 attempts:
 * 500ms, 1s, 2s backoff). Does NOT retry on 400 or 404. Mirrors
 * withHorizonRetry() in services/stellar.js.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withSorobanRetry(fn) {
  let lastErr;
  for (let attempt = 0; attempt <= SOROBAN_RETRY_BACKOFFS.length; attempt++) {
    try {
      return await withSorobanTimeout(fn);
    } catch (err) {
      lastErr = err;
      if (!isTransientSorobanError(err) || attempt === SOROBAN_RETRY_BACKOFFS.length) {
        throw err;
      }
      const delay = SOROBAN_RETRY_BACKOFFS[attempt];
      logger.warn('soroban.rpc.retry', { attempt: attempt + 1, delay, error: err.message });
      await new Promise((r) => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

function getNetworkPassphrase() {
  return getConfig().stellar.network === 'mainnet'
    ? StellarSDK.Networks.PUBLIC
    : StellarSDK.Networks.TESTNET;
}

function scValFromJson(value) {
  if (typeof value === 'boolean') return StellarSDK.nativeToScVal(value);
  if (typeof value === 'number') return StellarSDK.nativeToScVal(value, { type: 'i128' });
  if (
    typeof value === 'string' &&
    StellarSDK.StrKey.isValidEd25519PublicKey(value)
  ) {
    return StellarSDK.nativeToScVal(StellarSDK.Address.fromString(value));
  }
  return StellarSDK.nativeToScVal(value);
}

/**
 * Extract structured Soroban diagnostic/result info from a failed RPC response.
 * Falls back gracefully when the fields are absent.
 */
function extractSorobanError(error) {
  const base = { message: error.message };

  // sendTransaction failure shape: error.response?.data?.result / diagnosticEvents
  const data = error.response?.data ?? error.data ?? {};
  if (data.status === 'ERROR') {
    return {
      ...base,
      status: data.status,
      errorResultXdr: data.errorResultXdr ?? null,
      diagnosticEvents: data.diagnosticEvents ?? [],
    };
  }

  // prepareTransaction / simulateTransaction failure shape
  if (data.error) {
    return {
      ...base,
      simulationError: data.error,
      diagnosticEvents: data.events ?? [],
    };
  }

  return base;
}

// ── Shared validators ────────────────────────────────────────────────────────

const contractAddressValidator = body('contractAddress')
  .optional()
  .isString()
  .trim()
  .notEmpty()
  .withMessage('contractAddress must be a non-empty string');

const functionNameValidator = body('functionName')
  .isString()
  .trim()
  .notEmpty()
  .withMessage('functionName is required');

const argsValidator = body('args').optional().isArray().withMessage('args must be an array');

const sourcePublicKeyValidator = body('sourcePublicKey')
  .isString()
  .trim()
  .matches(/^G[A-Z2-7]{55}$/)
  .withMessage('sourcePublicKey must be a valid Stellar public key (G…)');

const signedTxXdrValidator = body('signedTxXdr')
  .isString()
  .trim()
  .notEmpty()
  .withMessage('signedTxXdr is required — sign the XDR client-side and submit it here');

// ── Deprecation guard: reject any request that still sends sourceSecret ──────

function rejectSourceSecret(req, res, next) {
  if (req.body && 'sourceSecret' in req.body) {
    return res.status(400).json({
      error:
        'sourceSecret is no longer accepted. ' +
        'Use POST /invoke/build to get an unsigned XDR, sign it client-side, ' +
        'then submit via POST /invoke with signedTxXdr.',
    });
  }
  next();
}

// ── POST /invoke/build ───────────────────────────────────────────────────────
// Returns an unsigned transaction XDR envelope so the caller can sign it
// locally and submit via POST /invoke.

/**
 * @swagger
 * /api/stellar/contract/invoke/build:
 *   post:
 *     summary: Build an unsigned Soroban transaction XDR
 *     description: |
 *       Assembles and simulates a Soroban contract call, returning an unsigned
 *       XDR envelope the client must sign locally before submitting via
 *       POST /invoke.  The server never receives or stores any secret key.
 *     tags: [SorobanContract]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [functionName, sourcePublicKey]
 *             properties:
 *               functionName:
 *                 type: string
 *                 description: Name of the contract function to call
 *                 example: buy_yes
 *               args:
 *                 type: array
 *                 description: Arguments to pass to the contract function
 *                 example: [0, 100000, 1]
 *               sourcePublicKey:
 *                 type: string
 *                 description: Stellar public key (G…) of the account that will sign
 *                 example: GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZWM9CQJHD9QDNHXHXN
 *               contractAddress:
 *                 type: string
 *                 description: Contract address (defaults to STELLAR_CONTRACT_ADDRESS env var)
 *     responses:
 *       200:
 *         description: Unsigned XDR ready for client-side signing
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 unsignedXdr:
 *                   type: string
 *                 networkPassphrase:
 *                   type: string
 *                 fee:
 *                   type: string
 *       400:
 *         description: sourceSecret rejected (deprecated field)
 *       422:
 *         description: Validation error or simulation failure
 *       503:
 *         description: Contract address not configured
 */

router.post(
  '/invoke/build',
  rejectSourceSecret,
  functionNameValidator,
  argsValidator,
  contractAddressValidator,
  sourcePublicKeyValidator,
  validate,
  async (req, res) => {
    const contractAddress =
      req.body.contractAddress || process.env.STELLAR_CONTRACT_ADDRESS;
    if (!contractAddress) {
      return res.status(503).json({ error: 'STELLAR_CONTRACT_ADDRESS is not configured' });
    }

    try {
      const server = getSorobanServer();
      const sourceAccount = await withSorobanRetry(() =>
        server.getAccount(req.body.sourcePublicKey),
      );
      const contract = new StellarSDK.Contract(contractAddress);
      const operation = contract.call(
        req.body.functionName,
        ...(req.body.args || []).map(scValFromJson),
      );

      const transaction = new StellarSDK.TransactionBuilder(sourceAccount, {
        fee: StellarSDK.BASE_FEE,
        networkPassphrase: getNetworkPassphrase(),
      })
        .addOperation(operation)
        .setTimeout(60)
        .build();

      // Simulate to get the soroban data / fee estimate, then attach it
      const simResult = await withSorobanRetry(() => server.simulateTransaction(transaction));
      if (StellarSDK.rpc.Api.isSimulationError(simResult)) {
        return res.status(422).json({
          error: 'Simulation failed — check functionName/args and try again',
          simulationError: simResult.error,
          diagnosticEvents: simResult.events ?? [],
        });
      }

      const assembled = StellarSDK.rpc.assembleTransaction(
        transaction,
        simResult,
      ).build();

      res.json({
        contractAddress,
        functionName: req.body.functionName,
        unsignedXdr: assembled.toXDR(),
        networkPassphrase: getNetworkPassphrase(),
        fee: assembled.fee,
      });
    } catch (error) {
      res.status(500).json({
        error: 'Failed to build Soroban transaction',
        ...extractSorobanError(error),
      });
    }
  },
);

// ── POST /invoke/simulate ────────────────────────────────────────────────────
// Dry-runs a contract call and returns cost/result without submitting.

/**
 * @swagger
 * /api/stellar/contract/invoke/simulate:
 *   post:
 *     summary: Simulate a Soroban contract call (dry-run, no submission)
 *     description: |
 *       Calls simulateTransaction on the RPC and returns cost estimates, the
 *       return value, and any diagnostic events without broadcasting to the network.
 *     tags: [SorobanContract]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [functionName, sourcePublicKey]
 *             properties:
 *               functionName:
 *                 type: string
 *                 example: get_market
 *               args:
 *                 type: array
 *                 example: [0]
 *               sourcePublicKey:
 *                 type: string
 *                 example: GCEZWKCA5VLDNRLN3RPRJMRZOX3Z6G5CHCGZWM9CQJHD9QDNHXHXN
 *               contractAddress:
 *                 type: string
 *     responses:
 *       200:
 *         description: Simulation result with cost and return value
 *       400:
 *         description: sourceSecret rejected (deprecated field)
 *       422:
 *         description: Simulation failed with diagnostics
 *       503:
 *         description: Contract address not configured
 */

router.post(
  '/invoke/simulate',
  rejectSourceSecret,
  functionNameValidator,
  argsValidator,
  contractAddressValidator,
  sourcePublicKeyValidator,
  validate,
  async (req, res) => {
    const contractAddress =
      req.body.contractAddress || process.env.STELLAR_CONTRACT_ADDRESS;
    if (!contractAddress) {
      return res.status(503).json({ error: 'STELLAR_CONTRACT_ADDRESS is not configured' });
    }

    try {
      const server = getSorobanServer();
      const sourceAccount = await withSorobanRetry(() =>
        server.getAccount(req.body.sourcePublicKey),
      );
      const contract = new StellarSDK.Contract(contractAddress);
      const operation = contract.call(
        req.body.functionName,
        ...(req.body.args || []).map(scValFromJson),
      );

      const transaction = new StellarSDK.TransactionBuilder(sourceAccount, {
        fee: StellarSDK.BASE_FEE,
        networkPassphrase: getNetworkPassphrase(),
      })
        .addOperation(operation)
        .setTimeout(60)
        .build();

      const simResult = await withSorobanRetry(() => server.simulateTransaction(transaction));

      if (StellarSDK.rpc.Api.isSimulationError(simResult)) {
        return res.status(422).json({
          error: 'Simulation failed',
          simulationError: simResult.error,
          diagnosticEvents: simResult.events ?? [],
        });
      }

      res.json({
        contractAddress,
        functionName: req.body.functionName,
        result: simResult.result ?? null,
        cost: simResult.cost ?? null,
        footprint: simResult.footprint ?? null,
        diagnosticEvents: simResult.events ?? [],
      });
    } catch (error) {
      res.status(500).json({
        error: 'Failed to simulate Soroban contract call',
        ...extractSorobanError(error),
      });
    }
  },
);

// ── POST /invoke ─────────────────────────────────────────────────────────────
// Submits a pre-signed transaction XDR.  Signing must happen client-side.

/**
 * @swagger
 * /api/stellar/contract/invoke:
 *   post:
 *     summary: Submit a signed Soroban transaction
 *     description: |
 *       Accepts a client-signed transaction XDR and broadcasts it via
 *       sendTransaction.  The server never handles a secret key; signing must
 *       happen client-side using the unsigned XDR from POST /invoke/build.
 *     tags: [SorobanContract]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [signedTxXdr]
 *             properties:
 *               signedTxXdr:
 *                 type: string
 *                 description: Base64-encoded signed transaction XDR
 *               contractAddress:
 *                 type: string
 *     responses:
 *       200:
 *         description: Transaction submitted; returns hash and status
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 hash:
 *                   type: string
 *                 status:
 *                   type: string
 *       400:
 *         description: sourceSecret rejected (deprecated field)
 *       422:
 *         description: Transaction failed on submission (with Soroban diagnostics)
 *       503:
 *         description: Contract address not configured
 */

router.post(
  '/invoke',
  rejectSourceSecret,
  signedTxXdrValidator,
  contractAddressValidator,
  validate,
  async (req, res) => {
    const contractAddress =
      req.body.contractAddress || process.env.STELLAR_CONTRACT_ADDRESS;
    if (!contractAddress) {
      return res.status(503).json({ error: 'STELLAR_CONTRACT_ADDRESS is not configured' });
    }

    try {
      const server = getSorobanServer();

      // Deserialise the caller-supplied signed XDR
      const transaction = StellarSDK.TransactionBuilder.fromXDR(
        req.body.signedTxXdr,
        getNetworkPassphrase(),
      );

      const submitted = await withSorobanRetry(() => server.sendTransaction(transaction));

      if (submitted.status === 'ERROR') {
        return res.status(422).json({
          error: 'Soroban transaction failed on submission',
          status: submitted.status,
          errorResultXdr: submitted.errorResultXdr ?? null,
          diagnosticEvents: submitted.diagnosticEvents ?? [],
        });
      }

      res.json({
        contractAddress,
        hash: submitted.hash,
        status: submitted.status,
      });
    } catch (error) {
      res.status(500).json({
        error: 'Failed to submit Soroban transaction',
        ...extractSorobanError(error),
      });
    }
  },
);

// ── Historical Soroban contract events (indexer-backed) ──────────────────────
// Backed by the streaming Soroban event indexer (services/sorobanIndex).
// See issue #1737 / ISSOE-363.

const DEFAULT_EVENTS_LIMIT = 50;
const MAX_EVENTS_LIMIT = 200;

/**
 * Parse and validate event query filters from a plain object (query string or
 * GraphQL arguments). Returns `{ filters }` on success or `{ error }` on
 * validation failure.
 * @param {Record<string, unknown>} input
 */
function parseEventFilters(input = {}) {
  const filters = {};

  const contractId = input.contractId;
  if (contractId !== undefined && contractId !== null && contractId !== '') {
    if (typeof contractId !== 'string' || !contractId.trim()) {
      return { error: 'contractId must be a non-empty string' };
    }
    const trimmed = contractId.trim();
    if (!StellarSDK.StrKey.isValidContract(trimmed)) {
      return { error: 'contractId must be a valid Soroban contract address (C…)' };
    }
    filters.contractId = trimmed;
  }

  for (const key of ['fromLedger', 'toLedger']) {
    const raw = input[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const num = Number(raw);
    if (!Number.isInteger(num) || num < 0) {
      return { error: `${key} must be a non-negative integer` };
    }
    filters[key] = num;
  }

  if (
    filters.fromLedger !== undefined &&
    filters.toLedger !== undefined &&
    filters.fromLedger > filters.toLedger
  ) {
    return { error: 'fromLedger must be less than or equal to toLedger' };
  }

  const topic = input.topic;
  if (topic !== undefined && topic !== null && topic !== '') {
    if (typeof topic !== 'string' || !topic.trim()) {
      return { error: 'topic must be a non-empty string' };
    }
    filters.topic = topic.trim();
  }

  const limitRaw = input.limit;
  if (limitRaw !== undefined && limitRaw !== null && limitRaw !== '') {
    const limit = Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_EVENTS_LIMIT) {
      return { error: `limit must be an integer between 1 and ${MAX_EVENTS_LIMIT}` };
    }
    filters.limit = limit;
  } else {
    filters.limit = DEFAULT_EVENTS_LIMIT;
  }

  const cursor = input.cursor;
  if (cursor !== undefined && cursor !== null && cursor !== '') {
    if (typeof cursor !== 'string' || !cursor.trim()) {
      return { error: 'cursor must be a non-empty string' };
    }
    filters.cursor = cursor.trim();
  }

  return { filters };
}

/**
 * Execute an indexer query and shape the HTTP/GraphQL response payload.
 * @param {Record<string, unknown>} input
 */
async function fetchEventsPayload(input) {
  const { filters, error } = parseEventFilters(input);
  if (error) {
    return { status: 400, body: { error } };
  }

  try {
    const result = await queryContractEvents(filters);
    const events = Array.isArray(result?.events) ? result.events : [];
    const nextCursor = result?.nextCursor ?? result?.cursor ?? null;
    const hasMore = result?.hasMore ?? Boolean(nextCursor);

    return {
      status: 200,
      body: {
        events,
        pagination: {
          limit: filters.limit,
          count: events.length,
          nextCursor,
          hasMore,
        },
      },
    };
  } catch (err) {
    logger.error('soroban.events.query.failed', {
      error: err?.message,
      filters,
    });
    return {
      status: 503,
      body: { error: 'Failed to query historical Soroban contract events' },
    };
  }
}

/**
 * @swagger
 * /api/stellar/contract/events:
 *   get:
 *     summary: Query historical Soroban contract events across contracts
 *     tags: [SorobanContract]
 *     parameters:
 *       - in: query
 *         name: contractId
 *         schema: { type: string }
 *       - in: query
 *         name: fromLedger
 *         schema: { type: integer }
 *       - in: query
 *         name: toLedger
 *         schema: { type: integer }
 *       - in: query
 *         name: topic
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 50, maximum: 200 }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Normalized decoded events with pagination metadata
 *       400:
 *         description: Invalid query parameters
 *       503:
 *         description: Event indexer unavailable
 */
router.get('/events', async (req, res) => {
  const { status, body } = await fetchEventsPayload(req.query);
  res.status(status).json(body);
});

/**
 * @swagger
 * /api/stellar/contract/{contractId}/events:
 *   get:
 *     summary: Query historical events for a single Soroban contract
 *     tags: [SorobanContract]
 *     parameters:
 *       - in: path
 *         name: contractId
 *         required: true
 *         schema: { type: string }
 *       - in: query
 *         name: fromLedger
 *         schema: { type: integer }
 *       - in: query
 *         name: toLedger
 *         schema: { type: integer }
 *       - in: query
 *         name: topic
 *         schema: { type: string }
 *       - in: query
 *         name: limit
 *         schema: { type: integer, default: 50, maximum: 200 }
 *       - in: query
 *         name: cursor
 *         schema: { type: string }
 *     responses:
 *       200:
 *         description: Normalized decoded events with pagination metadata
 *       400:
 *         description: Invalid contractId or query parameters
 *       503:
 *         description: Event indexer unavailable
 */
router.get('/:contractId/events', async (req, res) => {
  const { status, body } = await fetchEventsPayload({
    ...req.query,
    contractId: req.params.contractId,
  });
  res.status(status).json(body);
});

// ── POST /graphql ────────────────────────────────────────────────────────────
// Lightweight GraphQL-style resolver exposing historical contract events.
// Accepts either a `query` string (parsed for the contractEvents field and
// its arguments) or a structured `{ field, args }` body.

const GRAPHQL_EVENT_FIELDS = new Set(['contractEvents', 'contractEvent']);

/**
 * Extract the argument list for the contractEvents field from a GraphQL
 * query string, e.g. `contractEvents(contractId: "C…", limit: 10)`.
 * @param {string} query
 * @returns {Record<string, string> | null}
 */
function parseGraphQLArgs(query) {
  const match = query.match(/contractEvents\s*(?:\(([^)]*)\))?/);
  if (!match) return null;
  const argString = match[1] ?? '';
  const args = {};
  const argRegex = /(\w+)\s*:\s*("(?:[^"\\]|\\.)*"|-?\d+|true|false|null)/g;
  let m;
  while ((m = argRegex.exec(argString)) !== null) {
    const [, key, rawValue] = m;
    if (rawValue.startsWith('"')) {
      args[key] = JSON.parse(rawValue);
    } else if (rawValue === 'true' || rawValue === 'false') {
      args[key] = rawValue === 'true';
    } else if (rawValue === 'null') {
      args[key] = null;
    } else {
      args[key] = Number(rawValue);
    }
  }
  return args;
}

/**
 * @swagger
 * /api/stellar/contract/graphql:
 *   post:
 *     summary: GraphQL endpoint for historical Soroban contract events
 *     description: |
 *       Supports `contractEvents(contractId, fromLedger, toLedger, topic,
 *       limit, cursor)` queries. Accepts either a GraphQL `query` string or a
 *       structured `{ field: "contractEvents", args: {...} }` body.
 *     tags: [SorobanContract]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               query:
 *                 type: string
 *                 example: '{ contractEvents(contractId: "C…", limit: 10) { events { ledger topic } } }'
 *               field:
 *                 type: string
 *               args:
 *                 type: object
 *     responses:
 *       200:
 *         description: GraphQL response envelope
 *       400:
 *         description: Invalid GraphQL request
 */
router.post('/graphql', async (req, res) => {
  const { query, field, args } = req.body ?? {};

  let resolvedField = field;
  let resolvedArgs = args;

  if (typeof query === 'string' && query.trim()) {
    const parsedArgs = parseGraphQLArgs(query);
    if (parsedArgs === null) {
      return res.status(400).json({
        errors: [{ message: 'Unsupported query: expected a contractEvents field' }],
      });
    }
    resolvedField = 'contractEvents';
    resolvedArgs = parsedArgs;
  } else if (typeof field === 'string') {
    if (!GRAPHQL_EVENT_FIELDS.has(field)) {
      return res.status(400).json({
        errors: [{ message: `Unsupported field: ${field}` }],
      });
    }
    if (resolvedArgs !== undefined && (typeof resolvedArgs !== 'object' || resolvedArgs === null)) {
      return res.status(400).json({
        errors: [{ message: 'args must be an object' }],
      });
    }
  } else {
    return res.status(400).json({
      errors: [{ message: 'Provide either a `query` string or a `field` with `args`' }],
    });
  }

  const { status, body } = await fetchEventsPayload(resolvedArgs ?? {});
  if (status !== 200) {
    return res.status(status).json({
      data: { contractEvents: null },
      errors: [{ message: body.error }],
    });
  }

  res.json({
    data: {
      contractEvents: {
        events: body.events,
        pagination: body.pagination,
      },
    },
  });
});

export default router;
