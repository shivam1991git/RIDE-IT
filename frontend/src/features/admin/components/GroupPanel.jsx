// The other cars of a group booking, with the actions that apply to all of them.
// Approving, assigning and closing stay per car, in the drawer around this.
import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Box, Button, MenuItem, Stack, TextField, Typography } from '@mui/material';
import { LoadError, StatusChip, TimeSuggestions } from '../../../shared/components/ui';
import { get, newRequestId, post } from '../../../shared/api/apiClient';
import { fromLocalInput, money, toLocalInput } from '../../../shared/utils/format';
import { useToast } from '../../../app/providers/ToastProvider';

const CHANGEABLE = ['pending_approval', 'pending_driver', 'confirmed'];

export default function GroupPanel({ booking, canOperate, onOpen }) {
  const { id, reference, size } = booking.group;
  const queryClient = useQueryClient();
  const toast = useToast();
  const [payment, setPayment] = useState({ kind: 'payment', amount: '', method: 'upi', reference: '', requestId: newRequestId() });
  const [start, setStart] = useState(toLocalInput(booking.start));
  const [reason, setReason] = useState('');
  const changePayment = patch => setPayment(current => ({ ...current, ...patch, requestId: newRequestId() }));
  // Under ['admin'], so every booking action and live update refreshes it.
  const { data, error, refetch } = useQuery({ queryKey: ['admin', 'group', id], queryFn: () => get(`/admin/groups/${id}`) });
  const action = useMutation({
    mutationFn: ({ path, body }) => post(`/admin/groups/${id}/${path}`, body),
    onSuccess: (result, { message }) => toast.success(result.kept?.length ? `${message}. Still booked: ${result.kept.join(', ')}` : message),
    onError: err => toast.error(err.message),
    onSettled: () => ['admin', 'admin-booking', 'candidates'].forEach(key => queryClient.invalidateQueries({ queryKey: [key] })),
  });
  if (!data) return error ? <LoadError error={error} onRetry={refetch} /> : null;
  const { group, bookings } = data;
  const changeable = bookings.filter(item => CHANGEABLE.includes(item.status)).length;
  const underWay = bookings.some(item => ['arrived', 'in_progress'].includes(item.status));
  const limit = payment.kind === 'refund' ? group.refundDue : group.balance;

  return (
    <Box sx={{ p: 2, borderRadius: 3, border: 1, borderColor: 'info.main' }}>
      <Typography variant="subtitle2" sx={{ mb: 1 }}>Group {reference}: {size} cars</Typography>
      <Stack spacing={0.5} sx={{ mb: 1.5 }}>
        {bookings.map(item => (
          <Stack key={item._id} direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', flexWrap: { xs: 'wrap', sm: 'nowrap' } }}>
            <Typography variant="body2" sx={{ flex: { xs: '1 0 100%', sm: 1 }, minWidth: 0, fontWeight: item._id === booking._id ? 700 : 400 }}>{item.reference} · {item.car?.name}</Typography>
            <StatusChip status={item.status} />
            <Button size="small" disabled={item._id === booking._id} onClick={() => onOpen(item._id)}>Open</Button>
          </Stack>
        ))}
      </Stack>
      <Typography variant="body2">All cars {money(group.totalAmount)} · paid {money(group.paid)} · balance {money(group.balance)}{group.refundDue > 0 ? ` · refund due ${money(group.refundDue)}` : ''}</Typography>
      {canOperate && (
        <Stack spacing={1.5} sx={{ mt: 2 }}>
          {(group.balance > 0 || group.refundDue > 0) && (
            <>
              <Typography variant="caption" color="text.secondary">One payment for the whole group. It is shared between the cars by what each still owes.</Typography>
              <Box sx={{ display: 'grid', gridTemplateColumns: { xs: '1fr 1fr', sm: '130px 1fr 100px' }, gap: 1 }}>
                <TextField select size="small" label="Group type" value={payment.kind} onChange={e => changePayment({ kind: e.target.value })}>
                  <MenuItem value="payment">Payment</MenuItem>
                  <MenuItem value="refund" disabled={!group.refundDue}>Refund</MenuItem>
                </TextField>
                <TextField size="small" type="number" label="Group amount ₹" value={payment.amount} onChange={e => changePayment({ amount: e.target.value })} helperText={`Up to ${money(limit)}`} />
                <TextField select size="small" label="Via" value={payment.method} onChange={e => changePayment({ method: e.target.value })}>
                  <MenuItem value="upi">UPI</MenuItem><MenuItem value="cash">Cash</MenuItem><MenuItem value="bank">Bank</MenuItem>
                </TextField>
              </Box>
              <TextField size="small" label="Group payment reference (optional)" value={payment.reference} onChange={e => changePayment({ reference: e.target.value })} slotProps={{ htmlInput: { maxLength: 60 } }} />
              <Button variant="outlined" disabled={!(Number(payment.amount) >= 1) || Number(payment.amount) > limit || action.isPending}
                onClick={() => action.mutate({
                  path: 'payments',
                  body: { kind: payment.kind, amount: Math.round(Number(payment.amount)), method: payment.method, reference: payment.reference || undefined, requestId: payment.requestId },
                  message: `Group ${payment.kind} recorded`,
                }, { onSuccess: () => changePayment({ kind: 'payment', amount: '', reference: '' }) })}>
                Record group {payment.kind}
              </Button>
            </>
          )}
          {changeable > 1 && !underWay && (
            <Stack direction="row" spacing={1}>
              <TextField size="small" type="datetime-local" label="New time for all cars" value={start} onChange={e => setStart(e.target.value)} slotProps={{ inputLabel: { shrink: true } }} sx={{ flex: 1 }} />
              <Button variant="outlined" disabled={!start || action.isPending} onClick={() => action.mutate({ path: 'reschedule', body: { start: fromLocalInput(start).toISOString() }, message: 'All cars moved' })}>Move all</Button>
            </Stack>
          )}
          {action.error?.details?.suggestions && <TimeSuggestions error={action.error} onPick={time => { setStart(toLocalInput(time)); action.reset(); }} />}
          {changeable > 0 && (
            <Stack direction="row" spacing={1}>
              <TextField size="small" label="Reason to cancel all cars" value={reason} onChange={e => setReason(e.target.value)} helperText="Returns everything paid. For a partial refund, cancel one car at a time." sx={{ flex: 1 }} slotProps={{ htmlInput: { maxLength: 300 } }} />
              <Button color="error" variant="outlined" sx={{ alignSelf: 'flex-start' }} disabled={reason.trim().length < 3 || action.isPending} onClick={() => action.mutate({ path: 'cancel', body: { reason }, message: 'Group cancelled' })}>Cancel all</Button>
            </Stack>
          )}
        </Stack>
      )}
    </Box>
  );
}
