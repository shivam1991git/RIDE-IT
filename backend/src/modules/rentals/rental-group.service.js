// Several cars in one request (a group trip). Every car is a normal booking with
// its own chauffeur, PIN, bill and payments; here they are booked, viewed,
// cancelled, moved and paid for together.
const mongoose = require('mongoose');
const { Booking } = require('../bookings/booking.model');
const Car = require('../fleet/car.model');
const { Payment } = require('../payments/payment.model');
const rentals = require('./rental.service');
const requests = require('./rental.routes');
const { cancelBooking } = require('../bookings/booking-cancellation.service');
const { getBookingForViewer } = require('../bookings/booking-viewer.service');
const { sendNotification, broadcastBookingUpdate } = require('../notifications/notification.service');
const { withLock, withLocks, customerLock, moneyLock } = require('../../core/lock');
const { badRequest, notFound, conflict, HttpError } = require('../../core/http');

const CLOSED = ['cancelled', 'rejected'];
const isClosed = booking => CLOSED.includes(booking.status);
const netPaid = booking => (booking.payment?.paid || 0) - (booking.payment?.refunded || 0);
const balanceOf = booking => (isClosed(booking) ? 0 : Math.max(0, (booking.payment?.due ?? booking.totalAmount) - netPaid(booking)));
const refundDueOf = booking => booking.payment?.refundDue || 0;
const sum = (items, value) => items.reduce((total, item) => total + value(item), 0);

// The cars of a group in order; customers only ever find their own.
async function loadGroup(groupId, auth) {
    const bookings = await Booking.find({
        'group.id': groupId,
        ...(auth.role === 'customer' ? { user: auth.id } : {}),
    }).sort({ 'group.position': 1 }).lean();
    if (!bookings.length) throw notFound('Booking not found');
    return bookings;
}

// Totals are always added up from the cars, so they cannot drift from them.
function summarizeGroup(bookings) {
    const open = bookings.filter(booking => !isClosed(booking));
    return {
        _id: bookings[0].group.id,
        reference: bookings[0].group.reference,
        size: bookings[0].group.size,
        activeCars: open.length,
        passengers: sum(open, booking => booking.passengers || 0),
        totalAmount: sum(open, booking => booking.finalAmount ?? booking.totalAmount),
        paid: sum(bookings, netPaid),
        balance: sum(bookings, balanceOf),
        refundDue: sum(bookings, refundDueOf),
    };
}

async function getGroupForViewer(groupId, auth) {
    const bookings = await loadGroup(groupId, auth);
    return {
        group: summarizeGroup(bookings),
        bookings: await Promise.all(bookings.map(booking => getBookingForViewer(booking._id, auth))),
    };
}

// ---------- Booking ----------

const names = cars => cars.map(car => car.name).join(', ');

/**
 * Books all chosen cars, or none. Returns `{ bookings, created }`; `created` is
 * false when this exact request was already saved and is only being repeated.
 */
async function createGroup(req) {
    const { carIds, requestId, expectedTotal } = req.body;
    const settings = await rentals.getSettings();
    const trip = await rentals.planTrip(req.body, settings);
    const [found, rates] = await Promise.all([Car.find({ _id: { $in: carIds }, active: true }).lean(), rentals.getActiveRates()]);
    // In the order the customer chose them.
    const cars = carIds.map(id => found.find(car => car._id.equals(id)));
    if (cars.includes(undefined)) throw notFound('One of these cars is no longer available');

    return withLock(customerLock(req.auth.id), async () => {
        const earlier = requestId ? await Booking.find({ 'group.id': requestId }).sort({ 'group.position': 1 }).lean() : [];
        if (earlier.length) {
            if (earlier[0].user.toString() !== req.auth.id) throw conflict('Please refresh the page and try again.', 'duplicate_request');
            return { bookings: earlier, created: false };
        }

        const unusable = cars.filter(car => !rates[car.category || 'sedan'] || rentals.getCarComplianceIssue(car, trip.blockEnd));
        if (unusable.length) throw carsTaken(unusable, 'not available for these dates');
        const seats = rentals.seatPassengers(trip.passengers, cars.map(car => car.capacity));
        if (!seats) throw badRequest(`These cars seat ${sum(cars, car => car.capacity)} in total. Choose more or bigger cars for ${trip.passengers} passengers.`);
        await requests.assertCanRequest(req.auth.id, trip);
        const prices = cars.map(car => rentals.priceTrip(trip, rates[car.category || 'sedan'], settings));
        const total = sum(prices, price => price.total);
        if (expectedTotal !== undefined && expectedTotal !== total) {
            throw conflict(`The price of these cars is now ₹${total}. Please review it before booking.`, 'price_changed');
        }

        const ids = cars.map(() => new mongoose.Types.ObjectId());
        const release = () => Promise.all(cars.map((car, i) => rentals.releaseSlot('car', car._id, ids[i])));
        try {
            // Same order for everyone: of two requests for the same cars, one gets all of them.
            const order = cars.map((car, i) => i).sort((a, b) => (String(cars[a]._id) < String(cars[b]._id) ? -1 : 1));
            for (const i of order) {
                if (!(await rentals.reserveSlot('car', cars[i]._id, ids[i], trip.start, trip.blockEnd))) {
                    // Let go of our own holds first, so only other people's bookings count as busy.
                    await release();
                    const busy = await rentals.findBusyIds('car', carIds, trip.start, trip.blockEnd);
                    const taken = cars.filter(car => busy.has(car._id.toString()));
                    throw carsTaken(taken.length ? taken : [cars[i]], 'just booked by someone else');
                }
            }
            const reference = await rentals.nextBookingReference();
            const groupId = new mongoose.Types.ObjectId(requestId);
            const records = cars.map((car, i) => requests.rentalRecord(req, {
                _id: ids[i],
                reference: `${reference}-${i + 1}`,
                group: { id: groupId, reference, size: cars.length, position: i + 1 },
                trip,
                car,
                price: prices[i],
                passengers: seats[i],
            }));
            return { bookings: await Booking.insertMany(records), created: true };
        } catch (error) {
            // All or nothing: remove whatever was saved before freeing the cars.
            await Booking.deleteMany({ _id: { $in: ids } });
            await release();
            throw error;
        }
    });
}

function carsTaken(cars, why) {
    const error = conflict(`${names(cars)} ${cars.length > 1 ? 'are' : 'is'} ${why}. Nothing was booked. Please choose another car.`, 'slot_taken');
    error.details = { unavailableCars: cars.map(car => car._id) };
    return error;
}

// ---------- Cancelling ----------

const canCancel = (booking, now = new Date()) => rentals.CHANGEABLE_STATUSES.includes(booking.status) && new Date(booking.start) > now;

// What cancelling every car that can still be cancelled would cost.
async function getGroupCancellationTerms(groupId, auth) {
    const bookings = (await loadGroup(groupId, auth)).filter(booking => canCancel(booking));
    if (!bookings.length) throw conflict('These cars can no longer be cancelled online. Contact support.', 'too_late');
    const settings = await rentals.getSettings();
    const cars = bookings.map(booking => ({ booking: booking._id, reference: booking.reference, ...rentals.getCancellationTerms(booking, settings) }));
    return { cars, paid: sum(cars, car => car.paid), charge: sum(cars, car => car.charge), refund: sum(cars, car => car.refund) };
}

/**
 * Cancels every car that has not been reached by its chauffeur yet. A trip that
 * is under way stays; it is reported back instead of blocking the others.
 */
async function cancelGroup(groupId, auth, body) {
    const bookings = await loadGroup(groupId, auth);
    const cancelled = [];
    const allowed = booking => (auth.role === 'customer' ? canCancel(booking) : rentals.CHANGEABLE_STATUSES.includes(booking.status));
    const kept = bookings.filter(booking => rentals.OPEN_STATUSES.includes(booking.status) && !allowed(booking)).map(booking => booking.reference);
    for (const booking of bookings.filter(allowed)) {
        try {
            cancelled.push(await cancelBooking(booking._id, auth, body));
        } catch (error) {
            // Started or already cancelled in the meantime; the rest still count.
            if (!(error instanceof HttpError) || error.status !== 409) throw error;
            kept.push(booking.reference);
        }
    }
    if (!cancelled.length) throw conflict('None of these cars can be cancelled any more. Contact support for help.', 'too_late');
    if (auth.role === 'customer') {
        await requests.notifyOperations(cancelled[0], `${bookings[0].group.reference}: ${cancelled.length} car${cancelled.length > 1 ? 's' : ''} cancelled by customer`, body.reason || 'No reason given');
    }
    return { cancelled: cancelled.map(booking => booking.reference), kept };
}

// ---------- Changing the pickup time ----------

/** Moves every open car of the group to one new pickup time, or none of them. */
async function rescheduleGroup(groupId, newStart, auth, settings) {
    const load = async () => (await loadGroup(groupId, auth)).filter(booking => rentals.OPEN_STATUSES.includes(booking.status));
    return requests.withSuggestions({ newStart, auth, settings, load }, async () => {
        const bookings = await load();
        if (!bookings.length) throw conflict('There is no open trip in this booking to move', 'invalid_state');
        const toMove = bookings.filter(booking => new Date(booking.start).getTime() !== newStart.getTime());
        if (!toMove.length) throw badRequest('That is already the pickup time');
        // Cars already at the new time are not moved, but they must still be changeable.
        const started = bookings.find(booking => !rentals.CHANGEABLE_STATUSES.includes(booking.status));
        if (started) throw conflict(`${started.reference} has already started. Change the other cars one by one.`, 'invalid_state');

        const moves = [];
        for (const booking of toMove) moves.push(await requests.checkMove(booking, newStart, auth, settings));
        const held = [];
        const saved = [];
        try {
            for (const move of moves) {
                await requests.holdMove(move).catch(error => {
                    if (error instanceof HttpError) error.message = `${move.booking.reference}: ${error.message} No car was moved.`;
                    throw error;
                });
                held.push(move);
            }
            for (const move of moves) {
                const updated = await requests.saveMove(move, auth);
                if (!updated) throw conflict('This booking was just updated by someone else. Please refresh.', 'stale');
                saved.push({ move, updated });
            }
        } catch (error) {
            for (const { move } of saved) await undoMove(move, auth);
            // A car whose trip went on meanwhile keeps its reservation in step with its booking.
            for (const move of held) await requests.releaseMove(move);
            throw error;
        }

        const { reference } = bookings[0].group;
        const body = `New pickup for ${saved.length} cars: ${rentals.formatDateTime(newStart)}`;
        if (auth.role === 'customer') await requests.notifyOperations(saved[0].updated, `${reference} rescheduled by customer`, body);
        else await sendNotification({ recipient: bookings[0].user, role: 'customer', type: 'booking.rescheduled', title: `${reference}: pickup time changed`, body, booking: saved[0].updated });
        for (const { updated } of saved) {
            await requests.tellDriverAboutMove(updated);
            broadcastBookingUpdate(updated);
        }
    });
}

// Puts a booking back after another car of the group could not be moved.
async function undoMove({ booking, newStart }, auth) {
    const acknowledgedAt = booking.assignment?.acknowledgedAt;
    const cap = booking.rescheduleRefundCap;
    await Booking.updateOne({ _id: booking._id, start: newStart }, {
        $set: {
            start: booking.start,
            end: booking.end,
            blockEnd: booking.blockEnd,
            ...(acknowledgedAt ? { 'assignment.acknowledgedAt': acknowledgedAt } : {}),
            ...(cap !== undefined ? { rescheduleRefundCap: cap } : {}),
        },
        ...(cap === undefined ? { $unset: { rescheduleRefundCap: 1 } } : {}),
        $push: { timeline: { status: booking.status, by: auth.role, note: 'Time change undone: another car could not be moved' } },
    });
}

// ---------- Payments ----------

/**
 * Records one payment for the whole group, shared between the cars in proportion
 * to what each still owes (or, for a refund, is owed). Saved as one record per
 * car, so every car's bill, refund and invoice stay correct on their own.
 * `requestId` makes a repeated request (double click, lost reply) count once.
 */
async function recordGroupPayment(groupId, auth, { kind, amount, method, reference, note, requestId }, recorderName) {
    const ids = (await loadGroup(groupId, auth)).map(booking => booking._id);
    return withLocks(ids.map(moneyLock), async () => {
        const bookings = await loadGroup(groupId, auth);
        const earlier = await Payment.find({ groupPayment: requestId }).lean();
        if (earlier.length) {
            const same = earlier.every(item => item.kind === kind && item.method === method && ids.some(id => id.equals(item.booking))) && sum(earlier, item => item.amount) === amount;
            if (!same) throw conflict('This payment form was already used. Refresh the page and try again.', 'duplicate_request');
            return;
        }
        const limits = bookings.map(kind === 'refund' ? refundDueOf : balanceOf);
        const limit = sum(limits, value => value);
        if (amount > limit) {
            throw badRequest(kind === 'refund'
                ? `The refund due for this group is ₹${limit}. To return more, record it on one car.`
                : `The balance of this group is ₹${limit}. To record more, use one car.`);
        }
        const shares = rentals.splitAmount(amount, limits);
        const records = bookings.map((booking, i) => ({
            booking: booking._id,
            groupPayment: requestId,
            kind,
            amount: shares[i],
            method,
            reference,
            note: note || `Part of ₹${amount} for ${booking.group.reference}`,
            recordedBy: { id: auth.id, role: auth.role, name: recorderName },
        })).filter(record => record.amount > 0);
        try {
            await Payment.insertMany(records);
        } catch (error) {
            await Payment.deleteMany({ groupPayment: requestId });
            throw error;
        } finally {
            for (const id of ids) await rentals.syncPaymentSummary(id);
        }
        const [first] = bookings;
        const summary = summarizeGroup(await loadGroup(groupId, auth));
        await sendNotification({
            recipient: first.user,
            role: 'customer',
            type: `payment.${kind}`,
            title: `${first.group.reference}: ${kind === 'refund' ? `refund of ₹${amount}` : `payment of ₹${amount} received`}`,
            body: `For your ${first.group.size} cars. Paid so far ₹${summary.paid}.${summary.balance ? ` Balance due ₹${summary.balance}.` : ''}`,
            booking: first,
        });
        bookings.forEach(broadcastBookingUpdate);
    });
}

module.exports = { createGroup, getGroupForViewer, getGroupCancellationTerms, cancelGroup, rescheduleGroup, recordGroupPayment, summarizeGroup };
