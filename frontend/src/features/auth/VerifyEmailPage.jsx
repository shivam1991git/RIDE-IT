import { useState } from 'react';
import { Link as RouterLink, useSearchParams } from 'react-router-dom';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Alert, Button, Stack } from '@mui/material';
import AuthLayout from './components/AuthLayout';
import { post } from '../../shared/api/apiClient';
import { homeFor, useAuth } from '../../app/providers/AuthProvider';

// Opened from the link in the email. A button press, not the page load, uses the
// link up, so mail scanners that open links do not.
export default function VerifyEmailPage() {
  const [params] = useSearchParams();
  const queryClient = useQueryClient();
  const { account } = useAuth();
  const [token] = useState(params.get('token') || '');
  const role = params.get('role') === 'driver' ? 'driver' : 'customer';
  const verify = useMutation({
    mutationFn: () => post('/auth/verify-email', { role, token }),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ['me'] }),
  });
  const valid = /^[a-f\d]{64}$/.test(token);
  return (
    <AuthLayout title="Confirm your email" subtitle="So booking updates and password resets reach you.">
      <Stack spacing={2}>
        {!valid && <Alert severity="error">This link is incomplete. Open it again from the email, or ask for a new one from your account page.</Alert>}
        {verify.error && <Alert severity="error">{verify.error.message}</Alert>}
        {verify.isSuccess ? (
          <>
            <Alert severity="success">Your email is confirmed.</Alert>
            <Button component={RouterLink} to={account ? homeFor(account.role) : `/login?role=${role}`} variant="contained">{account ? 'Continue' : 'Sign in'}</Button>
          </>
        ) : valid && (
          <Button variant="contained" size="large" onClick={() => verify.mutate()} disabled={verify.isPending}>{verify.isPending ? 'Confirming…' : 'Confirm my email'}</Button>
        )}
      </Stack>
    </AuthLayout>
  );
}
