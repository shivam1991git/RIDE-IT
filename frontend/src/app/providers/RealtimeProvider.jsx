import { createContext, useContext, useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { io } from 'socket.io-client';
import { get } from '../../shared/api/apiClient';
import { useAuth } from './AuthProvider';
import { useToast } from './ToastProvider';

const RealtimeContext = createContext({ connected: false });

// Socket.IO is a speed-up, not a dependency: pages also poll, so the app keeps
// working when the socket cannot connect (e.g. API cold start on a free host).
export function RealtimeProvider({ children }) {
  const { account } = useAuth();
  const queryClient = useQueryClient();
  const toast = useToast();
  const [connected, setConnected] = useState(false);

  useEffect(() => {
    if (!account) return undefined;
    let retryTimer;
    let missedUpdates = false;

    // Socket tokens live for a short time, so every connection asks for a new one.
    const freshToken = async () => {
      try {
        return (await get('/auth/socket-token')).token;
      } catch (error) {
        if (![401, 403].includes(error.status)) return '';
        // Renews an expired session, or signs out one that has ended.
        await queryClient.invalidateQueries({ queryKey: ['me'] });
        return get('/auth/socket-token').then(({ token }) => token).catch(() => '');
      }
    };
    const socket = io(import.meta.env.VITE_SOCKET_URL || window.location.origin, {
      auth: callback => { freshToken().then(token => callback({ token })); },
      transports: ['websocket', 'polling'],
      reconnectionDelayMax: 30000,
    });
    // Socket.IO retries a lost connection by itself, but not one the server closed or refused.
    const retryIn = ms => {
      clearTimeout(retryTimer);
      if (!socket.active) retryTimer = setTimeout(() => socket.connect(), ms);
    };
    socket.on('connect', () => {
      setConnected(true);
      if (missedUpdates) ['booking', 'bookings', 'driver', 'admin', 'notifications'].forEach(key => queryClient.invalidateQueries({ queryKey: [key] }));
      missedUpdates = false;
    });
    socket.on('disconnect', () => {
      setConnected(false);
      missedUpdates = true;
      retryIn(2000);
    });
    socket.on('connect_error', () => {
      setConnected(false);
      retryIn(20000);
    });
    socket.on('booking:update', ({ id }) => {
      queryClient.invalidateQueries({ queryKey: ['booking', id] });
      queryClient.invalidateQueries({ queryKey: ['bookings'] });
      queryClient.invalidateQueries({ queryKey: ['driver'] });
      queryClient.invalidateQueries({ queryKey: ['admin'] });
    });
    socket.on('ride:new', () => queryClient.invalidateQueries({ queryKey: ['driver', 'requests'] }));
    socket.on('rental:new', () => queryClient.invalidateQueries({ queryKey: ['driver', 'requests'] }));
    socket.on('support:new', () => queryClient.invalidateQueries({ queryKey: ['admin', 'support'] }));
    socket.on('sos', ({ rider }) => {
      queryClient.invalidateQueries({ queryKey: ['admin'] });
      toast.error(`SOS from ${rider || 'a rider'} — open Support now`);
    });
    socket.on('notification', notification => {
      queryClient.invalidateQueries({ queryKey: ['notifications'] });
      toast.info(notification.title);
    });

    return () => {
      // Listeners go first, or our own disconnect would schedule a reconnect.
      socket.off();
      clearTimeout(retryTimer);
      socket.disconnect();
      setConnected(false);
    };
  }, [account?._id, account?.role]); // eslint-disable-line react-hooks/exhaustive-deps

  return <RealtimeContext.Provider value={{ connected }}>{children}</RealtimeContext.Provider>;
}

// Pages poll faster (≈6s instead of 30s) while `connected` is false.
export const useRealtime = () => useContext(RealtimeContext);
