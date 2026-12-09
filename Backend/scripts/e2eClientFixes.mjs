/**
 * Checks the Dec 2026 client fixes (bus search reasons, 24-hour driver selfie, pooling trips)
 * against a RUNNING API on :5000 that uses a LOCAL database.
 *   MONGODB_URI=mongodb://127.0.0.1:27018/?replicaSet=rs0 MONGODB_DB_NAME=appzeto_taxi_qa node server.js
 *   MONGODB_URI=mongodb://127.0.0.1:27018/?replicaSet=rs0 MONGODB_DB_NAME=appzeto_taxi_qa node scripts/e2eClientFixes.mjs
 *
 * Creates only E2E_FIX-tagged fixtures and deletes them in the finally block.
 */
import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: new URL('../.env', import.meta.url) });

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(process.env.MONGODB_URI || ''))) {
  console.error('Refusing to run: MONGODB_URI must point at a local database.');
  process.exit(1);
}

const API = 'http://localhost:5000/api';
const TAG = 'E2E_FIX';

const { signAccessToken } = await import('../src/modules/taxi/services/tokenService.js');
const { User } = await import('../src/modules/taxi/user/models/User.js');
const { Driver } = await import('../src/modules/taxi/driver/models/Driver.js');
const { DriverSelfieLog } = await import('../src/modules/taxi/driver/models/DriverSelfieLog.js');
const { Ride } = await import('../src/modules/taxi/user/models/Ride.js');
const { BusService } = await import('../src/modules/taxi/admin/models/BusService.js');
const { PoolingRoute } = await import('../src/modules/taxi/admin/models/PoolingRoute.js');
const { PoolingVehicle } = await import('../src/modules/taxi/admin/models/PoolingVehicle.js');
const { PoolingBooking } = await import('../src/modules/taxi/admin/models/PoolingBooking.js');
const { PoolingSeatReservation } = await import('../src/modules/taxi/admin/models/PoolingSeatReservation.js');
const { Admin } = await import('../src/modules/taxi/admin/models/Admin.js');
const { AdminBusinessSetting } = await import('../src/modules/taxi/admin/models/AdminBusinessSetting.js');
const { hashPassword } = await import('../src/modules/taxi/services/passwordService.js');
const { sweepExpiredDriverSelfies } = await import('../src/modules/taxi/driver/services/selfieVerificationService.js');

const results = [];
const ok = (n) => { results.push(['PASS', n]); console.log(`  ok    ${n}`); };
const bad = (n, x = '') => { results.push(['FAIL', n, x]); console.log(`  FAIL  ${n} :: ${String(x).slice(0, 300)}`); };
const check = (cond, n, x = '') => (cond ? ok(n) : bad(n, x));

const call = async (method, url, { token, body } = {}) => {
  const res = await fetch(`${API}${url}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let payload = null;
  try { payload = await res.json(); } catch {}
  return { status: res.status, payload, data: payload?.data };
};

const HOUR = 60 * 60 * 1000;
const PICKUP = [73.7898, 19.9975];
const made = { users: [], drivers: [], buses: [], rides: [], routes: [], vehicles: [], admins: [] };
let restore = null;

try {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.MONGODB_DB_NAME });
  const s0 = await AdminBusinessSetting.findOne({ scope: 'default' }).lean();
  restore = { exists: Boolean(s0), transport_ride: { ...(s0?.transport_ride || {}) } };
  await AdminBusinessSetting.updateOne({ scope: 'default' },
    { $set: { 'transport_ride.enable_bus_service': '1' } }, { upsert: true });

  const st = Date.now().toString().slice(-8);
  const pw = await hashPassword('fix-pass-123');
  const user = await User.create({ phone: `88${st}`.slice(0, 10), name: `${TAG} User`, password: pw, isVerified: true, active: true, isActive: true });
  made.users.push(user._id);
  const admin = await Admin.create({ name: `${TAG} Admin`, email: `fix${st}@e2e.local`, password: pw, role: 'admin', permissions: ['*'] });
  made.admins.push(admin._id);
  const uT = signAccessToken({ sub: String(user._id), role: 'user' });
  const adT = signAccessToken({ sub: String(admin._id), role: 'admin' });

  // ───────────────────────────────────────────── bus search
  console.log('\n== bus search ==');
  const row = ['A1', 'A2'].map((l) => ({ kind: 'seat', id: `L-${l}`, label: l, variant: 'seat', status: 'available' }));
  const bus = await BusService.create({
    operatorName: `${TAG} Travels`, busName: `${TAG} Bus`, seatPrice: 300, variantPricing: { seat: 300 },
    fareCurrency: 'INR', status: 'active', capacity: 2,
    blueprint: { templateKey: 'seater_2_2', lowerDeck: [row], upperDeck: [] },
    route: {
      routeName: `${TAG}Shirdi - ${TAG}Nashik`, originCity: `${TAG}Shirdi`, destinationCity: `${TAG}Nashik`, distanceKm: '90', durationHours: '2',
      stops: [
        { id: 's0', stopIndex: 0, city: `${TAG}Shirdi`, pointName: 'Shirdi Bus Stand', stopType: 'pickup', departureTime: '07:00' },
        { id: 's1', stopIndex: 1, city: `${TAG}Nashik`, pointName: 'Nashik CBS', stopType: 'drop', arrivalTime: '09:00' },
      ],
    },
    // Runs on Mondays only, so one date has a schedule and the next day does not.
    schedules: [{ id: 'sch-1', label: 'Morning', departureTime: '07:00', arrivalTime: '09:00', activeDays: ['Mon'], status: 'active' }],
  });
  made.buses.push(bus._id);

  const nextDay = (dayIndex) => {
    const d = new Date(Date.now() + 2 * 86400000);
    while (d.getUTCDay() !== dayIndex) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  };
  const monday = nextDay(1);
  const tuesday = nextDay(2);

  let r = await call('GET', `/users/buses/search?fromCity=${TAG}Shirdi&toCity=${TAG}Nashik&date=${monday}`, { token: uT });
  const hit = (r.data?.results || [])[0];
  check(r.status === 200 && r.data?.results?.length === 1 && r.data?.reason === null, 'search finds the bus on a scheduled day', JSON.stringify(r.payload).slice(0, 300));
  check(hit?.operator === `${TAG} Travels` && hit?.departure === '07:00' && hit?.arrival === '09:00', 'result has operator, departure and arrival', String(JSON.stringify(hit)).slice(0, 300));
  check(hit?.availableSeats === 2 && hit?.price === 300, 'result has seats and price', `seats=${hit?.availableSeats} price=${hit?.price}`);
  check(hit?.boardingPoint?.pointName === 'Shirdi Bus Stand' && hit?.droppingPoint?.pointName === 'Nashik CBS', 'result has boarding and dropping points', JSON.stringify([hit?.boardingPoint, hit?.droppingPoint]));
  check(hit?.pickupStop == null && hit?.dropStop == null, 'booking stop fields left exactly as before', JSON.stringify([hit?.pickupStop, hit?.dropStop]));

  r = await call('GET', `/users/buses/search?fromCity=${TAG}Shirdi&toCity=${TAG}Nashik&date=${tuesday}`, { token: uT });
  check(r.status === 200 && r.data?.results?.length === 0 && r.data?.reason === 'no_schedule_on_date', 'route with no schedule that day says no_schedule_on_date', JSON.stringify(r.payload).slice(0, 300));

  r = await call('GET', `/users/buses/search?fromCity=${TAG}Nashik&toCity=${TAG}Shirdi&date=${monday}`, { token: uT });
  check(r.status === 200 && r.data?.results?.length === 0 && r.data?.reason === 'no_route', 'reverse direction (not registered) says no_route', JSON.stringify(r.payload).slice(0, 300));

  r = await call('GET', `/users/buses/search?fromCity=${TAG}Pune&toCity=${TAG}Goa&date=${monday}`, { token: uT });
  check(r.status === 200 && r.data?.reason === 'no_route', 'unknown cities say no_route', JSON.stringify(r.payload).slice(0, 200));

  r = await call('GET', '/users/buses/routes', { token: uT });
  const sug = (r.data?.results || []).find((x) => x.fromCity === `${TAG}Shirdi`);
  check(sug?.operator === `${TAG} Travels`, 'popular routes carry the operator name the app now reads', JSON.stringify(sug).slice(0, 200));

  // ───────────────────────────────────────────── driver selfie
  console.log('\n== driver selfie (24 hours) ==');
  const mkDriver = async (suffix, extra = {}) => {
    const d = await Driver.create({
      name: `${TAG} Driver ${suffix}`, phone: `82${st.slice(-7)}${suffix}`, password: pw, vehicleType: 'car',
      approve: true, status: 'approved', isOnline: false, isOnRide: false,
      location: { type: 'Point', coordinates: PICKUP }, wallet: { balance: 1000, isBlocked: false }, ...extra,
    });
    made.drivers.push(d._id);
    return { doc: d, token: signAccessToken({ sub: String(d._id), role: 'driver' }) };
  };
  const fresh = (id) => Driver.findById(id).lean();

  const d1 = await mkDriver('1');
  r = await call('PATCH', '/drivers/online', { token: d1.token, body: { location: PICKUP } });
  check(r.status === 400 && /selfie is required/i.test(r.payload?.message || ''), 'going online without a selfie is refused', `${r.status} ${r.payload?.message}`);

  r = await call('PATCH', '/drivers/online', { token: d1.token, body: { location: PICKUP, selfieImageUrl: 'https://example.com/selfie-1.jpg' } });
  check(r.status === 200 && (await fresh(d1.doc._id))?.isOnline === true, 'going online with a selfie works', `${r.status} ${r.payload?.message}`);
  let logs = await DriverSelfieLog.find({ driverId: d1.doc._id }).lean();
  check(logs.length === 1 && logs[0].imageUrl === 'https://example.com/selfie-1.jpg', 'selfie is saved to history', JSON.stringify(logs).slice(0, 200));
  check(JSON.stringify(logs[0]?.location?.coordinates) === JSON.stringify(PICKUP) && logs[0]?.capturedAt, 'history row has GPS location, date and time', JSON.stringify(logs[0]).slice(0, 300));
  const d1doc = await fresh(d1.doc._id);
  check(JSON.stringify(d1doc?.onlineSelfie?.coordinates) === JSON.stringify(PICKUP), 'latest selfie on the driver has GPS too', JSON.stringify(d1doc?.onlineSelfie));

  await call('PATCH', '/drivers/offline', { token: d1.token });
  r = await call('PATCH', '/drivers/online', { token: d1.token, body: { location: PICKUP } });
  check(r.status === 200, 'within 24 hours the driver goes online without a new selfie', `${r.status} ${r.payload?.message}`);
  logs = await DriverSelfieLog.find({ driverId: d1.doc._id }).lean();
  check(logs.length === 1, 'no extra history row when the old selfie is reused', `rows=${logs.length}`);

  // A selfie taken 23 hours ago before midnight must still be valid (old rule reset each calendar day).
  await call('PATCH', '/drivers/offline', { token: d1.token });
  await Driver.updateOne({ _id: d1.doc._id }, { $set: { 'onlineSelfie.capturedAt': new Date(Date.now() - 23 * HOUR), 'onlineSelfie.forDate': '2000-01-01' } });
  r = await call('PATCH', '/drivers/online', { token: d1.token, body: { location: PICKUP } });
  check(r.status === 200, 'selfie 23 hours old (from an earlier date) is still valid', `${r.status} ${r.payload?.message}`);

  await call('PATCH', '/drivers/offline', { token: d1.token });
  await Driver.updateOne({ _id: d1.doc._id }, { $set: { 'onlineSelfie.capturedAt': new Date(Date.now() - 25 * HOUR) } });
  r = await call('PATCH', '/drivers/online', { token: d1.token, body: { location: PICKUP } });
  check(r.status === 400 && /selfie is required/i.test(r.payload?.message || ''), 'selfie 25 hours old is expired', `${r.status} ${r.payload?.message}`);
  r = await call('PATCH', '/drivers/online', { token: d1.token, body: { location: PICKUP, selfieImageUrl: 'https://example.com/selfie-2.jpg' } });
  check(r.status === 200 && (await DriverSelfieLog.countDocuments({ driverId: d1.doc._id })) === 2, 'new selfie after expiry adds a second history row', `${r.status}`);

  // Selfie expires during a ride: driver stays online until the ride ends, then goes offline.
  console.log('\n== selfie expiry around a ride ==');
  const d2 = await mkDriver('2', {
    isOnline: true,
    onlineSelfie: { imageUrl: 'https://example.com/old.jpg', capturedAt: new Date(Date.now() - 25 * HOUR), forDate: '2000-01-01' },
    incentiveTracking: { currentOnlineStartedAt: new Date(Date.now() - 2 * HOUR) },
  });
  const ride = await Ride.create({
    userId: user._id, driverId: d2.doc._id, fare: 150, status: 'ongoing', liveStatus: 'started', startedAt: new Date(),
    pickupLocation: { type: 'Point', coordinates: PICKUP }, dropLocation: { type: 'Point', coordinates: [73.80, 20.01] },
    pickupAddress: `${TAG} pickup`, dropAddress: `${TAG} drop`, paymentMethod: 'cash',
  });
  made.rides.push(ride._id);
  await Driver.updateOne({ _id: d2.doc._id }, { $set: { isOnRide: true } });

  await sweepExpiredDriverSelfies();
  check((await fresh(d2.doc._id))?.isOnline === true, 'sweep does not touch a driver who is on a ride');

  r = await call('PATCH', `/rides/${ride._id}/status`, { token: d2.token, body: { status: 'completed', paymentMethod: 'cash' } });
  const d2after = await fresh(d2.doc._id);
  check(r.status === 200, 'ride completes normally', `${r.status} ${r.payload?.message}`);
  check(d2after?.isOnline === false && d2after?.isOnRide === false, 'after the ride, expired selfie takes the driver offline', JSON.stringify({ isOnline: d2after?.isOnline, isOnRide: d2after?.isOnRide }));
  check(d2after?.incentiveTracking?.currentOnlineStartedAt == null && (d2after?.incentiveTracking?.dailyActivity || []).length > 0, 'online hours are closed off like a normal go-offline', JSON.stringify(d2after?.incentiveTracking).slice(0, 200));

  // A driver with a valid selfie finishing a ride stays online.
  const d3 = await mkDriver('3', {
    isOnline: true, isOnRide: true,
    onlineSelfie: { imageUrl: 'https://example.com/ok.jpg', capturedAt: new Date(Date.now() - 1 * HOUR) },
  });
  const ride3 = await Ride.create({
    userId: user._id, driverId: d3.doc._id, fare: 150, status: 'ongoing', liveStatus: 'started', startedAt: new Date(),
    pickupLocation: { type: 'Point', coordinates: PICKUP }, dropLocation: { type: 'Point', coordinates: [73.80, 20.01] },
    pickupAddress: `${TAG} pickup`, dropAddress: `${TAG} drop`, paymentMethod: 'cash',
  });
  made.rides.push(ride3._id);
  r = await call('PATCH', `/rides/${ride3._id}/status`, { token: d3.token, body: { status: 'completed', paymentMethod: 'cash' } });
  check(r.status === 200 && (await fresh(d3.doc._id))?.isOnline === true, 'driver with a valid selfie stays online after a ride', `${r.status}`);

  // Idle online driver past 24 hours is taken offline by the sweep.
  const d4 = await mkDriver('4', {
    isOnline: true,
    onlineSelfie: { imageUrl: 'https://example.com/idle.jpg', capturedAt: new Date(Date.now() - 30 * HOUR) },
  });
  const d5 = await mkDriver('5', {
    isOnline: true,
    onlineSelfie: { imageUrl: 'https://example.com/fine.jpg', capturedAt: new Date(Date.now() - 2 * HOUR) },
  });
  await sweepExpiredDriverSelfies();
  check((await fresh(d4.doc._id))?.isOnline === false, 'sweep takes an idle driver with an expired selfie offline');
  check((await fresh(d5.doc._id))?.isOnline === true, 'sweep leaves a driver with a valid selfie online');

  // Admin history.
  r = await call('GET', `/admin/drivers/${d1.doc._id}/selfies`, { token: adT });
  const rows = r.data?.results || [];
  check(r.status === 200 && rows.length === 2 && r.data?.paginator?.total === 2, 'admin sees the selfie history', JSON.stringify(r.payload).slice(0, 300));
  check(rows[0]?.imageUrl === 'https://example.com/selfie-2.jpg' && rows[0]?.validUntil && Array.isArray(rows[0]?.coordinates), 'history is newest first with valid-until and GPS', JSON.stringify(rows[0]));
  r = await call('GET', `/admin/drivers/${d1.doc._id}/selfies`, { token: uT });
  check(r.status === 401 || r.status === 403, 'a normal user cannot read selfie history', `HTTP ${r.status}`);
  r = await call('GET', '/admin/drivers/not-an-id/selfies', { token: adT });
  check(r.status === 400, 'bad driver id is rejected', `HTTP ${r.status}`);

  // ───────────────────────────────────────────── pooling trips
  console.log('\n== pooling vehicle assignment ==');
  const pv = await PoolingVehicle.create({
    name: `${TAG} Ertiga`, vehicleModel: 'Ertiga VXi', capacity: 4, vehicleNumber: `MH15${st.slice(-4)}`, color: 'White', status: 'active',
    serviceTaxPercentage: 0, adminCommissionPercentage: 10,
    blueprint: { layout: [{ type: 'seat', r: 0, c: 0 }, { type: 'seat', r: 0, c: 1 }, { type: 'seat', r: 1, c: 0 }, { type: 'seat', r: 1, c: 1 }] },
  });
  made.vehicles.push(pv._id);
  const pr = await PoolingRoute.create({
    routeName: `${TAG} Shirdi Nashik Pool`, originLabel: 'Shirdi', destinationLabel: 'Nashik',
    status: 'active', active: true, farePerSeat: 200, assignedVehicleTypeIds: [pv._id],
    schedules: [{ id: 'psch-1', label: 'Morning', departureTime: '08:00', status: 'active' }],
    pickupPoints: [{ id: 'pp-1', name: 'Shirdi Temple' }], dropPoints: [{ id: 'dp-1', name: 'Nashik Road' }],
  });
  made.routes.push(pr._id);

  const poolBody = (seats) => ({ routeId: String(pr._id), vehicleId: String(pv._id), scheduleId: 'psch-1', travelDate: monday, selectedSeats: seats, pickupStopId: 'pp-1', dropStopId: 'dp-1' });
  const b1 = await call('POST', '/users/pooling/bookings', { token: uT, body: poolBody(['0-0', '0-1']) });
  const user2 = await User.create({ phone: `87${st}`.slice(0, 10), name: `${TAG} User2`, password: pw, isVerified: true, active: true, isActive: true });
  made.users.push(user2._id);
  const u2T = signAccessToken({ sub: String(user2._id), role: 'user' });
  const b2 = await call('POST', '/users/pooling/bookings', { token: u2T, body: poolBody(['1-0']) });
  check(b1.status === 201 && b2.status === 201, 'two pooling bookings created through the user API', `${b1.status} ${b1.payload?.message} / ${b2.status} ${b2.payload?.message}`);
  const fareBefore = [b1.data?.fare, b2.data?.fare];

  r = await call('GET', '/admin/pooling-bookings', { token: adT });
  const mine = (r.data || []).filter((b) => String(b.route?._id) === String(pr._id));
  check(r.status === 200 && mine.length === 2, 'admin bookings list returns both', `HTTP ${r.status} n=${mine.length}`);
  check(mine.every((b) => b.hasVehicleAssignment && b.vehicle?.vehicleNumber === pv.vehicleNumber && b.vehicle?.vehicleModel === 'Ertiga VXi'), 'each booking shows vehicle number and model', JSON.stringify(mine[0]?.vehicle));
  check(mine.every((b) => /^PT-\d{8}-[0-9A-F]{6}$/.test(b.poolingTripId)) && mine[0].poolingTripId === mine[1].poolingTripId, 'both share one Pooling Trip ID', mine.map((b) => b.poolingTripId).join(','));
  check(mine.every((b) => b.vehicle && !('blueprint' in b.vehicle)), 'seat layout is not sent in the bookings list', '');

  r = await call('GET', `/admin/pooling-trips?vehicleId=${pv._id}`, { token: adT });
  const trip = (r.data || [])[0];
  check(r.status === 200 && r.data?.length === 1, 'vehicle-wise view groups bookings into one trip', JSON.stringify(r.payload).slice(0, 300));
  check(trip?.seatCapacity === 4 && trip?.bookedSeats === 3 && trip?.remainingSeats === 1, 'trip shows capacity 4, booked 3, remaining 1', JSON.stringify({ c: trip?.seatCapacity, b: trip?.bookedSeats, r: trip?.remainingSeats }));
  check(trip?.bookings?.length === 2 && trip?.departureTime === '08:00' && trip?.travelDate === monday, 'trip lists both passengers with departure time and date', JSON.stringify({ n: trip?.bookings?.length, t: trip?.departureTime, d: trip?.travelDate }));

  r = await call('GET', `/admin/pooling-trips?date=${monday}`, { token: adT });
  check(r.status === 200 && (r.data || []).some((t) => t.poolingTripId === trip?.poolingTripId), 'date filter finds the trip', `HTTP ${r.status}`);
  r = await call('GET', `/admin/pooling-trips?date=${tuesday}&vehicleId=${pv._id}`, { token: adT });
  check(r.status === 200 && (r.data || []).length === 0, 'a different date returns no trips', String(JSON.stringify(r.data)).slice(0, 200));
  r = await call('GET', '/admin/pooling-trips?date=12-03-2026', { token: adT });
  check(r.status === 400, 'bad date format is rejected', `HTTP ${r.status}`);

  // Cancelled bookings free their seats in the totals.
  await call('PATCH', `/admin/pooling-bookings/${b2.data?._id}/status`, { token: adT, body: { status: 'cancelled' } });
  r = await call('GET', `/admin/pooling-trips?vehicleId=${pv._id}`, { token: adT });
  check(r.data?.[0]?.bookedSeats === 2 && r.data?.[0]?.remainingSeats === 2, 'cancelled booking no longer counts as booked', String(JSON.stringify(r.data?.[0])).slice(0, 200));

  // Editing the vehicle shows up on its bookings.
  await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { vehicleNumber: `MH15ZZ${st.slice(-2)}` } });
  r = await call('GET', '/admin/pooling-bookings', { token: adT });
  const edited = (r.data || []).find((b) => String(b._id) === String(b1.data?._id));
  check(edited?.vehicle?.vehicleNumber === `MH15ZZ${st.slice(-2)}`, 'changing the vehicle number updates its bookings', edited?.vehicle?.vehicleNumber);

  // A booking whose vehicle no longer exists is flagged.
  await PoolingBooking.updateOne({ _id: b1.data?._id }, { $set: { vehicle: new mongoose.Types.ObjectId() } });
  r = await call('GET', '/admin/pooling-bookings', { token: adT });
  const orphan = (r.data || []).find((b) => String(b._id) === String(b1.data?._id));
  check(orphan && orphan.hasVehicleAssignment === false && orphan.vehicle === null, 'booking with a missing vehicle is flagged', String(JSON.stringify(orphan)).slice(0, 200));

  const after = await PoolingBooking.find({ route: pr._id }).sort({ createdAt: 1 }).lean();
  check(after[0]?.fare === fareBefore[0] && after[1]?.fare === fareBefore[1], 'booking fares unchanged', JSON.stringify({ before: fareBefore, after: after.map((b) => b.fare) }));
} catch (error) {
  bad('script crashed', error?.stack || error);
} finally {
  try {
    await PoolingSeatReservation.deleteMany({ route: { $in: made.routes } });
    await PoolingBooking.deleteMany({ route: { $in: made.routes } });
    await PoolingRoute.deleteMany({ _id: { $in: made.routes } });
    await PoolingVehicle.deleteMany({ _id: { $in: made.vehicles } });
    await Ride.deleteMany({ _id: { $in: made.rides } });
    await DriverSelfieLog.deleteMany({ driverId: { $in: made.drivers } });
    await Driver.deleteMany({ _id: { $in: made.drivers } });
    await BusService.deleteMany({ _id: { $in: made.buses } });
    await User.deleteMany({ _id: { $in: made.users } });
    await Admin.deleteMany({ _id: { $in: made.admins } });
    if (restore?.exists) {
      await AdminBusinessSetting.updateOne({ scope: 'default' }, { $set: { transport_ride: restore.transport_ride } });
    } else if (restore) {
      await AdminBusinessSetting.deleteOne({ scope: 'default' });
    }
  } catch (cleanupError) {
    console.error('cleanup failed', cleanupError);
  }
  const failed = results.filter((x) => x[0] === 'FAIL');
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await mongoose.disconnect();
  process.exit(failed.length ? 1 : 0);
}
