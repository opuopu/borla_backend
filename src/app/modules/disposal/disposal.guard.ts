import httpStatus from 'http-status';
import AppError from '../../error/AppError';
import { getSetting } from '../settings/settings.service';

// P1-DSP-5: used by the legacy one-button steps in bookings (heading to
// station, complete). Imports nothing from bookings, so booking.service can
// use it without an import cycle.

/**
 * A job that belongs to a disposal trip is completed only through that trip
 * (geofence, photo, review): `viaTripId` is passed by the trip itself. With
 * `disposal.requireTripForCompletion` on, no job may use the legacy
 * one-button steps.
 */
export const assertLegacyDisposalStepAllowed = async (
  booking: { disposalTripId?: string | null },
  viaTripId?: string,
) => {
  if (viaTripId) {
    if (booking.disposalTripId !== viaTripId) {
      throw new AppError(httpStatus.CONFLICT, 'This job is not on this trip');
    }
    return;
  }
  if (booking.disposalTripId) {
    throw new AppError(
      httpStatus.CONFLICT,
      'This job is on a disposal trip; finish it through the trip (arrive, photo, resume pickup)',
    );
  }
  if (((await getSetting('disposal.requireTripForCompletion')) as boolean) === true) {
    throw new AppError(
      httpStatus.CONFLICT,
      'Start a disposal trip to take jobs to a site',
    );
  }
};
