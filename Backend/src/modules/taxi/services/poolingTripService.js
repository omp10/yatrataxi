import crypto from 'node:crypto';

// Shared by the admin panel and the driver app so both show the same pooling trip data.
// Everything here is read-only: trips are computed from existing bookings, nothing is stored.

export const POOLING_VEHICLE_FIELDS = 'name vehicleModel vehicleNumber color capacity blueprint status driver';
export const POOLING_ROUTE_FIELDS = 'routeName originLabel destinationLabel schedules pickupPoints dropPoints stops';
export const ACTIVE_POOLING_BOOKING_STATUSES = ['confirmed', 'completed'];

// Travel dates are stored as Date; trips are grouped by the Indian calendar day.
export const toIstDayKey = (value) => {
  const date = value ? new Date(value) : null;
  if (!date || Number.isNaN(date.getTime())) return '';
  return new Date(date.getTime() + 330 * 60 * 1000).toISOString().slice(0, 10);
};

export const getIstDayStart = (dayKey) => new Date(`${dayKey}T00:00:00.000+05:30`);

const getIdString = (value) => String(value?._id || value || '');

// A pooling trip is one vehicle running one route schedule on one day. The ID is derived
// from those values, so it stays stable without storing anything new on the bookings.
export const buildPoolingTripKey = (booking) =>
  [getIdString(booking.route), String(booking.scheduleId || ''), getIdString(booking.vehicle), toIstDayKey(booking.travelDate)].join('|');

export const buildPoolingTripId = (booking) => {
  const dayKey = toIstDayKey(booking.travelDate).replace(/-/g, '');
  const hash = crypto.createHash('sha1').update(buildPoolingTripKey(booking)).digest('hex').slice(0, 6).toUpperCase();
  return `PT-${dayKey || 'NODATE'}-${hash}`;
};

export const getPoolingVehicleSeatCapacity = (vehicle) => {
  if (!vehicle?._id) return 0;
  const layout = Array.isArray(vehicle?.blueprint?.layout) ? vehicle.blueprint.layout : [];
  const sellableSeats = layout.filter(
    (item) => item?.type === 'seat' && !['booked', 'blocked'].includes(String(item?.status || '').toLowerCase()),
  ).length;
  return sellableSeats || Math.max(0, Number(vehicle.capacity || 0));
};

const serializeDriverSummary = (driver) =>
  driver?._id
    ? { _id: driver._id, name: driver.name || '', phone: driver.phone || '' }
    : null;

export const serializePoolingVehicleSummary = (vehicle) =>
  vehicle?._id
    ? {
        _id: vehicle._id,
        name: vehicle.name || '',
        vehicleModel: vehicle.vehicleModel || '',
        vehicleNumber: vehicle.vehicleNumber || '',
        color: vehicle.color || '',
        status: vehicle.status || '',
        seatCapacity: getPoolingVehicleSeatCapacity(vehicle),
        driver: serializeDriverSummary(vehicle.driver),
      }
    : null;

const findStop = (route, stopId, preferredList) => {
  const id = String(stopId || '');
  if (!id) return null;
  const lists = [preferredList, 'stops', 'pickupPoints', 'dropPoints'];
  for (const listName of lists) {
    const list = Array.isArray(route?.[listName]) ? route[listName] : [];
    const match = list.find((item) => String(item?.id || '') === id);
    if (match) return match;
  }
  return null;
};

// Schedule departure "HH:mm" plus the stop's ETA offset, as "HH:mm".
const addMinutesToClock = (clock, minutes) => {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(clock || ''));
  if (!match) return '';
  const total = Number(match[1]) * 60 + Number(match[2]) + Math.max(0, Number(minutes || 0));
  const wrapped = ((total % 1440) + 1440) % 1440;
  return `${String(Math.floor(wrapped / 60)).padStart(2, '0')}:${String(wrapped % 60).padStart(2, '0')}`;
};

const serializeStop = (stop, fallbackLabel, departureTime) => ({
  id: stop?.id || '',
  name: stop?.name || fallbackLabel || '',
  address: stop?.address || '',
  landmark: stop?.landmark || '',
  latitude: stop?.latitude ?? null,
  longitude: stop?.longitude ?? null,
  time: addMinutesToClock(departureTime, stop?.etaMinutes),
});

const findSchedule = (booking) =>
  (booking.route?.schedules || []).find((item) => String(item?.id) === String(booking.scheduleId));

export const serializePoolingPassenger = (booking) => {
  const departureTime = findSchedule(booking)?.departureTime || '';
  const pickup = serializeStop(findStop(booking.route, booking.pickupStopId, 'pickupPoints'), booking.pickupLabel, departureTime);
  const drop = serializeStop(findStop(booking.route, booking.dropStopId, 'dropPoints'), booking.dropLabel, departureTime);

  return {
    _id: booking._id,
    bookingId: booking.bookingId || '',
    user: booking.user?._id
      ? { _id: booking.user._id, name: booking.user.name || '', phone: booking.user.phone || '' }
      : null,
    pickupLabel: booking.pickupLabel || pickup.name,
    dropLabel: booking.dropLabel || drop.name,
    pickup,
    drop,
    pickupTime: pickup.time || departureTime,
    seatsBooked: Number(booking.seatsBooked || 0),
    selectedSeats: Array.isArray(booking.selectedSeats) ? booking.selectedSeats : [],
    fare: Number(booking.fare || 0),
    paymentStatus: booking.paymentStatus || 'pending',
    bookingStatus: booking.bookingStatus || 'confirmed',
  };
};

// Groups populated bookings (user, route, vehicle) into trips with seat totals.
export const groupPoolingBookingsIntoTrips = (bookings = []) => {
  const trips = new Map();

  bookings.forEach((booking) => {
    const key = buildPoolingTripKey(booking);
    if (!trips.has(key)) {
      const schedule = findSchedule(booking);
      trips.set(key, {
        poolingTripId: buildPoolingTripId(booking),
        travelDate: toIstDayKey(booking.travelDate),
        route: booking.route?._id
          ? {
              _id: booking.route._id,
              routeName: booking.route.routeName || '',
              originLabel: booking.route.originLabel || '',
              destinationLabel: booking.route.destinationLabel || '',
            }
          : null,
        scheduleId: booking.scheduleId || '',
        departureTime: schedule?.departureTime || '',
        arrivalTime: schedule?.arrivalTime || '',
        scheduleLabel: schedule?.label || '',
        vehicle: serializePoolingVehicleSummary(booking.vehicle),
        hasVehicleAssignment: Boolean(booking.vehicle?._id),
        seatCapacity: getPoolingVehicleSeatCapacity(booking.vehicle),
        bookedSeats: 0,
        confirmedPassengers: 0,
        bookings: [],
      });
    }

    const trip = trips.get(key);
    if (ACTIVE_POOLING_BOOKING_STATUSES.includes(String(booking.bookingStatus || 'confirmed'))) {
      trip.bookedSeats += Number(booking.seatsBooked || 0);
      trip.confirmedPassengers += 1;
    }
    trip.bookings.push(serializePoolingPassenger(booking));
  });

  return [...trips.values()].map((trip) => ({
    ...trip,
    remainingSeats: Math.max(0, trip.seatCapacity - trip.bookedSeats),
  }));
};
