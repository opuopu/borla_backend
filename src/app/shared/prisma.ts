import { Prisma, PrismaClient } from '../../generated/prisma';

// Per-query trace only in development (it ran on every query in production).
const traceQueries = process.env.NODE_ENV === 'development';

const loggingExtension = Prisma.defineExtension({
  name: 'logging',
  query: {
    $allOperations: async ({ model, operation, args, query }) => {
      if (traceQueries) {
        console.log(`[Prisma] Model: ${model}, Action: ${operation}`);
      }
      try {
        const result = await query(args);
        return result;
      } catch (error) {
        // K29/P0-RT-6: the error message repeats the call's arguments (PII);
        // log only its class and code. The caller still gets the full error.
        const e = error as { name?: string; code?: string };
        console.error(`[Prisma] Error in ${model}.${operation}:`, {
          name: e?.name,
          code: e?.code,
        });
        throw error;
      }
    },
  },
});

// SEC-FIX-12: live refresh-token ids (SEC-FIX-11) never leave the database
// layer by accident. Only auth/refreshFamily.ts opts back in
// (`omit: { refreshFamilies: false }`).
// E2E-60: 20 s for every interactive transaction (was 10 s; a step over
// several jobs ran past it on a slow database link). Steps that need more
// pass their own limit (jobEvent.service LONG_TX_TIMEOUT_MS).
const prisma = new PrismaClient({
  transactionOptions: { maxWait: 10000, timeout: 20000 },
  omit: { user: { refreshFamilies: true } },
}).$extends(loggingExtension);

// const prisma = new PrismaClient({
//   transactionOptions: { maxWait: 10000, timeout: 10000 },
// });

// // eslint-disable-next-line @typescript-eslint/no-explicit-any
// prisma.$use(async (params: any, next: any) => {
//   console.log(`[Prisma] Model: ${params.model}, Action: ${params.action}`);
//   try {
//     const result = await next(params);
//     return result;
//   } catch (error) {
//     console.error(`[Prisma] Error in ${params.model}.${params.action}:`, error);
//     throw error;
//   }
// });

export default prisma;
