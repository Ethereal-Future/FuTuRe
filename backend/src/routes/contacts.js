import express from 'express';
import { body, param, query } from 'express-validator';
import * as StellarSDK from '@stellar/stellar-sdk';
import { validate } from '../middleware/validate.js';
import { requireAuth } from '../middleware/auth.js';
import { createPerUserRateLimiter } from '../middleware/rateLimiter.js';
import prisma from '../db/client.js';
import logger from '../config/logger.js';

import * as StellarSDK from '@stellar/stellar-sdk';

const router = express.Router();

/**
 * Maximum number of contacts a single user is allowed to store.
 * Prevents slow-and-steady unbounded row growth that rate limiting alone
 * cannot stop.
 */
export const MAX_CONTACTS_PER_USER = 500;

/**
 * Per-user rate limiter for contact creation.
 * 20 requests per minute, keyed on the authenticated user id.
 * Independent of the global IP-based limiter applied in server.js.
 */
const contactCreateLimiter = createPerUserRateLimiter({
  windowMs: 60 * 1000, // 1 minute
  max: 20,
  message: 'Too many contact creation requests, please slow down.',
});

/**
 * Maximum page size for the contacts list endpoint.
 * Mirrors the cap used by admin.js /audit-log (200).
 */
export const CONTACTS_MAX_PAGE_SIZE = 200;

/**
 * Default page size for the contacts list endpoint.
 */
export const CONTACTS_DEFAULT_PAGE_SIZE = 50;

const isValidContactAddress = (value) =>
  StellarSDK.StrKey.isValidEd25519PublicKey(value) ||
  StellarSDK.StrKey.isValidMed25519PublicKey(value);
/**
 * A contact address must be a checksum-valid Stellar account key:
 * a standard ed25519 public key (G...) or a SEP-23 muxed account (M...).
 */
export const isValidContactAddress = (value) =>
  typeof value === 'string' &&
  (StellarSDK.StrKey.isValidEd25519PublicKey(value) ||
    StellarSDK.StrKey.isValidMed25519PublicKey(value));

const addressRule = (chain) =>
  chain
    .trim()
    .custom(isValidContactAddress)
    .withMessage('Invalid Stellar address');

router.use(requireAuth);

// GET /api/accounts/contacts
/**
 * @swagger
 * /api/v1/accounts/contacts:
 *   get:
 *     summary: List contacts for the authenticated user (paginated)
 *     tags: [Contacts]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: page
 *         schema: { type: integer, minimum: 1, default: 1 }
 *         description: Page number (1-based)
 *       - in: query
 *         name: limit
 *         schema: { type: integer, minimum: 1, maximum: 200, default: 50 }
 *         description: Number of contacts per page (max 200)
 *     responses:
 *       200:
 *         description: Paginated contacts list
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 contacts:
 *                   type: array
 *                   items:
 *                     type: object
 *                     properties:
 *                       id: { type: string }
 *                       name: { type: string }
 *                       address: { type: string }
 *                       createdAt: { type: string, format: date-time }
 *                 pagination:
 *                   type: object
 *                   properties:
 *                     page: { type: integer }
 *                     limit: { type: integer }
 *                     total: { type: integer }
 *                     pages: { type: integer }
 *       400:
 *         description: Invalid page or limit parameter
 *       401:
 *         $ref: '#/components/responses/Unauthorized'
 *       404:
 *         description: User not found
 *       500:
 *         description: Internal server error
 */
router.get(
  '/',
  [
    query('page')
      .optional()
      .isInt({ min: 1 })
      .withMessage('page must be a positive integer')
      .toInt(),
    query('limit')
      .optional()
      .isInt({ min: 1, max: CONTACTS_MAX_PAGE_SIZE })
      .withMessage(`limit must be an integer between 1 and ${CONTACTS_MAX_PAGE_SIZE}`)
      .toInt(),
  ],
  validate,
  async (req, res) => {
    try {
      const user = await prisma.user.findUnique({ where: { publicKey: req.user.publicKey } });
      if (!user) return res.status(404).json({ error: 'User not found' });

      const page = req.query.page ?? 1;
      const limit = Math.min(req.query.limit ?? CONTACTS_DEFAULT_PAGE_SIZE, CONTACTS_MAX_PAGE_SIZE);
      const skip = (page - 1) * limit;

      const where = { userId: user.id };

      const [contacts, total] = await Promise.all([
        prisma.contact.findMany({
          where,
          orderBy: { createdAt: 'asc' },
          select: { id: true, name: true, address: true, createdAt: true },
          skip,
          take: limit,
        }),
        prisma.contact.count({ where }),
      ]);

      res.json({
        contacts,
        pagination: {
          page,
          limit,
          total,
          pages: Math.ceil(total / limit),
        },
      });
    } catch (err) {
      logger.error('contacts.list.failed', { error: err.message });
      res.status(500).json({ error: 'Failed to fetch contacts' });
    }
  }
);

// POST /api/accounts/contacts
/**
 * @swagger
 * /api/v1/accounts/contacts:
 *   post:
 *     summary: Create a new contact for the authenticated user
 *     tags: [Contacts]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name, address]
 *             properties:
 *               name:
 *                 type: string
 *                 maxLength: 64
 *               address:
 *                 type: string
 *                 description: Stellar public key (G...)
 *     responses:
 *       201:
 *         description: Contact created
 *       400:
 *         description: Contact limit reached (max 500 per user)
 *       409:
 *         description: Contact with this address already exists
 *       422:
 *         description: Validation error
 *       429:
 *         description: Per-user rate limit exceeded (20 req/min)
 *       500:
 *         description: Internal server error
 */
router.post(
  '/',
  contactCreateLimiter,
  [
    body('name').trim().notEmpty().withMessage('name is required').isLength({ max: 64 }).withMessage('name too long'),
    body('address').trim().custom(isValidContactAddress).withMessage('Invalid Stellar address'),
    addressRule(body('address')),
  ],
  validate,
  async (req, res) => {
    try {
      const user = await prisma.user.findUnique({ where: { publicKey: req.user.publicKey } });
      if (!user) return res.status(404).json({ error: 'User not found' });

      // Enforce per-user total-contacts cap before attempting the insert.
      const contactCount = await prisma.contact.count({ where: { userId: user.id } });
      if (contactCount >= MAX_CONTACTS_PER_USER) {
        return res.status(400).json({
          error: `Contact limit reached. A user may not exceed ${MAX_CONTACTS_PER_USER} contacts.`,
        });
      }

      const contact = await prisma.contact.create({
        data: { userId: user.id, name: req.body.name, address: req.body.address },
        select: { id: true, name: true, address: true, createdAt: true },
      });
      res.status(201).json({ contact });
    } catch (err) {
      if (err.code === 'P2002') return res.status(409).json({ error: 'Contact with this address already exists' });
      logger.error('contacts.create.failed', { error: err.message });
      res.status(500).json({ error: 'Failed to create contact' });
    }
  }
);

// PUT /api/accounts/contacts/:id
/**
 * @swagger
 * /api/v1/accounts/contacts/{id}:
 *   put:
 *     summary: Rename or re-address one of the authenticated user's contacts
 *     tags: [Contacts]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required: [name]
 *             properties:
 *               name:
 *                 type: string
 *                 maxLength: 64
 *               address:
 *                 type: string
 *                 description: Stellar public key (G...) or muxed account (M...)
 *     responses:
 *       200:
 *         description: Contact updated
 *       404:
 *         description: Contact not found
 *       409:
 *         description: Contact with this address already exists
 *       422:
 *         description: Validation error
 *       500:
 *         description: Internal server error
 */
router.put(
  '/:id',
  [
    param('id').trim().notEmpty().withMessage('id is required'),
    body('name').trim().notEmpty().withMessage('name is required').isLength({ max: 64 }).withMessage('name too long'),
    body('address').optional().trim().custom(isValidContactAddress).withMessage('Invalid Stellar address'),
    addressRule(body('address').optional()),
  ],
  validate,
  async (req, res) => {
    try {
      const user = await prisma.user.findUnique({ where: { publicKey: req.user.publicKey } });
      if (!user) return res.status(404).json({ error: 'User not found' });
      const data = { name: req.body.name };
      if (req.body.address !== undefined) data.address = req.body.address;
      const updated = await prisma.contact.updateMany({
        where: { id: req.params.id, userId: user.id },
        data,
      });
      if (updated.count === 0) return res.status(404).json({ error: 'Contact not found' });
      const contact = await prisma.contact.findFirst({
        where: { id: req.params.id, userId: user.id },

      const existing = await prisma.contact.findFirst({
        where: { id: req.params.id, userId: user.id },
        select: { id: true },
      });
      if (!existing) return res.status(404).json({ error: 'Contact not found' });

      const data = { name: req.body.name };
      if (req.body.address !== undefined) data.address = req.body.address;

      const contact = await prisma.contact.update({
        where: { id: existing.id },
        data,
        select: { id: true, name: true, address: true, createdAt: true },
      });
      res.json({ contact });
    } catch (err) {
      if (err.code === 'P2002') return res.status(409).json({ error: 'Contact with this address already exists' });
      logger.error('contacts.update.failed', { error: err.message });
      res.status(500).json({ error: 'Failed to update contact' });
    }
  }
);

// DELETE /api/accounts/contacts/:id
router.delete(
  '/:id',
  param('id').trim().notEmpty().withMessage('id is required'),
  validate,
  async (req, res) => {
    try {
      const user = await prisma.user.findUnique({ where: { publicKey: req.user.publicKey } });
      if (!user) return res.status(404).json({ error: 'User not found' });
      const deleted = await prisma.contact.deleteMany({
        where: { id: req.params.id, userId: user.id },
      });
      if (deleted.count === 0) return res.status(404).json({ error: 'Contact not found' });
      res.status(204).send();
    } catch (err) {
      logger.error('contacts.delete.failed', { error: err.message });
      res.status(500).json({ error: 'Failed to delete contact' });
    }
  }
);

export default router;
