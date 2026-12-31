// The chat assistant for chauffeur rentals: live quotes, own-trip answers, privacy.
const h = require('../setup/helpers');
const { HOUR, confirmedTrip, pay } = require('../setup/rental-helpers');
const { Booking } = require('../../src/modules/bookings/booking.model');
const { config } = require('../../src/config/env');
const rentals = require('../../src/modules/rentals/rental.service');

beforeAll(h.setup);
afterAll(h.teardown);
beforeEach(h.reset);
afterEach(() => jest.restoreAllMocks());

describe('assistant (chauffeur rentals)', () => {
    beforeEach(() => { config.ridesEnabled = false; });
    afterEach(() => { config.ridesEnabled = true; });
    const say = (agent, content) => agent.post('/api/chat').send({ messages: [{ role: 'user', content }] }).expect(200).then(res => res.body);

    test('understands every question it suggests', async () => {
        const { suggestions } = await say(h.request(), 'hello');
        for (const question of suggestions) {
            const answer = await say(h.request(), question);
            expect({ question, intent: answer.intent }).not.toEqual({ question, intent: 'unknown' });
        }
    });

    test('quotes live prices that match a real search', async () => {
        const answer = await say(h.request(), 'How much for a sedan to Prayagraj?');
        expect(answer).toMatchObject({ intent: 'quote', source: 'live' });
        expect(answer.reply).toMatch(/Prayagraj \(Sangam\), one way/);
        expect(answer.reply).not.toMatch(/SUV/);
        expect(answer.actions[0].to).toBe('/rentals?type=outstation_oneway&destination=prayagraj');

        await h.fleetCar();
        const start = new Date(rentals.startOfIstDay().getTime() + 33 * HOUR).toISOString();
        const station = { name: 'Station', lat: 25.3263, lng: 82.9873 };
        const search = await h.request().post('/api/rentals/search').send({ rentalType: 'outstation_oneway', destinationKey: 'prayagraj', pickup: station, start, passengers: 1 });
        // After 9 pm "tomorrow 9 am" is still far enough ahead, so both use the same time.
        expect(answer.reply).toContain(`Sedan: ₹${search.body.cars[0].fare.total.toLocaleString('en-IN')}`);
    });

    test.each([
        ['ayodhya ka kitna kiraya hai', /Ayodhya \(Ram Mandir\), one way/],
        ['lucknow round trip price 2 days', /Lucknow and back, 2 days/],
        ['patna return fare', /Patna and back/],
        ['airport drop price', /Drop at Varanasi airport/],
        ['airport se pickup kitna lagega', /Pickup from Varanasi airport/],
        ['5 hours car price', /6 h \/ 60 km/],
        ['full day rate', /8 h \/ 80 km/],
    ])('understands "%s"', async (question, expected) => {
        const answer = await say(h.request(), question);
        expect(answer.intent).toBe('quote');
        expect(answer.reply).toMatch(expected);
    });

    test('remembers the trip for a short follow-up', async () => {
        const messages = [{ role: 'user', content: 'price to Ayodhya' }, { role: 'assistant', content: '...' }, { role: 'user', content: 'and for an SUV?' }];
        const res = await h.request().post('/api/chat').send({ messages }).expect(200);
        expect(res.body.reply).toMatch(/Ayodhya[\s\S]*SUV: ₹/);
        expect(res.body.reply).not.toMatch(/Sedan/);
    });

    test('a follow-up changes the days and keeps the car class', async () => {
        const messages = [{ role: 'user', content: 'sedan to Prayagraj kitna lagega' }, { role: 'assistant', content: '...' }, { role: 'user', content: 'and round trip for 2 days?' }];
        const res = await h.request().post('/api/chat').send({ messages }).expect(200);
        expect(res.body.reply).toMatch(/Prayagraj \(Sangam\) and back, 2 days[\s\S]*Sedan: ₹/);
        expect(res.body.reply).not.toMatch(/SUV/);
    });

    test('policy questions still get the policy, not a quote or a booking', async () => {
        for (const question of ['What is the cancellation policy?', 'How do I cancel?', 'airport cancellation charge']) {
            expect((await say(h.request(), question)).reply).toMatch(/full refund/);
        }
        expect((await say(h.request(), 'What are your prices?')).reply).toMatch(/Sedan: /);
        expect((await say(h.request(), 'booking kaise kare')).intent).toBe('book');
    });

    test('answers balance, chauffeur and cancellation from the caller\'s own trip only', async () => {
        const { rider, admin, driver, booking } = await confirmedTrip();
        await pay(admin, booking, 500).expect(200);
        expect((await say(rider, 'kitna paisa baaki hai?')).reply).toMatch(/paid ₹500, balance ₹759/);
        expect((await say(rider, 'what is my driver\'s number')).reply).toMatch(/Ravi Kumar, phone 9123456780/);
        expect((await say(rider, 'what if I cancel my booking')).reply).toMatch(/100% refund.*₹500 back/);
        expect((await say(rider, `status of ${booking.reference}`)).reply).toMatch(/It is confirmed/);
        expect((await say(driver, 'my next trip')).reply).toContain(booking.reference);

        const stranger = await h.customer();
        const refused = await say(stranger, `driver number for ${booking.reference}`);
        expect(refused.reply).toMatch(/cannot find/);
        expect(JSON.stringify(refused)).not.toContain('9123456780');
        expect((await say(h.request(), 'who is my driver')).reply).toMatch(/Sign in/);
        // Asking never changes anything.
        expect((await Booking.findById(booking._id).lean()).status).toBe('confirmed');
    });

    test('earlier assistant replies are never sent to the AI provider', async () => {
        const seen = [];
        jest.spyOn(global, 'fetch').mockImplementation(async (url, options) => {
            seen.push(options.body);
            return { ok: true, json: async () => ({ choices: [{ message: { content: 'ok' } }] }) };
        });
        Object.assign(config.ai, { baseUrl: 'http://ai.test', apiKey: 'k', model: 'm' });
        try {
            const messages = [{ role: 'user', content: 'who is my driver' }, { role: 'assistant', content: 'Your chauffeur is Ravi Kumar, phone 9123456780' }, { role: 'user', content: 'write a poem about the moon' }];
            await h.request().post('/api/chat').send({ messages }).expect(200);
        } finally {
            Object.assign(config.ai, { baseUrl: '', apiKey: '', model: '' });
        }
        expect(seen).toHaveLength(1);
        expect(seen[0]).not.toContain('9123456780');
    });
});
