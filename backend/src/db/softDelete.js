/**
 * Soft-delete helpers (ISSUE-065)
 * Uniqueness is enforced only among active rows via partial unique indexes
 * (see prisma/migrations/*_db_persistence_hardening/migration.sql).
 */
export const activeWhere = (where = {}) => ({ ...where, deletedAt: null });

export async function softDelete(model, id) {
  return model.update({ where: { id }, data: { deletedAt: new Date() } });
}

const isUniqueConstraintError = (err) =>
  err?.code === 'P2002' || err?.code === 'P2002_UNIQUE_CONSTRAINT';

const conflictError = (message) => {
  const err = new Error(message);
  err.status = 409;
  return err;
};

/** Throws if an active record already uses any of the given unique fields. */
export async function assertUniqueActive(model, fields) {
  for (const [key, value] of Object.entries(fields)) {
    if (value == null) continue;
    const existing = await model.findFirst({ where: activeWhere({ [key]: value }) });
    if (existing) {
      throw conflictError(`${key} already in use`);
    }
  }
}

/**
 * Creates a record, surfacing a clear 409 conflict only for live duplicates.
 * Soft-deleted rows with the same natural key are ignored so they can be
 * re-created. Prisma P2002 violations are translated into an actionable
 * conflict error.
 */
export async function createUniqueActive(model, data, uniqueFields = {}) {
  await assertUniqueActive(model, uniqueFields);
  try {
    return await model.create({ data });
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      const target = Array.isArray(err?.meta?.target)
        ? err.meta.target.join(', ')
        : err?.meta?.target || Object.keys(uniqueFields).join(', ') || 'unique field';
      throw conflictError(`${target} already in use`);
    }
    throw err;
  }
}