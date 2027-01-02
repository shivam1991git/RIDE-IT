import { useEffect, useState } from 'react';
import { useIsFetching } from '@tanstack/react-query';
import { Alert, Snackbar } from '@mui/material';

const SLOW_AFTER_MS = 5000;

// The free API host sleeps when idle and needs up to a minute to start. Explain
// the wait instead of leaving people with grey boxes.
export default function SlowServerNotice() {
  const waiting = useIsFetching({ predicate: query => query.state.status === 'pending' }) > 0;
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!waiting) {
      setSlow(false);
      return undefined;
    }
    const timer = setTimeout(() => setSlow(true), SLOW_AFTER_MS);
    return () => clearTimeout(timer);
  }, [waiting]);
  return (
    <Snackbar open={slow} anchorOrigin={{ vertical: 'top', horizontal: 'center' }} sx={{ top: { xs: 72, md: 80 } }}>
      <Alert severity="info" variant="filled">This is taking longer than usual. Our server may be waking up, which can take up to a minute.</Alert>
    </Snackbar>
  );
}
