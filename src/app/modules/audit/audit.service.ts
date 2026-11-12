import prisma from '../../shared/prisma';
import { getRequestContext } from '../../utils/requestContext';

// P1-FND-3: append-only audit log. Only create and read exist here; there is
// no update or delete path (roles-and-permissions.md section 3, rule 3).

type Db = Pick<typeof prisma, 'auditLog'>;

export type AuditInput = {
  actorId?: string | null;
  actorRole?: string | null;
  actorProfiles?: string[];
  /** Dotted verb, e.g. `approval.approved`, `access.assigned`. */
  action: string;
  entityType: string;
  entityId?: string | null;
  /** Small summaries of the state before/after. Never secrets or personal data. */
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  ip?: string | null;
};

/**
 * Appends one audit row. Pass `tx` to write inside the transaction that makes
 * the change, so both commit together.
 */
const record = async (input: AuditInput, tx?: Db) => {
  const db = tx ?? prisma;
  return db.auditLog.create({
    data: {
      actorId: input.actorId ?? null,
      actorRole: input.actorRole ?? null,
      actorProfiles: input.actorProfiles ?? [],
      action: input.action,
      entityType: input.entityType,
      entityId: input.entityId ?? null,
      before: (input.before ?? undefined) as never,
      after: (input.after ?? undefined) as never,
      reason: input.reason ?? null,
      ip: input.ip ?? null,
      correlationId: getRequestContext()?.correlationId ?? null,
    },
  });
};

export type AuditQuery = {
  actorId?: string;
  action?: string;
  entityType?: string;
  entityId?: string;
  from?: string;
  to?: string;
  page?: number;
  limit?: number;
};

const list = async (query: AuditQuery) => {
  const page = query.page && query.page > 0 ? query.page : 1;
  const limit = Math.min(query.limit && query.limit > 0 ? query.limit : 50, 200);
  const where = {
    ...(query.actorId ? { actorId: query.actorId } : {}),
    ...(query.action ? { action: query.action } : {}),
    ...(query.entityType ? { entityType: query.entityType } : {}),
    ...(query.entityId ? { entityId: query.entityId } : {}),
    ...(query.from || query.to
      ? {
          createdAt: {
            ...(query.from ? { gte: new Date(query.from) } : {}),
            ...(query.to ? { lte: new Date(query.to) } : {}),
          },
        }
      : {}),
  };
  const [total, data] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    }),
  ]);
  return {
    data,
    meta: { page, limit, total, totalPage: Math.max(Math.ceil(total / limit), 1) },
  };
};

export const audit = { record, list };
