// Trip Guard: looks at every open trip and finds the ones that will go wrong
// unless someone acts (car in the workshop, suspended driver, driver late, the
// previous trip running over). Operations sees them on the dashboard and is
// alerted once per critical problem, before the customer is left waiting.
const { Booking } = require('../bookings/booking.model');
const rentals = require('./rental.service');
const { notifyOperations } = require('./rental.routes');

const { HOUR } = rentals;
const MINUTE = 60 * 1000;
const MAX_TRIPS = 500;
const RANK = { critical: 0, warning: 1 };

// Critical when pickup is closer than `criticalHours`, otherwise a warning.
const urgency = (hoursToPickup, criticalHours) => (hoursToPickup <= criticalHours ? 'critical' : 'warning');

function duration(ms) {
    const minutes = Math.max(1, Math.round(ms / MINUTE));
    return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// When a trip that is under way will really free its car and driver.
function expectedFreeAt(booking, now) {
    const turnaround = new Date(booking.blockEnd || booking.end) - new Date(booking.end);
    return new Date(Math.max(now.getTime(), new Date(booking.end).getTime()) + turnaround);
}

/**
 * Problems of one trip. `running` are the trips under way right now; they are
 * used to see whether this trip's car or driver will be back in time.
 */
function inspectTrip(booking, running, now) {
    const issues = [];
    const add = (code, severity, title, action) => issues.push({ code, severity, title, action });
    const { status, car, driver } = booking;
    const start = new Date(booking.start);
    const until = new Date(booking.blockEnd || booking.end);
    const hours = (start - now) / HOUR;

    if (booking.sosAt && ['arrived', 'in_progress'].includes(status)) {
        add('sos', 'critical', 'SOS raised on this trip', 'Call the customer now');
    }

    if (status === 'pending_approval' && hours <= 12) {
        add('approval_pending', urgency(hours, 3), `Not approved yet, pickup in ${duration(start - now)}`, 'Approve or reject the request');
    }

    if (['pending_approval', 'confirmed'].includes(status)) {
        const carIssue = car ? rentals.getCarComplianceIssue(car, until) : 'No car is assigned';
        if (carIssue) add('car_blocked', urgency(hours, 24), carIssue, 'Swap the car');

        const late = running.find(trip => !trip._id.equals(booking._id)
            && (trip.car?._id.equals(car?._id) || trip.driver?._id.equals(driver?._id))
            && expectedFreeAt(trip, now) > start);
        if (late) {
            const both = late.car?._id.equals(car?._id) ? 'The car' : 'The chauffeur';
            add('previous_trip_late', 'critical', `${both} is still on ${late.reference}, which is running late`, 'Assign another car or chauffeur');
        }
    }

    if (status === 'confirmed') {
        if (!driver) {
            add('no_driver', urgency(hours, 12), 'No chauffeur is assigned', 'Assign a chauffeur');
        } else {
            const driverIssue = rentals.getDriverComplianceIssue(driver, until);
            if (driverIssue) add('driver_blocked', urgency(hours, 24), `${driver.fullName}: ${driverIssue}`, 'Change the chauffeur');
            if (now - start > 10 * MINUTE) {
                add('driver_late', 'critical', `Chauffeur has not arrived, ${duration(now - start)} after pickup time`, 'Call the chauffeur or send another');
            } else if (!booking.assignment?.acknowledgedAt && hours <= 24) {
                add('not_acknowledged', urgency(hours, 3), `${driver.fullName} has not acknowledged the trip`, 'Call the chauffeur');
            }
        }
    }

    if (status === 'arrived' && now - start > 45 * MINUTE) {
        add('customer_waiting', 'warning', `Chauffeur is waiting, trip not started ${duration(now - start)} after pickup time`, 'Call the customer');
    }

    const overrun = now - new Date(booking.end);
    if (status === 'in_progress' && overrun > 30 * MINUTE) {
        add('overdue', overrun > 3 * HOUR ? 'critical' : 'warning', `Trip is ${duration(overrun)} past its planned end`, 'Check with the chauffeur, or close the trip with its real end time');
    }

    return issues.sort((a, b) => RANK[a.severity] - RANK[b.severity]);
}

async function findTripsAtRisk(now) {
    const trips = await Booking.find({ type: 'rental', rentalType: { $exists: true }, status: { $in: rentals.OPEN_STATUSES } })
        .sort({ start: 1 })
        .limit(MAX_TRIPS)
        .populate('car', 'name registrationNumber active maintenance documents')
        .populate('driver', 'fullName phoneNumber status licenseExpiry policeVerification')
        .populate('user', 'fullName phoneNumber')
        .lean();
    const running = trips.filter(trip => trip.status === 'in_progress');
    return trips
        .map(booking => ({ booking, issues: inspectTrip(booking, running, now) }))
        .filter(row => row.issues.length)
        .sort((a, b) => RANK[a.issues[0].severity] - RANK[b.issues[0].severity] || new Date(a.booking.start) - new Date(b.booking.start));
}

// What the dashboard shows: only the fields needed to recognise and fix the trip.
async function listTripRisks(now = new Date()) {
    return (await findTripsAtRisk(now)).map(({ booking, issues }) => ({
        _id: booking._id,
        reference: booking.reference,
        status: booking.status,
        rentalType: booking.rentalType,
        start: booking.start,
        customer: booking.user && { fullName: booking.user.fullName, phoneNumber: booking.user.phoneNumber },
        driver: booking.driver && { fullName: booking.driver.fullName, phoneNumber: booking.driver.phoneNumber },
        car: booking.car && { name: booking.car.name, registrationNumber: booking.car.registrationNumber },
        severity: issues[0].severity,
        issues,
    }));
}

/**
 * Tells operations about each new critical problem. The alert key is stored on
 * the booking in the same atomic update that claims it, so neither the next
 * sweep nor a second server sends it again. A new driver, car or pickup time
 * makes a new key, because that is a new situation.
 */
async function sendTripGuardAlerts(now = new Date()) {
    let sent = 0;
    for (const { booking, issues } of await findTripsAtRisk(now)) {
        // SOS already alerts every admin the moment it is raised.
        for (const issue of issues.filter(item => item.severity === 'critical' && item.code !== 'sos')) {
            const key = [issue.code, new Date(booking.start).getTime(), booking.car?._id, booking.driver?._id].join(':');
            const claimed = await Booking.updateOne(
                { _id: booking._id, guardAlerts: { $ne: key } },
                { $push: { guardAlerts: { $each: [key], $slice: -20 } } },
                { timestamps: false },
            );
            if (!claimed.modifiedCount) continue;
            await notifyOperations(booking, `${booking.reference} at risk`, `${issue.title}. ${issue.action}. Pickup ${rentals.formatDateTime(booking.start)}.`);
            sent += 1;
        }
    }
    return sent;
}

module.exports = { inspectTrip, listTripRisks, sendTripGuardAlerts };
