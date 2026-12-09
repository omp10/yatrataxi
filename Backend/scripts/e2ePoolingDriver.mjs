/**
 * Checks the pooling driver feature (admin assigns a driver to a pooling car, driver sees the
 * car's passengers, gets socket notifications, pooling-only drivers stay out of taxi dispatch)
 * against a RUNNING API on :5000 that uses a LOCAL database.
 *   MONGODB_URI=mongodb://127.0.0.1:27018/?replicaSet=rs0 MONGODB_DB_NAME=appzeto_taxi_qa node server.js
 *   MONGODB_URI=mongodb://127.0.0.1:27018/?replicaSet=rs0 MONGODB_DB_NAME=appzeto_taxi_qa node scripts/e2ePoolingDriver.mjs
 *
 * Creates only E2E_POOLDRV-tagged fixtures and deletes them in the finally block.
 */
import { createRequire } from 'node:module';
import mongoose from 'mongoose';
import dotenv from 'dotenv';
dotenv.config({ path: new URL('../.env', import.meta.url) });

if (!/^mongodb:\/\/(127\.0\.0\.1|localhost)[:/]/.test(String(process.env.MONGODB_URI || ''))) {
  console.error('Refusing to run: MONGODB_URI must point at a local database.');
  process.exit(1);
}

const require = createRequire(import.meta.url);
const { io } = require(process.env.SOCKET_IO_CLIENT || '../../frontend/node_modules/socket.io-client');

const API = 'http://localhost:5000/api';
const SOCKET_ORIGIN = API.replace(/\/api\/?$/, '');
const TAG = 'E2E_POOLDRV';

const { signAccessToken } = await import('../src/modules/taxi/services/tokenService.js');
const { User } = await import('../src/modules/taxi/user/models/User.js');
const { Driver } = await import('../src/modules/taxi/driver/models/Driver.js');
const { PoolingRoute } = await import('../src/modules/taxi/admin/models/PoolingRoute.js');
const { PoolingVehicle } = await import('../src/modules/taxi/admin/models/PoolingVehicle.js');
const { PoolingBooking } = await import('../src/modules/taxi/admin/models/PoolingBooking.js');
const { PoolingSeatReservation } = await import('../src/modules/taxi/admin/models/PoolingSeatReservation.js');
const { Admin } = await import('../src/modules/taxi/admin/models/Admin.js');
const { hashPassword } = await import('../src/modules/taxi/services/passwordService.js');
const { matchDrivers } = await import('../src/modules/taxi/services/matchingService.js');

const results = [];
const ok = (n) => { results.push(['PASS', n]); console.log(`  ok    ${n}`); };
const bad = (n, x = '') => { results.push(['FAIL', n, x]); console.log(`  FAIL  ${n} :: ${String(x).slice(0, 300)}`); };
const check = (cond, n, x = '') => (cond ? ok(n) : bad(n, x));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

const listen = (token) => new Promise((resolve, reject) => {
  const socket = io(SOCKET_ORIGIN, { auth: { token }, transports: ['websocket'], reconnection: false });
  const events = [];
  socket.on('poolingTripUpdated', (payload) => events.push(payload));
  socket.on('connect', () => resolve({ socket, events }));
  socket.on('connect_error', reject);
});

const PICKUP = [73.7898, 19.9975];
const made = { users: [], drivers: [], routes: [], vehicles: [], admins: [] };
const sockets = [];

try {
  await mongoose.connect(process.env.MONGODB_URI, { dbName: process.env.MONGODB_DB_NAME });
  const st = Date.now().toString().slice(-8);
  const pw = await hashPassword('pool-pass-123');

  const admin = await Admin.create({ name: `${TAG} Admin`, email: `pooldrv${st}@e2e.local`, password: pw, role: 'admin', permissions: ['*'] });
  made.admins.push(admin._id);
  const adT = signAccessToken({ sub: String(admin._id), role: 'admin' });

  const mkUser = async (p, name) => {
    const u = await User.create({ phone: `${p}${st}`.slice(0, 10), name, password: pw, isVerified: true, active: true, isActive: true });
    made.users.push(u._id);
    return { u, t: signAccessToken({ sub: String(u._id), role: 'user' }) };
  };
  const mkDriver = async (suffix, extra = {}) => {
    const d = await Driver.create({
      name: `${TAG} Driver ${suffix}`, phone: `83${st.slice(-7)}${suffix}`, password: pw, vehicleType: 'car',
      approve: true, status: 'approved', isOnline: false, isOnRide: false,
      location: { type: 'Point', coordinates: PICKUP }, wallet: { balance: 1000, isBlocked: false }, ...extra,
    });
    made.drivers.push(d._id);
    return { d, t: signAccessToken({ sub: String(d._id), role: 'driver' }) };
  };

  const { u: user1, t: u1T } = await mkUser('86', `${TAG} Asha`);
  const { u: user2, t: u2T } = await mkUser('85', `${TAG} Ravi`);
  const { d: drv1, t: d1T } = await mkDriver('1', { serviceCategories: ['pooling'] });
  const { d: drv2, t: d2T } = await mkDriver('2', { serviceCategories: ['taxi', 'pooling'] });
  const { d: taxiDrv } = await mkDriver('3', { serviceCategories: ['taxi'] });
  const { d: legacyDrv } = await mkDriver('4');

  const nextDay = (dayIndex) => {
    const d = new Date(Date.now() + 2 * 86400000);
    while (d.getUTCDay() !== dayIndex) d.setUTCDate(d.getUTCDate() + 1);
    return d.toISOString().slice(0, 10);
  };
  const monday = nextDay(1);

  const s1 = await listen(d1T); sockets.push(s1.socket);
  const s2 = await listen(d2T); sockets.push(s2.socket);

  console.log('\n== admin assigns driver to pooling car ==');
  let r = await call('POST', '/admin/pooling-vehicles', {
    token: adT,
    body: {
      name: `${TAG} Ertiga`, vehicleModel: 'Ertiga VXi', capacity: 4, vehicleNumber: `MH16${st.slice(-4)}`, color: 'White', status: 'active',
      serviceTaxPercentage: 0, adminCommissionPercentage: 10,
      blueprint: { layout: [{ type: 'seat', r: 0, c: 0 }, { type: 'seat', r: 0, c: 1 }, { type: 'seat', r: 1, c: 0 }, { type: 'seat', r: 1, c: 1 }] },
    },
  });
  const pv = r.data;
  if (pv?._id) made.vehicles.push(pv._id);
  check(r.status === 201 && !pv?.driver, 'car created without a driver (field is optional)', `${r.status} ${r.payload?.message}`);

  r = await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { driver: 'nope' } });
  check(r.status === 400, 'invalid driver id rejected', `${r.status}`);
  r = await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { driver: String(new mongoose.Types.ObjectId()) } });
  check(r.status === 404, 'unknown driver rejected', `${r.status}`);

  r = await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { driver: String(drv1._id) } });
  check(r.status === 200 && String(r.data?.driver) === String(drv1._id), 'driver 1 assigned to the car', `${r.status} ${r.payload?.message}`);
  r = await call('GET', '/admin/pooling-vehicles', { token: adT });
  const listed = (r.data || []).find((v) => String(v._id) === String(pv._id));
  check(listed?.driver?.name === drv1.name && listed?.driver?.phone === drv1.phone, 'vehicle list shows driver name + phone', JSON.stringify(listed?.driver));
  await wait(400);
  check(s1.events.some((e) => e.type === 'vehicle_assigned'), 'driver 1 notified of car assignment', JSON.stringify(s1.events));

  // Unrelated edit must not touch the driver or re-notify.
  const before = s1.events.length;
  r = await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { color: 'Silver' } });
  await wait(300);
  check(r.status === 200 && String(r.data?.driver) === String(drv1._id) && s1.events.length === before, 'editing other fields keeps driver, no extra notification');

  const pr = await PoolingRoute.create({
    routeName: `${TAG} Shirdi Nashik Pool`, originLabel: 'Shirdi', destinationLabel: 'Nashik',
    status: 'active', active: true, farePerSeat: 200, assignedVehicleTypeIds: [pv._id],
    schedules: [{ id: 'psch-1', label: 'Morning', departureTime: '08:00', arrivalTime: '10:30', status: 'active' }],
    pickupPoints: [{ id: 'pp-1', name: 'Shirdi Temple', address: 'Gate 2', etaMinutes: 0 }, { id: 'pp-2', name: 'Rahata', address: 'Bus stand', etaMinutes: 25 }],
    dropPoints: [{ id: 'dp-1', name: 'Nashik Road', address: 'Station', etaMinutes: 140 }],
  });
  made.routes.push(pr._id);

  console.log('\n== passengers book, driver is notified ==');
  const poolBody = (seats, pickupStopId) => ({ routeId: String(pr._id), vehicleId: String(pv._id), scheduleId: 'psch-1', travelDate: monday, selectedSeats: seats, pickupStopId, dropStopId: 'dp-1' });
  const b1 = await call('POST', '/users/pooling/bookings', { token: u1T, body: poolBody(['0-0', '0-1'], 'pp-1') });
  const b2 = await call('POST', '/users/pooling/bookings', { token: u2T, body: poolBody(['1-0'], 'pp-2') });
  check(b1.status === 201 && b2.status === 201, 'two bookings created through the user API', `${b1.status} ${b1.payload?.message} / ${b2.status} ${b2.payload?.message}`);
  const fares = [b1.data?.fare, b2.data?.fare];
  await wait(500);
  const added = s1.events.filter((e) => e.type === 'booking_added');
  check(added.length === 2 && added.some((e) => e.bookingId === b1.data?.bookingId), 'driver 1 got a new-booking notification per booking', JSON.stringify(added));
  check(!s2.events.some((e) => e.type === 'booking_added'), 'unassigned driver 2 got no booking notifications');

  console.log('\n== driver pooling trips ==');
  r = await call('GET', '/drivers/pooling/trips', { token: d1T });
  const trip = (r.data?.trips || [])[0];
  check(r.status === 200 && r.data?.vehicles?.length === 1 && (r.data?.trips || []).length === 1, 'driver 1 sees their car and one trip', `${r.status} ${JSON.stringify(r.data)?.slice(0, 200)}`);
  check(trip?.seatCapacity === 4 && trip?.bookedSeats === 3 && trip?.remainingSeats === 1 && trip?.confirmedPassengers === 2, 'seat totals: 4 total / 3 booked / 1 free / 2 passengers', JSON.stringify(trip && { c: trip.seatCapacity, b: trip.bookedSeats, r: trip.remainingSeats, p: trip.confirmedPassengers }));
  check(trip?.travelDate === monday && trip?.departureTime === '08:00' && trip?.route?.originLabel === 'Shirdi' && trip?.vehicle?.vehicleNumber === pv.vehicleNumber, 'trip shows date, departure, route and vehicle');
  const p1 = trip?.bookings?.find((b) => b.bookingId === b1.data?.bookingId);
  const p2 = trip?.bookings?.find((b) => b.bookingId === b2.data?.bookingId);
  check(p1?.user?.name === user1.name && p1?.user?.phone === user1.phone && p1?.seatsBooked === 2, 'passenger 1: name, phone, seats');
  check(p1?.pickup?.name === 'Shirdi Temple' && p1?.pickup?.address === 'Gate 2' && p1?.drop?.name === 'Nashik Road' && p1?.pickupTime === '08:00', 'passenger 1: pickup/drop stop and pickup time', JSON.stringify(p1 && { pickup: p1.pickup, drop: p1.drop, t: p1.pickupTime }));
  check(p2?.pickup?.name === 'Rahata' && p2?.pickupTime === '08:25', 'passenger 2 pickup time = departure + stop ETA', `${p2?.pickupTime}`);
  check(trip?.bookings?.[0]?.bookingId === b1.data?.bookingId, 'passengers ordered by pickup time');
  check(p1 && !('fare' in p1) && !trip?.vehicle?.driver, 'driver payload has no fare / driver self-reference');

  r = await call('GET', '/drivers/pooling/trips', { token: d2T });
  check(r.status === 200 && r.data?.vehicles?.length === 0 && r.data?.trips?.length === 0, 'driver 2 (not assigned) sees nothing');
  r = await call('GET', '/drivers/pooling/trips', { token: u1T });
  check(r.status === 401 || r.status === 403, 'user token cannot read driver pooling trips', `${r.status}`);
  r = await call('GET', '/drivers/pooling/trips?scope=past', { token: d1T });
  check(r.status === 200 && r.data?.trips?.length === 0, 'past scope does not include upcoming trip');

  console.log('\n== admin panel shows same data ==');
  r = await call('GET', `/admin/pooling-trips?vehicleId=${pv._id}`, { token: adT });
  const adminTrip = (r.data || [])[0];
  check(adminTrip?.poolingTripId === trip?.poolingTripId && adminTrip?.bookedSeats === trip?.bookedSeats && adminTrip?.vehicle?.driver?.name === drv1.name, 'admin trip view matches driver view and names the driver', JSON.stringify(adminTrip?.vehicle?.driver));
  r = await call('GET', '/admin/pooling-bookings', { token: adT });
  const adminBooking = (r.data || []).find((b) => b.bookingId === b1.data?.bookingId);
  check(adminBooking?.vehicle?.driver?.name === drv1.name, 'admin bookings list shows the car driver');

  console.log('\n== cancellation ==');
  await call('PATCH', `/admin/pooling-bookings/${b2.data?._id}/status`, { token: adT, body: { status: 'cancelled' } });
  await wait(500);
  check(s1.events.filter((e) => e.type === 'booking_cancelled').length === 1, 'driver 1 notified of the cancellation');
  r = await call('GET', '/drivers/pooling/trips', { token: d1T });
  const tripAfter = (r.data?.trips || [])[0];
  check(tripAfter?.bookedSeats === 2 && tripAfter?.remainingSeats === 2 && tripAfter?.bookings?.length === 1, 'driver view drops the cancelled booking and frees its seat', JSON.stringify(tripAfter && { b: tripAfter.bookedSeats, n: tripAfter.bookings.length }));
  await call('PATCH', `/admin/pooling-bookings/${b2.data?._id}/status`, { token: adT, body: { status: 'cancelled' } });
  await wait(300);
  check(s1.events.filter((e) => e.type === 'booking_cancelled').length === 1, 'cancelling again does not notify twice');

  console.log('\n== reassign car to another driver ==');
  r = await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { driver: { _id: String(drv2._id), name: 'ignored' } } });
  await wait(500);
  check(r.status === 200 && String(r.data?.driver) === String(drv2._id), 'car reassigned (populated object accepted)');
  check(s1.events.some((e) => e.type === 'vehicle_unassigned') && s2.events.some((e) => e.type === 'vehicle_assigned'), 'old driver told unassigned, new driver told assigned');
  const [v1, v2] = await Promise.all([call('GET', '/drivers/pooling/trips', { token: d1T }), call('GET', '/drivers/pooling/trips', { token: d2T })]);
  check(v1.data?.trips?.length === 0 && v2.data?.trips?.length === 1 && v2.data.trips[0].poolingTripId === trip?.poolingTripId, 'trip moves to the new driver with the same trip ID');

  r = await call('PATCH', `/admin/pooling-vehicles/${pv._id}`, { token: adT, body: { driver: '' } });
  await wait(300);
  check(r.status === 200 && r.data?.driver === null && s2.events.some((e) => e.type === 'vehicle_unassigned'), 'empty value clears the driver and notifies');

  console.log('\n== bookings and money untouched ==');
  const after = await PoolingBooking.find({ route: pr._id }).sort({ createdAt: 1 }).lean();
  check(after.length === 2, 'no duplicate bookings', `${after.length}`);
  check(after[0].fare === fares[0] && after[1].fare === fares[1], 'fares unchanged', `${fares} -> ${after.map((b) => b.fare)}`);
  const reservations = await PoolingSeatReservation.find({ route: pr._id }).lean();
  check(reservations.length === 2 && reservations.every((x) => String(x.booking) === String(b1.data?._id)), 'seat reservations: only booking 1 holds seats');

  console.log('\n== taxi dispatch excludes pooling-only drivers ==');
  await Driver.updateMany({ _id: { $in: made.drivers } }, { $set: { isOnline: true } });
  const matched = (await matchDrivers(PICKUP, { maxDistance: 5000, limit: 200 })).drivers.map((d) => String(d._id));
  check(!matched.includes(String(drv1._id)), 'pooling-only driver not matched for taxi');
  check(matched.includes(String(drv2._id)) && matched.includes(String(taxiDrv._id)) && matched.includes(String(legacyDrv._id)), 'taxi+pooling, taxi and legacy (no category) drivers still matched', matched.length);
} catch (error) {
  bad('unexpected error', error?.stack || error);
} finally {
  sockets.forEach((s) => s.close());
  try {
    await PoolingSeatReservation.deleteMany({ route: { $in: made.routes } });
    await PoolingBooking.deleteMany({ route: { $in: made.routes } });
    await PoolingRoute.deleteMany({ _id: { $in: made.routes } });
    await PoolingVehicle.deleteMany({ _id: { $in: made.vehicles } });
    await User.deleteMany({ _id: { $in: made.users } });
    await Driver.deleteMany({ _id: { $in: made.drivers } });
    await Admin.deleteMany({ _id: { $in: made.admins } });
  } catch (error) {
    console.error('cleanup failed', error?.message);
  }
  const failed = results.filter((x) => x[0] === 'FAIL');
  console.log(`\n${results.length - failed.length}/${results.length} passed`);
  await mongoose.disconnect();
  process.exit(failed.length ? 1 : 0);
}
