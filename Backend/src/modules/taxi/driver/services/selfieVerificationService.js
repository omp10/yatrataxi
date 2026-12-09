import { Driver } from '../models/Driver.js';
import { DriverSelfieLog } from '../models/DriverSelfieLog.js';
import { emitToDriver } from '../../services/dispatchService.js';
import {
  buildDriverTodaySummaryFromDocument,
  mergeOnlineSessionIntoTracking,
} from './driverTodaySummaryService.js';

// A verification selfie stays valid for 24 hours from the moment it was taken.
export const SELFIE_VALIDITY_MS = 24 * 60 * 60 * 1000;
const EXPIRY_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

export const getSelfieExpiresAt = (onlineSelfie = null) => {
  const capturedAt = onlineSelfie?.capturedAt ? new Date(onlineSelfie.capturedAt) : null;

  if (!capturedAt || Number.isNaN(capturedAt.getTime()) || !String(onlineSelfie?.imageUrl || '').trim()) {
    return null;
  }

  return new Date(capturedAt.getTime() + SELFIE_VALIDITY_MS);
};

export const hasValidOnlineSelfie = (onlineSelfie = null, now = new Date()) => {
  const expiresAt = getSelfieExpiresAt(onlineSelfie);
  return Boolean(expiresAt && expiresAt > now);
};

const toCoordinates = (coordinates) =>
  Array.isArray(coordinates) && coordinates.length === 2 && coordinates.every((value) => Number.isFinite(Number(value)))
    ? coordinates.map(Number)
    : undefined;

export const recordDriverSelfie = async ({ driverId, imageUrl, coordinates, source = 'go_online', now = new Date() }) => {
  const point = toCoordinates(coordinates);

  await DriverSelfieLog.create({
    driverId,
    imageUrl,
    capturedAt: now,
    ...(point ? { location: { type: 'Point', coordinates: point } } : {}),
    source,
  });

  return {
    imageUrl,
    capturedAt: now,
    uploadedAt: now,
    forDate: now.toISOString().slice(0, 10),
    coordinates: point,
  };
};

const expiredSelfieFilter = (now) => ({
  $or: [
    { 'onlineSelfie.capturedAt': null },
    { 'onlineSelfie.capturedAt': { $lte: new Date(now.getTime() - SELFIE_VALIDITY_MS) } },
    { 'onlineSelfie.imageUrl': { $in: [null, ''] } },
  ],
});

const pruneClaimedRewards = (items = []) =>
  (Array.isArray(items) ? items : [])
    .filter((item) => item?.rewardType && item?.rewardKey)
    .sort((left, right) => new Date(left.claimedAt || 0) - new Date(right.claimedAt || 0))
    .slice(-200);

// Takes an idle driver offline when their selfie has expired, closing the online session
// the same way a manual "go offline" does. Drivers on a ride are left alone until it ends.
export const takeDriverOfflineIfSelfieExpired = async (driverId, now = new Date()) => {
  const driver = await Driver.findOne({
    _id: driverId,
    isOnline: true,
    isOnRide: false,
    ...expiredSelfieFilter(now),
  });

  if (!driver) {
    return false;
  }

  const finalizedTracking = mergeOnlineSessionIntoTracking(
    driver.incentiveTracking || {},
    driver.incentiveTracking?.currentOnlineStartedAt,
    now,
  );

  const updated = await Driver.findOneAndUpdate(
    { _id: driver._id, isOnline: true, isOnRide: false },
    {
      isOnline: false,
      incentiveTracking: {
        ...finalizedTracking,
        currentOnlineStartedAt: null,
        claimedRewards: pruneClaimedRewards(finalizedTracking?.claimedRewards),
      },
      todaySummary: buildDriverTodaySummaryFromDocument(driver, { now }),
    },
    { returnDocument: 'after' },
  );

  if (!updated) {
    return false;
  }

  emitToDriver(driver._id, 'driver:selfie:required', {
    driverId: String(driver._id),
    message: 'Your 24-hour selfie verification has expired. Take a new selfie to go online.',
  });

  return true;
};

export const sweepExpiredDriverSelfies = async (now = new Date()) => {
  const drivers = await Driver.find({ isOnline: true, isOnRide: false, ...expiredSelfieFilter(now) })
    .select('_id')
    .limit(500)
    .lean();

  for (const driver of drivers) {
    await takeDriverOfflineIfSelfieExpired(driver._id, now).catch((error) => {
      console.error('Failed to take driver offline after selfie expiry', error);
    });
  }
};

export const startSelfieExpirySweep = () => {
  const timer = setInterval(() => {
    sweepExpiredDriverSelfies().catch((error) => {
      console.error('Selfie expiry sweep failed', error);
    });
  }, EXPIRY_SWEEP_INTERVAL_MS);

  timer.unref?.();
  return timer;
};
