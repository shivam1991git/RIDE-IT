// Trip Guard: finds open trips that will go wrong and alerts operations once.
const h = require('../setup/helpers');
const { at, book, confirmedTrip, startedTrip } = require('../setup/rental-helpers');
const { Booking } = require('../../src/modules/bookings/booking.model');
const { Notification } = require('../../src/modules/notifications/notification.model');
const Car = require('../../src/modules/fleet/car.model');
const { sendTripGuardAlerts } = require('../../src/modules/rentals/trip-guard.service');

beforeAll(h.setup);
afterAll(h.teardown);
beforeEach(h.reset);
afterEach(() => jest.restoreAllMocks());

describe('Trip Guard', () => {
    const risks = async admin => (await admin.get('/api/admin/trip-guard').expect(200)).body.items;
    const codes = async admin => (await risks(admin)).flatMap(item => item.issues.map(issue => `${issue.code}:${issue.severity}`));

    test('a healthy trip raises nothing', async () => {
        const { admin } = await confirmedTrip({ start: at(48) });
        expect(await risks(admin)).toEqual([]);
    });

    test('a suspended driver or a car sent to the workshop puts their trips at risk', async () => {
        const { admin, driver, car, booking } = await confirmedTrip({ start: at(48) });
        await admin.patch(`/api/admin/drivers/${driver.doc._id}`).send({ status: 'suspended' }).expect(200);
        await admin.patch(`/api/admin/cars/${car._id}`).send({ maintenance: true }).expect(200);
        expect(await codes(admin)).toEqual(expect.arrayContaining(['driver_blocked:warning', 'car_blocked:warning']));
        await Booking.updateOne({ _id: booking._id }, { $set: { start: new Date(at(5)) } });
        const [item] = await risks(admin);
        expect(item).toMatchObject({ reference: booking.reference, severity: 'critical' });
        // Compliance documents stay on the server.
        expect(item.car.documents).toBeUndefined();
    });

    test('unapproved, unassigned, unacknowledged and late trips are found', async () => {
        const { admin, driver, booking } = await confirmedTrip({ start: at(10) });
        expect(await codes(admin)).toEqual(['not_acknowledged:warning']);
        await Booking.updateOne({ _id: booking._id }, { $set: { start: new Date(at(-0.5)) } });
        expect(await codes(admin)).toEqual(['driver_late:critical']);
        await Booking.updateOne({ _id: booking._id }, { $set: { start: new Date(at(10)) } });
        await driver.post(`/api/driver/bookings/${booking._id}/decline`).send({ reason: 'Unwell' }).expect(200);
        expect(await codes(admin)).toEqual(['no_driver:critical']);
        await book(await h.customer(), await h.fleetCar(), { start: at(2.5) });
        expect(await codes(admin)).toContain('approval_pending:critical');
    });

    test('a trip that runs over warns about the next trip of the same car', async () => {
        const { admin, booking, car } = await startedTrip();
        const next = await book(await h.customer(), car, { start: at(12) });
        expect((await risks(admin)).map(item => item.reference)).not.toContain(booking.reference);
        await Booking.updateOne({ _id: booking._id }, { $set: { start: new Date(at(-5)), end: new Date(at(-1)), blockEnd: new Date(at(0)) } });
        await Booking.updateOne({ _id: next._id }, { $set: { start: new Date(at(0.5)) } });
        const items = await risks(admin);
        expect(items.find(item => item.reference === booking.reference).issues[0].code).toBe('overdue');
        const issue = items.find(item => item.reference === next.reference).issues.find(row => row.code === 'previous_trip_late');
        expect(issue).toMatchObject({ severity: 'critical' });
        expect(issue.title).toContain(booking.reference);
    });

    test('operations is alerted once per problem, even by two servers, and support is not', async () => {
        const { admin, car, booking } = await confirmedTrip({ start: at(5) });
        const support = await h.admin('support');
        await Car.updateOne({ _id: car._id }, { $set: { maintenance: true } });
        const before = (await Booking.findById(booking._id).lean()).updatedAt;
        const sent = await Promise.all([sendTripGuardAlerts(), sendTripGuardAlerts()]);
        expect(sent[0] + sent[1]).toBe(1);
        expect(await sendTripGuardAlerts()).toBe(0);
        const title = `${booking.reference} at risk`;
        expect(await Notification.countDocuments({ recipient: admin.doc._id, title })).toBe(1);
        expect(await Notification.countDocuments({ recipient: support.doc._id, title })).toBe(0);
        // Background checks must not reset the form an admin is filling in.
        expect((await Booking.findById(booking._id).lean()).updatedAt).toEqual(before);
    });

    test('only admins can read it, and one free driver is suggested', async () => {
        const { rider, driver, admin, booking } = await confirmedTrip();
        await rider.get('/api/admin/trip-guard').expect(403);
        await driver.get('/api/admin/trip-guard').expect(403);
        const other = await h.chauffeur();
        const { drivers } = (await admin.get(`/api/admin/bookings/${booking._id}/candidates`).expect(200)).body;
        expect(drivers.filter(row => row.recommended).map(row => row._id)).toEqual([other.doc._id.toString()]);
    });
});
