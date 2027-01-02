// A customer's group booking: every car with its status, the combined price and
// payment, and the actions that apply to all cars at once.
import { useState } from 'react';
import { Link as RouterLink, useLocation, useParams } from 'react-router-dom';
import { useMutation, useQuery } from '@tanstack/react-query';
import {
  Alert, Box, Button, Card, CardActionArea, Container, Dialog, DialogActions, DialogContent, DialogTitle, Stack, TextField, Typography,
} from '@mui/material';
import CheckCircleRounded from '@mui/icons-material/CheckCircleRounded';
import CarImage from '../../shared/components/vehicles/CarImage';
import { CardSkeleton, FareBreakdown, LoadError, StatusChip } from '../../shared/components/ui';
import { get, post } from '../../shared/api/apiClient';
import { useRentalOptions } from '../../shared/api/useAppConfig';
import { ACTIVE_STATUSES, dateTime, money, RENTAL_TYPES, rentalRoute } from '../../shared/utils/format';
import { useRealtime } from '../../app/providers/RealtimeProvider';
import { useToast } from '../../app/providers/ToastProvider';
import { PayBalance, RescheduleDialog, Row, Section, useRefresh } from './RentalBookingDetails';

const CHANGEABLE = ['pending_approval', 'pending_driver', 'confirmed'];
const CLOSED = ['cancelled', 'rejected'];

function CancelAllDialog({ group, open, onClose }) {
  const [reason, setReason] = useState('');
  const toast = useToast();
  const refresh = useRefresh();
  const terms = useQuery({ queryKey: ['cancel-terms', 'group', group._id], queryFn: () => get(`/rentals/groups/${group._id}/cancel-terms`), enabled: open, staleTime: 0 });
  const t = terms.data?.terms;
  const cancel = useMutation({
    mutationFn: () => post(`/rentals/groups/${group._id}/cancel`, { reason: reason || undefined }),
    onSuccess: ({ cancelled, kept }) => {
      if (kept.length) toast.info(`${cancelled.length} cancelled. ${kept.join(', ')} could not be cancelled; contact support.`);
      else toast.success('All cars cancelled');
      onClose();
    },
    onError: error => toast.error(error.message),
    onSettled: refresh,
  });
  let summary = 'Checking the cancellation terms…';
  if (terms.error) summary = terms.error.message;
  else if (t) summary = t.paid ? `Cancellation charge ${money(t.charge)}; we will refund ${money(t.refund)} of the ${money(t.paid)} you paid for these cars.` : 'You have not paid anything, so there is nothing to pay.';
  return (
    <Dialog open={open} onClose={onClose} fullWidth maxWidth="xs">
      <DialogTitle>Cancel {t ? `${t.cars.length} car${t.cars.length > 1 ? 's' : ''}` : 'all cars'}?</DialogTitle>
      <DialogContent>
        <Alert severity={t?.charge > 0 ? 'warning' : 'info'} sx={{ mb: 2 }}>{summary}</Alert>
        {t && t.cars.length < group.activeCars && <Typography variant="body2" sx={{ mb: 2 }}>Cars whose trip has started stay booked. This cancels {t.cars.map(car => car.reference).join(', ')}.</Typography>}
        <TextField label="Reason (optional)" value={reason} onChange={e => setReason(e.target.value)} slotProps={{ htmlInput: { maxLength: 300 } }} fullWidth />
      </DialogContent>
      <DialogActions sx={{ px: 3, pb: 3 }}>
        <Button onClick={onClose}>Keep booking</Button>
        <Button color="error" variant="contained" onClick={() => cancel.mutate()} disabled={cancel.isPending || !t}>Cancel cars</Button>
      </DialogActions>
    </Dialog>
  );
}

function CarCard({ booking }) {
  const closed = CLOSED.includes(booking.status);
  return (
    <Card sx={{ opacity: closed ? 0.6 : 1 }}>
      <CardActionArea component={RouterLink} to={`/trips/${booking._id}`} sx={{ p: 2 }}>
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
          <Box sx={{ display: { xs: 'none', sm: 'block' } }}><CarImage car={booking.car} width={88} /></Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: 'wrap', rowGap: 0.5 }}>
              <Typography variant="subtitle1">{booking.car?.name}</Typography>
              <StatusChip status={booking.status} />
            </Stack>
            <Typography variant="body2" color="text.secondary">{booking.reference} · {booking.passengers} passenger{booking.passengers > 1 ? 's' : ''} · {dateTime(booking.start)}</Typography>
            <Typography variant="body2" color="text.secondary">{booking.driver ? `Chauffeur ${booking.driver.fullName} · ${booking.driver.phoneNumber}` : closed ? '' : 'Chauffeur not assigned yet'}</Typography>
            {booking.pin && booking.driver && ['confirmed', 'arrived'].includes(booking.status) && <Typography variant="body2">PIN for this car: <b>{booking.pin}</b></Typography>}
          </Box>
          <Typography variant="h6" sx={{ fontVariantNumeric: 'tabular-nums' }}>{money(booking.finalAmount ?? booking.totalAmount)}</Typography>
        </Stack>
      </CardActionArea>
    </Card>
  );
}

export default function GroupBookingPage() {
  const { id } = useParams();
  const location = useLocation();
  const { connected } = useRealtime();
  const { data: options } = useRentalOptions();
  const [dialog, setDialog] = useState(null);
  const query = useQuery({
    // Under ['bookings'], so a live update of any car refreshes it.
    queryKey: ['bookings', 'group', id],
    queryFn: () => get(`/rentals/groups/${id}`),
    refetchInterval: state => (state.state.data?.bookings.some(booking => ACTIVE_STATUSES.includes(booking.status)) ? (connected ? 30000 : 6000) : false),
  });
  if (query.isLoading) return <Container maxWidth="md" sx={{ py: 5 }}><CardSkeleton rows={4} height={110} /></Container>;
  if (!query.data) return <Container maxWidth="md" sx={{ py: 5 }}><LoadError error={query.error} onRetry={query.refetch} /></Container>;

  const { group, bookings } = query.data;
  const now = new Date();
  const open = bookings.filter(booking => !CLOSED.includes(booking.status));
  const [first] = open.length ? open : bookings;
  const changeable = bookings.filter(booking => CHANGEABLE.includes(booking.status) && new Date(booking.start) > now);
  const underWay = bookings.some(booking => ['arrived', 'in_progress'].includes(booking.status));
  // The same rule as for one car, for the car that leaves first.
  const earliest = Math.min(...changeable.map(booking => new Date(booking.start).getTime()));
  const until = new Date(earliest - (options?.policy?.rescheduleHours ?? 0) * 3600e3);
  const canMove = changeable.length > 1 && !underWay && until > now;
  const payable = group.balance > 0 && open.some(booking => booking.status !== 'pending_approval');

  return (
    <Container maxWidth="md" sx={{ py: { xs: 3, md: 5 } }}>
      <Stack spacing={2.5}>
        {location.state?.justBooked && first.status === 'pending_approval' && (
          <Alert icon={<CheckCircleRounded />} severity="success">Request {group.reference} received for {group.size} cars. We will confirm each car and chauffeur shortly.</Alert>
        )}
        <Box>
          <Typography variant="overline" color="primary">Group booking · {RENTAL_TYPES[first.rentalType]}</Typography>
          <Typography variant="h3" component="h1">{group.reference}</Typography>
        </Box>
        <Section title="Trip">
          <Row label="Route" value={rentalRoute(first)} />
          <Row label="Pickup" value={new Set(open.map(booking => booking.start)).size > 1 ? 'Different for each car, see below' : dateTime(first.start)} />
          <Row label="Cars" value={group.activeCars === group.size ? group.size : `${group.activeCars} of ${group.size} booked`} />
          <Row label="Passengers" value={group.passengers} />
        </Section>
        <Stack spacing={1.5}>
          {bookings.map(booking => <CarCard key={booking._id} booking={booking} />)}
        </Stack>
        <Section title="Price and payment">
          <FareBreakdown lines={open.map(booking => ({ label: `${booking.reference} · ${booking.car?.name}`, amount: booking.finalAmount ?? booking.totalAmount }))} total={group.totalAmount} />
          <Box sx={{ mt: 1.5 }}>
            <Row label="Paid so far" value={money(group.paid)} />
            <Row label="Balance due" value={money(group.balance)} />
            {group.refundDue > 0 && <Row label="Refund due to you" value={money(group.refundDue)} />}
          </Box>
          {payable && <PayBalance balance={group.balance} reference={group.reference} />}
          {group.balance > 0 && !payable && <Typography variant="caption" color="text.secondary">Nothing to pay until a car is confirmed.</Typography>}
        </Section>
        <Typography variant="body2" color="text.secondary">Open a car to see its bill, get its invoice, change only its time or cancel only that car.</Typography>
        <Stack direction={{ xs: 'column', sm: 'row' }} spacing={1.5}>
          {canMove && <Button variant="outlined" onClick={() => setDialog('reschedule')}>Change time for all cars</Button>}
          {changeable.length > 0 && <Button color="error" variant="outlined" onClick={() => setDialog('cancel')}>Cancel all cars</Button>}
          <Button component={RouterLink} to={`/support?booking=${first._id}`}>Get help</Button>
        </Stack>
      </Stack>
      <CancelAllDialog group={group} open={dialog === 'cancel'} onClose={() => setDialog(null)} />
      {dialog === 'reschedule' && <RescheduleDialog booking={changeable[0]} group={group} until={until} open onClose={() => setDialog(null)} />}
    </Container>
  );
}
