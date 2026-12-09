import React, { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  ArrowLeft,
  Armchair,
  Car,
  ChevronDown,
  Clock3,
  MapPin,
  Phone,
  RefreshCw,
  Route,
  UserRound,
  Users,
} from 'lucide-react';
import { socketService } from '../../../shared/api/socket';
import { getDriverPoolingTrips, POOLING_TRIP_SOCKET_EVENT } from '../services/poolingDriverService';

const unwrap = (response) => response?.data?.data || response?.data || response || {};

const formatTravelDate = (dayKey) => {
  if (!dayKey) return 'Date not set';
  const date = new Date(`${dayKey}T00:00:00+05:30`);
  if (Number.isNaN(date.getTime())) return dayKey;
  return date.toLocaleDateString('en-IN', { weekday: 'short', day: '2-digit', month: 'short', year: 'numeric' });
};

const formatClock = (clock) => {
  const match = /^(\d{1,2}):(\d{2})/.exec(String(clock || ''));
  if (!match) return clock || '--';
  const hours = Number(match[1]);
  return `${((hours + 11) % 12) + 1}:${match[2]} ${hours >= 12 ? 'PM' : 'AM'}`;
};

const StopLine = ({ label, stop, fallback, tone }) => (
  <div className="flex items-start gap-2.5">
    <span className={`mt-1 h-2.5 w-2.5 flex-none rounded-full ${tone}`} />
    <div className="min-w-0">
      <p className="text-[9px] font-black uppercase tracking-[0.2em] text-slate-400">{label}</p>
      <p className="text-[13px] font-bold text-slate-900 leading-snug">{stop?.name || fallback || '-'}</p>
      {(stop?.address || stop?.landmark) && (
        <p className="text-[11px] font-medium text-slate-500 leading-snug">
          {[stop.address, stop.landmark].filter(Boolean).join(' · ')}
        </p>
      )}
    </div>
  </div>
);

const PassengerCard = ({ passenger }) => (
  <div className="rounded-2xl border border-slate-100 bg-white p-4 shadow-sm">
    <div className="flex items-start justify-between gap-3">
      <div className="flex min-w-0 items-center gap-3">
        <div className="flex h-10 w-10 flex-none items-center justify-center rounded-full bg-amber-50 text-amber-600">
          <UserRound size={18} />
        </div>
        <div className="min-w-0">
          <p className="truncate text-[15px] font-black text-slate-900">{passenger.user?.name || 'Passenger'}</p>
          <p className="text-[11px] font-bold text-slate-400">Booking {passenger.bookingId || '-'}</p>
        </div>
      </div>
      {passenger.user?.phone ? (
        <a
          href={`tel:${passenger.user.phone}`}
          className="flex flex-none items-center gap-1.5 rounded-xl bg-emerald-50 px-3 py-2 text-[12px] font-black text-emerald-700 active:scale-95"
        >
          <Phone size={14} />
          {passenger.user.phone}
        </a>
      ) : null}
    </div>

    <div className="mt-3 grid grid-cols-2 gap-2 text-[12px] font-bold text-slate-700">
      <div className="flex items-center gap-1.5 rounded-xl bg-slate-50 px-3 py-2">
        <Clock3 size={14} className="text-slate-400" />
        Pickup {formatClock(passenger.pickupTime)}
      </div>
      <div className="flex items-center gap-1.5 rounded-xl bg-slate-50 px-3 py-2">
        <Armchair size={14} className="text-slate-400" />
        {passenger.seatsBooked} seat{passenger.seatsBooked === 1 ? '' : 's'}
        {passenger.selectedSeats?.length ? ` (${passenger.selectedSeats.join(', ')})` : ''}
      </div>
    </div>

    <div className="mt-3 space-y-2.5">
      <StopLine label="Pickup" stop={passenger.pickup} fallback={passenger.pickupLabel} tone="bg-emerald-500" />
      <StopLine label="Drop" stop={passenger.drop} fallback={passenger.dropLabel} tone="bg-rose-500" />
    </div>

    {passenger.bookingStatus && passenger.bookingStatus !== 'confirmed' ? (
      <p className="mt-3 inline-block rounded-full bg-slate-100 px-2.5 py-1 text-[10px] font-black uppercase tracking-wide text-slate-500">
        {passenger.bookingStatus.replace('_', ' ')}
      </p>
    ) : null}
  </div>
);

const TripCard = ({ trip, defaultOpen }) => {
  const [open, setOpen] = useState(defaultOpen);
  const vehicle = trip.vehicle || {};

  return (
    <section className="overflow-hidden rounded-[24px] border border-white bg-white/90 shadow-[0_8px_30px_rgba(15,23,42,0.06)]">
      <button type="button" onClick={() => setOpen((value) => !value)} className="w-full p-4 text-left">
        <div className="flex items-start justify-between gap-3">
          <div className="min-w-0">
            <p className="text-[9px] font-black uppercase tracking-[0.22em] text-slate-400">{trip.poolingTripId}</p>
            <p className="mt-0.5 text-[16px] font-black text-slate-900 leading-tight">
              {trip.route?.originLabel || 'Origin'} → {trip.route?.destinationLabel || 'Destination'}
            </p>
            <p className="mt-1 text-[12px] font-bold text-slate-500">
              {formatTravelDate(trip.travelDate)} · Departs {formatClock(trip.departureTime)}
            </p>
          </div>
          <ChevronDown size={20} className={`mt-1 flex-none text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
        </div>

        <div className="mt-3 grid grid-cols-4 gap-2 text-center">
          {[
            { label: 'Passengers', value: trip.confirmedPassengers },
            { label: 'Total seats', value: trip.seatCapacity },
            { label: 'Booked', value: trip.bookedSeats },
            { label: 'Available', value: trip.remainingSeats },
          ].map((item) => (
            <div key={item.label} className="rounded-xl bg-slate-50 px-1 py-2">
              <p className="text-[16px] font-black text-slate-900">{item.value ?? 0}</p>
              <p className="text-[9px] font-black uppercase tracking-wide text-slate-400">{item.label}</p>
            </div>
          ))}
        </div>
      </button>

      {open && (
        <div className="space-y-3 border-t border-slate-100 bg-slate-50/60 p-4">
          <div className="grid gap-2 text-[12px] font-bold text-slate-600">
            <div className="flex items-center gap-2">
              <Car size={14} className="text-slate-400" />
              {[vehicle.vehicleNumber, vehicle.name, vehicle.vehicleModel, vehicle.color].filter(Boolean).join(' · ') || 'Vehicle'}
            </div>
            <div className="flex items-center gap-2">
              <Route size={14} className="text-slate-400" />
              {trip.route?.routeName || 'Route'}
              {trip.scheduleLabel ? ` · ${trip.scheduleLabel}` : ''}
              {trip.arrivalTime ? ` · Arrives ${formatClock(trip.arrivalTime)}` : ''}
            </div>
          </div>

          {trip.bookings.length === 0 ? (
            <p className="rounded-2xl bg-white p-4 text-center text-[12px] font-bold text-slate-400">No confirmed passengers yet</p>
          ) : (
            trip.bookings.map((passenger) => <PassengerCard key={passenger._id} passenger={passenger} />)
          )}
        </div>
      )}
    </section>
  );
};

const DriverPoolingTrips = () => {
  const navigate = useNavigate();
  const [scope, setScope] = useState('upcoming');
  const [data, setData] = useState({ vehicles: [], trips: [] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError('');
    try {
      const payload = unwrap(await getDriverPoolingTrips(scope));
      setData({
        vehicles: Array.isArray(payload.vehicles) ? payload.vehicles : [],
        trips: Array.isArray(payload.trips) ? payload.trips : [],
      });
    } catch (err) {
      setError(err?.message || 'Could not load pooling trips');
    } finally {
      setLoading(false);
    }
  }, [scope]);

  useEffect(() => {
    load();
  }, [load]);

  // New bookings, cancellations and car changes arrive over the socket; refresh in place.
  useEffect(() => {
    socketService.connect({ role: 'driver' });
    const onUpdate = () => load(true);
    socketService.on(POOLING_TRIP_SOCKET_EVENT, onUpdate);
    return () => socketService.off(POOLING_TRIP_SOCKET_EVENT, onUpdate);
  }, [load]);

  return (
    <div className="min-h-screen bg-[linear-gradient(180deg,#F8FAFC_0%,#F3F4F6_38%,#EEF2F7_100%)] max-w-lg mx-auto font-sans pb-12">
      <header className="bg-white/90 backdrop-blur-md px-5 pt-10 pb-4 sticky top-0 z-20 border-b border-white/80 shadow-[0_4px_20px_rgba(15,23,42,0.05)]">
        <div className="flex items-center gap-3">
          <button
            onClick={() => navigate('/taxi/driver/profile')}
            className="w-9 h-9 rounded-[12px] border border-white/80 bg-white/90 flex items-center justify-center shadow-sm active:scale-95 transition-all"
          >
            <ArrowLeft size={18} className="text-slate-900" strokeWidth={2.5} />
          </button>
          <div className="flex-1 min-w-0">
            <p className="text-[9px] font-black uppercase tracking-[0.26em] text-slate-400">Car Pooling</p>
            <h1 className="text-[19px] font-black tracking-tight text-slate-900 leading-tight">Pooling Trips</h1>
          </div>
          <button
            onClick={() => load()}
            className="w-9 h-9 rounded-[12px] border border-white/80 bg-white/90 flex items-center justify-center shadow-sm active:scale-95 transition-all"
            aria-label="Refresh"
          >
            <RefreshCw size={16} className={`text-slate-700 ${loading ? 'animate-spin' : ''}`} />
          </button>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-1 rounded-2xl bg-slate-100 p-1">
          {[
            { id: 'upcoming', label: 'Upcoming' },
            { id: 'past', label: 'Past 30 days' },
          ].map((tab) => (
            <button
              key={tab.id}
              onClick={() => setScope(tab.id)}
              className={`rounded-xl py-2 text-[12px] font-black transition-all ${scope === tab.id ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-500'}`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </header>

      <main className="space-y-4 px-4 pt-4">
        {data.vehicles.length > 0 && (
          <div className="rounded-2xl border border-white bg-white/80 p-4 shadow-sm">
            <p className="text-[9px] font-black uppercase tracking-[0.22em] text-slate-400">
              Assigned car{data.vehicles.length > 1 ? 's' : ''}
            </p>
            {data.vehicles.map((vehicle) => (
              <div key={vehicle._id} className="mt-2 flex items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-2 text-[13px] font-black text-slate-900">
                  <Car size={16} className="flex-none text-amber-500" />
                  <span className="truncate">{vehicle.vehicleNumber} · {vehicle.name || vehicle.vehicleModel}</span>
                </div>
                <span className="flex flex-none items-center gap-1 text-[11px] font-bold text-slate-500">
                  <Users size={12} /> {vehicle.seatCapacity} seats
                </span>
              </div>
            ))}
          </div>
        )}

        {error ? (
          <div className="rounded-2xl bg-rose-50 p-4 text-center text-[13px] font-bold text-rose-600">{error}</div>
        ) : loading && data.trips.length === 0 ? (
          <div className="flex justify-center py-16">
            <div className="h-8 w-8 animate-spin rounded-full border-4 border-amber-400 border-t-transparent" />
          </div>
        ) : data.vehicles.length === 0 ? (
          <div className="rounded-[24px] bg-white/80 p-8 text-center shadow-sm">
            <MapPin size={28} className="mx-auto text-slate-300" />
            <p className="mt-3 text-[15px] font-black text-slate-900">No pooling car assigned</p>
            <p className="mt-1 text-[12px] font-medium text-slate-500">Ask the admin to assign you to a pooling car.</p>
          </div>
        ) : data.trips.length === 0 ? (
          <div className="rounded-[24px] bg-white/80 p-8 text-center shadow-sm">
            <p className="text-[15px] font-black text-slate-900">
              {scope === 'upcoming' ? 'No upcoming bookings' : 'No trips in the last 30 days'}
            </p>
            <p className="mt-1 text-[12px] font-medium text-slate-500">You will be notified when a passenger books your car.</p>
          </div>
        ) : (
          data.trips.map((trip, index) => (
            <TripCard key={trip.poolingTripId} trip={trip} defaultOpen={scope === 'upcoming' && index === 0} />
          ))
        )}
      </main>
    </div>
  );
};

export default DriverPoolingTrips;
