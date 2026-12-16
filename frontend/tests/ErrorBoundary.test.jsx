import { render, screen, fireEvent, act, cleanup } from '@testing-library/react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { ErrorBoundary } from '../src/components/ErrorBoundary';

// Suppress React's console.error for expected thrown errors in tests
beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

// A component that throws on demand
function Bomb({ shouldThrow }) {
  if (shouldThrow) throw new Error('Test explosion');
  return <div>Safe content</div>;
}

describe('ErrorBoundary', () => {
  it('renders children when there is no error', () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow={false} />
      </ErrorBoundary>
    );
    expect(screen.getByText('Safe content')).toBeInTheDocument();
  });

  it('renders fallback UI when a child throws', () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow={true} />
      </ErrorBoundary>
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText(/Something went wrong/i)).toBeInTheDocument();
    expect(screen.getByText(/Test explosion/i)).toBeInTheDocument();
  });

  it('renders a Try again button in the fallback UI', () => {
    render(
      <ErrorBoundary>
        <Bomb shouldThrow={true} />
      </ErrorBoundary>
    );
    expect(screen.getByRole('button', { name: /Try again/i })).toBeInTheDocument();
  });

  it('resets error state when Try again is clicked', () => {
    const { rerender } = render(
      <ErrorBoundary>
        <Bomb shouldThrow={true} />
      </ErrorBoundary>
    );

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));

    rerender(
      <ErrorBoundary>
        <Bomb shouldThrow={false} />
      </ErrorBoundary>
    );

    expect(screen.getByText('Safe content')).toBeInTheDocument();
  });

  it('calls onReset prop when Try again is clicked', () => {
    const onReset = vi.fn();
    render(
      <ErrorBoundary onReset={onReset}>
        <Bomb shouldThrow={true} />
      </ErrorBoundary>
    );

    fireEvent.click(screen.getByRole('button', { name: /Try again/i }));
    expect(onReset).toHaveBeenCalledOnce();
  });

  it('renders custom fallback when fallback prop is provided', () => {
    render(
      <ErrorBoundary fallback={({ error }) => <div>Custom: {error.message}</div>}>
        <Bomb shouldThrow={true} />
      </ErrorBoundary>
    );
    expect(screen.getByText(/Custom: Test explosion/i)).toBeInTheDocument();
  });
});

describe('ErrorBoundary route reset (#1705)', () => {
  // Like App, reads the current pathname when rendered.
  function Routes() {
    const { pathname } = window.location;
    return <Bomb shouldThrow={pathname.startsWith('/broken')} />;
  }

  const navigate = (url, method = 'pushState') =>
    act(() => window.history[method](null, '', url));

  const renderAt = (url) => {
    window.history.replaceState(null, '', url);
    return render(
      <ErrorBoundary>
        <Routes />
      </ErrorBoundary>
    );
  };

  afterEach(() => {
    window.history.replaceState(null, '', '/');
  });

  it.each(['pushState', 'replaceState'])('clears the error on %s navigation', (method) => {
    renderAt('/broken');
    expect(screen.getByRole('alert')).toBeInTheDocument();

    navigate('/history', method);

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Safe content')).toBeInTheDocument();
  });

  it('clears the error on back navigation', async () => {
    renderAt('/');
    window.history.pushState(null, '', '/broken');
    cleanup();
    render(
      <ErrorBoundary>
        <Routes />
      </ErrorBoundary>
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();

    window.history.back();

    expect(await screen.findByText('Safe content')).toBeInTheDocument();
  });

  it('still catches an error thrown by the new route', () => {
    const { rerender } = renderAt('/broken');
    navigate('/history');
    expect(screen.getByText('Safe content')).toBeInTheDocument();

    navigate('/broken-too');
    rerender(
      <ErrorBoundary>
        <Routes />
      </ErrorBoundary>
    );
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('shows the error again when the next route throws too', () => {
    renderAt('/broken');
    navigate('/broken-too');
    expect(screen.getByRole('alert')).toBeInTheDocument();
  });

  it('keeps the error when only the query or hash changes', () => {
    const onRender = vi.fn();
    function CountingBomb() {
      onRender();
      throw new Error('Test explosion');
    }
    window.history.replaceState(null, '', '/broken');
    render(
      <ErrorBoundary>
        <CountingBomb />
      </ErrorBoundary>
    );
    const rendersBefore = onRender.mock.calls.length;

    navigate('/broken?tab=2#details');

    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onRender).toHaveBeenCalledTimes(rendersBefore);
  });
});
