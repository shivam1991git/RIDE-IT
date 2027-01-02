import { createContext, useCallback, useContext, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Navigate, useLocation } from 'react-router-dom';
import { Box, CircularProgress, Container } from '@mui/material';
import { get, post } from '../../shared/api/apiClient';
import { LoadError } from '../../shared/components/ui';
import { useToast } from './ToastProvider';

const AuthContext = createContext(null);

export function AuthProvider({ children }) {
  const queryClient = useQueryClient();
  const toast = useToast();
  const { data, isPending, isFetching, error, refetch } = useQuery({
    queryKey: ['me'],
    queryFn: async () => (await get('/auth/session')).account,
    staleTime: 5 * 60 * 1000,
    // No answer is not the same as "signed out": keep asking while the API wakes up.
    retry: (count, err) => count < 5 && (!err.status || err.status >= 500),
  });

  // Drop cached data from the previous session, but keep the ['me'] query that
  // this provider is subscribed to (clearing it would leave the hook stale).
  const resetOtherQueries = useCallback(() => {
    queryClient.removeQueries({ predicate: query => query.queryKey[0] !== 'me' });
  }, [queryClient]);

  const setAccount = useCallback(account => {
    queryClient.setQueryData(['me'], account);
  }, [queryClient]);

  const login = useCallback(async credentials => {
    const { account } = await post('/auth/login', credentials);
    resetOtherQueries();
    setAccount(account);
    return account;
  }, [resetOtherQueries, setAccount]);

  const register = useCallback(async payload => {
    const result = await post('/auth/register', payload);
    if (!result.pendingApproval) {
      resetOtherQueries();
      setAccount(result.account);
    }
    return result;
  }, [resetOtherQueries, setAccount]);

  const logout = useCallback(async () => {
    try {
      await post('/auth/logout');
    } catch {
      // Only the server can remove the session cookie, so do not pretend.
      toast.error('We could not sign you out. Check your connection and try again.');
      return false;
    }
    resetOtherQueries();
    setAccount(null);
    return true;
  }, [resetOtherQueries, setAccount, toast]);

  const value = useMemo(() => ({
    account: data || null,
    role: data?.role || null,
    loading: isPending || (isFetching && data === undefined),
    unreachable: data === undefined ? error : null,
    retrySession: refetch,
    login,
    register,
    logout,
    setAccount,
  }), [data, isPending, isFetching, error, refetch, login, register, logout, setAccount]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export const useAuth = () => useContext(AuthContext);

export const homeFor = role => ({ customer: '/rentals', driver: '/driver', admin: '/admin' }[role] || '/');

export function RequireRole({ roles, children }) {
  const { account, loading, unreachable, retrySession } = useAuth();
  const location = useLocation();
  if (loading) {
    return (
      <Box sx={{ display: 'grid', placeItems: 'center', minHeight: '60vh' }}>
        <CircularProgress aria-label="Loading your account" />
      </Box>
    );
  }
  if (unreachable) {
    return <Container maxWidth="sm" sx={{ py: 8 }}><LoadError error={unreachable} onRetry={retrySession} /></Container>;
  }
  if (!account) {
    const loginPath = roles.length === 1 && roles[0] === 'admin' ? '/admin/login' : '/login';
    return <Navigate to={loginPath} replace state={{ from: location.pathname + location.search }} />;
  }
  if (!roles.includes(account.role)) return <Navigate to={homeFor(account.role)} replace />;
  return children;
}
