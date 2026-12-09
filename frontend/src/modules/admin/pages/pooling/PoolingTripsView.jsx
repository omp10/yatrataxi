import React, { useEffect, useMemo, useState } from 'react';
import { AlertCircle, Car, Clock, MapPin, Users } from 'lucide-react';
import toast from 'react-hot-toast';
import { adminService } from '../../services/adminService';

const formatTripDate = (value) => {
  if (!value) return 'No date';
  const date = new Date(`${value}T00:00:00`);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('en-IN', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
};

const statusStyle = (status) => {
  switch (status) {
    case 'confirmed': return 'bg-emerald-50 text-emerald-600 border-emerald-100';
    case 'completed': return 'bg-indigo-50 text-indigo-600 border-indigo-100';
    case 'cancelled': return 'bg-rose-50 text-rose-600 border-rose-100';
    default: return 'bg-slate-50 text-slate-600 border-slate-100';
  }
};

// Vehicle-wise pooling view: each card is one trip (vehicle + route schedule + day) with its passengers.
const PoolingTripsView = () => {
  const [trips, setTrips] = useState([]);
  const [vehicles, setVehicles] = useState([]);
  const [vehicleId, setVehicleId] = useState('');
  const [date, setDate] = useState('');
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    adminService.getPoolingVehicles()
      .then((response) => setVehicles(Array.isArray(response?.data) ? response.data : []))
      .catch(() => setVehicles([]));
  }, []);

  useEffect(() => {
    let active = true;

    const load = async () => {
      setLoading(true);
      try {
        const response = await adminService.getPoolingTrips({
          ...(vehicleId ? { vehicleId } : {}),
          ...(date ? { date } : {}),
        });
        if (active) setTrips(Array.isArray(response?.data) ? response.data : []);
      } catch {
        if (active) toast.error('Failed to load pooling trips');
      } finally {
        if (active) setLoading(false);
      }
    };

    load();
    return () => {
      active = false;
    };
  }, [vehicleId, date]);

  const totals = useMemo(
    // Seat totals only count trips with a vehicle; unassigned trips have no capacity to compare against.
    () => trips.reduce(
      (sum, trip) => ({
        trips: sum.trips + 1,
        booked: sum.booked + (trip.hasVehicleAssignment ? Number(trip.bookedSeats || 0) : 0),
        capacity: sum.capacity + (trip.hasVehicleAssignment ? Number(trip.seatCapacity || 0) : 0),
      }),
      { trips: 0, booked: 0, capacity: 0 },
    ),
    [trips],
  );

  return (
    <div className="space-y-6">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
        <select
          value={vehicleId}
          onChange={(event) => setVehicleId(event.target.value)}
          className="rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium outline-none focus:border-indigo-500"
        >
          <option value="">All vehicles</option>
          {vehicles.map((vehicle) => (
            <option key={vehicle._id} value={vehicle._id}>
              {vehicle.vehicleNumber || 'No number'} · {vehicle.name || vehicle.vehicleModel || 'Vehicle'}
            </option>
          ))}
        </select>
        <input
          type="date"
          value={date}
          onChange={(event) => setDate(event.target.value)}
          className="rounded-2xl border border-slate-200 bg-white px-4 py-3 text-sm font-medium outline-none focus:border-indigo-500"
        />
        {(vehicleId || date) && (
          <button
            type="button"
            onClick={() => { setVehicleId(''); setDate(''); }}
            className="rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-bold text-slate-600 hover:bg-slate-50"
          >
            Clear filters
          </button>
        )}
        <p className="text-xs font-bold text-slate-400 sm:ml-auto">
          {totals.trips} trips · {totals.booked}/{totals.capacity} seats booked
        </p>
      </div>

      {loading ? (
        <div className="rounded-[32px] border border-slate-100 bg-white p-12 text-center">
          <div className="inline-block h-8 w-8 animate-spin rounded-full border-4 border-indigo-600 border-t-transparent"></div>
        </div>
      ) : trips.length === 0 ? (
        <div className="rounded-[32px] border border-slate-100 bg-white p-12 text-center text-sm font-bold text-slate-400">
          No pooling trips found for these filters.
        </div>
      ) : (
        trips.map((trip) => (
          <div key={trip.poolingTripId + trip.scheduleId} className="overflow-hidden rounded-[28px] border border-slate-100 bg-white shadow-sm">
            <div className="flex flex-col gap-4 border-b border-slate-50 p-5 lg:flex-row lg:items-center lg:justify-between">
              <div className="flex items-start gap-3">
                <div className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl ${trip.hasVehicleAssignment ? 'bg-indigo-50 text-indigo-600' : 'bg-amber-50 text-amber-600'}`}>
                  {trip.hasVehicleAssignment ? <Car size={20} /> : <AlertCircle size={20} />}
                </div>
                <div>
                  <p className="text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">{trip.poolingTripId}</p>
                  {trip.hasVehicleAssignment ? (
                    <>
                      <p className="text-base font-black text-slate-900">{trip.vehicle?.vehicleNumber || 'No number'}</p>
                      <p className="text-xs font-medium text-slate-500">
                        {[trip.vehicle?.name, trip.vehicle?.vehicleModel, trip.vehicle?.color].filter(Boolean).join(' · ') || 'Vehicle'}
                      </p>
                      <p className={`mt-0.5 text-xs font-bold ${trip.vehicle?.driver?._id ? 'text-slate-600' : 'text-amber-600'}`}>
                        Driver: {trip.vehicle?.driver?._id ? `${trip.vehicle.driver.name || 'Unnamed'} · ${trip.vehicle.driver.phone || ''}` : 'Not assigned'}
                      </p>
                    </>
                  ) : (
                    <p className="text-base font-black text-amber-700">No vehicle assigned</p>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap gap-4 text-xs font-bold text-slate-600">
                <span className="flex items-center gap-1.5">
                  <MapPin size={14} className="text-slate-400" />
                  {trip.route?.routeName || 'Route removed'}
                </span>
                <span className="flex items-center gap-1.5">
                  <Clock size={14} className="text-slate-400" />
                  {formatTripDate(trip.travelDate)}
                  {trip.departureTime ? ` · ${trip.departureTime}` : ''}
                  {trip.scheduleLabel ? ` (${trip.scheduleLabel})` : ''}
                </span>
              </div>

              <div className="grid grid-cols-3 gap-3 text-center">
                <div className="rounded-xl bg-slate-50 px-3 py-2">
                  <p className="text-[10px] font-black uppercase text-slate-400">Capacity</p>
                  <p className="text-lg font-black text-slate-900">{trip.seatCapacity}</p>
                </div>
                <div className="rounded-xl bg-indigo-50 px-3 py-2">
                  <p className="text-[10px] font-black uppercase text-indigo-400">Booked</p>
                  <p className="text-lg font-black text-indigo-700">{trip.bookedSeats}</p>
                </div>
                <div className="rounded-xl bg-emerald-50 px-3 py-2">
                  <p className="text-[10px] font-black uppercase text-emerald-500">Remaining</p>
                  <p className="text-lg font-black text-emerald-700">{trip.remainingSeats}</p>
                </div>
              </div>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left">
                <thead>
                  <tr className="bg-slate-50/40 text-[10px] font-black uppercase tracking-[0.18em] text-slate-400">
                    <th className="px-5 py-3">Booking</th>
                    <th className="px-5 py-3">Passenger</th>
                    <th className="px-5 py-3">Pickup → Drop</th>
                    <th className="px-5 py-3">Seats</th>
                    <th className="px-5 py-3">Fare</th>
                    <th className="px-5 py-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-50 text-sm">
                  {trip.bookings.map((booking) => (
                    <tr key={booking._id}>
                      <td className="px-5 py-3 text-xs font-black uppercase text-indigo-600">
                        #{booking.bookingId || String(booking._id).slice(-8)}
                      </td>
                      <td className="px-5 py-3">
                        <p className="font-bold text-slate-900">{booking.user?.name || 'Unknown'}</p>
                        <p className="text-[11px] font-bold text-slate-400">{booking.user?.phone || 'No phone'}</p>
                      </td>
                      <td className="px-5 py-3 text-xs font-medium text-slate-600">
                        {booking.pickupLabel || '-'} → {booking.dropLabel || '-'}
                      </td>
                      <td className="px-5 py-3 text-xs font-bold text-slate-700">
                        <span className="flex items-center gap-1.5">
                          <Users size={12} className="text-slate-400" />
                          {booking.seatsBooked}
                          {booking.selectedSeats.length ? ` (${booking.selectedSeats.join(', ')})` : ''}
                        </span>
                      </td>
                      <td className="px-5 py-3 text-xs font-black text-slate-900">
                        ₹{booking.fare}
                        <span className={`ml-1 text-[10px] uppercase ${booking.paymentStatus === 'paid' ? 'text-emerald-500' : 'text-amber-500'}`}>
                          {booking.paymentStatus}
                        </span>
                      </td>
                      <td className="px-5 py-3">
                        <span className={`inline-flex rounded-full border px-2.5 py-1 text-[10px] font-black uppercase tracking-wide ${statusStyle(booking.bookingStatus)}`}>
                          {booking.bookingStatus}
                        </span>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        ))
      )}
    </div>
  );
};

export default PoolingTripsView;
