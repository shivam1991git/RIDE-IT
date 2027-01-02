// The assistant's chauffeur-rental skills: live price quotes and answers about
// the signed-in person's own trips. Everything here comes from the pricing
// engine or the database, never from an AI model. Understands simple Hinglish.
const { Booking } = require('../bookings/booking.model');
const geo = require('../geo/geo.service');
const rentals = require('../rentals/rental.service');

const { HOUR } = rentals;
const DAY = 24 * HOUR;
const rupees = amount => `₹${Math.round(amount).toLocaleString('en-IN')}`;

// ---------- Live quotes ----------

// Extra names people use for a destination; the first word of its name always works.
const ALIASES = {
    prayagraj: ['allahabad', 'sangam'],
    vindhyachal: ['mirzapur', 'vindhyavasini'],
    ayodhya: ['ram mandir', 'faizabad'],
    bodh_gaya: ['bodhgaya', 'bodh gaya', 'gaya'],
};
const PRICE_WORDS = /\b(fares?|prices?|pricing|costs?|charges?|rates?|quote|estimate|how much|kitna|kitne|kitni|kiraya|kharcha|paise|paisa|daam)\b/;
const TRAVEL_WORDS = /\b(cab|taxi|car|gaadi|gadi|trip|go|going|travel|jana|jaana|book|drop|pickup|pick up)\b/;
const NOT_A_QUOTE = /\b(cancel\w*|refund\w*|polic(y|ies)|extra|gst)\b/;
const CLASS_WORDS = [['hatchback', /\b(hatchback|swift|small car|choti)\b/], ['sedan', /\b(sedan|dzire|city)\b/], ['suv', /\b(suv|creta)\b/], ['muv', /\b(muv|innova|ertiga|[67] ?seater|badi)\b/]];

const has = (text, words) => words.some(word => new RegExp(`\\b${word}\\b`).test(text));

function findDestination(text) {
    return rentals.DESTINATIONS.find(item => has(text, [item.name.toLowerCase().split(/[\s(]/)[0], ...(ALIASES[item.key] || [])]));
}

// The smallest package that covers the hours asked for.
function findPackage(text) {
    if (/\b(full ?day|whole day|pura din|poora din)\b/.test(text)) return rentals.PACKAGES.find(pkg => pkg.key === '8h80');
    const hours = Number(text.match(/\b(\d{1,2}) ?(h|hrs?|hours?|ghant[ae])\b/)?.[1]);
    return hours ? rentals.PACKAGES.find(pkg => pkg.hours >= hours) : undefined;
}

// What trip a message describes, or null. Class and round trip may come alone,
// as a follow-up ("and for an SUV?").
function readTrip(text) {
    const destination = findDestination(text);
    const airport = /\b(airport|babatpur|flight)\b/.test(text);
    const pkg = findPackage(text);
    if (destination) {
        const round = /\b(round|return|both ways|and back|aana jaana|aane jaane|wapas|vapas)\b/.test(text) || Boolean(readDays(text));
        const days = readDays(text) || 1;
        return { type: round ? 'outstation_round' : 'outstation_oneway', destination, days };
    }
    if (airport) return { type: 'airport', direction: /\b(from (the )?airport|airport se|pick ?up|arriv\w*|landing)\b/.test(text) ? 'from_airport' : 'to_airport' };
    if (pkg) return { type: pkg.kind, pkg };
    return null;
}

const readDays = text => Number(text.match(/\b(\d) ?(days?|din)\b/)?.[1]) || undefined;
const readClass = text => CLASS_WORDS.find(([, pattern]) => pattern.test(text))?.[0];

// Tomorrow at 9 am in India, or later when the settings need more notice.
function sampleStart(settings, now) {
    const start = new Date(rentals.startOfIstDay(now).getTime() + DAY + 9 * HOUR);
    while (start.getTime() < now.getTime() + (settings.minLeadHours + 1) * HOUR) start.setTime(start.getTime() + DAY);
    return start;
}

async function planSample(trip, settings, now) {
    const { tag, ...centre } = geo.LANDMARKS.find(place => place.tag === 'station');
    const start = sampleStart(settings, now);
    const input = { rentalType: trip.type, start, passengers: 1, pickup: centre, packageKey: trip.pkg?.key, destinationKey: trip.destination?.key };
    if (trip.type === 'airport') Object.assign(input, { airportDirection: trip.direction, drop: centre });
    if (trip.type !== 'outstation_round') return rentals.planTrip(input, settings, now);
    // Back by 9 pm on the last day; far cities may need more days than asked.
    let lastError;
    for (let days = Math.max(1, trip.days); days <= 7; days += 1) {
        try {
            return await rentals.planTrip({ ...input, returnAt: new Date(start.getTime() + (days - 1) * DAY + 12 * HOUR) }, settings, now);
        } catch (error) {
            lastError = error;
        }
    }
    throw lastError;
}

function describeTrip(trip, plan) {
    if (trip.type === 'outstation_oneway') return `Varanasi to ${trip.destination.name}, one way (about ${Math.round(plan.distanceKm)} km)`;
    if (trip.type === 'outstation_round') return `Varanasi to ${trip.destination.name} and back, ${plan.days} day${plan.days > 1 ? 's' : ''}`;
    if (trip.type === 'airport') return trip.direction === 'from_airport' ? 'Pickup from Varanasi airport' : 'Drop at Varanasi airport';
    return `${rentals.RENTAL_TYPE_LABELS[trip.type]}, ${rentals.packageLabel(trip.pkg)}`;
}

function bookingLink(trip) {
    const params = new URLSearchParams({ type: trip.type });
    if (trip.destination) params.set('destination', trip.destination.key);
    if (trip.pkg) params.set('package', trip.pkg.key);
    if (trip.direction) params.set('direction', trip.direction);
    return `/rentals?${params}`;
}

async function quoteAnswer(text, earlier, now) {
    if (NOT_A_QUOTE.test(text)) return null;
    let trip = readTrip(text);
    let vehicleClass = readClass(text);
    if (trip && !PRICE_WORDS.test(text) && !(trip.destination && TRAVEL_WORDS.test(text))) trip = null;
    if (!trip) {
        // "And for an SUV?" or "round trip for 2 days?" right after a quote. What
        // the follow-up leaves out (car class, days) stays as it was.
        const days = readDays(text);
        const round = Boolean(days) || /\b(round trip|return|wapas|vapas|aana jaana)\b/.test(text);
        const previous = text.split(' ').length <= 8 && (vehicleClass || round) ? earlier.map(readTrip).filter(Boolean).pop() : null;
        if (!previous) return null;
        trip = round && previous.destination ? { ...previous, type: 'outstation_round', days: days || previous.days } : previous;
        vehicleClass ||= earlier.map(readClass).filter(Boolean).pop();
    }

    const [settings, rates] = await Promise.all([rentals.getSettings(), rentals.getActiveRates()]);
    const plan = await planSample(trip, settings, now);
    const rows = Object.values(rates)
        .filter(rate => !vehicleClass || rate.vehicleClass === vehicleClass)
        .map(rate => ({ label: rate.label, total: rentals.priceTrip(plan, rate, settings).total }))
        .sort((a, b) => a.total - b.total);
    if (!rows.length) return null;
    return {
        intent: 'quote',
        source: 'live',
        reply: `${describeTrip(trip, plan)}, with chauffeur, fuel and GST:\n${rows.map(row => `• ${row.label}: ${rupees(row.total)}`).join('\n')}\n\nWorked out now from today's rates for a pickup in central Varanasi at 9 am. Your exact price depends on your address and time, and is shown before you book.`,
        actions: [{ type: 'link', label: 'Book this trip', to: bookingLink(trip) }],
    };
}

// ---------- The customer's own trip ----------

const MINE = /\b(my|mine|i|me|mera|meri|mere|mujhe|main)\b/;
const QUESTIONS = {
    balance: /\b(balance|due|baaki|baki|bakaya|owe|paid|pay kiya|remaining)\b|\bhow much\b.*\bpay\b|\bkitna\b.*\b(dena|paisa)\b/,
    driver: /\b(driver|chauffeur)\b/,
    cancel: /\b(cancel\w*|refund)\b/,
};

function findQuestion(text) {
    // Rules ("what is the cancellation policy?") are for the knowledge base.
    if (/\b(polic(y|ies)|become|join|work|verif\w*|apply)\b/.test(text)) return null;
    const reference = text.match(/\bbk ?-?(\d{4,}(?:-\d)?)\b/)?.[1];
    const mine = MINE.test(text);
    const howTo = /\b(how (do|can|to|should)|kaise)\b/.test(text);
    if (QUESTIONS.cancel.test(text)) {
        const specific = reference || /\b(my|mera|meri|mere)\b/.test(text) || /\bif i cancel\b/.test(text);
        return specific ? { kind: 'cancel', reference } : null;
    }
    if (howTo) return null;
    if (QUESTIONS.balance.test(text) && (mine || reference || /\b(baaki|baki|bakaya|balance)\b/.test(text))) return { kind: 'balance', reference };
    if (QUESTIONS.driver.test(text) && (mine || reference || /\b(kahan|kaun|kab|where|who|number|phone|contact)\b/.test(text))) return { kind: 'driver', reference };
    return reference ? { kind: 'status', reference } : null;
}

async function findTrip(auth, { kind, reference }) {
    const filter = { user: auth.id, type: 'rental', rentalType: { $exists: true } };
    const load = query => query.populate('car', 'name registrationNumber').populate('driver', 'fullName phoneNumber').lean();
    // The owner is part of the query, so another customer's reference finds nothing.
    // BK1050 finds the first car of a group; BK1050-2 finds that car.
    if (reference) return load(Booking.findOne({ ...filter, $or: [{ reference: `BK${reference}` }, { 'group.reference': `BK${reference}` }] }).sort({ 'group.position': 1 }));
    const next = await load(Booking.findOne({ ...filter, status: { $in: rentals.OPEN_STATUSES } }).sort({ start: 1 }));
    if (next || kind !== 'balance') return next;
    return load(Booking.findOne({ ...filter, status: 'completed' }).sort({ start: -1 }));
}

const isFinished = booking => ['completed', 'cancelled', 'rejected'].includes(booking.status);

function balanceText(booking) {
    const { paid = 0, refunded = 0, refundDue = 0, due = booking.totalAmount } = booking.payment || {};
    const net = paid - refunded;
    if (refundDue > 0) return `We owe you a refund of ${rupees(refundDue)}. Our team sends it to your UPI or bank account.`;
    if (['cancelled', 'rejected'].includes(booking.status)) return 'This booking is closed and there is nothing to pay.';
    const balance = Math.max(0, due - net);
    if (!balance) return `It is fully paid (${rupees(net)}).`;
    return `Total ${rupees(due)}, paid ${rupees(net)}, balance ${rupees(balance)}.${booking.status === 'completed' ? '' : ' Tolls, parking and extra km or hours, if any, are added at the end.'}`;
}

function driverText(booking) {
    if (isFinished(booking)) return `This trip is ${booking.status}.`;
    if (!booking.driver) return 'A chauffeur is not assigned yet. We will notify you as soon as one is.';
    const { fullName, phoneNumber } = booking.driver;
    const arrived = booking.status === 'arrived' ? ' and has arrived at your pickup' : '';
    return `Your chauffeur is ${fullName}, phone ${phoneNumber}${arrived}.${booking.car ? ` Car: ${booking.car.name}, ${booking.car.registrationNumber}.` : ''}`;
}

function cancelText(booking, settings) {
    if (isFinished(booking)) return `This booking is already ${booking.status}.`;
    if (!rentals.CHANGEABLE_STATUSES.includes(booking.status) || new Date(booking.start) <= new Date()) return 'This trip can no longer be cancelled online. Please contact support.';
    const terms = rentals.getCancellationTerms(booking, settings);
    if (terms.rule === 'not_confirmed') return 'It is not confirmed yet, so cancelling now is free.';
    if (!terms.paid) return 'You have not paid anything, so cancelling now costs you nothing.';
    return `If you cancel now you get a ${terms.refundPercent}% refund under our policy: ${rupees(terms.refund)} back of the ${rupees(terms.paid)} you paid (charge ${rupees(terms.charge)}). I have not cancelled anything; you can do that on the booking page.`;
}

const STATUS_WORDS = { pending_approval: 'waiting for our confirmation', pending_driver: 'waiting for a chauffeur', confirmed: 'confirmed', arrived: 'ready: your chauffeur has arrived', in_progress: 'under way', completed: 'completed', cancelled: 'cancelled', rejected: 'not confirmed by our team' };

async function tripAnswer(text, auth) {
    const question = findQuestion(text);
    if (!question) return null;
    if (!auth) {
        return { intent: 'my_trip', source: 'rules', reply: 'Sign in and I can answer that from your own booking.', actions: [{ type: 'link', label: 'Sign in', to: '/login' }] };
    }
    if (auth.role !== 'customer') return null;
    const booking = await findTrip(auth, question);
    if (!booking) {
        return {
            intent: 'my_trip',
            source: 'verified',
            reply: question.reference ? `I cannot find BK${question.reference} in your bookings.` : 'You have no upcoming trip right now.',
            actions: [{ type: 'link', label: 'Open my bookings', to: '/trips' }],
        };
    }
    const details = {
        balance: () => balanceText(booking),
        driver: () => driverText(booking),
        cancel: async () => cancelText(booking, await rentals.getSettings()),
        status: () => `It is ${STATUS_WORDS[booking.status]}.`,
    };
    return {
        intent: 'my_trip',
        source: 'verified',
        reply: `${booking.reference} (${rentals.RENTAL_TYPE_LABELS[booking.rentalType]}, ${rentals.formatDateTime(booking.start)}): ${await details[question.kind]()}`,
        actions: [{ type: 'link', label: 'Open booking', to: `/trips/${booking._id}` }],
    };
}

// ---------- Chauffeurs ----------

async function dutyAnswer(text, auth) {
    if (auth?.role !== 'driver' || !/\b(next|agli|agla|my|meri|mera|today|aaj|kal|upcoming)\b.*\b(trips?|dut(y|ies)|jobs?|assignments?|bookings?|pickups?)\b/.test(text)) return null;
    const next = await Booking.findOne({ driver: auth.id, type: 'rental', status: { $in: ['confirmed', 'arrived', 'in_progress'] } })
        .sort({ start: 1 }).populate('car', 'name registrationNumber').lean();
    if (!next) return { intent: 'my_duty', source: 'verified', reply: 'You have no assigned trips right now.', actions: [{ type: 'link', label: 'Open dashboard', to: '/driver' }] };
    const acknowledge = next.status === 'confirmed' && !next.assignment?.acknowledgedAt ? ' Please open it and acknowledge.' : '';
    return {
        intent: 'my_duty',
        source: 'verified',
        reply: `Your next trip is ${next.reference}: ${rentals.RENTAL_TYPE_LABELS[next.rentalType] || 'Rental'}, pickup ${rentals.formatDateTime(next.start)} at ${next.pickup?.name || 'the address on the booking'}. Car: ${next.car?.name} ${next.car?.registrationNumber || ''}.${acknowledge}`,
        actions: [{ type: 'link', label: 'Open trip', to: `/driver/jobs/${next._id}` }],
    };
}

/** Answers a rental question from live data, or null to let the knowledge base try. */
async function answer({ messages, auth }, now = new Date()) {
    const clean = value => value.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim();
    const mine = messages.filter(message => message.role === 'user').map(message => clean(message.content));
    const text = mine.pop();
    return (await dutyAnswer(text, auth)) || (await tripAnswer(text, auth)) || quoteAnswer(text, mine, now);
}

module.exports = { answer };
