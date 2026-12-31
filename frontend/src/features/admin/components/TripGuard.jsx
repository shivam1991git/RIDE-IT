// Trip Guard: open trips that will go wrong unless someone acts. The server
// finds them (trip-guard.service.js) and also alerts operations; this shows them.
import { Link as RouterLink } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Alert, Box, Button, Card, Chip, Stack, Typography } from '@mui/material';
import ShieldRounded from '@mui/icons-material/ShieldRounded';
import { get } from '../../../shared/api/apiClient';
import { dateTime, RENTAL_TYPES } from '../../../shared/utils/format';

export function useTripRisks() {
  const { data } = useQuery({ queryKey: ['admin', 'trip-guard'], queryFn: () => get('/admin/trip-guard'), refetchInterval: 60000 });
  return data?.items;
}

const tone = severity => (severity === 'critical' ? 'error' : 'warning');

// The problems of one booking, for its detail drawer.
export function TripIssues({ bookingId }) {
  const issues = useTripRisks()?.find(item => item._id === bookingId)?.issues || [];
  return issues.map(issue => (
    <Alert key={issue.code} severity={tone(issue.severity)}><b>{issue.title}.</b> {issue.action}.</Alert>
  ));
}

const MAX_SHOWN = 6;

export default function TripGuard() {
  const items = useTripRisks();
  if (!items) return null;
  if (!items.length) {
    return <Alert severity="success" icon={<ShieldRounded />} sx={{ mb: 3 }}>Trip Guard: every open trip is on track.</Alert>;
  }
  return (
    <Card component="section" aria-label="Trip Guard" sx={{ p: { xs: 2, sm: 2.5 }, mb: 3 }}>
      <Stack direction="row" spacing={1} sx={{ alignItems: 'center' }}>
        <ShieldRounded color={tone(items[0].severity)} />
        <Typography variant="h6">Trip Guard</Typography>
        <Chip size="small" color={tone(items[0].severity)} label={`${items.length} at risk`} />
      </Stack>
      <Typography variant="caption" color="text.secondary">Trips that will go wrong unless someone acts. Checked every minute.</Typography>
      <Stack spacing={1.25} sx={{ mt: 1.5 }}>
        {items.slice(0, MAX_SHOWN).map(item => (
          <Stack
            key={item._id}
            direction={{ xs: 'column', sm: 'row' }}
            spacing={1.5}
            sx={{ p: 1.5, borderRadius: 3, bgcolor: 'action.hover', borderLeft: 4, borderColor: `${tone(item.severity)}.main`, alignItems: { sm: 'center' } }}
          >
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography variant="subtitle2">{item.reference} · {RENTAL_TYPES[item.rentalType]} · {dateTime(item.start)}</Typography>
              {item.issues.map(issue => (
                <Typography key={issue.code} variant="body2">
                  {issue.title}. <Typography component="span" variant="body2" color="text.secondary">{issue.action}.</Typography>
                </Typography>
              ))}
            </Box>
            <Stack direction="row" spacing={1} sx={{ flexShrink: 0 }}>
              {item.driver?.phoneNumber && <Button size="small" component="a" href={`tel:${item.driver.phoneNumber}`}>Call chauffeur</Button>}
              <Button size="small" variant="contained" component={RouterLink} to={`/admin/bookings?open=${item._id}`}>Fix</Button>
            </Stack>
          </Stack>
        ))}
        {items.length > MAX_SHOWN && <Typography variant="caption" color="text.secondary">and {items.length - MAX_SHOWN} more, less urgent</Typography>}
      </Stack>
    </Card>
  );
}
