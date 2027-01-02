// Customer side of group bookings: several cars in one request.
const express = require('express');
const rentals = require('./rental.service');
const groups = require('./rental-group.service');
const { notifyOperations, searchLimiter, tripFields, optionalText, objectIdString } = require('./rental.routes');
const { requireAuth } = require('../../core/middleware/auth.middleware');
const { validate, idParams } = require('../../core/middleware/request.middleware');
const { recordAudit } = require('../audit/audit.service');
const v = require('../../core/validation');
const { asyncHandler } = require('../../core/http');

const router = express.Router();
const { z } = v;

const groupBody = z.object({
    ...tripFields,
    carIds: z.array(objectIdString('car').transform(id => id.toLowerCase()))
        .min(2, 'Choose at least 2 cars')
        .max(rentals.MAX_GROUP_CARS, `You can book up to ${rentals.MAX_GROUP_CARS} cars together. Contact support for more.`)
        .refine(ids => new Set(ids).size === ids.length, 'The same car was chosen twice'),
    instructions: optionalText(500),
    paymentMethod: z.enum(['cash', 'upi']).default('cash'),
    // The total the customer saw for all cars. Only compared with our own price.
    expectedTotal: z.number().optional(),
    // Made once by the page, so a repeated request does not book the cars twice.
    requestId: objectIdString('request id').optional(),
}).refine(body => body.pickup || (body.rentalType === 'airport' && body.airportDirection === 'from_airport'), {
    message: 'Pickup address is required',
    path: ['pickup'],
});

router.post('/rentals/groups', requireAuth('customer'), searchLimiter, validate({ body: groupBody }), asyncHandler(async (req, res) => {
    const { bookings, created } = await groups.createGroup(req);
    const [first] = bookings;
    if (created) {
        await notifyOperations(first, `New request ${first.group.reference}: ${bookings.length} cars`, `${rentals.RENTAL_TYPE_LABELS[first.rentalType]} · ${rentals.formatDateTime(first.start)}. Each car needs its own approval.`);
        await recordAudit(req, 'booking.create_group', 'booking', first._id, { group: first.group.reference, bookings: bookings.map(booking => booking.reference), total: bookings.reduce((sum, booking) => sum + booking.totalAmount, 0) });
    }
    res.status(created ? 201 : 200).json(await groups.getGroupForViewer(first.group.id, req.auth));
}));

router.get('/rentals/groups/:id', requireAuth('customer'), validate({ params: idParams }), asyncHandler(async (req, res) => {
    res.json(await groups.getGroupForViewer(req.params.id, req.auth));
}));

router.get('/rentals/groups/:id/cancel-terms', requireAuth('customer'), validate({ params: idParams }), asyncHandler(async (req, res) => {
    res.json({ terms: await groups.getGroupCancellationTerms(req.params.id, req.auth) });
}));

router.post('/rentals/groups/:id/cancel', requireAuth('customer'), validate({
    params: idParams,
    body: z.object({ reason: optionalText(300) }),
}), asyncHandler(async (req, res) => {
    const result = await groups.cancelGroup(req.params.id, req.auth, req.body);
    res.json({ ...result, ...(await groups.getGroupForViewer(req.params.id, req.auth)) });
}));

router.post('/rentals/groups/:id/reschedule', requireAuth('customer'), validate({
    params: idParams,
    body: z.object({ start: v.isoDate('New pickup time') }),
}), asyncHandler(async (req, res) => {
    await groups.rescheduleGroup(req.params.id, req.body.start, req.auth, await rentals.getSettings());
    const view = await groups.getGroupForViewer(req.params.id, req.auth);
    await recordAudit(req, 'booking.reschedule_group', 'booking', view.bookings[0]._id, { group: view.group.reference, start: req.body.start });
    res.json(view);
}));

module.exports = { router };
