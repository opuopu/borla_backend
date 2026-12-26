import cron, { ScheduledTask } from 'node-cron';
import { describeError } from '../../utils/safeLog';
import { runWithContext } from '../../utils/requestContext';
import { processMomoRetryExpiry } from '../bookings/booking.payment';
import { ledgerServices } from '../ledger/ledger.service';
import { refundServices } from '../refunds/refund.service';
import { releaseOrphanedReservations } from '../ledger/ledger.postings';
import prisma from '../../shared/prisma';
import { hubtelCollectionConfigured, paymentServices } from '../payments/payment.service';
import { hubtelPayoutConfigured, payoutServices } from '../wallets/payout.service';
import { runPayoutStatusSweep } from '../wallets/payout.sweep';
import { runRiskSweep } from '../risk/risk.sweep';
import { runMeasureSweep } from '../risk/risk.measures.service';
import { runSlaSweep } from '../supportCases/supportCase.sweep';
import { runFollowUpSweep } from '../supportCases/supportCase.followUp.service';
import { runAssignmentSweep } from '../supportCases/supportCase.assign';
import { runTaskSweep } from '../supportCases/supportCase.tasks.service';
import { runDepartmentSweep } from '../supportCases/supportCase.department.service';
import { reportServices } from '../reports/reports.service';
import { runNightlySegmentRefresh } from '../growth/segment.service';
import { runCampaignSweep } from '../growth/campaign.send';
import { reconciliationServices } from '../reconciliation/reconciliation.service';
import { purgeExpiredKyc } from '../users/kycPurge';

// P1-MON-3/6: each minute the MoMo retry-window sweep (CD-52) and the refund
// provider queue (no-op while refund.providerCallsEnabled is off); nightly at
// 02:00 Ghana time (UTC) the ledger drift check (payments-and-wallet.md).
const tasks: ScheduledTask[] = [];
let running: Promise<void> | null = null;
let payoutRunning = false;
let reconRunning = false;
let reportRunning = false;
let growthRunning = false;

export const startMoneyJobs = () => {
  if (tasks.length) return;
  tasks.push(
    cron.schedule('* * * * *', async () => {
      if (running) return;
      running = (async () => {
        try {
          await runWithContext('cron', async () => {
            await processMomoRetryExpiry();
            await refundServices.processProviderQueue();
            await releaseOrphanedReservations();
          });
        } catch (error) {
          console.error('Money scheduler failed:', describeError(error));
        }
      })();
      try {
        await running;
      } finally {
        running = null;
      }
    }),
    // Withdrawals still pending after 10 minutes (timeout, 5xx, crash before
    // the provider answered): re-read the status from Hubtel so the payout
    // hold does not stay locked. No-op answers keep the hold.
    // P0-MONEY-5 (K18): collections (booking payments, top-ups) still pending
    // after 5 minutes are checked with Hubtel's Transaction Status Check, as
    // Hubtel requires when no final callback arrived; only a confirmed Paid
    // for the charged amount settles (same path as the callback).
    cron.schedule('*/5 * * * *', async () => {
      // Refunds sent to Hubtel: Send Money refunds are confirmed by the payout
      // status check (needs the payout configuration, checked inside); Refund
      // API refunds by the payment's status check (no-op without the
      // collection configuration). Not gated on the collection configuration.
      try {
        await refundServices.confirmProviderRefunds();
      } catch (error) {
        console.error('Refund confirmation failed:', describeError(error));
      }
      if (!hubtelCollectionConfigured()) return;
      try {
        const pending = await prisma.transaction.findMany({
          where: {
            type: { in: ['RIDE_PAYMENT', 'TOPUP'] },
            // failed too: a failure report may be followed by a real payment.
            status: { in: ['pending', 'failed'] },
            createdAt: {
              lte: new Date(Date.now() - 5 * 60_000),
              gte: new Date(Date.now() - 3 * 86_400_000),
            },
          },
          select: { clientReference: true, reference: true, bookingId: true },
          // Rotate: least recently checked first (unchecked rows first).
          orderBy: { lastCheckedAt: 'asc' },
          take: 20,
        });
        for (const t of pending) {
          // The cash row `BK-<bookingId>` is not a Hubtel collection.
          if (t.bookingId && t.reference === `BK-${t.bookingId}`) continue;
          await paymentServices.syncTransactionStatus(t.clientReference);
        }
      } catch (error) {
        console.error('Collection reconcile failed:', describeError(error));
      }
    }),
    cron.schedule('*/5 * * * *', async () => {
      if (!hubtelPayoutConfigured()) return;
      try {
        // P1-MON-HUB: pending withdrawals and bonuses (a payout callback is
        // sent once and never retried), failed ones of the last
        // payout.failedRecheckDays days (late success), and the stuck alert.
        await runPayoutStatusSweep();
      } catch (error) {
        console.error('Withdrawal sweep failed:', describeError(error));
      }
    }),
    // P1-MON-5: scheduled payouts on their own task (a long run never blocks
    // the minute sweeps); no-op until enabled, configured and due; one run per
    // day, an unfinished run resumes (payouts are idempotent per rider/day).
    cron.schedule('* * * * *', async () => {
      if (payoutRunning) return;
      payoutRunning = true;
      try {
        await payoutServices.runScheduledPayouts();
      } catch (error) {
        console.error('Scheduled payout run failed:', describeError(error));
      } finally {
        payoutRunning = false;
      }
    }),
    // P2-FIN-1 (CD-28): daily reconciliation of yesterday at reconciliation.runTime;
    // one run per day (reconciliation_runs id recon:<date>), never edits the ledger.
    cron.schedule('* * * * *', async () => {
      if (reconRunning) return;
      reconRunning = true;
      try {
        await runWithContext('cron', async () => {
          await reconciliationServices.runScheduledReconciliation();
        });
      } catch (error) {
        console.error('Reconciliation run failed:', describeError(error));
      } finally {
        reconRunning = false;
      }
    }),
    // P2-RPT-1: daily report snapshots for the previous day at 06:00 (claimed once in scheduled_runs).
    cron.schedule('* * * * *', async () => {
      if (reportRunning) return;
      reportRunning = true;
      try {
        await runWithContext('cron', async () => {
          await reportServices.runScheduledSnapshots();
        });
      } catch (error) {
        console.error('Report snapshot run failed:', describeError(error));
      } finally {
        reportRunning = false;
      }
    }),
    // P2-RSK-1: hourly risk-rule sweep (claimed once per hour in scheduled_runs).
    cron.schedule('7 * * * *', async () => {
      try {
        await runWithContext('cron', async () => {
          await runRiskSweep();
        });
      } catch (error) {
        console.error('Risk sweep failed:', describeError(error));
      }
    }),
    // P2-RSK-2: lift unconfirmed restrictions after risk.restrictionHours and flag
    // overdue appeals (conditional updates: safe on every pod).
    cron.schedule('*/5 * * * *', async () => {
      try {
        await runWithContext('cron', async () => {
          await runMeasureSweep();
        });
      } catch (error) {
        console.error('Risk measure sweep failed:', describeError(error));
      }
    }),
    // P2-SUP-2: support SLA breach sweep (conditional updates, safe on every pod).
    cron.schedule('* * * * *', async () => {
      try {
        await runWithContext('cron', async () => {
          await runSlaSweep();
        });
      } catch (error) {
        console.error('Support SLA sweep failed:', describeError(error));
      }
      // P2-SUP-14: follow-up deadline breaches (conditional update, safe on every pod).
      try {
        await runWithContext('cron', async () => {
          await runFollowUpSweep();
        });
      } catch (error) {
        console.error('Support follow-up sweep failed:', describeError(error));
      }
      // P2-SUP-5: team task escalation ladder (claimed per step, safe on every pod).
      try {
        await runWithContext('cron', async () => {
          await runTaskSweep();
        });
      } catch (error) {
        console.error('Support task sweep failed:', describeError(error));
      }
      // BO-1 (CD-129): department SLA ladder (claimed per step, safe on every pod).
      try {
        await runWithContext('cron', async () => {
          await runDepartmentSweep();
        });
      } catch (error) {
        console.error('Department SLA sweep failed:', describeError(error));
      }
      // P2-SUP-6: unaccepted assignments return to the queue; queued cases are retried.
      try {
        await runWithContext('cron', async () => {
          await runAssignmentSweep();
        });
      } catch (error) {
        console.error('Support assignment sweep failed:', describeError(error));
      }
    }),
    // BO-2: campaign dates and sends each minute (conditional updates and a send
    // lock: safe on every pod); segment membership refresh once a night
    // (claimed in scheduled_runs, from 02:00 UTC).
    cron.schedule('* * * * *', async () => {
      if (growthRunning) return;
      growthRunning = true;
      try {
        await runWithContext('cron', async () => {
          await runCampaignSweep();
          await runNightlySegmentRefresh();
        });
      } catch (error) {
        console.error('Growth sweep failed:', describeError(error));
      } finally {
        growthRunning = false;
      }
    }),
    cron.schedule(
      '0 2 * * *',
      async () => {
        try {
          const r = await ledgerServices.checkDrift();
          if (!r.balanced || r.drift.length) {
            console.error('ALERT LEDGER_DRIFT', {
              balanced: r.balanced,
              driftAccounts: r.drift.length,
            });
          }
          // P2-FIN-1: keep the result on the previous day's open reconciliation run.
          await reconciliationServices.recordNightlyDrift(r);
        } catch (error) {
          console.error('Ledger drift check failed:', describeError(error));
        }
      },
      { timezone: 'UTC' },
    ),
    // STORE-2b: nightly removal of deleted riders' identity documents after
    // their retention date (repeatable, safe on every pod).
    cron.schedule(
      '30 3 * * *',
      async () => {
        try {
          await runWithContext('cron', async () => {
            await purgeExpiredKyc();
          });
        } catch (error) {
          console.error('KYC purge run failed:', describeError(error));
        }
      },
      { timezone: 'UTC' },
    ),
  );
};

export const stopMoneyJobs = async () => {
  for (const t of tasks.splice(0)) await t.stop();
  if (running) await running.catch(() => undefined);
};
