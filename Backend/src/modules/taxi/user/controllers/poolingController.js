import crypto from 'node:crypto';
import { PoolingRoute } from '../../admin/models/PoolingRoute.js';
import { PoolingVehicle } from '../../admin/models/PoolingVehicle.js';
import { PoolingBooking } from '../../admin/models/PoolingBooking.js';
import { PoolingSeatReservation } from '../../admin/models/PoolingSeatReservation.js';
import { asyncHandler } from '../../../../utils/asyncHandler.js';
import { ApiError } from '../../../../utils/ApiError.js';
import {
  createRazorpayRequestError,
  resolveConfiguredGatewayCredentials,
} from '../../services/paymentGatewayService.js';
import { getTransportRideSettings } from '../../services/transportSettingsService.js';
import { User } from '../models/User.js';
import { creditAgentCommission, resolveAgentForUserCommission } from '../../agent/services/agentCommissionService.js';
import { notifyPoolingDriverOfBooking } from '../../services/poolingDriverNotifier.js';

const ok = (res, data, message) => res.status(200).json({ success: true, data, message });
const created = (res, data, message) => res.status(201).json({ success: true, data, message });

const toCleanString = (value) => String(value || '').trim();

const normalizeTravelDate = (value) => {
  const rawValue = toCleanString(value);
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawValue)) {
    return rawValue;
  }

  const parsed = new Date(rawValue);
  if (!Number.isNaN(parsed.getTime())) {
    const year = parsed.getFullYear();
    const month = String(parsed.getMonth() + 1).padStart(2, '0');
    const day = String(parsed.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
  }

  throw new ApiError(400, 'travelDate must be in YYYY-MM-DD format');
};

const ensureCashSeatBookingEnabled = async () => {
  const transportSettings = await getTransportRideSettings();
  if (String(transportSettings.enable_cash_seat_booking || '0') !== '1') {
    throw new ApiError(403, 'Cash payment is currently disabled for seat bookings');
  }
};

const getCurrentUserId = (req) => String(req.auth?.sub || req.user?._id || '').trim();

const resolveRazorpayCredentials = async () => {
  return resolveConfiguredGatewayCredentials('razor_pay');
};

const razorpayRequest = async ({ method, path, body, keyId, keySecret }) => {
  const credentials = Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  const response = await fetch(`https://api.razorpay.com/v1${path}`, {
    method,
    headers: {
      Authorization: `Basic ${credentials}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
  });

  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    throw createRazorpayRequestError(response.status, payload);
  }

  return payload;
};

const createPoolingBookingCode = () =>
  `POOL${Date.now().toString(36).toUpperCase()}${Math.random().toString(36).slice(2, 6).toUpperCase()}`;

const resolvePickupStop = (route, pickupStopId) => {
  const pickupPoints = Array.isArray(route?.pickupPoints) ? route.pickupPoints : [];
  const stops = Array.isArray(route?.stops) ? route.stops : [];
  return (
    pickupPoints.find((item) => String(item?.id || '') === String(pickupStopId || '')) ||
    stops.find((item) => String(item?.id || '') === String(pickupStopId || '')) ||
    pickupPoints[0] ||
    stops[0] ||
    null
  );
};

const resolveDropStop = (route, dropStopId) => {
  const dropPoints = Array.isArray(route?.dropPoints) ? route.dropPoints : [];
  const stops = Array.isArray(route?.stops) ? route.stops : [];
  return (
    dropPoints.find((item) => String(item?.id || '') === String(dropStopId || '')) ||
    stops.find((item) => String(item?.id || '') === String(dropStopId || '')) ||
    dropPoints[0] ||
    stops[stops.length - 1] ||
    null
  );
};

const getVehicleSeatIds = (vehicle = {}) => {
  const layout = Array.isArray(vehicle?.blueprint?.layout) ? vehicle.blueprint.layout : [];
  return layout
    // Seats the admin marked as booked/blocked in the layout are never sellable.
    .filter((item) => item?.type === 'seat' && !['booked', 'blocked'].includes(String(item?.status || '').toLowerCase()))
    .map((item) => `${item.r}-${item.c}`);
};

const getBookedSeatIds = async ({ routeId, vehicleId, scheduleId, travelDate }) => {
  const reservations = await PoolingSeatReservation.find({
    route: routeId,
    vehicle: vehicleId,
    scheduleId,
    travelDate,
  })
    .select('seatId')
    .lean();

  return reservations.map((item) => String(item?.seatId || '')).filter(Boolean);
};

const computePoolingFareBreakdown = ({ route = {}, vehicle = {}, seatCount = 0 }) => {
  const safeSeatCount = Math.max(0, Number(seatCount || 0));
  const farePerSeat = Math.max(0, Number(route?.farePerSeat || 0));
  const baseFare = Math.round(farePerSeat * safeSeatCount * 100) / 100;
  const serviceTaxPercentage = Math.max(0, Math.min(100, Number(vehicle?.serviceTaxPercentage || 0)));
  const serviceTaxAmount = Math.round((baseFare * serviceTaxPercentage) * 100) / 100 / 100;
  const totalFare = Math.round((baseFare + serviceTaxAmount) * 100) / 100;

  return {
    farePerSeat,
    baseFare,
    serviceTaxPercentage,
    serviceTaxAmount,
    totalFare,
  };
};

const serializePoolingBooking = (booking) => {
  const route = booking?.route || booking?.routeId || {};
  const vehicle = booking?.vehicle || booking?.vehicleId || {};
  const user = booking?.user || booking?.userId || {};

  return {
    _id: booking?._id,
    bookingId: booking?.bookingId || '',
    user: user?._id ? user : undefined,
    route: route?._id ? route : undefined,
    vehicle: vehicle?._id ? vehicle : undefined,
    scheduleId: booking?.scheduleId || '',
    pickupStopId: booking?.pickupStopId || '',
    dropStopId: booking?.dropStopId || '',
    pickupLabel: booking?.pickupLabel || '',
    dropLabel: booking?.dropLabel || '',
    seatsBooked: Number(booking?.seatsBooked || 0),
    selectedSeats: Array.isArray(booking?.selectedSeats) ? booking.selectedSeats : [],
    fare: Number(booking?.fare || 0),
    baseFare: Number(booking?.baseFare || 0),
    serviceTaxPercentage: Number(booking?.serviceTaxPercentage || 0),
    serviceTaxAmount: Number(booking?.serviceTaxAmount || 0),
    currency: booking?.currency || 'INR',
    paymentStatus: booking?.paymentStatus || 'pending',
    bookingStatus: booking?.bookingStatus || 'confirmed',
    travelDate: booking?.travelDate || '',
    createdAt: booking?.createdAt || null,
    updatedAt: booking?.updatedAt || null,
    payment: booking?.payment || {},
  };
};

export const searchPoolingRoutes = asyncHandler(async (req, res) => {
  const rawFrom = toCleanString(req.query.from);
  const rawTo = toCleanString(req.query.to);
  const rawDate = toCleanString(req.query.date || req.query.travelDate);
  const from = rawFrom.toLowerCase();
  const to = rawTo.toLowerCase();

  const query = {
    status: 'active',
    active: { $ne: false },
  };

  if (from && to) {
    query.$and = [
      {
        $or: [
          { originLabel: { $regex: rawFrom, $options: 'i' } },
          { 'pickupPoints.name': { $regex: rawFrom, $options: 'i' } },
          { 'stops.name': { $regex: rawFrom, $options: 'i' } },
        ],
      },
      {
        $or: [
          { destinationLabel: { $regex: rawTo, $options: 'i' } },
          { 'dropPoints.name': { $regex: rawTo, $options: 'i' } },
          { 'stops.name': { $regex: rawTo, $options: 'i' } },
        ],
      },
    ];
  } else if (from) {
    query.$or = [
      { originLabel: { $regex: rawFrom, $options: 'i' } },
      { 'pickupPoints.name': { $regex: rawFrom, $options: 'i' } },
      { 'stops.name': { $regex: rawFrom, $options: 'i' } },
    ];
  } else if (to) {
    query.$or = [
      { destinationLabel: { $regex: rawTo, $options: 'i' } },
      { 'dropPoints.name': { $regex: rawTo, $options: 'i' } },
      { 'stops.name': { $regex: rawTo, $options: 'i' } },
    ];
  }

  let routes = await PoolingRoute.find(query).populate('assignedVehicleTypeIds').lean();

  const DAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  let normalizedTravelDate = '';
  if (rawDate) {
    try {
      normalizedTravelDate = normalizeTravelDate(rawDate);
      const [y, m, d] = normalizedTravelDate.split('-').map(Number);
      const dayOfWeek = DAY_LABELS[new Date(y, m - 1, d).getDay()] || '';

      if (dayOfWeek) {
        routes = routes
          .map((route) => {
            const filteredSchedules = (route.schedules || []).filter((s) => {
              if (s.status && s.status !== 'active') return false;
              if (!Array.isArray(s.activeDays) || s.activeDays.length === 0) return true;
              return s.activeDays.includes(dayOfWeek);
            });
            return {
              ...route,
              schedules: filteredSchedules,
            };
          })
          .filter((route) => route.schedules.length > 0);
      }
    } catch {
      // non-blocking
    }
  }

  // Sort each route's schedules chronologically by departureTime
  routes.forEach((route) => {
    if (Array.isArray(route.schedules)) {
      route.schedules.sort((a, b) => {
        const aTime = String(a.departureTime || '').trim();
        const bTime = String(b.departureTime || '').trim();
        return aTime.localeCompare(bTime);
      });
    }
  });

  // Attach booked seat count for the travel date if available
  if (normalizedTravelDate && routes.length > 0) {
    try {
      const routeIds = routes.map((r) => r._id);
      const reservations = await PoolingSeatReservation.find({
        route: { $in: routeIds },
        travelDate: normalizedTravelDate,
      })
        .select('route vehicle scheduleId seatId')
        .lean();

      const reservationCounts = {};
      reservations.forEach((item) => {
        const key = `${String(item.route)}:${String(item.scheduleId || '')}`;
        reservationCounts[key] = (reservationCounts[key] || 0) + 1;
      });

      routes.forEach((route) => {
        route.schedules = (route.schedules || []).map((s) => {
          const key = `${String(route._id)}:${String(s.id || '')}`;
          const bookedCount = reservationCounts[key] || 0;
          return {
            ...s,
            bookedSeatCount: bookedCount,
          };
        });
      });
    } catch {
      // non-blocking
    }
  }

  if (from || to) {
    const scoreRoute = (route) => {
      const origin = (route.originLabel || '').trim().toLowerCase();
      const destination = (route.destinationLabel || '').trim().toLowerCase();

      const originExact = from && origin === from;
      const destExact = to && destination === to;

      if (originExact && destExact) return 10;

      const originIncludes = from && (origin.includes(from) || (route.pickupPoints || []).some(p => (p.name || '').toLowerCase().includes(from)));
      const destIncludes = to && (destination.includes(to) || (route.dropPoints || []).some(d => (d.name || '').toLowerCase().includes(to)));

      if (originIncludes && destIncludes) return 8;
      if (originExact) return 5;
      if (originIncludes) return 4;
      if (destExact) return 3;
      if (destIncludes) return 2;
      return 0;
    };

    if (from && to) {
      routes = routes.filter((r) => scoreRoute(r) > 0);
    }

    routes.sort((a, b) => {
      const scoreDiff = scoreRoute(b) - scoreRoute(a);
      if (scoreDiff !== 0) return scoreDiff;
      const aFirstTime = String(a.schedules?.[0]?.departureTime || '99:99');
      const bFirstTime = String(b.schedules?.[0]?.departureTime || '99:99');
      return aFirstTime.localeCompare(bFirstTime);
    });
  } else {
    // Default sort by earliest departure time
    routes.sort((a, b) => {
      const aFirstTime = String(a.schedules?.[0]?.departureTime || '99:99');
      const bFirstTime = String(b.schedules?.[0]?.departureTime || '99:99');
      return aFirstTime.localeCompare(bFirstTime);
    });
  }

  routes.forEach((r) => {
    r.tripType = r.tripType || 'round_trip';
  });

  return ok(res, routes, 'Routes fetched successfully');
});

export const getPoolingRouteDetails = asyncHandler(async (req, res) => {
  const route = await PoolingRoute.findById(req.params.id).populate('assignedVehicleTypeIds');

  if (!route) {
    throw new ApiError(404, 'Route not found');
  }

  const travelDate = toCleanString(req.query?.travelDate || req.query?.date);
  let seatAvailability = {};

  if (travelDate) {
    const normalizedTravelDate = normalizeTravelDate(travelDate);
    const vehicleIds = (Array.isArray(route.assignedVehicleTypeIds) ? route.assignedVehicleTypeIds : [])
      .map((item) => String(item?._id || item))
      .filter(Boolean);
    const scheduleIds = (Array.isArray(route.schedules) ? route.schedules : [])
      .filter((item) => String(item?.status || 'active') === 'active')
      .map((item) => String(item?.id || ''))
      .filter(Boolean);

    if (vehicleIds.length > 0 && scheduleIds.length > 0) {
      const reservations = await PoolingSeatReservation.find({
        route: route._id,
        vehicle: { $in: vehicleIds },
        scheduleId: { $in: scheduleIds },
        travelDate: normalizedTravelDate,
      })
        .select('vehicle scheduleId seatId')
        .lean();

      seatAvailability = reservations.reduce((accumulator, item) => {
        const key = `${String(item.vehicle)}:${String(item.scheduleId || '')}`;
        accumulator[key] = accumulator[key] || [];
        accumulator[key].push(String(item.seatId || ''));
        return accumulator;
      }, {});
    }
  }

  return ok(
    res,
    {
      ...route.toObject(),
      tripType: route.tripType || 'round_trip',
      seatAvailability,
    },
    'Route details fetched successfully',
  );
});

// Resolves and validates everything a pooling booking needs. Shared by the online
// order, the online verification, and the cash booking paths so the three cannot
// drift apart on which seats/fares/routes they consider valid.
// Also used by the agent desk booking, which books on behalf of a customer.
export const resolvePoolingBookingInput = async ({ userId, body = {} }) => {
  const routeId = toCleanString(body?.routeId);
  const vehicleId = toCleanString(body?.vehicleId);
  const scheduleId = toCleanString(body?.scheduleId);
  const travelDate = normalizeTravelDate(body?.travelDate || body?.date);
  const selectedSeats = Array.isArray(body?.selectedSeats)
    ? [...new Set(body.selectedSeats.map((item) => toCleanString(item)).filter(Boolean))]
    : [];
  const pickupStopId = toCleanString(body?.pickupStopId);
  const dropStopId = toCleanString(body?.dropStopId);

  if (!userId) {
    throw new ApiError(401, 'User authentication is required');
  }

  if (!routeId || !vehicleId || !scheduleId || selectedSeats.length === 0) {
    throw new ApiError(400, 'routeId, vehicleId, scheduleId and selectedSeats are required');
  }

  const [route, vehicle] = await Promise.all([
    PoolingRoute.findById(routeId).lean(),
    PoolingVehicle.findById(vehicleId).lean(),
  ]);

  if (!route || String(route.status || '') !== 'active' || route.active === false) {
    throw new ApiError(404, 'Pooling route not found');
  }

  if (!vehicle || String(vehicle.status || '') !== 'active') {
    throw new ApiError(404, 'Pooling vehicle not found');
  }

  const allowedVehicleIds = (Array.isArray(route.assignedVehicleTypeIds) ? route.assignedVehicleTypeIds : []).map((item) => String(item));
  if (allowedVehicleIds.length > 0 && !allowedVehicleIds.includes(vehicleId)) {
    throw new ApiError(400, 'Selected vehicle is not assigned to this route');
  }

  const schedule = (Array.isArray(route.schedules) ? route.schedules : []).find(
    (item) => String(item?.id || '') === scheduleId && String(item?.status || 'active') === 'active',
  );
  if (!schedule) {
    throw new ApiError(404, 'Selected route schedule is not available');
  }

  const pickupStop = resolvePickupStop(route, pickupStopId);
  const dropStop = resolveDropStop(route, dropStopId);
  if (!pickupStop || !dropStop) {
    throw new ApiError(400, 'Pickup and drop points are required for pooling booking');
  }

  const fareBreakdown = computePoolingFareBreakdown({ route, vehicle, seatCount: selectedSeats.length });
  if (!Number.isFinite(fareBreakdown.totalFare) || fareBreakdown.totalFare <= 0) {
    throw new ApiError(400, 'Pooling fare is not configured');
  }

  const vehicleSeatIds = new Set(getVehicleSeatIds(vehicle));
  const invalidSeatId = selectedSeats.find((seatId) => !vehicleSeatIds.has(seatId));
  if (invalidSeatId) {
    throw new ApiError(400, `Seat ${invalidSeatId} is not available in this vehicle`);
  }

  const alreadyBookedSeatIds = await getBookedSeatIds({
    routeId,
    vehicleId,
    scheduleId,
    travelDate,
  });
  const conflictingSeatId = selectedSeats.find((seatId) => alreadyBookedSeatIds.includes(seatId));
  if (conflictingSeatId) {
    throw new ApiError(409, `Seat ${conflictingSeatId} was already booked by another user`);
  }

  return {
    userId,
    routeId,
    vehicleId,
    scheduleId,
    travelDate,
    selectedSeats,
    route,
    vehicle,
    schedule,
    pickupStop,
    dropStop,
    fareBreakdown,
  };
};

const resolvePoolingBookingContext = (req) =>
  resolvePoolingBookingInput({ userId: getCurrentUserId(req), body: req.body });

const creditPoolingAgentCommission = async (booking) => {
  const directAgentId = booking.agentMeta?.commissionMode === 'direct' ? booking.agentMeta?.bookedByAgentId : null;
  const user = directAgentId ? null : await User.findById(booking.user).select('referredByAgent').lean();
  const resolved = directAgentId
    ? { agentId: String(directAgentId), commissionMode: 'direct' }
    : await resolveAgentForUserCommission({ user });
  if (!resolved) {
    return;
  }

  const commissionResult = await creditAgentCommission({
    agentId: resolved.agentId,
    bookingType: 'pooling',
    commissionMode: resolved.commissionMode,
    grossAmount: booking.fare || 0,
    referenceKey: `agent:pooling:${String(booking._id)}`,
    title: `Pooling booking commission for ${booking.bookingId}`,
    metadata: {
      bookingId: String(booking._id),
      bookingCode: booking.bookingId,
      userId: String(booking.user || ''),
    },
  });

  booking.agentMeta = {
    ...(booking.agentMeta?.toObject?.() || booking.agentMeta || {}),
    bookedByAgentId: resolved.agentId,
    customerId: booking.user,
    commissionAmount: Number(commissionResult?.transaction?.amount || 0),
    commissionCreditedAt: commissionResult?.transaction?.createdAt || new Date(),
    commissionMode: resolved.commissionMode,
    commissionReversed: false,
  };
  await booking.save();
};

// Creates the booking plus its seat reservations. The reservations carry a unique
// index, so a lost race rolls the booking back rather than double-selling a seat.
export const persistPoolingBooking = async ({ context, payment, paymentStatus, directAgentMeta = null }) => {
  const { userId, routeId, vehicleId, scheduleId, travelDate, selectedSeats, route, pickupStop, dropStop, fareBreakdown } = context;

  let agentMeta = directAgentMeta ? { ...directAgentMeta, commissionMode: 'direct' } : undefined;
  if (!agentMeta) {
    const bookingUser = await User.findById(userId).select('referredByAgent').lean();
    if (bookingUser?.referredByAgent) {
      agentMeta = {
        bookedByAgentId: bookingUser.referredByAgent,
        customerId: userId,
        commissionMode: 'referral',
      };
    }
  }

  const booking = await PoolingBooking.create({
    bookingId: createPoolingBookingCode(),
    user: userId,
    route: routeId,
    vehicle: vehicleId,
    scheduleId,
    pickupStopId: String(pickupStop.id || ''),
    dropStopId: String(dropStop.id || ''),
    seatsBooked: selectedSeats.length,
    selectedSeats,
    fare: fareBreakdown.totalFare,
    baseFare: fareBreakdown.baseFare,
    serviceTaxPercentage: fareBreakdown.serviceTaxPercentage,
    serviceTaxAmount: fareBreakdown.serviceTaxAmount,
    currency: 'INR',
    paymentStatus,
    bookingStatus: 'confirmed',
    travelDate: new Date(`${travelDate}T00:00:00.000Z`),
    pickupLabel: pickupStop.name || pickupStop.address || route.originLabel || '',
    dropLabel: dropStop.name || dropStop.address || route.destinationLabel || '',
    payment,
    ...(agentMeta ? { agentMeta } : {}),
  });

  try {
    await PoolingSeatReservation.insertMany(
      selectedSeats.map((seatId) => ({
        route: routeId,
        vehicle: vehicleId,
        booking: booking._id,
        scheduleId,
        travelDate,
        seatId,
      })),
      { ordered: true },
    );
  } catch (error) {
    await PoolingBooking.deleteOne({ _id: booking._id });
    if (error?.code === 11000) {
      throw new ApiError(409, 'One or more selected seats were just booked by another user');
    }
    throw error;
  }

  await creditPoolingAgentCommission(booking);
  notifyPoolingDriverOfBooking(booking, 'booking_added');

  return PoolingBooking.findById(booking._id)
    .populate('route', 'routeName originLabel destinationLabel')
    .populate('vehicle', 'name vehicleNumber');
};

export const createPoolingBookingOrder = asyncHandler(async (req, res) => {
  const context = await resolvePoolingBookingContext(req);
  const { fareBreakdown, travelDate, userId, routeId, vehicleId, scheduleId, selectedSeats } = context;

  const { keyId, keySecret } = await resolveRazorpayCredentials();
  const compactUserId = userId.replace(/[^a-zA-Z0-9]/g, '').slice(-8) || 'usr';
  const order = await razorpayRequest({
    method: 'POST',
    path: '/orders',
    body: {
      amount: Math.round(fareBreakdown.totalFare * 100),
      currency: 'INR',
      receipt: `upool_${compactUserId}_${Date.now().toString(36)}`,
      notes: {
        userId,
        routeId,
        vehicleId,
        scheduleId,
        travelDate,
        seats: selectedSeats.join(','),
      },
    },
    keyId,
    keySecret,
  });

  return created(
    res,
    {
      keyId,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency || 'INR',
      travelDate,
      fare: fareBreakdown.totalFare,
      baseFare: fareBreakdown.baseFare,
      serviceTaxPercentage: fareBreakdown.serviceTaxPercentage,
      serviceTaxAmount: fareBreakdown.serviceTaxAmount,
    },
    'Pooling payment order created successfully',
  );
});

export const verifyPoolingBookingPayment = asyncHandler(async (req, res) => {
  const userId = getCurrentUserId(req);
  const orderId = toCleanString(req.body?.razorpay_order_id);
  const paymentId = toCleanString(req.body?.razorpay_payment_id);
  const signature = toCleanString(req.body?.razorpay_signature);

  if (!userId) {
    throw new ApiError(401, 'User authentication is required');
  }

  if (!orderId || !paymentId || !signature) {
    throw new ApiError(400, 'Payment verification fields are required');
  }

  const { keyId, keySecret } = await resolveRazorpayCredentials();
  const expectedSignature = crypto
    .createHmac('sha256', keySecret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  if (expectedSignature !== signature) {
    throw new ApiError(400, 'Invalid payment signature');
  }

  const existingBooking = await PoolingBooking.findOne({
    'payment.paymentId': paymentId,
  })
    .populate('route', 'routeName originLabel destinationLabel')
    .populate('vehicle', 'name vehicleNumber');

  if (existingBooking) {
    if (String(existingBooking.user?._id || existingBooking.user) !== String(userId)) {
      throw new ApiError(409, 'This payment is already linked to another booking');
    }
    return ok(res, serializePoolingBooking(existingBooking), 'Pooling booking already confirmed');
  }

  const context = await resolvePoolingBookingContext(req);

  // The signature only proves the order was paid; the order itself must be the one
  // created for exactly this user, route, schedule, date and seat set, at this fare.
  const order = await razorpayRequest({
    method: 'GET',
    path: `/orders/${encodeURIComponent(orderId)}`,
    keyId,
    keySecret,
  });
  const orderNotes = order?.notes || {};
  const normalizeSeatList = (value) => String(value || '').split(',').map((item) => item.trim()).filter(Boolean).sort().join(',');
  const expectedAmountPaise = Math.round(context.fareBreakdown.totalFare * 100);

  if (
    Number(order?.amount) !== expectedAmountPaise
    || String(orderNotes.userId || '') !== String(userId)
    || String(orderNotes.routeId || '') !== String(context.routeId)
    || String(orderNotes.vehicleId || '') !== String(context.vehicleId)
    || String(orderNotes.scheduleId || '') !== String(context.scheduleId)
    || String(orderNotes.travelDate || '') !== String(context.travelDate)
    || normalizeSeatList(orderNotes.seats) !== normalizeSeatList(context.selectedSeats.join(','))
  ) {
    throw new ApiError(400, 'Payment does not match this pooling booking');
  }

  const duplicateUpcomingBooking = await PoolingBooking.findOne({
    user: userId,
    route: context.routeId,
    scheduleId: context.scheduleId,
    travelDate: new Date(`${context.travelDate}T00:00:00.000Z`),
    bookingStatus: 'confirmed',
    selectedSeats: { $in: context.selectedSeats },
  })
    .populate('route', 'routeName originLabel destinationLabel')
    .populate('vehicle', 'name vehicleNumber');

  if (duplicateUpcomingBooking) {
    return ok(res, serializePoolingBooking(duplicateUpcomingBooking), 'Pooling booking already confirmed');
  }

  const hydratedBooking = await persistPoolingBooking({
    context,
    paymentStatus: 'paid',
    payment: {
      provider: 'razorpay',
      orderId,
      paymentId,
      signature,
      status: 'paid',
      paidAt: new Date(),
    },
  });

  return created(res, serializePoolingBooking(hydratedBooking), 'Pooling booking confirmed successfully');
});

// Cash bookings confirm the seats immediately; the driver collects the fare on board.
export const createPoolingBooking = asyncHandler(async (req, res) => {
  await ensureCashSeatBookingEnabled();

  const context = await resolvePoolingBookingContext(req);
  const hydratedBooking = await persistPoolingBooking({
    context,
    paymentStatus: 'pending',
    payment: {
      provider: 'cash',
      status: 'pending',
    },
  });

  return created(res, serializePoolingBooking(hydratedBooking), 'Pooling seat booked, pay the driver in cash');
});


export const getMyPoolingBookings = asyncHandler(async (req, res) => {
  const userId = getCurrentUserId(req);
  if (!userId) {
    throw new ApiError(401, 'User authentication is required');
  }

  const bookings = await PoolingBooking.find({ user: userId })
    .populate('route', 'routeName originLabel destinationLabel')
    .populate('vehicle', 'name vehicleNumber')
    .sort({ createdAt: -1 });

  return ok(res, bookings.map(serializePoolingBooking), 'My bookings fetched successfully');
});
