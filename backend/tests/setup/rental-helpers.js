// Shared steps for rental tests: book, approve and start a trip through the API.
const h = require('./helpers');

const HOUR = 3600 * 1000;
const at = hours => new Date(Date.now() + hours * HOUR).toISOString();
const { assi } = h.PLACES;
const hourly = (overrides = {}) => ({ rentalType: 'hourly', packageKey: '4h40', pickup: assi, start: at(26), passengers: 2, ...overrides });

async function book(agent, car, overrides = {}) {
    const res = await agent.post('/api/rentals').send({ ...hourly(), carId: car._id.toString(), paymentMethod: 'upi', ...overrides });
    if (res.status !== 201) throw new Error(`book: ${res.status} ${JSON.stringify(res.body)}`);
    return res.body.booking;
}

async function confirmedTrip(overrides = {}) {
    const [rider, admin, driver, car] = await Promise.all([h.customer(), h.admin(), h.chauffeur(), h.fleetCar()]);
    const booking = await book(rider, car, overrides);
    await admin.post(`/api/admin/bookings/${booking._id}/approve`).send({ driverId: driver.doc._id.toString() }).expect(200);
    return { rider, admin, driver, car, booking };
}

async function startedTrip() {
    const trip = await confirmedTrip({ start: at(2.5) });
    const { rider, driver, booking } = trip;
    await driver.post(`/api/driver/bookings/${booking._id}/arrive`).expect(200);
    await driver.post(`/api/driver/bookings/${booking._id}/start`).send({ pin: booking.pin, startOdometer: 1000 }).expect(200);
    return { ...trip, rider };
}

const pay = (admin, booking, amount, kind = 'payment') => admin.post(`/api/admin/bookings/${booking._id}/payments`).send({ kind, amount, method: 'upi' });

module.exports = { HOUR, at, hourly, book, confirmedTrip, startedTrip, pay };
