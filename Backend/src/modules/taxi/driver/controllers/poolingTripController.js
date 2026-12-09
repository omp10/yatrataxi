import { PoolingVehicle } from '../../admin/models/PoolingVehicle.js';
import { PoolingBooking } from '../../admin/models/PoolingBooking.js';
import {
  POOLING_ROUTE_FIELDS,
  POOLING_VEHICLE_FIELDS,
  getIstDayStart,
  groupPoolingBookingsIntoTrips,
  serializePoolingVehicleSummary,
  toIstDayKey,
} from '../../services/poolingTripService.js';

const DAY_MS = 24 * 60 * 60 * 1000;

// Pooling trips for the cars an admin has assigned to the logged-in driver.
// scope=upcoming (default): today onwards, confirmed bookings only.
// scope=past: before today, confirmed / completed / no-show bookings.
export const listDriverPoolingTrips = async (req, res) => {
  const driverId = req.auth.sub;
  const scope = String(req.query.scope || 'upcoming').toLowerCase() === 'past' ? 'past' : 'upcoming';

  const vehicles = await PoolingVehicle.find({ driver: driverId })
    .select(POOLING_VEHICLE_FIELDS)
    .lean();

  if (vehicles.length === 0) {
    res.json({ success: true, data: { vehicles: [], trips: [] } });
    return;
  }

  const todayStart = getIstDayStart(toIstDayKey(new Date()));
  const filter = {
    vehicle: { $in: vehicles.map((vehicle) => vehicle._id) },
    ...(scope === 'past'
      ? { travelDate: { $lt: todayStart, $gte: new Date(todayStart.getTime() - 30 * DAY_MS) }, bookingStatus: { $in: ['confirmed', 'completed', 'no_show'] } }
      : { travelDate: { $gte: todayStart }, bookingStatus: 'confirmed' }),
  };

  const bookings = await PoolingBooking.find(filter)
    .populate('user', 'name phone')
    .populate('route', POOLING_ROUTE_FIELDS)
    .populate('vehicle', POOLING_VEHICLE_FIELDS)
    .sort({ travelDate: scope === 'past' ? -1 : 1, createdAt: 1 })
    .lean();

  const trips = groupPoolingBookingsIntoTrips(bookings).sort((a, b) => {
    const order = `${a.travelDate} ${a.departureTime}`.localeCompare(`${b.travelDate} ${b.departureTime}`);
    return scope === 'past' ? -order : order;
  });

  trips.forEach((trip) => {
    trip.bookings.sort((a, b) => String(a.pickupTime).localeCompare(String(b.pickupTime)));
    delete trip.vehicle?.driver;
    trip.bookings.forEach((passenger) => {
      delete passenger.fare;
    });
  });

  res.json({
    success: true,
    data: {
      vehicles: vehicles.map((vehicle) => {
        const summary = serializePoolingVehicleSummary(vehicle);
        delete summary.driver;
        return summary;
      }),
      trips,
    },
  });
};
