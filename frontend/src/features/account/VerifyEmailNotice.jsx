import { useMutation } from '@tanstack/react-query';
import { Alert, Button } from '@mui/material';
import { post } from '../../shared/api/apiClient';
import { useAuth } from '../../app/providers/AuthProvider';
import { useToast } from '../../app/providers/ToastProvider';

// A reminder only: nothing is blocked until the email is confirmed.
export default function VerifyEmailNotice({ sx }) {
  const { account } = useAuth();
  const toast = useToast();
  const resend = useMutation({
    mutationFn: () => post('/auth/resend-verification'),
    onSuccess: () => toast.success('Link sent. Check your inbox and spam folder.'),
    onError: error => toast.error(error.message),
  });
  if (!account || account.role === 'admin' || account.emailVerifiedAt) return null;
  return (
    <Alert severity="warning" sx={{ overflowWrap: 'anywhere', ...sx }} action={<Button color="inherit" size="small" onClick={() => resend.mutate()} disabled={resend.isPending || resend.isSuccess}>{resend.isSuccess ? 'Sent' : 'Send link'}</Button>}>
      Confirm your email {account.email}, so you can recover your account if you forget your password.
    </Alert>
  );
}
