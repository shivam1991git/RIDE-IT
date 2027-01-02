import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MotionConfig } from 'framer-motion';
import '@fontsource-variable/inter';
import '@fontsource/sora/600.css';
import '@fontsource/sora/700.css';
import 'leaflet/dist/leaflet.css';
import './app/global.css';
import { ColorModeProvider } from './app/providers/ColorModeProvider';
import { ToastProvider } from './app/providers/ToastProvider';
import { AuthProvider } from './app/providers/AuthProvider';
import { RealtimeProvider } from './app/providers/RealtimeProvider';
import App from './app/App';
import ErrorBoundary from './app/ErrorBoundary';

// After a new deploy, a tab that was already open asks for page files that no
// longer exist. Reload once to pick up the new version; the time stamp stops a
// reload loop when the file is really missing.
window.addEventListener('vite:preloadError', event => {
  try {
    if (!navigator.onLine || Date.now() - Number(sessionStorage.getItem('rid-reloaded-at')) < 60000) return;
    sessionStorage.setItem('rid-reloaded-at', Date.now());
  } catch {
    return;
  }
  event.preventDefault();
  window.location.reload();
});

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 15000,
      refetchOnWindowFocus: true,
      retry: (count, error) => count < 2 && (!error?.status || error.status >= 500),
    },
  },
});

ReactDOM.createRoot(document.getElementById('root')).render(
  <React.StrictMode>
    <ColorModeProvider>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <MotionConfig reducedMotion="user">
            <ErrorBoundary>
              <ToastProvider>
                <AuthProvider>
                  <RealtimeProvider>
                    <App />
                  </RealtimeProvider>
                </AuthProvider>
              </ToastProvider>
            </ErrorBoundary>
          </MotionConfig>
        </BrowserRouter>
      </QueryClientProvider>
    </ColorModeProvider>
  </React.StrictMode>,
);
