import mongoose from 'mongoose';
import { PoolingVehicle } from '../models/PoolingVehicle.js';
import { PoolingBooking } from '../models/PoolingBooking.js';
import { PoolingRoute } from '../models/PoolingRoute.js';
import { PoolingSeatReservation } from '../models/PoolingSeatReservation.js';
import { ApiError } from '../../../../utils/ApiError.js';
import { asyncHandler } from '../../../../utils/asyncHandler.js';
import { uploadDataUrlToCloudinary } from '../../../../utils/cloudinaryUpload.js';
import { revertAgentCommission } from '../../agent/services/agentCommissionService.js';
import { Driver } from '../../driver/models/Driver.js';
import {
  POOLING_ROUTE_FIELDS,
  POOLING_VEHICLE_FIELDS,
  buildPoolingTripId,
  groupPoolingBookingsIntoTrips,
  serializePoolingVehicleSummary,
} from '../../services/poolingTripService.js';
import { notifyPoolingDriverChange, notifyPoolingDriverOfBooking } from '../../services/poolingDriverNotifier.js';

const ok = (res, data, message) => res.status(200).json({ success: true, data, message });
const created = (res, data, message) => res.status(201).json({ success: true, data, message });

// --- Pooling Vehicles ---

const DRIVER_SUMMARY_FIELDS = 'name phone vehicleNumber serviceCategories';

// Normalises the optional `driver` field: '' or null clears it, anything else must be a live driver.
const resolvePoolingVehicleDriver = async (body = {}) => {
  if (!Object.prototype.hasOwnProperty.call(body, 'driver')) return body;
  const raw = body.driver?._id || body.driver;
  if (!raw) return { ...body, driver: null };
  if (!mongoose.isValidObjectId(String(raw))) throw new ApiError(400, 'Invalid driver');
  const driver = await Driver.findOne({ _id: raw, deletedAt: null }).select('_id').lean();
  if (!driver) throw new ApiError(404, 'Driver not found');
  return { ...body, driver: driver._id };
};

export const getPoolingVehicles = asyncHandler(async (req, res) => {
  const vehicles = await PoolingVehicle.find()
    .populate('driver', DRIVER_SUMMARY_FIELDS)
    .sort({ createdAt: -1 });
  return ok(res, vehicles, 'Pooling vehicles fetched successfully');
});

export const createPoolingVehicle = asyncHandler(async (req, res) => {
  const vehicle = await PoolingVehicle.create(await resolvePoolingVehicleDriver(req.body));
  notifyPoolingDriverChange(vehicle, null);
  return created(res, vehicle, 'Pooling vehicle created successfully');
});

export const updatePoolingVehicle = asyncHandler(async (req, res) => {
  const body = await resolvePoolingVehicleDriver(req.body);
  const previous = await PoolingVehicle.findById(req.params.id).select('driver').lean();
  if (!previous) throw new ApiError(404, 'Vehicle not found');
  const vehicle = await PoolingVehicle.findByIdAndUpdate(req.params.id, body, { new: true });
  if (!vehicle) throw new ApiError(404, 'Vehicle not found');
  notifyPoolingDriverChange(vehicle, previous.driver);
  return ok(res, vehicle, 'Pooling vehicle updated successfully');
});

export const deletePoolingVehicle = asyncHandler(async (req, res) => {
  const vehicle = await PoolingVehicle.findByIdAndDelete(req.params.id);
  if (!vehicle) throw new ApiError(404, 'Vehicle not found');
  return ok(res, null, 'Pooling vehicle deleted successfully');
});

// --- Pooling Bookings ---

const withPoolingTripDetails = (booking) => ({
  ...booking,
  vehicle: serializePoolingVehicleSummary(booking.vehicle),
  hasVehicleAssignment: Boolean(booking.vehicle?._id),
  poolingTripId: buildPoolingTripId(booking),
});

export const getPoolingBookings = asyncHandler(async (req, res) => {
  const bookings = await PoolingBooking.find()
    .populate('user', 'name phone email')
    .populate('route', POOLING_ROUTE_FIELDS)
    .populate({ path: 'vehicle', select: POOLING_VEHICLE_FIELDS, populate: { path: 'driver', select: 'name phone' } })
    .sort({ createdAt: -1 })
    .lean();
  return ok(res, bookings.map(withPoolingTripDetails), 'Pooling bookings fetched successfully');
});

// Vehicle-wise view: bookings grouped into trips (vehicle + route schedule + day) with seat totals.
export const getPoolingTrips = asyncHandler(async (req, res) => {
  const filter = {};
  const vehicleId = String(req.query.vehicleId || '').trim();
  const date = String(req.query.date || '').trim();

  if (vehicleId) {
    if (!mongoose.isValidObjectId(vehicleId)) throw new ApiError(400, 'Invalid vehicleId');
    filter.vehicle = vehicleId;
  }

  if (date) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ApiError(400, 'date must be YYYY-MM-DD');
    const dayStart = new Date(`${date}T00:00:00.000+05:30`);
    filter.travelDate = { $gte: dayStart, $lt: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000) };
  }

  const bookings = await PoolingBooking.find(filter)
    .populate('user', 'name phone email')
    .populate('route', POOLING_ROUTE_FIELDS)
    .populate({ path: 'vehicle', select: POOLING_VEHICLE_FIELDS, populate: { path: 'driver', select: 'name phone' } })
    .sort({ travelDate: -1, createdAt: -1 })
    .lean();

  const results = groupPoolingBookingsIntoTrips(bookings);

  return ok(res, results, 'Pooling trips fetched successfully');
});

export const updatePoolingBookingStatus = asyncHandler(async (req, res) => {
  const { status } = req.body;
  const previous = await PoolingBooking.findById(req.params.id).select('bookingStatus').lean();
  const booking = await PoolingBooking.findByIdAndUpdate(
    req.params.id,
    { bookingStatus: status },
    { new: true }
  );
  if (!booking) throw new ApiError(404, 'Booking not found');

  if (['cancelled', 'no_show'].includes(String(status || '').toLowerCase())) {
    await PoolingSeatReservation.deleteMany({ booking: booking._id });
    if (booking.agentMeta?.bookedByAgentId && Number(booking.agentMeta?.commissionAmount || 0) > 0) {
      await revertAgentCommission({
        agentId: booking.agentMeta.bookedByAgentId,
        bookingType: 'pooling',
        commissionMode: booking.agentMeta.commissionMode || 'direct',
        amount: Number(booking.agentMeta.commissionAmount || 0),
        referenceKey: `agent:pooling:reversal:${String(booking._id)}`,
        title: `Commission reversed for cancelled pooling booking ${booking.bookingId || String(booking._id).slice(-6)}`,
        metadata: {
          bookingId: String(booking._id),
          bookingCode: booking.bookingId,
        },
      });
      booking.agentMeta.commissionAmount = 0;
      booking.agentMeta.commissionReversed = true;
      booking.agentMeta.commissionReversedAt = new Date();
      await booking.save();
    }
  }

  const nextStatus = String(status || '').toLowerCase();
  if (previous && previous.bookingStatus !== nextStatus && ['cancelled', 'no_show'].includes(nextStatus)) {
    notifyPoolingDriverOfBooking(booking, nextStatus === 'cancelled' ? 'booking_cancelled' : 'booking_no_show');
  }

  return ok(res, booking, 'Booking status updated successfully');
});

// --- Routes & Stops (Already mostly handled, but adding placeholders for consistency) ---

export const getPoolingRoutes = asyncHandler(async (req, res) => {
  const routes = await PoolingRoute.find().sort({ createdAt: -1 });
  return ok(res, routes, 'Pooling routes fetched successfully');
});

// --- Common Upload ---

export const uploadImage = asyncHandler(async (req, res) => {
  const { image } = req.body;
  if (!image) throw new ApiError(400, 'Image data is required');

  const result = await uploadDataUrlToCloudinary({
    dataUrl: image,
    publicIdPrefix: 'pooling-vehicle',
  });

  return ok(res, { url: result.secureUrl }, 'Image uploaded successfully');
});
