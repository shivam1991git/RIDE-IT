// Ways real users, drivers and admins could break the rental flow.
// They stay to stop the bugs coming back.
const h = require('../setup/helpers');
const { HOUR, at, hourly, book, confirmedTrip, startedTrip, pay } = require('../setup/rental-helpers');
const { Booking } = require('../../src/modules/bookings/booking.model');
const { Notification } = require('../../src/modules/notifications/notification.model');
const { Payment } = require('../../src/modules/payments/payment.model');
const { Driver, Admin } = require('../../src/modules/accounts/account.model');
const { config } = require('../../src/config/env');
const rentals = require('../../src/modules/rentals/rental.service');

beforeAll(h.setup);
afterAll(h.teardown);
beforeEach(h.reset);
afterEach(() => jest.restoreAllMocks());

const activeSlots = async driver => (await Driver.findById(driver.doc._id).select('+slots').lean()).slots.filter(slot => slot.active);

describe('money', () => {
    test('two refunds sent at the same moment cannot return more than was paid', async () => {
        const { admin, booking } = await confirmedTrip();
        await pay(admin, booking, 1000).expect(200);
        await Promise.all(Array.from({ length: 5 }, () => pay(admin, booking, 1000, 'refund')));
        const refunds = await Payment.find({ booking: booking._id, kind: 'refund' }).lean();
        expect(refunds.reduce((sum, item) => sum + item.amount, 0)).toBeLessThanOrEqual(1000);
        const saved = await Booking.findById(booking._id).lean();
        expect(saved.payment.refunded).toBeLessThanOrEqual(1000);
    });

    test('an invalid collected amount is refused before the trip is closed', async () => {
        const { driver, booking } = await startedTrip();
        await driver.post(`/api/driver/bookings/${booking._id}/complete`).send({ endOdometer: 1030, collected: { amount: 0.5, method: 'cash' } }).expect(400);
        expect((await Booking.findById(booking._id).lean()).status).toBe('in_progress');
        await driver.post(`/api/driver/bookings/${booking._id}/complete`).send({ endOdometer: 1030, collected: { amount: 500, method: 'cash' } }).expect(200);
    });

    test('an admin closing a forgotten trip can enter when it really ended', async () => {
        const { admin, booking } = await startedTrip();
        const startedAt = new Date(Date.now() - 30 * HOUR);
        await Booking.updateOne({ _id: booking._id }, { $set: { 'trip.startedAt': startedAt } });
        const close = endedAt => admin.post(`/api/admin/bookings/${booking._id}/complete`).send({ actualKm: 30, endedAt });
        await close(new Date(startedAt.getTime() - HOUR).toISOString()).expect(400);
        await close(at(2)).expect(400);
        const res = await close(new Date(startedAt.getTime() + 4 * HOUR).toISOString()).expect(200);
        expect(res.body.booking.settlement).toMatchObject({ actualHours: 4, extraHours: 0, extraHourCharge: 0 });
        expect(res.body.booking.finalAmount).toBe(booking.totalAmount);
    });

    test('a price that changed after the search is never charged silently', async () => {
        const [rider, admin, car] = await Promise.all([h.customer(), h.admin(), h.fleetCar()]);
        const quoted = (await h.request().post('/api/rentals/search').send(hourly()).expect(200)).body.cars[0].fare.total;
        await admin.patch('/api/admin/rates/sedan').send({ packages: [{ key: '4h40', price: 2000 }] }).expect(200);
        const body = { ...hourly(), carId: car._id.toString(), expectedTotal: quoted };
        const res = await rider.post('/api/rentals').send(body).expect(409);
        expect(res.body.error.code).toBe('price_changed');
        await rider.post('/api/rentals').send({ ...body, expectedTotal: 2100 }).expect(201);
        // Rate cards are shared by every test in this file.
        await admin.patch('/api/admin/rates/sedan').send({ packages: [{ key: '4h40', price: 1199 }] }).expect(200);
    });
});

describe('rescheduling', () => {
    const move = (agent, booking, start) => agent.post(`/api/rentals/${booking._id}/reschedule`).send({ start });

    test('moving a trip out of the charge window does not make cancelling free', async () => {
        const { rider, admin, booking } = await confirmedTrip();
        await pay(admin, booking, 1000).expect(200);
        await Booking.updateOne({ _id: booking._id }, { $set: { start: new Date(at(8)), end: new Date(at(12)), blockEnd: new Date(at(13)) } });
        await move(rider, booking, at(100)).expect(200);
        const { terms } = (await rider.get(`/api/rentals/${booking._id}/cancel-terms`).expect(200)).body;
        expect(terms).toMatchObject({ refundPercent: 50, charge: 630, rule: 'rescheduled' });
    });

    test('moving a trip early keeps free cancellation', async () => {
        const { rider, booking } = await confirmedTrip({ start: at(48) });
        await move(rider, booking, at(72)).expect(200);
        const { terms } = (await rider.get(`/api/rentals/${booking._id}/cancel-terms`).expect(200)).body;
        expect(terms).toMatchObject({ refundPercent: 100, rule: 'free' });
    });

    test('a customer cannot move a trip whose pickup time has passed', async () => {
        const { rider, booking } = await confirmedTrip();
        await Booking.updateOne({ _id: booking._id }, { $set: { start: new Date(at(-0.5)) } });
        const res = await move(rider, booking, at(60)).expect(409);
        expect(res.body.error.code).toBe('too_late');
    });

    test('customers can change the time only until the limit set by the admin', async () => {
        const { rider, booking } = await confirmedTrip({ start: at(5) });
        const late = await move(rider, booking, at(60)).expect(409);
        expect(late.body.error).toMatchObject({ code: 'too_late', message: expect.stringMatching(/until 6 hours before/) });
        expect(late.body.error.details).toBeUndefined();
        const boss = await h.admin('super');
        await boss.patch('/api/admin/settings').send({ rescheduleHours: 4 }).expect(200);
        expect((await h.request().get('/api/rentals/options')).body.policy.rescheduleHours).toBe(4);
        await move(rider, booking, at(60)).expect(200);
        await boss.patch('/api/admin/settings').send({ rescheduleHours: 6 }).expect(200);
    });

    test('operations can still move a trip after the customer limit', async () => {
        const { admin, booking } = await confirmedTrip({ start: at(5) });
        await admin.post(`/api/admin/bookings/${booking._id}/reschedule`).send({ start: at(60) }).expect(200);
    });

    test('a busy time is refused with the nearest free times, and those really work', async () => {
        const { rider, driver, car, booking } = await confirmedTrip();
        // The car is taken from 60 h to 65 h (4 h trip + 1 h buffer) by someone else.
        const other = await book(await h.customer(), car, { start: at(60) });
        // The chauffeur is busy right after that, so only car + chauffeur together decide.
        const block = { start: new Date(at(65)), end: new Date(at(70)), booking: other._id, active: true };
        await Driver.updateOne({ _id: driver.doc._id }, { $push: { slots: block } });

        const wanted = new Date(at(61));
        const { error } = (await move(rider, booking, wanted.toISOString()).expect(409)).body;
        expect(error).toMatchObject({ code: 'slot_taken', message: expect.stringMatching(/not available at this time/) });
        const hours = error.details.suggestions.map(time => (new Date(time) - Date.now()) / HOUR);
        expect(hours).toHaveLength(3);
        const earlier = hours.find(x => x > 50 && x < 61);
        const later = hours.find(x => x > 61 && x < 80);
        const otherDay = hours.find(x => Math.abs(Math.abs(x - 61) - 24) < 0.1);
        expect(earlier).toBeGreaterThan(54.4);
        expect(earlier).toBeLessThanOrEqual(55.01);
        expect(later).toBeGreaterThanOrEqual(69.9);
        expect(later).toBeLessThan(70.6);
        expect(otherDay).toBeDefined();
        const distances = hours.map(x => Math.abs(x - 61));
        expect(distances).toEqual([...distances].sort((a, b) => a - b));
        // Nothing moved while we were only asking.
        expect((await Booking.findById(booking._id).lean()).start.toISOString()).toBe(booking.start);
        for (const time of error.details.suggestions) await move(rider, booking, time).expect(200);
    });

    test('suggestions never clash with the customer\'s other trip or go outside the booking window', async () => {
        const rider = await h.customer();
        const first = await book(rider, await h.fleetCar());
        await book(rider, await h.fleetCar(), { start: at(4) });
        const { error } = (await move(rider, first, at(5)).expect(409)).body;
        expect(error.code).toBe('duplicate_booking');
        expect(error.details.suggestions.length).toBeGreaterThan(0);
        for (const time of error.details.suggestions) expect(new Date(time).getTime()).toBeGreaterThan(Date.now() + 7.9 * HOUR);
        await move(rider, first, error.details.suggestions[0]).expect(200);
    });

    test('the chauffeur must acknowledge the new time again', async () => {
        const { rider, driver, booking } = await confirmedTrip();
        await driver.post(`/api/driver/bookings/${booking._id}/acknowledge`).expect(200);
        await move(rider, booking, at(60)).expect(200);
        expect((await Booking.findById(booking._id).lean()).assignment.acknowledgedAt).toBeUndefined();
        await driver.post(`/api/driver/bookings/${booking._id}/acknowledge`).expect(200);
    });

    test('a trip cannot be moved on top of the customer\'s other trip', async () => {
        const rider = await h.customer();
        const first = await book(rider, await h.fleetCar());
        await book(rider, await h.fleetCar(), { start: at(50) });
        const res = await move(rider, first, at(51)).expect(409);
        expect(res.body.error.code).toBe('duplicate_booking');
    });

    test('a trip cannot be moved past the chauffeur\'s licence expiry', async () => {
        const { rider, driver, booking } = await confirmedTrip();
        await Driver.updateOne({ _id: driver.doc._id }, { $set: { licenseExpiry: h.inDays(3) } });
        await move(rider, booking, at(24 * 6)).expect(409);
        expect((await activeSlots(driver))[0].start.toISOString()).toBe(booking.start);
    });

    test('approving while the customer moves the trip cannot lock the chauffeur for the old time', async () => {
        const [rider, admin, driver, car] = await Promise.all([h.customer(), h.admin(), h.chauffeur(), h.fleetCar()]);
        const booking = await book(rider, car);
        const reserve = rentals.reserveSlot;
        jest.spyOn(rentals, 'reserveSlot').mockImplementationOnce(async (...args) => {
            await move(rider, booking, at(60)).expect(200);
            return reserve(...args);
        });
        await admin.post(`/api/admin/bookings/${booking._id}/approve`).send({ driverId: driver.doc._id.toString() }).expect(409);
        expect(await activeSlots(driver)).toHaveLength(0);
    });
});

describe('failures after the main step succeeded', () => {
    test('a long rating comment is saved and the driver is still told', async () => {
        const { rider, driver, booking } = await startedTrip();
        await driver.post(`/api/driver/bookings/${booking._id}/complete`).send({ endOdometer: 1030 }).expect(200);
        await rider.post(`/api/bookings/${booking._id}/rate`).send({ score: 5, comment: 'x'.repeat(480) }).expect(200);
        expect(await Notification.exists({ recipient: driver.doc._id, type: 'rating.received' })).toBeTruthy();
    });

    test('a notification failure never frees a chauffeur who was just assigned', async () => {
        const [rider, admin, driver, car] = await Promise.all([h.customer(), h.admin(), h.chauffeur(), h.fleetCar()]);
        const booking = await book(rider, car);
        jest.spyOn(Notification, 'create').mockRejectedValue(new Error('database hiccup'));
        await admin.post(`/api/admin/bookings/${booking._id}/approve`).send({ driverId: driver.doc._id.toString() }).expect(200);
        expect(await activeSlots(driver)).toHaveLength(1);
    });
});

describe('privacy, safety and robustness', () => {
    test('booking lists never show the customer which drivers declined and why', async () => {
        const { rider, driver, booking } = await confirmedTrip();
        await driver.post(`/api/driver/bookings/${booking._id}/decline`).send({ reason: 'Family emergency' }).expect(200);
        const list = await rider.get('/api/bookings').expect(200);
        expect(JSON.stringify(list.body)).not.toContain('Family emergency');
    });

    test('forgot password answers the same when the mail server is down', async () => {
        const rider = await h.customer();
        const before = { ...config.smtp };
        Object.assign(config.smtp, { host: '127.0.0.1', port: 1 });
        try {
            const known = await h.request().post('/api/auth/forgot-password').send({ role: 'customer', email: rider.account.email });
            const unknown = await h.request().post('/api/auth/forgot-password').send({ role: 'customer', email: 'nobody@example.test' });
            expect(known.status).toBe(200);
            expect(known.body).toEqual(unknown.body);
        } finally {
            Object.assign(config.smtp, before);
        }
    });

    test('SOS reaches every active admin\'s notifications, not only open screens', async () => {
        const { rider, booking } = await startedTrip();
        const support = await h.admin('support');
        await rider.post(`/api/bookings/${booking._id}/sos`).send({}).expect(201);
        expect(await Notification.exists({ recipient: support.doc._id, type: 'booking.sos' })).toBeTruthy();
        expect(await Notification.countDocuments({ type: 'booking.sos' })).toBe(await Admin.countDocuments({ status: 'active' }));
    });

    test('broken URLs and absurd page numbers are client errors, not crashes', async () => {
        const rider = await h.customer();
        await rider.get('/api/bookings/%E0%A4%A').expect(400);
        const res = await rider.get('/api/bookings?page=99999999999999999999').expect(200);
        expect(res.body.items).toEqual([]);
    });

    test('a car with open bookings cannot be switched out of the fleet from the edit form', async () => {
        const [admin, car, rider] = await Promise.all([h.admin(), h.fleetCar(), h.customer()]);
        await book(rider, car);
        const res = await admin.patch(`/api/admin/cars/${car._id}`).send({ active: false }).expect(409);
        expect(res.body.error.code).toBe('has_bookings');
        await admin.patch(`/api/admin/cars/${car._id}`).send({ active: true, luggage: 3 }).expect(200);
    });

    test('rating or paying for an old trip does not count as today\'s earnings', async () => {
        const { rider, driver, booking } = await startedTrip();
        await driver.post(`/api/driver/bookings/${booking._id}/complete`).send({ endOdometer: 1030 }).expect(200);
        await Booking.updateOne({ _id: booking._id }, { $set: { 'trip.endedAt': h.inDays(-3) } });
        await rider.post(`/api/bookings/${booking._id}/rate`).send({ score: 5 }).expect(200);
        const { stats } = (await driver.get('/api/driver/summary').expect(200)).body;
        expect(stats).toMatchObject({ trips: 1, todayTrips: 0, todayEarnings: 0 });
        expect(stats.weekEarnings).toBe(booking.totalAmount);
    });
});
