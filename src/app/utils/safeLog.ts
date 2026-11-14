// P0-SEC-8 (K16, K29): log provider errors and payloads without secrets or PII.
// An axios error carries `config.headers` (Hubtel Basic auth) and the request
// body (phone numbers, names); never log the error object itself.

type ProviderErrorLike = {
  name?: string;
  message?: string;
  code?: string;
  response?: {
    status?: number;
    data?: Record<string, unknown> | string;
  };
};

// Prisma error messages print the failed call with its arguments (emails,
// phone numbers, password hashes); only the name and code are safe (P0-RT-6).
const isPrismaError = (name: unknown) =>
  typeof name === 'string' && name.startsWith('PrismaClient');

export const describeError = (error: unknown) => {
  const e = (error ?? {}) as ProviderErrorLike;
  const data =
    e.response?.data && typeof e.response.data === 'object'
      ? e.response.data
      : undefined;
  return {
    name: e.name,
    message: isPrismaError(e.name) ? undefined : e.message,
    code: e.code,
    status: e.response?.status,
    providerCode:
      data?.ResponseCode ?? data?.responseCode ?? data?.code ?? undefined,
    providerMessage: data?.message ?? data?.Message ?? undefined,
  };
};

// 0241234567 -> ******4567
export const maskPhone = (phone: unknown) => {
  if (typeof phone !== 'string' || phone.length < 4) return phone ? '***' : phone;
  return `${'*'.repeat(Math.max(phone.length - 4, 0))}${phone.slice(-4)}`;
};

// Hubtel callbacks and responses: keep only references and status fields.
export const summariseProviderPayload = (payload: unknown) => {
  const p = (payload ?? {}) as Record<string, unknown>;
  const d = ((p.Data ?? p.data ?? {}) as Record<string, unknown>) || {};
  return {
    responseCode: p.ResponseCode ?? p.responseCode,
    status: p.Status ?? p.status ?? d.Status ?? d.status,
    clientReference: d.ClientReference ?? d.clientReference ?? p.ClientReference,
    transactionId: d.TransactionId ?? d.transactionId,
    orderId: d.OrderId ?? d.orderId,
    messageId: p.messageId ?? d.messageId,
  };
};

// ama.mensah@example.com -> a***@example.com
export const maskEmail = (email: unknown) => {
  if (typeof email !== 'string' || !email) return email;
  const at = email.lastIndexOf('@');
  if (at < 1) return '***';
  return `${email[0]}***${email.slice(at)}`;
};
