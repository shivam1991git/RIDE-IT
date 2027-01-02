// Several cars in one request: all or nothing, one customer, shared payments.
const mongoose = require('mongoose');
const { config } = require('../../src/config/env');
const h = require('../setup/helpers');
const { HOUR, at, hourly, book, pay } = require('../setup/rental-helpers');
const Car = require('../../src/modules/fleet/car.model');
const { Booking } = require('../../src/modules/bookings/booking.model');
const { Payment } = require('../../src/modules/payments/payment.model');
const { Notification } = require('../../src/modules/notifications/notification.model');
const { splitAmount, seatPassengers } = require('../../src/modules/rentals/rental.service');

beforeAll(h.setup);
afterAll(h.teardown);
beforeEach(h.reset);

const newId = () => new mongoose.Types.ObjectId().toString();
const ids = cars => cars.map(car => car._id.toString());
const request = (agent, cars, overrides = {}) => agent.post('/api/rentals/groups').send({ ...hourly({ passengers: 6 }), carIds: ids(cars), paymentMethod: 'upi', ...overrides });
const fleet = (count, overrides) => Promise.all(Array.from({ length: count }, () => h.fleetCar(overrides)));
const activeSlots = async () => (await Car.find().select('+slots').lean()).flatMap(car => car.slots.filter(slot => slot.active).map(slot => ({ ...slot, car: car._id })));
const groupPay = (admin, id, amount, extra = {}) => admin.post(`/api/admin/groups/${id}/payments`).send({ kind: 'payment', amount, method: 'upi', requestId: newId(), ...extra });

// Every open booking holds exactly its own car for exactly its own time.
async function expectSlotsToMatch() {
    const open = await Booking.find({ type: 'rental', status: { $in: ['pending_approval', 'confirmed', 'arrived', 'in_progress'] } }).lean();
    const key = (car, booking, start, end) => [car, booking, new Date(start).getTime(), new Date(end).getTime()].join('|');
    const slots = await activeSlots();
    expect(slots.map(slot => key(slot.car, slot.booking, slot.start, slot.end)).sort()).toEqual(open.map(item => key(item.car, item._id, item.start, item.blockEnd)).sort());
}

async function bookedGroup(count = 3, overrides) {
    const [rider, admin, cars] = await Promise.all([h.customer(), h.admin(), fleet(count)]);
    const res = await request(rider, cars, overrides);
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    return { rider, admin, cars, ...res.body };
}

async function approve(admin, booking, overrides) {
    const driver = await h.chauffeur(overrides);
    await admin.post(`/api/admin/bookings/${booking._id}/approve`).send({ driverId: driver.doc._id.toString() }).expect(200);
    return driver;
}

describe('booking several cars', () => {
    test('each car is its own booking with its own price and PIN, tied to one customer and group', async () => {
        const rider = await h.customer();
        const cars = [await h.fleetCar(), await h.fleetCar({ category: 'muv', name: 'Innova', capacity: 7 })];
        const search = await rider.post('/api/rentals/search').send(hourly({ passengers: 9 })).expect(200);
        // Nine people fit no single car, but both cars are free to combine.
        expect(search.body.cars.map(row => [row.available, row.free])).toEqual([[false, true], [false, true]]);
        const expectedTotal = search.body.cars.reduce((sum, row) => sum + row.fare.total, 0);
        const { body } = await request(rider, cars, { passengers: 9, expectedTotal }).expect(201);

        expect(body.group).toMatchObject({ size: 2, activeCars: 2, passengers: 9, totalAmount: expectedTotal, balance: expectedTotal, paid: 0 });
        expect(body.bookings.map(b => b.reference)).toEqual([1, 2].map(n => `${body.group.reference}-${n}`));
        expect(body.bookings.map(b => b.car._id)).toEqual(ids(cars));
        expect(body.bookings.map(b => b.passengers)).toEqual([3, 6]);
        expect(body.bookings.every(b => b.user._id === rider.account._id && /^\d{4}$/.test(b.pin) && b.status === 'pending_approval')).toBe(true);
        expect(body.bookings[0].totalAmount).not.toBe(body.bookings[1].totalAmount);
        await expectSlotsToMatch();
        const list = await rider.get('/api/bookings?scope=active').expect(200);
        expect(list.body.items.map(b => b.group.id)).toEqual([body.group._id, body.group._id]);
    });

    test('one taken car means nothing is booked, and its name is given', async () => {
        const [rider, other, cars] = [await h.customer(), await h.customer(), await fleet(3)];
        await Car.updateOne({ _id: cars[1]._id }, { name: 'Taken City' });
        await book(other, cars[1]);
        const res = await request(rider, cars).expect(409);
        expect(res.body.error).toMatchObject({ code: 'slot_taken', details: { unavailableCars: [cars[1]._id.toString()] } });
        expect(res.body.error.message).toMatch(/Taken City is just booked/);
        expect(await Booking.countDocuments({ user: rider.account._id })).toBe(0);
        await expectSlotsToMatch();
        await request(rider, [cars[0], cars[2]]).expect(201);
    });

    test('a failure while saving leaves no booking and no held car', async () => {
        const [rider, cars] = [await h.customer(), await fleet(2)];
        const spy = jest.spyOn(Booking, 'insertMany').mockImplementationOnce(async records => {
            await Booking.create(records[0]);
            throw new Error('database went away');
        });
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await request(rider, cars).expect(500);
        spy.mockRestore();
        console.error.mockRestore();
        expect(await Booking.countDocuments()).toBe(0);
        expect(await activeSlots()).toEqual([]);
        await request(rider, cars).expect(201);
    });

    test.each([1, 2, 3])('customers racing for overlapping cars never share one (round %i)', async () => {
        const riders = await Promise.all([h.customer(), h.customer(), h.customer(), h.customer()]);
        const cars = await fleet(3);
        const [a, b, c] = cars;
        const results = await Promise.all([
            request(riders[0], [a, b, c]), request(riders[1], [c, b, a]), request(riders[2], [b, c]),
            riders[3].post('/api/rentals').send({ ...hourly(), carId: b._id.toString() }),
        ]);
        expect(results.filter(res => res.status === 201)).toHaveLength(1);
        expect(results.filter(res => res.status === 409)).toHaveLength(3);
        await expectSlotsToMatch();
    });

    test('the same request sent many times books once', async () => {
        const [rider, cars] = [await h.customer(), await fleet(2), await h.admin()];
        const requestId = newId();
        const results = await Promise.all([1, 2, 3, 4].map(() => request(rider, cars, { requestId })));
        expect(results.map(res => res.status).sort()).toEqual([200, 200, 200, 201]);
        expect(new Set(results.map(res => res.body.group._id))).toEqual(new Set([requestId]));
        expect(await Booking.countDocuments()).toBe(2);
        expect(await Notification.countDocuments({ type: 'booking.request' })).toBe(1);
        // Another customer cannot use the id to read or join the booking.
        await request(await h.customer(), await fleet(2), { requestId }).expect(409);
        await expectSlotsToMatch();
    });

    test('a second group for the same time without that id is refused', async () => {
        const { rider } = await bookedGroup(2);
        const res = await request(rider, await fleet(2)).expect(409);
        expect(res.body.error.code).toBe('duplicate_booking');
        await rider.post('/api/rentals').send({ ...hourly(), carId: (await h.fleetCar())._id.toString() }).expect(409);
        // Another day is fine.
        await request(rider, await fleet(2), { start: at(80) }).expect(201);
    });

    test('bad input is refused', async () => {
        const [rider, cars] = [await h.customer(), await fleet(6)];
        await request(rider, cars.slice(0, 1)).expect(400);
        await request(rider, cars).expect(400);
        await request(rider, [cars[0], cars[0]]).expect(400);
        expect((await request(rider, cars.slice(0, 2), { passengers: 9 }).expect(400)).body.error.message).toMatch(/seat 8 in total/);
        expect((await request(rider, cars.slice(0, 2), { expectedTotal: 1 }).expect(409)).body.error.code).toBe('price_changed');
        await request(rider, [cars[0], { _id: newId() }]).expect(404);
        await Car.updateOne({ _id: cars[1]._id }, { maintenance: true });
        expect((await request(rider, cars.slice(0, 2)).expect(409)).body.error.details.unavailableCars).toEqual([cars[1]._id.toString()]);
        await request(rider, cars.slice(2, 4), { start: at(-5) }).expect(400);
        await request(await h.admin(), cars.slice(2, 4)).expect(403);
        expect(await Booking.countDocuments()).toBe(0);
        expect(await activeSlots()).toEqual([]);
    });

    test('other customers cannot see or change a group', async () => {
        const { group } = await bookedGroup(2);
        const other = await h.customer();
        const url = `/api/rentals/groups/${group._id}`;
        await other.get(url).expect(404);
        await other.get(`${url}/cancel-terms`).expect(404);
        await other.post(`${url}/cancel`).send({}).expect(404);
        await other.post(`${url}/reschedule`).send({ start: at(50) }).expect(404);
        expect(await Booking.countDocuments({ status: 'pending_approval' })).toBe(2);
    });
});

describe('paying for a group', () => {
    test('one payment is shared by what each car owes and always adds up', async () => {
        const { rider, admin, group, bookings } = await bookedGroup(3);
        const res = await groupPay(admin, group._id, 1000).expect(200);
        expect(res.body.group).toMatchObject({ paid: 1000, balance: group.totalAmount - 1000 });
        const records = await Payment.find().lean();
        expect(records).toHaveLength(3);
        expect(records.reduce((sum, item) => sum + item.amount, 0)).toBe(1000);
        // A payment for one car, then the rest for all.
        await pay(admin, bookings[0], 200).expect(200);
        await groupPay(admin, group._id, group.totalAmount - 1200).expect(200);
        const view = (await rider.get(`/api/rentals/groups/${group._id}`).expect(200)).body;
        expect(view.group).toMatchObject({ paid: group.totalAmount, balance: 0, refundDue: 0 });
        expect(view.bookings.map(b => [b.payment.status, b.payment.paid])).toEqual(view.bookings.map(b => ['paid', b.totalAmount]));
        expect((await groupPay(admin, group._id, 1).expect(400)).body.error.message).toMatch(/balance of this group is ₹0/);
    });

    test('a repeated or parallel payment request counts once; a changed one is refused', async () => {
        const { admin, group } = await bookedGroup(2);
        const requestId = newId();
        const results = await Promise.all([1, 2, 3].map(() => groupPay(admin, group._id, 500, { requestId })));
        expect(results.map(res => res.status)).toEqual([200, 200, 200]);
        expect(results.at(-1).body.group.paid).toBe(500);
        await groupPay(admin, group._id, 600, { requestId }).expect(409);
        const other = await bookedGroup(2);
        await groupPay(admin, other.group._id, 500, { requestId }).expect(409);
        // Two different payments at once: both count, never more than the balance.
        const rest = group.totalAmount - 500;
        const both = await Promise.all([groupPay(admin, group._id, rest), groupPay(admin, group._id, rest)]);
        expect(both.map(res => res.status).sort()).toEqual([200, 400]);
    });

    test('a failed save records nothing', async () => {
        const { admin, group } = await bookedGroup(2);
        const spy = jest.spyOn(Payment, 'insertMany').mockImplementationOnce(async records => {
            await Payment.create(records[0]);
            throw new Error('database went away');
        });
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await groupPay(admin, group._id, 500).expect(500);
        spy.mockRestore();
        console.error.mockRestore();
        expect(await Payment.countDocuments()).toBe(0);
        expect((await admin.get(`/api/admin/groups/${group._id}`).expect(200)).body.group.paid).toBe(0);
    });

    test('support can look but not record money', async () => {
        const { group } = await bookedGroup(2);
        const support = await h.admin('support');
        await support.get(`/api/admin/groups/${group._id}`).expect(200);
        await groupPay(support, group._id, 100).expect(403);
        await support.post(`/api/admin/groups/${group._id}/cancel`).send({ reason: 'test it' }).expect(403);
    });

    test('splitting money and seats', () => {
        expect(splitAmount(100, [300, 300, 300])).toEqual([34, 33, 33]);
        expect(splitAmount(7, [5, 0, 2])).toEqual([5, 0, 2]);
        for (const [amount, limits] of [[1, [1, 1, 1]], [999, [333, 1, 9000]], [1234, [617, 617]]]) {
            const shares = splitAmount(amount, limits);
            expect(shares.reduce((a, b) => a + b)).toBe(amount);
            expect(shares.every((share, i) => share <= limits[i])).toBe(true);
        }
        expect(seatPassengers(11, [4, 7])).toEqual([4, 7]);
        expect(seatPassengers(1, [4, 4])).toEqual([1, 1]);
        expect(seatPassengers(12, [4, 7])).toBeNull();
    });
});

describe('cancelling', () => {
    test('one car can be cancelled; the others and their money stay', async () => {
        const { rider, admin, group, bookings } = await bookedGroup(3);
        await groupPay(admin, group._id, 900).expect(200);
        await rider.post(`/api/bookings/${bookings[1]._id}/cancel`).send({}).expect(200);
        const { body } = await rider.get(`/api/rentals/groups/${group._id}`).expect(200);
        expect(body.bookings.map(b => b.status)).toEqual(['pending_approval', 'cancelled', 'pending_approval']);
        expect(body.group).toMatchObject({ activeCars: 2, refundDue: 300, paid: 900, totalAmount: bookings[0].totalAmount * 2 });
        await expectSlotsToMatch();
        // The group refund goes to the car that is owed it.
        await groupPay(admin, group._id, 301, { kind: 'refund' }).expect(400);
        const refunded = await groupPay(admin, group._id, 300, { kind: 'refund' }).expect(200);
        expect(refunded.body.group).toMatchObject({ refundDue: 0, paid: 600 });
        expect(refunded.body.bookings.map(b => b.payment.refunded)).toEqual([0, 300, 0]);
    });

    test('cancelling all shows the cost first, applies the policy per car and frees every car', async () => {
        const { rider, admin, group, bookings } = await bookedGroup(2, { start: at(10) });
        await groupPay(admin, group._id, group.totalAmount).expect(200);
        // One car is confirmed (50% at 10 h before pickup), the other is not (free).
        await approve(admin, bookings[0]);
        const { terms } = (await rider.get(`/api/rentals/groups/${group._id}/cancel-terms`).expect(200)).body;
        const half = Math.round(bookings[0].totalAmount / 2);
        expect(terms).toMatchObject({ paid: group.totalAmount, charge: half });
        const results = await Promise.all([1, 2].map(() => rider.post(`/api/rentals/groups/${group._id}/cancel`).send({ reason: 'Plan changed' })));
        expect(results.some(res => res.status === 200)).toBe(true);
        const view = (await rider.get(`/api/rentals/groups/${group._id}`)).body;
        expect(view.group).toMatchObject({ activeCars: 0, balance: 0, refundDue: group.totalAmount - half });
        expect(await activeSlots()).toEqual([]);
        await rider.post(`/api/rentals/groups/${group._id}/cancel`).send({}).expect(409);
    });

    test('a car already under way is kept and reported', async () => {
        const { rider, admin, group, bookings } = await bookedGroup(2, { start: at(2.5) });
        const driver = await approve(admin, bookings[0]);
        await driver.post(`/api/driver/bookings/${bookings[0]._id}/arrive`).expect(200);
        const res = await rider.post(`/api/rentals/groups/${group._id}/cancel`).send({}).expect(200);
        expect(res.body).toMatchObject({ cancelled: [bookings[1].reference], kept: [bookings[0].reference] });
        expect(res.body.bookings.map(b => b.status)).toEqual(['arrived', 'cancelled']);
        await expectSlotsToMatch();
    });

    test('operations can cancel all with a reason, and reject one car', async () => {
        const { admin, group, bookings } = await bookedGroup(3);
        await admin.post(`/api/admin/bookings/${bookings[2]._id}/reject`).send({ reason: 'Car broke down' }).expect(200);
        await admin.post(`/api/admin/groups/${group._id}/cancel`).send({}).expect(400);
        const res = await admin.post(`/api/admin/groups/${group._id}/cancel`).send({ reason: 'Road closed' }).expect(200);
        expect(res.body.bookings.map(b => b.status)).toEqual(['cancelled', 'cancelled', 'rejected']);
        expect(await activeSlots()).toEqual([]);
    });
});

describe('changing the time', () => {
    test('all cars move together and their chauffeurs must acknowledge again', async () => {
        const { rider, admin, group, bookings } = await bookedGroup(2);
        const driver = await approve(admin, bookings[0]);
        await driver.post(`/api/driver/bookings/${bookings[0]._id}/acknowledge`).expect(200);
        const start = at(50);
        const res = await rider.post(`/api/rentals/groups/${group._id}/reschedule`).send({ start }).expect(200);
        expect(res.body.bookings.map(b => b.start)).toEqual([start, start]);
        expect(res.body.bookings[0].assignment.acknowledgedAt).toBeUndefined();
        await expectSlotsToMatch();
        await rider.post(`/api/rentals/groups/${group._id}/reschedule`).send({ start }).expect(400);
    });

    test('if one car is busy no car moves, and a time free for all is suggested', async () => {
        const { rider, group, cars, bookings } = await bookedGroup(3);
        const start = at(50);
        await book(await h.customer(), cars[2], { start });
        const res = await rider.post(`/api/rentals/groups/${group._id}/reschedule`).send({ start }).expect(409);
        expect(res.body.error).toMatchObject({ code: 'slot_taken' });
        expect(res.body.error.message).toMatch(/No car was moved/);
        const after = (await rider.get(`/api/rentals/groups/${group._id}`)).body;
        expect(after.bookings.map(b => b.start)).toEqual(bookings.map(b => b.start));
        await expectSlotsToMatch();
        const [suggested] = res.body.error.details.suggestions;
        await rider.post(`/api/rentals/groups/${group._id}/reschedule`).send({ start: suggested }).expect(200);
        await expectSlotsToMatch();
    });

    test('if a later car changes while saving, the earlier ones go back', async () => {
        const { admin, group, bookings } = await bookedGroup(2);
        const original = Booking.findOneAndUpdate.bind(Booking);
        let saves = 0;
        const spy = jest.spyOn(Booking, 'findOneAndUpdate').mockImplementation((...args) => {
            saves += 1;
            return saves === 2 ? Promise.resolve(null) : original(...args);
        });
        await admin.post(`/api/admin/groups/${group._id}/reschedule`).send({ start: at(50) }).expect(409);
        spy.mockRestore();
        expect((await Booking.find().sort({ reference: 1 })).map(b => b.start.toISOString())).toEqual(bookings.map(b => b.start));
        await expectSlotsToMatch();
    });

    test('one car can be moved alone without clashing with its own group', async () => {
        const { rider, bookings } = await bookedGroup(2);
        const start = new Date(new Date(bookings[0].start).getTime() + HOUR).toISOString();
        const res = await rider.post(`/api/rentals/${bookings[0]._id}/reschedule`).send({ start }).expect(200);
        expect(res.body.booking.start).toBe(start);
        await expectSlotsToMatch();
    });
});

test('a whole group trip: separate chauffeurs, one PIN per car, final bills add up', async () => {
    const { rider, admin, group, bookings } = await bookedGroup(2, { start: at(2.5) });
    const drivers = [await approve(admin, bookings[0]), await approve(admin, bookings[1])];
    // The same chauffeur cannot take both cars.
    await admin.post(`/api/admin/bookings/${bookings[1]._id}/assign-driver`).send({ driverId: drivers[0].doc._id.toString() }).expect(409);
    for (const [i, driver] of drivers.entries()) await driver.post(`/api/driver/bookings/${bookings[i]._id}/arrive`).expect(200);
    if (bookings[0].pin !== bookings[1].pin) await drivers[0].post(`/api/driver/bookings/${bookings[0]._id}/start`).send({ pin: bookings[1].pin, startOdometer: 100 }).expect(400);
    for (const [i, driver] of drivers.entries()) {
        await driver.post(`/api/driver/bookings/${bookings[i]._id}/start`).send({ pin: bookings[i].pin, startOdometer: 100 }).expect(200);
        await driver.post(`/api/driver/bookings/${bookings[i]._id}/complete`).send({ endOdometer: 120, tolls: 50 * (i + 1) }).expect(200);
    }
    const view = (await rider.get(`/api/rentals/groups/${group._id}`).expect(200)).body;
    expect(view.group).toMatchObject({ totalAmount: group.totalAmount + 150, balance: group.totalAmount + 150 });
    await groupPay(admin, group._id, view.group.balance).expect(200);
    await rider.post(`/api/bookings/${bookings[1]._id}/rate`).send({ score: 5 }).expect(200);
    const done = (await rider.get(`/api/rentals/groups/${group._id}`)).body;
    expect(done.bookings.map(b => b.payment.status)).toEqual(['paid', 'paid']);
});

test('the assistant finds a group by its reference', async () => {
    const { rider, group, bookings } = await bookedGroup(2);
    const ask = async message => (await rider.post('/api/chat').send({ messages: [{ role: 'user', content: message }] }).expect(200)).body.reply;
    // The rental assistant answers only when instant rides are off, as in production.
    config.ridesEnabled = false;
    try {
        expect(await ask(`status of ${group.reference}`)).toContain(bookings[0].reference);
        expect(await ask(`status of ${bookings[1].reference}`)).toContain(bookings[1].reference);
    } finally {
        config.ridesEnabled = true;
    }
});
