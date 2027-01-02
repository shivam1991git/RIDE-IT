import { useState } from 'react';
import { Link as RouterLink } from 'react-router-dom';
import { useInfiniteQuery } from '@tanstack/react-query';
import { Box, Button, Card, CardActionArea, Container, Stack, Tab, Tabs, ToggleButton, ToggleButtonGroup, Typography } from '@mui/material';
import ReceiptLongRounded from '@mui/icons-material/ReceiptLongRounded';
import { CardSkeleton, EmptyState, LoadError, PageHeader, RouteLine, StatusChip } from '../../shared/components/ui';
import VehicleArt from '../../shared/components/vehicles/VehicleArt';
import CarImage from '../../shared/components/vehicles/CarImage';
import { get } from '../../shared/api/apiClient';
import VerifyEmailNotice from '../account/VerifyEmailNotice';
import { useAppConfig } from '../../shared/api/useAppConfig';
import { dateTime, friendlyDateTime, money, RENTAL_TYPES, rentalRoute } from '../../shared/utils/format';

function TripCard({ booking }) {
  const rental = booking.type === 'rental';
  const amount = booking.status === 'completed' ? (booking.finalAmount ?? booking.totalAmount) : booking.totalAmount;
  return (
    <Card>
      <CardActionArea component={RouterLink} to={`/trips/${booking._id}`} sx={{ p: 2.5 }}>
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
          <Box sx={{ color: 'text.primary', display: { xs: 'none', sm: 'block' } }}>
            {rental ? <CarImage car={booking.car} width={88} /> : <VehicleArt kind={booking.category} width={88} />}
          </Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Stack direction="row" spacing={1} sx={{ alignItems: 'center', mb: 1, flexWrap: 'wrap', rowGap: 0.5 }}>
              <Typography variant="caption" color="text.secondary">
                {booking.status === 'scheduled' ? `Pickup ${friendlyDateTime(booking.scheduledFor)}` : rental ? friendlyDateTime(booking.start) : dateTime(booking.createdAt)}
              </Typography>
              <StatusChip status={booking.status} />
            </Stack>
            {rental ? (
              <>
                <Typography variant="subtitle1" noWrap>{booking.reference ? `${booking.reference} · ` : ''}{RENTAL_TYPES[booking.rentalType] || `${booking.car?.name} rental`}</Typography>
                <Typography variant="body2" color="text.secondary" noWrap>{rentalRoute(booking) || `${booking.totalHours} h`}{booking.car?.name ? ` · ${booking.car.name}` : ''}</Typography>
              </>
            ) : <RouteLine pickup={booking.pickup} drop={booking.drop} stops={booking.stops || []} dense />}
          </Box>
          <Typography variant="h6" sx={{ fontVariantNumeric: 'tabular-nums' }}>{money(amount)}</Typography>
        </Stack>
      </CardActionArea>
    </Card>
  );
}

// Cars booked together show as one card. It adds up the cars loaded in this tab.
function GroupCard({ bookings }) {
  const [first] = bookings;
  const { group } = first;
  const statuses = [...new Set(bookings.map(booking => booking.status))];
  return (
    <Card>
      <CardActionArea component={RouterLink} to={`/trips/group/${group.id}`} sx={{ p: 2.5 }}>
        <Stack direction="row" spacing={2} sx={{ alignItems: 'center' }}>
          <Box sx={{ display: { xs: 'none', sm: 'block' } }}><CarImage car={first.car} width={88} /></Box>
          <Box sx={{ flex: 1, minWidth: 0 }}>
            <Stack direction="row" spacing={1} useFlexGap sx={{ alignItems: 'center', mb: 1, flexWrap: 'wrap', rowGap: 0.5 }}>
              <Typography variant="caption" color="text.secondary">{friendlyDateTime(first.start)}</Typography>
              {statuses.map(status => <StatusChip key={status} status={status} />)}
            </Stack>
            <Typography variant="subtitle1" noWrap>{group.reference} · {bookings.length < group.size ? `${bookings.length} of ${group.size}` : group.size} cars · {RENTAL_TYPES[first.rentalType]}</Typography>
            <Typography variant="body2" color="text.secondary" noWrap>{rentalRoute(first)} · {bookings.map(booking => booking.car?.name).join(', ')}</Typography>
          </Box>
          <Typography variant="h6" sx={{ fontVariantNumeric: 'tabular-nums' }}>{money(bookings.reduce((sum, booking) => sum + (booking.finalAmount ?? booking.totalAmount), 0))}</Typography>
        </Stack>
      </CardActionArea>
    </Card>
  );
}

// One entry per trip: a list of one booking, or all loaded cars of a group.
function byTrip(items) {
  const trips = new Map();
  for (const booking of items) {
    const key = booking.group?.id || booking._id;
    trips.set(key, [...(trips.get(key) || []), booking]);
  }
  return [...trips.values()].map(cars => cars.sort((a, b) => (a.group?.position || 0) - (b.group?.position || 0)));
}

export default function MyBookingsPage() {
  const { ridesEnabled } = useAppConfig();
  const [scope, setScope] = useState('active');
  const [type, setType] = useState('all');
  const effectiveType = ridesEnabled ? type : 'all';
  const query = useInfiniteQuery({
    queryKey: ['bookings', 'mine', scope, effectiveType],
    queryFn: ({ pageParam }) => get(`/bookings?scope=${scope}&page=${pageParam}&limit=10${effectiveType !== 'all' ? `&type=${effectiveType}` : ''}`),
    initialPageParam: 1,
    getNextPageParam: last => (last.page * last.limit < last.total ? last.page + 1 : undefined),
  });
  const items = query.data?.pages.flatMap(page => page.items) || [];
  const bookButton = <Button variant="contained" component={RouterLink} to="/rentals">Book a car</Button>;

  return (
    <Container maxWidth="md" sx={{ py: { xs: 4, md: 6 } }}>
      <PageHeader eyebrow="History" title="My bookings" action={bookButton} />
      <Stack direction={{ xs: 'column', sm: 'row' }} spacing={2} sx={{ justifyContent: 'space-between', mb: 3 }}>
        <Tabs value={scope} onChange={(e, value) => setScope(value)}>
          <Tab value="active" label="Upcoming & active" />
          <Tab value="past" label="Past" />
        </Tabs>
        {ridesEnabled && (
          <ToggleButtonGroup size="small" exclusive value={type} onChange={(e, value) => value && setType(value)}>
            <ToggleButton value="all">All</ToggleButton>
            <ToggleButton value="ride">Rides</ToggleButton>
            <ToggleButton value="rental">Chauffeur</ToggleButton>
          </ToggleButtonGroup>
        )}
      </Stack>
      <VerifyEmailNotice sx={{ mb: 2 }} />
      {query.isLoading && <CardSkeleton rows={4} height={96} />}
      {query.isError && <LoadError error={query.error} onRetry={query.refetch} />}
      {!query.isLoading && !query.isError && !items.length && (
        <EmptyState
          icon={ReceiptLongRounded}
          title={scope === 'active' ? 'Nothing coming up' : 'No past bookings yet'}
          body={scope === 'active' ? 'Book a car with a chauffeur and it will show up here.' : 'Your completed, cancelled and declined bookings will appear here.'}
          action={bookButton}
        />
      )}
      <Stack spacing={1.5}>{byTrip(items).map(cars => (cars[0].group ? <GroupCard key={cars[0].group.id} bookings={cars} /> : <TripCard key={cars[0]._id} booking={cars[0]} />))}</Stack>
      {query.hasNextPage && (
        <Box sx={{ textAlign: 'center', mt: 3 }}>
          <Button onClick={() => query.fetchNextPage()} disabled={query.isFetchingNextPage}>{query.isFetchingNextPage ? 'Loading…' : 'Load more'}</Button>
        </Box>
      )}
    </Container>
  );
}
