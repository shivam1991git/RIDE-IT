const express = require('express');
const { Booking } = require('../bookings/booking.model');
const { requireAuth } = require('../../core/middleware/auth.middleware');
const { validate, idParams } = require('../../core/middleware/request.middleware');
const payments = require('./stripe.service');
const { sendNotification, broadcastBookingUpdate } = require('../notifications/notification.service');
const { recordAudit } = require('../audit/audit.service');
const { asyncHandler, notFound, badRequest, conflict } = require('../../core/http');

const router = express.Router();

// Stripe says this exact fare, in rupees, has been paid.
const paysFor = (intent, booking) => intent.amount === Math.round(booking.totalAmount * 100) && intent.currency === 'inr';

async function markPaid(bookingId, intentId) {
    // Only an unpaid booking can become paid. Stripe may repeat an event, and a
    // repeat must not turn a refunded payment back into a paid one.
    const booking = await Booking.findOneAndUpdate(
        { _id: bookingId, 'payment.stripePaymentIntentId': intentId, 'payment.status': { $in: ['unpaid', 'pending', 'failed'] } },
        { $set: { 'payment.status': 'paid', 'payment.paidAt': new Date() } },
        { new: true },
    );
    if (booking && ['cancelled', 'expired'].includes(booking.status)) {
        // The money arrived after the trip was called off: send it back.
        await payments.refund(booking);
        await sendNotification({ recipient: booking.user, role: 'customer', type: 'payment.refund', title: 'Payment refunded', body: `Your ride was already ${booking.status}, so we are returning your ₹${booking.totalAmount}.`, booking });
        broadcastBookingUpdate(booking);
    } else if (booking) {
        await sendNotification({ recipient: booking.user, role: 'customer', type: 'payment.paid', title: 'Payment received', body: `₹${booking.totalAmount} paid by card.`, booking });
        broadcastBookingUpdate(booking);
    }
    return booking;
}

router.get('/payments/config', (req, res) => {
    res.json({ cardPayments: payments.cardPaymentsEnabled() });
});

router.post('/payments/bookings/:id/intent', requireAuth('customer'), validate({ params: idParams }), asyncHandler(async (req, res) => {
    const booking = await Booking.findOne({ _id: req.params.id, user: req.auth.id }).select('+payment.stripePaymentIntentId');
    if (!booking) throw notFound('Booking not found');
    if (booking.payment.method !== 'card') throw badRequest('This booking is set to cash payment');
    if (['paid', 'refunded', 'refund_pending'].includes(booking.payment.status)) throw conflict('This booking is already paid', 'already_paid');
    if (['cancelled', 'expired'].includes(booking.status)) throw badRequest('This booking is no longer active');

    // Amount always comes from the stored, server-computed fare.
    const intent = await payments.createIntent(booking);
    booking.payment.stripePaymentIntentId = intent.id;
    await booking.save();
    await recordAudit(req, 'payment.intent_created', 'booking', booking._id, { amount: booking.totalAmount });
    res.json({ clientSecret: intent.client_secret, amount: booking.totalAmount, currency: 'INR' });
}));

// Called after the browser confirms the payment. The status is fetched from
// Stripe itself; nothing the client says about the payment is trusted.
router.post('/payments/bookings/:id/sync', requireAuth('customer'), validate({ params: idParams }), asyncHandler(async (req, res) => {
    const booking = await Booking.findOne({ _id: req.params.id, user: req.auth.id }).select('+payment.stripePaymentIntentId');
    if (!booking) throw notFound('Booking not found');
    const intentId = booking.payment.stripePaymentIntentId;
    if (!intentId) throw badRequest('No card payment has been started for this booking');
    if (['paid', 'refunded', 'refund_pending'].includes(booking.payment.status)) return res.json({ status: booking.payment.status });

    const intent = await payments.retrieveIntent(intentId);
    if (intent.status === 'succeeded' && paysFor(intent, booking)) {
        await markPaid(booking._id, intentId);
        const { payment } = await Booking.findById(booking._id).select('payment').lean();
        return res.json({ status: payment.status });
    }
    return res.json({ status: intent.status === 'processing' ? 'processing' : 'pending' });
}));

// Mounted with express.raw() before the JSON parser (see app.js).
async function webhookHandler(req, res, next) {
    try {
        const event = payments.constructWebhookEvent(req.body, req.headers['stripe-signature']);
        const intent = event.data.object;
        const bookingId = intent.metadata?.bookingId;
        if (bookingId && event.type === 'payment_intent.succeeded') {
            const booking = await Booking.findById(bookingId).lean();
            if (booking && paysFor(intent, booking)) {
                await markPaid(bookingId, intent.id);
            }
        }
        if (bookingId && event.type === 'payment_intent.payment_failed') {
            await Booking.updateOne({ _id: bookingId, 'payment.stripePaymentIntentId': intent.id, 'payment.status': 'pending' }, { $set: { 'payment.status': 'failed' } });
        }
        res.json({ received: true });
    } catch (error) {
        if (error.type === 'StripeSignatureVerificationError') {
            return res.status(400).json({ error: { code: 'bad_signature', message: 'Invalid signature' } });
        }
        return next(error);
    }
}

module.exports = { router, webhookHandler };
