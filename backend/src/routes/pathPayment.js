import { Router } from 'express';
import { body, param } from 'express-validator';
import {
  findPaths,
  findPathsStrictReceive,
  sendPathPayment,
  sendPathPaymentStrictReceive,
  optimizePath,
  getPathPaymentAnalytics,
  recordPathPaymentAnalytic,
  validateSlippageTolerance,
  SlippageToleranceError,
} from '../services/pathPayment.js';
import { validate, rules } from '../middleware/validate.js';
import { idempotencyMiddleware } from '../middleware/idempotency.js';
import { SUPPORTED_ASSETS } from '../config/assets.js';

// Intentionally public: path-finding routes only simulate conversions (no
// funds move), and /send requires a `sourceSecret`, the same secret-key
// possession model used by routes/stellar/*. /analytics exposes only
// aggregate, non-user-scoped stats. See #1102.
const router = Router();

const STELLAR_PUBLIC_KEY = /^G[A-Z2-7]{55}$/;
const STELLAR_SECRET_KEY = /^S[A-Z2-7]{55}$/;
const ASSET_CODE = /^[A-Z0-9]{1,12}$/;

const assetField = (field) =>
  body(field)
    .trim()
    .matches(ASSET_CODE)
    .withMessage(`${field}: invalid asset code`)
    .isIn(SUPPORTED_ASSETS)
    .withMessage(`${field}: unsupported asset`);

const amountField = (field) =>
  body(field)
    .trim()
    .isFloat({ gt: 0 })
    .withMessage(`${field}: must be a positive number`)
    .custom((v) => {
      // ISSUE-232: validate the raw input string; never round with toFixed().
      if (!/^\d+(\.\d{1,7})?$/.test(String(v)))
        throw new Error(`${field}: max 7 decimal places`);
      return true;
    });

// ISSUE-1810: validate slippage in the service layer so callers get one typed
// error (mapped to HTTP 400) rather than express-validator's generic 422.
function validateSlippageRequestBody(req, res, next) {
  if (req.body?.slippageTolerancePercent === undefined) return next();

  try {
    req.body.slippageTolerancePercent = validateSlippageTolerance(
      req.body.slippageTolerancePercent,
    );
    return next();
  } catch (error) {
    return res.status(error.status || 400).json({
      error: error.message,
      code: error.code,
      field: error.field,
    });
  }
}

function sendPathPaymentError(res, error) {
  if (error instanceof SlippageToleranceError || error?.status === 400) {
    return res.status(error.status || 400).json({
      error: error.message,
      code: error.code,
      field: error.field,
    });
  }
  return res.status(500).json({ error: error.message });
}

// ISSUE-1840: strict-send responses expose the minimum destination amount.
// `destinationAmount` is kept as a deprecated alias during the transition.
function toStrictSendResponse(result) {
  if (!result || typeof result !== 'object') return result;
  const destinationAmountMin =
    result.destinationAmountMin ?? result.destinationAmount ?? result.destAmount ?? null;
  return {
    ...result,
    destinationAmountMin,
    destinationAmount: result.destinationAmount ?? destinationAmountMin,
  };
}

// ISSUE-1840: strict-receive responses expose the maximum source spend.
// `sourceAmount` is kept as a deprecated alias during the transition.
function toStrictReceiveResponse(result) {
  if (!result || typeof result !== 'object') return result;
  const sourceAmountMax =
    result.sourceAmountMax ?? result.sourceAmount ?? result.sendMax ?? result.quotedSourceAmount ?? null;
  return {
    ...result,
    sourceAmountMax,
    sourceAmount: result.sourceAmount ?? sourceAmountMax,
  };
}

// Find paths (strict-send)
router.post(
  '/paths',
  assetField('sourceAsset'),
  amountField('sourceAmount'),
  assetField('destinationAsset'),
  body('destinationAccount')
    .optional()
    .trim()
    .matches(STELLAR_PUBLIC_KEY)
    .withMessage('Invalid destination account'),
  validate,
  async (req, res) => {
    try {
      const { sourceAsset, sourceAmount, destinationAsset, destinationAccount } = req.body;
      const paths = await findPaths({
        sourceAsset,
        sourceAmount,
        destinationAsset,
        destinationAccount,
      });
      res.json({ paths });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// Find paths (strict-receive)
router.post(
  '/paths/receive',
  assetField('sourceAsset'),
  assetField('destinationAsset'),
  amountField('destinationAmount'),
  validate,
  async (req, res) => {
    try {
      const { sourceAsset, destinationAsset, destinationAmount } = req.body;
      const paths = await findPathsStrictReceive({
        sourceAsset,
        destinationAsset,
        destinationAmount,
      });
      res.json({ paths });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

// Optimize path selection
router.post(
  '/paths/optimize',
  assetField('sendAsset'),
  amountField('sendAmount'),
  assetField('destAsset'),
  validate,
  async (req, res) => {
    try {
      const { sendAsset, sendAmount, destAsset, destAmount } = req.body;
      const result = await optimizePath({ sendAsset, sendAmount, destAsset, destAmount });
      res.json(result);
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  },
);

/**
 * @swagger
 * /api/path-payment/send:
 *   post:
 *     summary: Execute a strict-send path payment
 *     description: >
 *       Sends a cross-asset payment along a conversion path. The sender spends
 *       exactly `sendAmount`; the destination receives at least
 *       `destinationAmountMin` (the minimum destination amount).
 *     tags: [PathPayment]
 *     parameters:
 *       - $ref: '#/components/parameters/IdempotencyKey'
 *     responses:
 *       200:
 *         description: Path payment result (strict-send shape)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 destinationAmountMin:
 *                   type: string
 *                   description: Minimum destination amount guaranteed by the strict-send payment.
 *                 destinationAmount:
 *                   type: string
 *                   deprecated: true
 *                   description: >
 *                     Deprecated alias of `destinationAmountMin`, kept during the
 *                     transition. Do not rely on it for new clients.
 *       400:
 *         description: Invalid slippageTolerancePercent or other validation error
 *       422:
 *         description: Validation error
 *       500:
 *         description: Server error
 */
// Execute strict-send path payment
router.post(
  '/send',
  idempotencyMiddleware,
  body('sourceSecret').trim().matches(STELLAR_SECRET_KEY).withMessage('Invalid Stellar secret key'),
  body('destination')
    .trim()
    .matches(STELLAR_PUBLIC_KEY)
    .withMessage('Invalid destination public key'),
  assetField('sendAsset'),
  amountField('sendAmount'),
  assetField('destAsset'),
  validateSlippageRequestBody,
  validate,
  async (req, res) => {
    try {
      const { sourceSecret, destination, sendAsset, sendAmount, destAsset, path, slippageBps } =
        req.body;
      const result = await sendPathPayment({
        sourceSecret,
        destination,
        sendAsset,
        sendAmount,
        destAsset,
        path,
        slippageBps,
      });
      recordPathPaymentAnalytic({ sendAsset: sendAsset.code, sendAmount, success: result.success });
      res.json(toStrictSendResponse(result));
    } catch (err) {
      recordPathPaymentAnalytic({
        sendAsset: req.body.sendAsset?.code,
        sendAmount: req.body.sendAmount,
        success: false,
      });
      sendPathPaymentError(res, err);
    }
  },
);

/**
 * @swagger
 * /api/path-payment/send/strict-receive:
 *   post:
 *     summary: Execute a strict-receive path payment with sendMax slippage protection
 *     description: >
 *       The destination receives exactly `destAmount`; the sender pays at most
 *       `sendMax = quotedSourceAmount * (1 + slippageTolerancePercent / 100)`.
 *       Requests are rejected when sendMax would exceed the sender's available
 *       balance (ISSUE-045). The response exposes `sourceAmountMax`, the
 *       maximum the sender can be charged; it is not a guaranteed amount.
 *     tags: [PathPayment]
 *     parameters:
 *       - $ref: '#/components/parameters/IdempotencyKey'
 *     responses:
 *       200:
 *         description: Path payment result (strict-receive shape) including sendMax and quotedSourceAmount
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 success:
 *                   type: boolean
 *                 sourceAmountMax:
 *                   type: string
 *                   description: >
 *                     Maximum source amount the sender can be charged for this
 *                     strict-receive payment. This is an upper bound, not a
 *                     guaranteed spend.
 *                 sendMax:
 *                   type: string
 *                   description: Same upper bound as `sourceAmountMax`, kept for compatibility.
 *                 quotedSourceAmount:
 *                   type: string
 *                   description: Quoted source amount before slippage tolerance is applied.
 *                 sourceAmount:
 *                   type: string
 *                   deprecated: true
 *                   description: >
 *                     Deprecated alias of `sourceAmountMax`, kept during the
 *                     transition. Do not rely on it for new clients.
 *       400:
 *         description: Invalid slippageTolerancePercent
 *       422:
 *         description: Validation error
 *       500:
 *         description: Server error or sendMax exceeds balance
 */
// Execute strict-receive path payment (ISSUE-045)
router.post(
  '/send/strict-receive',
  idempotencyMiddleware,
  body('sourceSecret').trim().matches(STELLAR_SECRET_KEY).withMessage('Invalid Stellar secret key'),
  body('destination')
    .trim()
    .matches(STELLAR_PUBLIC_KEY)
    .withMessage('Invalid destination public key'),
  assetField('sendAsset'),
  assetField('destAsset'),
  amountField('destAmount'),
  validateSlippageRequestBody,
  validate,
  async (req, res) => {
    try {
      const {
        sourceSecret,
        destination,
        sendAsset,
        destAsset,
        destAmount,
        path,
        slippageTolerancePercent,
      } = req.body;
      const result = await sendPathPaymentStrictReceive({
        sourceSecret,
        destination,
        sendAsset,
        destAsset,
        destAmount,
        path,
        slippageTolerancePercent,
      });
      recordPathPaymentAnalytic({ sendAsset: sendAsset.code, sendAmount: result.sendMax, success: result.success });
      res.json(toStrictReceiveResponse(result));
    } catch (err) {
      recordPathPaymentAnalytic({
        sendAsset: req.body.sendAsset?.code,
        sendAmount: req.body.destAmount,
        success: false,
      });
      sendPathPaymentError(res, err);
    }
  },
);

// Analytics
router.get('/analytics', (req, res) => {
  res.json(getPathPaymentAnalytics());
});

export default router;
