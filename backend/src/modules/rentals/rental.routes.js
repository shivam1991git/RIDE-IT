// Customer side of chauffeur rentals: options, search with prices, booking
// requests, cancellation terms and rescheduling.
const express = require('express');
const crypto = require('crypto');
const mongoose = require('mongoose');
const { Booking } = require('../bookings/booking.model');
const Car = require('../fleet/car.model');
const { Admin, Driver } = require('../accounts/account.model');
const { requireAuth } = require('../../core/middleware/auth.middleware');
const { validate, limiter, idParams } = require('../../core/middleware/request.middleware');
const rentals = require('./rental.service');
const { getBookingForViewer } = require('../bookings/booking-viewer.service');
const { sendNotification, broadcastBookingUpdate } = require('../notifications/notification.service');
const { recordAudit } = require('../audit/audit.service');
const { emitToRoom } = require('../notifications/realtime.service');
const v = require('../../core/validation');
const { withLock, customerLock } = require('../../core/lock');
const { asyncHandler, badRequest, notFound, conflict } = require('../../core/http');

const router = express.Router();
const { z } = v;

const searchLimiter = limiter({ windowMs: 60 * 1000, limit: 40, message: 'Too many searches. Please wait a moment.' });
const MAX_PENDING_REQUESTS = 5;

const objectIdString = label => z.string().regex(/^[a-f\d]{24}$/i, `Invalid ${label}`);
const optionalText = max => z.string().trim().max(max).optional().or(z.literal('').transform(() => undefined));

const tripFields = {
    rentalType: z.enum(Object.keys(rentals.RENTAL_TYPE_LABELS), { error: 'Choose a rental type' }),
    packageKey: z.string().max(20).optional(),
    pickup: v.place.optional(),
    drop: v.place.optional(),
    destinationKey: z.string().max(30).optional(),
    airportDirection: z.enum(['to_airport', 'from_airport']).optional(),
    start: v.isoDate('Pickup time'),
    returnAt: v.isoDate('Return time').optional(),
    passengers: z.number({ error: 'Number of passengers is required' }).int().min(1, 'At least 1 passenger').max(60, 'At most 60 passengers'),
};

const searchBody = z.object(tripFields).refine(body => body.pickup || (body.rentalType === 'airport' && body.airportDirection === 'from_airport'), {
    message: 'Pickup address is required',
    path: ['pickup'],
});

const bookBody = z.object({
    ...tripFields,
    carId: objectIdString('car'),
    instructions: optionalText(500),
    paymentMethod: z.enum(['cash', 'upi']).default('cash'),
    // The total the customer saw. Only compared with our own price, never used as it.
    expectedTotal: z.number().optional(),
}).refine(body => body.pickup || (body.rentalType === 'airport' && body.airportDirection === 'from_airport'), {
    message: 'Pickup address is required',
    path: ['pickup'],
});

// ---------- Public catalogue ----------

router.get('/rentals/options', asyncHandler(async (req, res) => {
    const [settings, rates] = await Promise.all([rentals.getSettings(), rentals.getActiveRates()]);
    const priceOf = kind => rate => Math.min(...rate.packages
        .filter(item => rentals.PACKAGES.find(pkg => pkg.key === item.key)?.kind === kind)
        .map(item => item.price));
    const classes = Object.values(rates).map(rate => ({
        vehicleClass: rate.vehicleClass,
        label: rate.label,
        fromPrice: Math.min(...rate.packages.map(item => item.price)),
        hourlyFrom: priceOf('hourly')(rate),
        fullDayFrom: priceOf('full_day')(rate),
        airportFare: rate.airport.fare,
        perKm: rate.outstation.perKm,
    }));
    res.json({
        types: Object.entries(rentals.RENTAL_TYPE_LABELS).map(([key, label]) => ({ key, label })),
        packages: rentals.PACKAGES.map(pkg => ({ ...pkg, label: rentals.packageLabel(pkg) })),
        destinations: rentals.DESTINATIONS,
        airport: rentals.AIRPORT,
        classes,
        policy: {
            minLeadHours: settings.minLeadHours,
            maxAdvanceDays: settings.maxAdvanceDays,
            maxCars: rentals.MAX_GROUP_CARS,
            rescheduleHours: settings.rescheduleHours,
            gstPercent: settings.gstPercent,
            cancellation: settings.cancellation,
            exclusions: settings.exclusions,
        },
        contact: { upiId: settings.upiId, supportPhone: settings.supportPhone, supportEmail: settings.supportEmail },
    });
}));

/**
 * Plans the trip and prices every car for it. Cars that cannot take the trip
 * are still listed (greyed out) with a customer-friendly reason.
 */
router.post('/rentals/search', searchLimiter, validate({ body: searchBody }), asyncHandler(async (req, res) => {
    const settings = await rentals.getSettings();
    const trip = await rentals.planTrip(req.body, settings);
    const [rates, cars] = await Promise.all([
        rentals.getActiveRates(),
        Car.find({ active: true }).populate('owner', 'active').lean(),
    ]);
    const priced = cars.filter(car => rates[car.category || 'sedan']);
    const busy = await rentals.findBusyIds('car', priced.map(car => car._id), trip.start, trip.blockEnd);

    const results = priced.map(car => {
        const fare = rentals.priceTrip(trip, rates[car.category || 'sedan'], settings);
        let busyReason = null;
        if (rentals.getCarComplianceIssue(car, trip.blockEnd)) busyReason = 'Not available for these dates';
        else if (busy.has(car._id.toString())) busyReason = 'Already booked at this time';
        const reason = car.capacity < trip.passengers ? `Seats ${car.capacity}` : busyReason;
        const { owner, documents, ...publicCar } = car;
        // A car too small for everyone can still be one of several cars (`free`).
        return { car: publicCar, available: !reason, reason, free: !busyReason, busyReason, fare };
    }).sort((a, b) => Number(b.available) - Number(a.available) || a.fare.total - b.fare.total);

    res.json({ trip: publicTrip(trip), cars: results });
}));

function publicTrip(trip) {
    return {
        rentalType: trip.rentalType,
        label: rentals.RENTAL_TYPE_LABELS[trip.rentalType],
        start: trip.start,
        end: trip.end,
        totalHours: trip.totalHours,
        pickup: trip.pickup,
        drop: trip.drop,
        destination: trip.destination,
        distanceKm: trip.distanceKm,
        durationMin: trip.durationMin,
        days: trip.days,
        nights: trip.nights,
        package: trip.package ? { ...trip.package, label: rentals.packageLabel(trip.package) } : undefined,
        passengers: trip.passengers,
    };
}

// ---------- Booking requests ----------

async function notifyOperations(booking, title, body) {
    const admins = await Admin.find({ status: 'active', adminRole: { $in: ['super', 'operations', null] } }).select('_id').lean();
    await Promise.all(admins.map(admin => sendNotification({ recipient: admin._id, role: 'admin', type: 'booking.request', title, body, booking })));
    emitToRoom('admins', 'booking:update', { id: booking._id.toString(), status: booking.status, type: booking.type });
}

// Stops accidental double submissions and one customer holding cars twice for the
// same time. Several cars for one trip are requested together, as a group.
async function assertNoOverlappingTrip(userId, start, end, movingBooking) {
    const overlap = await Booking.findOne({
        ...(movingBooking ? rentals.otherTripsOf(movingBooking) : { user: userId }),
        type: 'rental',
        status: { $in: rentals.OPEN_STATUSES },
        start: { $lt: end },
        end: { $gt: start },
    }).select('reference').lean();
    if (overlap) throw conflict(`You already have a booking${overlap.reference ? ` (${overlap.reference})` : ''} at this time. Cancel it first or choose another time.`, 'duplicate_booking');
}

router.post('/rentals', requireAuth('customer'), searchLimiter, validate({ body: bookBody }), asyncHandler(async (req, res) => {
    const settings = await rentals.getSettings();
    const trip = await rentals.planTrip(req.body, settings);
    const car = await Car.findOne({ _id: req.body.carId, active: true }).lean();
    if (!car) throw notFound('This car is no longer available');
    const rate = (await rentals.getActiveRates())[car.category || 'sedan'];
    if (!rate) throw conflict('This car type is not available right now', 'unavailable');
    if (car.capacity < trip.passengers) throw badRequest(`${car.name} seats ${car.capacity}. Choose a bigger car for ${trip.passengers} passengers.`);
    if (rentals.getCarComplianceIssue(car, trip.blockEnd)) throw conflict('This car is not available for these dates. Please choose another car.', 'unavailable');

    // One at a time per customer: the checks inside read the customer's other
    // bookings, so two requests at once would not see each other.
    const booking = await withLock(customerLock(req.auth.id), () => createRental(req, { settings, trip, car, rate }));

    await notifyOperations(booking, `New request ${booking.reference}`, `${rentals.RENTAL_TYPE_LABELS[booking.rentalType]} · ${car.name} · ${rentals.formatDateTime(booking.start)}`);
    await recordAudit(req, 'booking.create', 'booking', booking._id, { type: 'rental', rentalType: booking.rentalType, car: car._id, total: booking.totalAmount });
    res.status(201).json({ booking: await getBookingForViewer(booking._id, req.auth) });
}));

async function assertCanRequest(userId, trip) {
    await assertNoOverlappingTrip(userId, trip.start, trip.end);
    const pending = await Booking.countDocuments({ user: userId, type: 'rental', status: 'pending_approval' });
    if (pending >= MAX_PENDING_REQUESTS) throw conflict(`You have ${pending} requests waiting for confirmation. Please wait for them to be confirmed first.`, 'too_many_pending');
}

// A new request for one car, ready to save.
function rentalRecord(req, { _id, reference, trip, car, price, passengers = trip.passengers, group }) {
    return {
        _id,
        type: 'rental',
        reference,
        group,
        user: req.auth.id,
        status: 'pending_approval',
        rentalType: trip.rentalType,
        packageKey: trip.package?.key,
        airportDirection: trip.airportDirection,
        car: car._id,
        pickup: trip.pickup,
        drop: trip.drop,
        destination: trip.destination,
        start: trip.start,
        end: trip.end,
        blockEnd: trip.blockEnd,
        totalHours: trip.totalHours,
        distanceKm: trip.distanceKm,
        durationMin: trip.durationMin,
        passengers,
        instructions: req.body.instructions,
        driverRequired: true,
        rates: price.rates,
        totalAmount: price.total,
        fareBreakdown: price.breakdown,
        payment: { method: req.body.paymentMethod, status: 'unpaid', paid: 0, refunded: 0, due: price.total, refundDue: 0 },
        pin: crypto.randomInt(0, 10000).toString().padStart(4, '0'),
        timeline: [{ status: 'pending_approval', by: 'customer' }],
    };
}

// Checks the customer's other bookings, holds the car and saves the request.
async function createRental(req, { settings, trip, car, rate }) {
    await assertCanRequest(req.auth.id, trip);

    const price = rentals.priceTrip(trip, rate, settings);
    if (req.body.expectedTotal !== undefined && req.body.expectedTotal !== price.total) {
        throw conflict(`The price of this trip is now ₹${price.total}. Please review it before booking.`, 'price_changed');
    }
    const bookingId = new mongoose.Types.ObjectId();
    if (!(await rentals.reserveSlot('car', car._id, bookingId, trip.start, trip.blockEnd))) {
        throw conflict('Someone just booked this car for part of that time. Please choose another car.', 'slot_taken');
    }

    try {
        return await Booking.create(rentalRecord(req, { _id: bookingId, reference: await rentals.nextBookingReference(), trip, car, price }));
    } catch (error) {
        await rentals.releaseSlot('car', car._id, bookingId);
        throw error;
    }
}

async function findCustomerRental(id, auth) {
    const booking = await Booking.findOne({ _id: id, user: auth.id, type: 'rental' }).lean();
    if (!booking) throw notFound('Booking not found');
    return booking;
}

// What cancelling right now would cost, shown before the customer confirms.
router.get('/rentals/:id/cancel-terms', requireAuth('customer'), validate({ params: idParams }), asyncHandler(async (req, res) => {
    const booking = await findCustomerRental(req.params.id, req.auth);
    if (!['pending_approval', 'pending_driver', 'confirmed'].includes(booking.status)) {
        throw conflict('This booking can no longer be cancelled online. Contact support.', 'too_late');
    }
    res.json({ terms: rentals.getCancellationTerms(booking, await rentals.getSettings()) });
}));

// The new time itself is the problem, so another time can solve it.
const TIME_NOT_AVAILABLE = ['slot_taken', 'driver_busy', 'driver_not_compliant', 'unavailable', 'duplicate_booking'];

/** Changes the pickup time, or refuses and suggests the nearest times that are free. */
function reschedule(bookingId, newStart, auth, settings) {
    return withSuggestions({ newStart, auth, settings, load: () => Booking.find({ _id: bookingId }).lean() }, () => movePickup(bookingId, newStart, auth, settings));
}

// Runs a change of pickup time; `load` gives the bookings to suggest times for.
async function withSuggestions({ newStart, auth, settings, load }, move) {
    try {
        // Customers may not hold two trips at once, so their changes run one by one.
        return await (auth.role === 'customer' ? withLock(customerLock(auth.id), move) : move());
    } catch (error) {
        if (TIME_NOT_AVAILABLE.includes(error.code)) {
            const byCustomer = auth.role === 'customer';
            const now = Date.now();
            error.details = {
                suggestions: await rentals.findNearestStarts(await load(), newStart, {
                    // Five spare minutes, so a suggestion does not expire while it is being read.
                    from: now + (byCustomer ? settings.minLeadHours * rentals.HOUR : 0) + 5 * 60 * 1000,
                    to: now + settings.maxAdvanceDays * 24 * rentals.HOUR,
                    checkCustomer: byCustomer,
                }),
            };
        }
        throw error;
    }
}

/**
 * Moves the pickup time (same duration). Car and driver availability are
 * re-checked atomically; if either is busy nothing changes.
 */
async function movePickup(bookingId, newStart, auth, settings) {
    const booking = await Booking.findById(bookingId).lean();
    if (!booking || booking.type !== 'rental') throw notFound('Booking not found');
    if (auth.role === 'customer' && booking.user.toString() !== auth.id) throw notFound('Booking not found');
    const move = await checkMove(booking, newStart, auth, settings);
    await holdMove(move);
    const updated = await saveMove(move, auth);
    if (!updated) {
        await releaseMove(move);
        throw conflict('This booking was just updated by someone else. Please refresh.', 'stale');
    }
    const body = `New pickup: ${rentals.formatDateTime(newStart)}`;
    if (auth.role !== 'customer') await sendNotification({ recipient: booking.user, role: 'customer', type: 'booking.rescheduled', title: `${booking.reference}: pickup time changed`, body, booking: updated });
    await tellDriverAboutMove(updated);
    if (auth.role === 'customer') await notifyOperations(updated, `${booking.reference} rescheduled by customer`, body);
    broadcastBookingUpdate(updated);
    return updated;
}

async function tellDriverAboutMove(booking) {
    if (!booking.driver) return;
    await sendNotification({ recipient: booking.driver, role: 'driver', type: 'booking.rescheduled', title: `${booking.reference}: pickup time changed`, body: `New pickup: ${rentals.formatDateTime(booking.start)}. Please acknowledge the trip again.`, booking });
}

// Everything that can refuse a new pickup time, except the availability locks.
async function checkMove(booking, newStart, auth, settings) {
    if (!rentals.CHANGEABLE_STATUSES.includes(booking.status)) throw conflict('This trip has already started and cannot be rescheduled', 'invalid_state');
    const now = Date.now();
    const byCustomer = auth.role === 'customer';
    // By now the chauffeur may be waiting.
    if (byCustomer && new Date(booking.start).getTime() <= now) throw conflict('Your pickup time has passed. Contact support to change this trip.', 'too_late');
    if (byCustomer && new Date(booking.start).getTime() - now < settings.rescheduleHours * rentals.HOUR) {
        throw conflict(`The pickup time can be changed only until ${settings.rescheduleHours} hours before pickup. Contact support for help.`, 'too_late');
    }
    const minLead = byCustomer ? settings.minLeadHours * rentals.HOUR : 0;
    if (newStart.getTime() < now + minLead) {
        throw badRequest(auth.role === 'customer' ? `New pickup must be at least ${settings.minLeadHours} hours from now` : 'New pickup must be in the future');
    }
    if (newStart.getTime() > now + settings.maxAdvanceDays * 24 * rentals.HOUR) throw badRequest(`You can book up to ${settings.maxAdvanceDays} days ahead`);
    const shift = newStart.getTime() - new Date(booking.start).getTime();
    if (shift === 0) throw badRequest('That is already the pickup time');
    const end = new Date(new Date(booking.end).getTime() + shift);
    const blockEnd = new Date(new Date(booking.blockEnd || booking.end).getTime() + shift);

    if (byCustomer) await assertNoOverlappingTrip(auth.id, newStart, end, booking);

    const car = await Car.findById(booking.car).lean();
    if (!car || rentals.getCarComplianceIssue(car, blockEnd)) throw conflict('Your car is not available at this time.', 'unavailable');
    if (booking.driver) {
        const driver = await Driver.findById(booking.driver).lean();
        const issue = driver ? rentals.getDriverComplianceIssue(driver, blockEnd) : 'Driver not found';
        if (issue) {
            throw conflict(byCustomer
                ? 'Your chauffeur is not available at this time.'
                : `The assigned chauffeur cannot do the new time: ${issue}. Change the chauffeur first.`, 'driver_not_compliant');
        }
    }
    // Otherwise a customer could move a trip to next month and then cancel it free.
    const { refundPercent } = rentals.getCancellationTerms(booking, settings);
    return { booking, newStart, end, blockEnd, refundCap: byCustomer && refundPercent < 100 ? refundPercent : undefined };
}

// Moves the car and driver reservations to the new time, or refuses and leaves them as they were.
async function holdMove({ booking, newStart, blockEnd }) {
    if (!(await rentals.moveSlot('car', booking.car, booking._id, newStart, blockEnd))) {
        throw conflict('The car is not available at this time. It is already booked.', 'slot_taken');
    }
    if (booking.driver && !(await rentals.moveSlot('driver', booking.driver, booking._id, newStart, blockEnd))) {
        await rentals.moveSlot('car', booking.car, booking._id, booking.start, booking.blockEnd || booking.end);
        throw conflict('The chauffeur is not available at this time.', 'driver_busy');
    }
}

async function releaseMove({ booking }) {
    await rentals.moveSlot('car', booking.car, booking._id, booking.start, booking.blockEnd || booking.end);
    if (booking.driver) await rentals.moveSlot('driver', booking.driver, booking._id, booking.start, booking.blockEnd || booking.end);
}

// Saves the new time, or returns null if the booking changed in the meantime.
async function saveMove({ booking, newStart, end, blockEnd, refundCap }, auth) {
    return Booking.findOneAndUpdate(
        { _id: booking._id, status: booking.status, start: booking.start },
        {
            $set: { start: newStart, end, blockEnd, ...(refundCap !== undefined ? { rescheduleRefundCap: refundCap } : {}) },
            // The chauffeur agreed to the old time, not this one.
            $unset: { 'assignment.acknowledgedAt': 1 },
            $push: { timeline: { status: booking.status, by: auth.role, note: `Rescheduled to ${rentals.formatDateTime(newStart)}` } },
        },
        { new: true },
    );
}

router.post('/rentals/:id/reschedule', requireAuth('customer'), validate({
    params: idParams,
    body: z.object({ start: v.isoDate('New pickup time') }),
}), asyncHandler(async (req, res) => {
    const updated = await reschedule(req.params.id, req.body.start, req.auth, await rentals.getSettings());
    await recordAudit(req, 'booking.reschedule', 'booking', updated._id, { start: updated.start });
    res.json({ booking: await getBookingForViewer(updated._id, req.auth) });
}));

module.exports = {
    router,
    reschedule,
    notifyOperations,
    // Shared with group bookings (rental-group.service).
    searchLimiter,
    tripFields,
    optionalText,
    objectIdString,
    publicTrip,
    assertCanRequest,
    rentalRecord,
    withSuggestions,
    checkMove,
    holdMove,
    releaseMove,
    saveMove,
    tellDriverAboutMove,
};
