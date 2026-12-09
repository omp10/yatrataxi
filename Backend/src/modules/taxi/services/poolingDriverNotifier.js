import { PoolingVehicle } from '../admin/models/PoolingVehicle.js';
import { emitToDriver } from './dispatchService.js';
import { sendPushNotificationToEntities } from './pushNotificationService.js';
import { buildPoolingTripId, toIstDayKey } from './poolingTripService.js';

export const POOLING_DRIVER_SOCKET_EVENT = 'poolingTripUpdated';

const MESSAGES = {
  booking_added: (b) => ({
    title: 'New pooling passenger',
    body: `${b.seatsBooked || 1} seat(s) booked (${b.bookingId}) for ${toIstDayKey(b.travelDate)}. ${b.pickupLabel || ''} to ${b.dropLabel || ''}`.trim(),
  }),
  booking_cancelled: (b) => ({
    title: 'Pooling booking cancelled',
    body: `Booking ${b.bookingId} (${b.seatsBooked || 1} seat(s)) on ${toIstDayKey(b.travelDate)} was cancelled.`,
  }),
  booking_no_show: (b) => ({
    title: 'Pooling passenger marked no-show',
    body: `Booking ${b.bookingId} on ${toIstDayKey(b.travelDate)} was marked no-show.`,
  }),
  vehicle_assigned: (v) => ({
    title: 'Pooling car assigned',
    body: `You are now the driver of ${v.name || 'a pooling car'} (${v.vehicleNumber || ''}). Open Pooling Trips to see passengers.`,
  }),
  vehicle_unassigned: (v) => ({
    title: 'Pooling car removed',
    body: `You are no longer assigned to ${v.name || 'the pooling car'} (${v.vehicleNumber || ''}).`,
  }),
};

const send = async (driverId, type, subject, extra = {}) => {
  if (!driverId) return;
  const { title, body } = MESSAGES[type](subject);
  const payload = { type, title, body, ...extra };

  emitToDriver(String(driverId), POOLING_DRIVER_SOCKET_EVENT, payload);
  await sendPushNotificationToEntities({
    driverIds: [String(driverId)],
    title,
    body,
    data: { type: `pooling_${type}`, ...Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, String(v ?? '')])) },
  });
};

// Notifications must never break a booking or an admin action, so every error is swallowed here.
const safely = async (fn) => {
  try {
    await fn();
  } catch (error) {
    console.error('[pooling-driver-notify]', error?.message || error);
  }
};

export const notifyPoolingDriverOfBooking = (booking, type) =>
  safely(async () => {
    const vehicleId = booking?.vehicle?._id || booking?.vehicle;
    if (!vehicleId || !MESSAGES[type]) return;
    const vehicle = await PoolingVehicle.findById(vehicleId).select('driver').lean();
    if (!vehicle?.driver) return;
    await send(vehicle.driver, type, booking, {
      bookingId: booking.bookingId || '',
      poolingTripId: buildPoolingTripId(booking),
      travelDate: toIstDayKey(booking.travelDate),
    });
  });

export const notifyPoolingDriverChange = (vehicle, previousDriverId) =>
  safely(async () => {
    const nextDriverId = vehicle?.driver ? String(vehicle.driver?._id || vehicle.driver) : '';
    const prevDriverId = previousDriverId ? String(previousDriverId) : '';
    if (nextDriverId === prevDriverId) return;
    const extra = { vehicleId: String(vehicle._id) };
    if (prevDriverId) await send(prevDriverId, 'vehicle_unassigned', vehicle, extra);
    if (nextDriverId) await send(nextDriverId, 'vehicle_assigned', vehicle, extra);
  });
