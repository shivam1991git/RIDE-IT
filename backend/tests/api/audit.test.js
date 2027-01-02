// Regressions found in the January 2027 audit: sign-in limits, money races,
// double submissions and late card payments.
const http = require('http');
const h = require('../setup/helpers');
const { at, hourly, book, confirmedTrip, startedTrip, pay } = require('../setup/rental-helpers');
const { config } = require('../../src/config/env');
const { Booking } = require('../../src/modules/bookings/booking.model');
const { Payment } = require('../../src/modules/payments/payment.model');
const { SupportTicket } = require('../../src/modules/support/support-ticket.model');
const stripe = require('../../src/modules/payments/stripe.service');
const realtime = require('../../src/modules/notifications/realtime.service');
const Car = require('../../src/modules/fleet/car.model');
const { Driver } = require('../../src/modules/accounts/account.model');
const { repairSlots } = require('../../src/modules/rentals/rental.service');
const { outbox } = require('../../src/modules/notifications/mailer.service');

beforeAll(h.setup);
afterAll(h.teardown);
beforeEach(h.reset);
afterEach(() => jest.restoreAllMocks());

const sleep = ms => new Promise(resolve => { setTimeout(resolve, ms); });

// The first read of the payment totals is followed by a pause, so a second
// request can change the money before the first one saves what it read.
function pauseAfterFirstTotals() {
    const real = Payment.aggregate.bind(Payment);
    jest.spyOn(Payment, 'aggregate').mockImplementationOnce(async pipeline => {
        const rows = await real(pipeline);
        await sleep(300);
        return rows;
    });
}

const storedPayment = async booking => (await Booking.findById(booking._id).lean()).payment;

describe('rate limits', () => {
    beforeEach(() => { config.rateLimitDisabled = false; });
    afterEach(() => { config.rateLimitDisabled = true; });

    test('spelling the same username differently does not give more sign-in attempts', async () => {
        config.rateLimitDisabled = true;
        const rider = await h.customer();
        config.rateLimitDisabled = false;
        const { username } = rider.account;
        const fullWidth = username.replace(/[a-z]/g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
        const spellings = [username, ` ${username}`, `${username} `, username.toUpperCase(), `${username}\u00ad`, `\u200b${username}`, fullWidth, `${fullWidth} `, `\u00ad${username}\u00ad`, `  ${username}`];
        const statuses = [];
        for (const identifier of spellings) {
            const res = await h.request().post('/api/auth/login').send({ role: 'customer', identifier, password: 'wrong-pass-1' });
            statuses.push(res.status);
        }
        expect(statuses.slice(0, 8)).toEqual(Array(8).fill(401));
        expect(statuses.slice(8)).toEqual([429, 429]);
    });

    test('guessing the current password is limited', async () => {
        config.rateLimitDisabled = true;
        const rider = await h.customer();
        config.rateLimitDisabled = false;
        const statuses = [];
        for (let i = 0; i < 12; i += 1) {
            statuses.push((await rider.post('/api/auth/change-password').send({ currentPassword: `wrong${i}`, newPassword: 'NewPass123' })).status);
        }
        expect(statuses).toContain(429);
    });

    test('tickets from the chat count towards the support ticket limit', async () => {
        config.rateLimitDisabled = true;
        const rider = await h.customer();
        config.rateLimitDisabled = false;
        for (let i = 0; i < 15; i += 1) await rider.post('/api/chat/ticket').send({ message: `Please help me, number ${i}` });
        expect(await SupportTicket.countDocuments()).toBeLessThanOrEqual(10);
    });

    test('one email address cannot be flooded with reset links', async () => {
        config.rateLimitDisabled = true;
        const rider = await h.customer();
        config.rateLimitDisabled = false;
        outbox.length = 0;
        const statuses = [];
        for (let i = 0; i < 5; i += 1) statuses.push((await h.request().post('/api/auth/forgot-password').send({ role: 'customer', email: rider.account.email })).status);
        expect(statuses.slice(0, 3)).toEqual([200, 200, 200]);
        expect(statuses.slice(3)).toEqual([429, 429]);
        expect(outbox).toHaveLength(3);
    });
});

describe('account security', () => {
    test('changing the password cuts live connections on other devices', async () => {
        const rider = await h.customer();
        const io = realtime.attachRealtime(http.createServer(), () => true);
        const disconnectSockets = jest.fn();
        const spy = jest.spyOn(io, 'in').mockReturnValue({ disconnectSockets });
        await rider.post('/api/auth/change-password').send({ currentPassword: h.PASSWORD, newPassword: 'NewPass123' }).expect(200);
        expect(spy).toHaveBeenCalledWith(`customer:${rider.account._id}`);
        expect(disconnectSockets).toHaveBeenCalledWith(true);
        io.close();
    });

    test('a new email needs the current password, and old reset links stop working', async () => {
        const rider = await h.customer();
        outbox.length = 0;
        await h.request().post('/api/auth/forgot-password').send({ role: 'customer', email: rider.account.email }).expect(200);
        const token = outbox[0].text.match(/token=([a-f\d]{64})/)[1];

        await rider.patch('/api/me').send({ email: 'attacker@example.test' }).expect(400);
        await rider.patch('/api/me').send({ email: 'attacker@example.test', currentPassword: 'wrong-pass-1' }).expect(400);
        expect((await h.models.User.findById(rider.account._id)).email).toBe(rider.account.email);
        // Saving the profile with the same email needs no password.
        await rider.patch('/api/me').send({ fullName: 'Asha V', email: rider.account.email }).expect(200);

        const res = await rider.patch('/api/me').send({ email: 'asha.new@example.test', currentPassword: h.PASSWORD }).expect(200);
        expect(res.body.account.email).toBe('asha.new@example.test');
        expect(res.body.account.password).toBeUndefined();
        await h.request().post('/api/auth/reset-password').send({ role: 'customer', token, password: 'Another123' }).expect(400);
    });
});

describe('payment records stay consistent', () => {
    test('two payments at the same moment are both counted', async () => {
        const { admin, booking } = await confirmedTrip();
        pauseAfterFirstTotals();
        const first = pay(admin, booking, 300).then(res => res);
        await sleep(100);
        const [a, b] = await Promise.all([first, pay(admin, booking, 200)]);
        expect([a.status, b.status]).toEqual([200, 200]);
        expect((await storedPayment(booking)).paid).toBe(500);
    });

    test('refunds can never add up to more than was paid', async () => {
        const { admin, booking } = await confirmedTrip();
        await pay(admin, booking, 1000).expect(200);
        pauseAfterFirstTotals();
        const payment = pay(admin, booking, 1).then(res => res); // reads the totals, then pauses
        await sleep(100);
        const real = Payment.create.bind(Payment);
        // The first refund has claimed the money but is slow to save its record.
        jest.spyOn(Payment, 'create').mockImplementationOnce(async doc => { await sleep(500); return real(doc); });
        const refund = pay(admin, booking, 1000, 'refund').then(res => res);
        await sleep(350);
        await Promise.all([payment, refund, pay(admin, booking, 1000, 'refund').then(res => res)]);
        const rows = await Payment.find({ booking: booking._id }).lean();
        const sum = kind => rows.filter(row => row.kind === kind).reduce((total, row) => total + row.amount, 0);
        expect(sum('refund')).toBeLessThanOrEqual(sum('payment'));
        expect(await storedPayment(booking)).toMatchObject({ paid: sum('payment'), refunded: sum('refund') });
    });

    test('a payment recorded while the trip is being cancelled is refunded correctly', async () => {
        const { admin, booking } = await confirmedTrip();
        pauseAfterFirstTotals();
        const payment = pay(admin, booking, 700).then(res => res);
        await sleep(100);
        await Promise.all([payment, admin.post(`/api/bookings/${booking._id}/cancel`).send({ reason: 'Car broke down', refundPercent: 100 })]);
        expect(await storedPayment(booking)).toMatchObject({ paid: 700, due: 0, refundDue: 700, status: 'refund_pending' });
    });

    test('sending the same payment twice records it once', async () => {
        const { admin, booking } = await confirmedTrip();
        const body = { kind: 'payment', amount: 400, method: 'upi', requestId: 'a'.repeat(24) };
        const send = data => admin.post(`/api/admin/bookings/${booking._id}/payments`).send(data);
        const results = await Promise.all([send(body), send(body)]);
        expect(results.map(res => res.status)).toEqual([200, 200]);
        expect(await Payment.countDocuments({ booking: booking._id })).toBe(1);
        expect((await storedPayment(booking)).paid).toBe(400);
        // The same id with other details is a mistake, not a repeat.
        await send({ ...body, amount: 500 }).expect(409);
        // Without an id every payment counts, as before.
        await send({ kind: 'payment', amount: 400, method: 'upi' }).expect(200);
        expect((await storedPayment(booking)).paid).toBe(800);
    });

    test('money collected at drop-off and a payment from the office are both counted', async () => {
        const { admin, driver, booking } = await startedTrip();
        pauseAfterFirstTotals();
        const done = driver.post(`/api/driver/bookings/${booking._id}/complete`).send({ endOdometer: 1020, collected: { amount: 500, method: 'cash' } }).then(res => res);
        await sleep(100);
        await Promise.all([done, pay(admin, booking, 300)]);
        expect((await storedPayment(booking)).paid).toBe(800);
    });
});

describe('one customer, simultaneous requests', () => {
    test('two cars for the same time cannot both be booked', async () => {
        const rider = await h.customer();
        const cars = await Promise.all([h.fleetCar(), h.fleetCar(), h.fleetCar()]);
        const start = at(30);
        const results = await Promise.all(cars.map(car => rider.post('/api/rentals').send({ ...hourly({ start }), carId: car._id.toString() })));
        expect(results.map(res => res.status).sort()).toEqual([201, 409, 409]);
    });

    test('moving two trips onto the same time at once is refused', async () => {
        const rider = await h.customer();
        const [one, two] = await Promise.all([h.fleetCar(), h.fleetCar()]);
        const first = await book(rider, one, { start: at(30) });
        const second = await book(rider, two, { start: at(60) });
        const start = at(100);
        const results = await Promise.all([first, second].map(booking => rider.post(`/api/rentals/${booking._id}/reschedule`).send({ start })));
        expect(results.map(res => res.status).sort()).toEqual([200, 409]);
    });
});

describe('card payments that arrive late or twice (fake Stripe)', () => {
    let intents;
    let refunds;
    let refundFails;

    beforeEach(() => {
        intents = {};
        refunds = [];
        refundFails = false;
        config.stripeSecretKey = 'sk_test_fake';
        config.stripeWebhookSecret = 'whsec_test';
        stripe.setStripeClient({
            paymentIntents: {
                create: async params => {
                    const intent = { id: `pi_${Object.keys(intents).length + 1}`, client_secret: 'secret', status: 'requires_payment_method', ...params };
                    intents[intent.id] = intent;
                    return intent;
                },
                retrieve: async id => intents[id],
            },
            refunds: { create: async params => { if (refundFails) throw new Error('stripe is down'); refunds.push(params); return { id: 're_1' }; } },
            webhooks: { constructEvent: raw => JSON.parse(raw) },
        });
    });
    afterEach(() => {
        config.stripeSecretKey = '';
        config.stripeWebhookSecret = '';
        stripe.setStripeClient(null);
    });

    async function cardRide() {
        const rider = await h.customer();
        const { booking } = (await rider.post('/api/rides').send({ pickup: h.PLACES.assi, drop: h.PLACES.sarnath, category: 'mini', paymentMethod: 'card' }).expect(201)).body;
        await rider.post(`/api/payments/bookings/${booking._id}/intent`).expect(200);
        return { rider, booking };
    }
    const webhook = (intent, type = 'payment_intent.succeeded') => h.request().post('/api/payments/webhook').set('Content-Type', 'application/json').set('stripe-signature', 'ok')
        .send(JSON.stringify({ type, data: { object: intent } })).expect(200);

    test('a repeated webhook does not turn a refunded payment back into paid', async () => {
        const { rider, booking } = await cardRide();
        intents.pi_1.status = 'succeeded';
        await webhook(intents.pi_1);
        await rider.post(`/api/bookings/${booking._id}/cancel`).send({}).expect(200);
        expect((await storedPayment(booking)).status).toBe('refunded');
        await webhook(intents.pi_1);
        await rider.post(`/api/payments/bookings/${booking._id}/sync`).expect(200);
        expect((await storedPayment(booking)).status).toBe('refunded');
    });

    test('a payment that succeeds after the ride was cancelled is refunded', async () => {
        const { rider, booking } = await cardRide();
        await rider.post(`/api/bookings/${booking._id}/cancel`).send({}).expect(200);
        intents.pi_1.status = 'succeeded';
        await webhook(intents.pi_1);
        expect(refunds).toHaveLength(1);
        expect((await storedPayment(booking)).status).toBe('refunded');
    });

    test('a refund Stripe refuses is shown as still owed, not as paid', async () => {
        const { rider, booking } = await cardRide();
        intents.pi_1.status = 'succeeded';
        await webhook(intents.pi_1);
        refundFails = true;
        jest.spyOn(console, 'error').mockImplementation(() => {});
        await rider.post(`/api/bookings/${booking._id}/cancel`).send({}).expect(200);
        expect((await storedPayment(booking)).status).toBe('refund_pending');
    });

    test('the right number in the wrong currency is not accepted', async () => {
        const { booking } = await cardRide();
        intents.pi_1.status = 'succeeded';
        await webhook({ ...intents.pi_1, currency: 'idr' });
        expect((await storedPayment(booking)).status).not.toBe('paid');
    });
});

describe('leaked demo password', () => {
    afterEach(() => { config.isProduction = false; });

    test('in production it opens no account, whatever the role', async () => {
        const demo = require('../../src/core/leaked-password');
        // The real password is not written here; any value with the stored hash is refused the same way.
        expect(demo.isLeakedPassword(h.PASSWORD)).toBe(false);
        const crypto = require('crypto');
        const real = crypto.createHash;
        const stored = require('fs').readFileSync(require.resolve('../../src/core/leaked-password'), 'utf8').match(/[a-f\d]{64}/)[0];
        const rider = await h.customer();
        const boss = await h.admin();
        config.isProduction = true;
        const login = (role, identifier) => h.request().post('/api/auth/login').send({ role, identifier, password: h.PASSWORD });
        await login('customer', rider.account.username).expect(200);
        jest.spyOn(crypto, 'createHash').mockImplementation(name => {
            const hash = real(name);
            return { update: value => (value === h.PASSWORD ? { digest: () => stored } : hash.update(value)) };
        });
        for (const [role, name] of [['customer', rider.account.username], ['admin', boss.doc.username]]) {
            const res = await login(role, name).expect(403);
            expect(res.headers['set-cookie']).toBeUndefined();
        }
        await h.request().post('/api/auth/register').send({ role: 'customer', fullName: 'New Person', username: 'newperson1', email: 'new1@example.test', phoneNumber: '9876543210', password: h.PASSWORD }).expect(400);
    });
});

describe('slots left behind by a crash', () => {
    const old = () => new Date(Date.now() - 20 * 60 * 1000);
    const slotsOf = async (Model, id) => (await Model.findById(id).select('+slots').lean()).slots;
    const slot = (booking, overrides = {}) => ({ start: new Date(at(50)), end: new Date(at(55)), booking, active: true, at: old(), ...overrides });
    const newId = () => new (require('mongoose').Types.ObjectId)();

    test('a car held for a booking that was never saved becomes free; a request in progress is left alone', async () => {
        const [rider, car, busy] = await Promise.all([h.customer(), h.fleetCar(), h.fleetCar()]);
        await Car.updateOne({ _id: car._id }, { $push: { slots: slot(newId()) } });
        await Car.updateOne({ _id: busy._id }, { $push: { slots: slot(newId(), { at: new Date() }) } });
        await rider.post('/api/rentals').send({ ...hourly({ start: at(51) }), carId: car._id.toString(), paymentMethod: 'upi' }).expect(409);
        expect(await repairSlots()).toEqual({ released: 1, moved: 0 });
        expect((await slotsOf(Car, busy._id))[0].active).toBe(true);
        await book(rider, car, { start: at(51) });
    });

    test('a chauffeur held but never assigned becomes free; real trips keep their slots', async () => {
        const { driver, car, booking } = await confirmedTrip();
        const spare = await h.chauffeur();
        await Driver.updateOne({ _id: spare.doc._id }, { $push: { slots: slot(booking._id) } });
        await Promise.all([Car, Driver].map(Model => Model.updateMany({}, { $set: { 'slots.$[].at': old() } })));
        expect(await repairSlots()).toEqual({ released: 1, moved: 0 });
        expect((await slotsOf(Driver, spare.doc._id))[0].active).toBe(false);
        expect((await slotsOf(Driver, driver.doc._id))[0].active).toBe(true);
        expect((await slotsOf(Car, car._id))[0].active).toBe(true);
    });

    test('a slot moved without its booking goes back to the booked time', async () => {
        const { car, booking } = await confirmedTrip();
        await Car.updateOne({ _id: car._id }, { $set: { 'slots.0.start': new Date(at(90)), 'slots.0.end': new Date(at(95)), 'slots.0.at': old() } });
        expect(await repairSlots()).toEqual({ released: 0, moved: 1 });
        expect((await slotsOf(Car, car._id))[0].start.toISOString()).toBe(booking.start);
        expect(await repairSlots()).toEqual({ released: 0, moved: 0 });
    });
});

describe('email verification', () => {
    const lastToken = () => outbox[outbox.length - 1].text.match(/verify-email\?token=([a-f\d]{64})/)[1];
    const verify = (token, role = 'customer') => h.request().post('/api/auth/verify-email').send({ role, token });

    test('the emailed link confirms the address once, and changing the email asks again', async () => {
        outbox.length = 0;
        const rider = await h.customer();
        const me = async () => (await rider.get('/api/auth/me').expect(200)).body.account;
        expect((await me()).emailVerifiedAt).toBeUndefined();
        const token = lastToken();
        await verify(token, 'driver').expect(400);
        await verify(token).expect(200);
        await verify(token).expect(400);
        const confirmed = await me();
        expect(confirmed.emailVerifiedAt).toBeTruthy();
        expect(JSON.stringify(confirmed)).not.toContain('emailVerifyHash');

        // Already confirmed: no new mail.
        outbox.length = 0;
        await rider.post('/api/auth/resend-verification').expect(200);
        expect(outbox).toHaveLength(0);

        await rider.patch('/api/me').send({ email: 'asha.second@example.test', currentPassword: h.PASSWORD }).expect(200);
        expect((await me()).emailVerifiedAt).toBeUndefined();
        expect(outbox[0].to).toBe('asha.second@example.test');
        await verify(lastToken()).expect(200);
    });

    test('an expired link is refused, a new one works, and nobody can confirm themselves', async () => {
        const rider = await h.customer();
        const expired = lastToken();
        await h.models.User.updateOne({ _id: rider.account._id }, { emailVerifyExpires: new Date(Date.now() - 1000) });
        await verify(expired).expect(400);
        await rider.patch('/api/me').send({ emailVerifiedAt: new Date().toISOString(), fullName: 'Asha V' }).expect(200);
        expect((await h.models.User.findById(rider.account._id)).emailVerifiedAt).toBeUndefined();
        await rider.post('/api/auth/resend-verification').expect(200);
        await verify(lastToken()).expect(200);
    });

    test('operations sees who has not confirmed; the chauffeur does not see the email', async () => {
        const { admin, driver, booking } = await confirmedTrip();
        const seen = (await admin.get(`/api/admin/bookings/${booking._id}`).expect(200)).body.booking.user;
        expect(seen.email).toBeTruthy();
        expect(seen.emailVerifiedAt).toBeUndefined();
        const own = (await driver.get(`/api/bookings/${booking._id}`).expect(200)).body.booking.user;
        expect(own.email).toBeUndefined();
    });
});
