import { Component } from 'react';
import { Box, Button, Typography } from '@mui/material';

// Without this, one error while drawing a page unmounts the whole app and
// leaves a blank screen. React only supports it as a class component.
export default class ErrorBoundary extends Component {
  state = { error: null };

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error) {
    console.error('Page crashed:', error);
  }

  // Moving to another page clears the message.
  componentDidUpdate(previous) {
    if (this.state.error && previous.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    if (!this.state.error) return this.props.children;
    if (this.props.fallback !== undefined) return this.props.fallback;
    return (
      <Box role="alert" sx={{ display: 'grid', placeItems: 'center', alignContent: 'center', gap: 2, minHeight: '60vh', p: 3, textAlign: 'center' }}>
        <Typography variant="h4" component="h1">Something went wrong on this page</Typography>
        <Typography color="text.secondary">Your bookings are safe. Reload the page, and contact support if it happens again.</Typography>
        <Button variant="contained" onClick={() => window.location.reload()}>Reload page</Button>
      </Box>
    );
  }
}
