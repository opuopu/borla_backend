import { authRoutes } from '@app/modules/auth/auth.route';
import { contentsRoutes } from '@app/modules/contents/contents.route';
import { otpRoutes } from '@app/modules/otp/otp.routes';
import { userRoutes } from '@app/modules/users/users.routes';
import { riderVerificationRoutes } from '@app/modules/riderVerification/riderVerification.route';
import { savedPlaceRoutes } from '@app/modules/savedPlaces/savedPlace.route';
import { bookingRoutes } from '@app/modules/bookings/booking.route';
import { paymentRoutes } from '@app/modules/payments/payment.routes';
import { walletRoutes } from '@app/modules/wallets/wallet.routes';
import { riderRoutes } from '@app/modules/riders/rider.route';
import { ratingRoutes } from '@app/modules/ratings/rating.route';
import { zoneRoutes } from '@app/modules/zones/zone.route';
import { stationRoutes } from '@app/modules/stations/station.route';
import { operationsRoutes } from '@app/modules/operations/operations.route';
import { dashboardRoutes } from '@app/modules/dashboard/dashboard.route';
import { messageRoutes } from '@app/modules/messages/message.route';
import { chatSafetyRoutes } from '@app/modules/chatSafety/chatSafety.route';
import { realtimeMonitorRoutes } from '@app/modules/realtime monitor/realtimeMonitor.route';
import { specialAccessRoutes } from '@app/modules/specialAccess/specialAccess.route';
import { contentPagesRoutes } from '@app/modules/contentPages/contentPages.route';
import { notificationRoutes } from '@app/modules/notifications/notification.route';
import { incentivesLoyaltyRoutes } from '@app/modules/incentivesLoyalty/incentivesLoyalty.route';
import { earningsRoutes } from '@app/modules/earnings/earnings.route';
import { commissionRoutes } from '@app/modules/commissions/commission.route';
import { referralRoutes } from '@app/modules/referrals/referral.route';
import { emergencySupportRoutes } from '@app/modules/emergencySupport/emergencySupport.route';
import { healthRoutes } from '@app/modules/health/health.route';
import { settingsRoutes } from '@app/modules/settings/settings.route';
import { jobEventRoutes } from '@app/modules/jobEvents/jobEvent.route';
import { dispatchRoutes } from '@app/modules/dispatch/dispatch.route';
import { disposalRoutes } from '@app/modules/disposal/disposal.route';
import { accessRoutes, meAccessRoutes } from '@app/modules/access/access.route';
import { auditRoutes } from '@app/modules/audit/audit.route';
import { approvalRoutes } from '@app/modules/approvals/approval.route';
import { ledgerRoutes } from '@app/modules/ledger/ledger.route';
import { reconciliationRoutes } from '@app/modules/reconciliation/reconciliation.route';
import { kpiRoutes } from '@app/modules/kpi/kpi.route';
import { reportRoutes } from '@app/modules/reports/reports.route';
import { refundRoutes } from '@app/modules/refunds/refund.route';
import { cancellationRoutes } from '@app/modules/cancellation/cancellation.route';
import { pricingRoutes } from '@app/modules/pricing/pricing.route';
import { supportCaseRoutes } from '@app/modules/supportCases/supportCase.route';
import { supportInboxRoutes } from '@app/modules/supportCases/support.route';
import { knowledgeBaseRoutes } from '@app/modules/knowledgeBase/knowledgeBase.route';
import { growthRoutes } from '@app/modules/growth/growth.route';
import { growthCampaignRoutes, growthSegmentRoutes } from '@app/modules/growth/segmentCampaign.route';
import { consentRoutes } from '@app/modules/consents/consent.route';
import { riskRoutes } from '@app/modules/risk/risk.route';
import { deviceRoutes } from '@app/modules/devices/device.route';
import { appVersionRoutes } from '@app/modules/appVersion/appVersion.route';
import { placesRoutes } from '@app/modules/places/places.route';
import { customer360Routes, rider360Routes } from '@app/modules/person360/person360.route';

import { Router } from 'express';
import { feedbackRoutes } from '../modules/feedback/feedback.route';
import { safetyToolkitRoutes } from '../modules/safetyToolkit/safetyToolkit.route';
import { sanitationChecklistRoutes } from '../modules/sanitationChecklist/sanitationChecklist.route';
import { rewardCatalogueRoutes } from '../modules/rewards/rewardCatalogue.route';

import { institutionalRoutes } from '../modules/institutional/institutional.route';
const router = Router();
const moduleRoutes = [
  { path: '/health', route: healthRoutes },
  { path: '/settings', route: settingsRoutes },
  { path: '/pricing', route: pricingRoutes },
  { path: '/job-events', route: jobEventRoutes },
  { path: '/dispatch', route: dispatchRoutes },
  { path: '/disposal-trips', route: disposalRoutes },
  { path: '/access', route: accessRoutes },
  { path: '/me', route: meAccessRoutes },
  { path: '/audit-logs', route: auditRoutes },
  { path: '/approvals', route: approvalRoutes },
  { path: '/ledger', route: ledgerRoutes },
  { path: '/reconciliation', route: reconciliationRoutes },
  { path: '/kpi', route: kpiRoutes },
  { path: '/reports', route: reportRoutes },
  { path: '/refunds', route: refundRoutes },
  { path: '/cancellation-fees', route: cancellationRoutes },
  { path: '/support-cases', route: supportCaseRoutes },
  { path: '/support', route: supportInboxRoutes },
  { path: '/knowledge-base', route: knowledgeBaseRoutes },
  // BO-3: retention analytics and the Business Development register.
  // BO-2: segments and campaigns (mounted before /growth so their paths win).
  { path: '/growth/segments', route: growthSegmentRoutes },
  { path: '/growth/campaigns', route: growthCampaignRoutes },
  { path: '/growth', route: growthRoutes },
  { path: '/consents', route: consentRoutes },
  { path: '/risk', route: riskRoutes },
  { path: '/customers', route: customer360Routes },
  { path: '/riders', route: rider360Routes },
  { path: '/sanitation-checklist', route: sanitationChecklistRoutes },
  { path: '/safety-toolkit', route: safetyToolkitRoutes },
  { path: '/feedbacks', route: feedbackRoutes },
  { path: '/rewards', route: rewardCatalogueRoutes },
  { path: '/devices', route: deviceRoutes },
  { path: '/places', route: placesRoutes },
  { path: '/app', route: appVersionRoutes },
  {
    path: '/users',
    route: userRoutes,
  },
  {
    path: '/otp',
    route: otpRoutes,
  },
  {
    path: '/auth',
    route: authRoutes,
  },
  {
    path: '/contents',
    route: contentsRoutes,
  },
  {
    path: '/rider-verification',
    route: riderVerificationRoutes,
  },
  {
    path: '/saved-places',
    route: savedPlaceRoutes,
  },
  {
    path: '/bookings',
    route: bookingRoutes,
  },
  {
    path: '/payments',
    route: paymentRoutes,
  },
  {
    path: '/wallets',
    route: walletRoutes,
  },
  {
    path: '/riders',
    route: riderRoutes,
  },
  {
    path: '/ratings',
    route: ratingRoutes,
  },
  {
    path: '/zones',
    route: zoneRoutes,
  },
  {
    path: '/stations',
    route: stationRoutes,
  },
  {
    path: '/operations',
    route: operationsRoutes,
  },
  {
    path: '/dashboard',
    route: dashboardRoutes,
  },
  {
    path: '/messages',
    route: messageRoutes,
  },
  {
    path: '/chat',
    route: chatSafetyRoutes,
  },
  {
    path: '/realtime-monitor',
    route: realtimeMonitorRoutes,
  },
  {
    path: '/special-access',
    route: specialAccessRoutes,
  },
  {
    path: '/content-pages',
    route: contentPagesRoutes,
  },
  {
    path: '/notifications',
    route: notificationRoutes,
  },
  {
    path: '/incentives-loyalty',
    route: incentivesLoyaltyRoutes,
  },
  {
    path: '/earnings',
    route: earningsRoutes,
  },
  {
    path: '/commissions',
    route: commissionRoutes,
  },
  {
    path: '/referrals',
    route: referralRoutes,
  },
  {
    path: '/emergency-support',
    route: emergencySupportRoutes,
  },
  {
    path: '/institutional',
    route: institutionalRoutes,
  },
];
moduleRoutes.forEach(route => router.use(route.path, route.route));

export default router;
