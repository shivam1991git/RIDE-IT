// Cancelling a booking under the rental cancellation policy. Used for one
// booking and, car by car, for a whole group.
const { transitionBooking } = require('./booking-lifecycle.service');
const rentals = require('../rentals/rental.service');
const { badRequest, conflict } = require('../../core/http');

async function cancelBooking(id, auth, { reason, refundPercent, confirmActive }) {
    const isAdmin = auth.role === 'admin';
    const settings = await rentals.getSettings();
    return transitionBooking(id, 'cancel', auth, {
        guard: async current => {
            if (current.type !== 'rental') return;
            if (isAdmin && (!reason || reason.length < 3)) throw badRequest('Give a reason for cancelling; the customer will see it');
            if (!isAdmin) {
                if (!['pending_approval', 'pending_driver', 'confirmed'].includes(current.status) || current.start <= new Date()) {
                    throw conflict('Your trip has already started or your chauffeur has arrived. Contact support to cancel.', 'too_late');
                }
            } else if (['arrived', 'in_progress'].includes(current.status) && !confirmActive) {
                throw conflict('This trip is under way. Confirm that you really want to cancel an active trip.', 'confirm_required');
            }
        },
        set: current => {
            const cancellation = { by: auth.role, reason, at: new Date() };
            if (current.type === 'rental' && current.rentalType) {
                const terms = rentals.getCancellationTerms(current, settings, { refundPercent: isAdmin ? (refundPercent ?? 100) : undefined });
                Object.assign(cancellation, { refundPercent: terms.refundPercent, charge: terms.charge });
            }
            return { cancellation };
        },
        note: reason,
    });
}

module.exports = { cancelBooking };
