'use client';

// Last-resort error page (fork), shown when the root layout itself
// fails. It replaces the root layout, so there are no translations,
// theme or global styles here — plain English with inline styles.

import { useEffect } from 'react';
import * as Sentry from '@sentry/nextjs';

export default function GlobalError({ error, retry }: { error: unknown; retry: () => void }) {
  useEffect(() => {
    console.error(error);
    Sentry.captureException(error);
  }, [error]);

  return (
    <html lang="en">
      <body
        style={{
          margin: 0,
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          fontFamily: 'system-ui, sans-serif',
          colorScheme: 'light dark',
        }}
      >
        <div style={{ textAlign: 'center', padding: 24 }}>
          <title>Something went wrong</title>
          <h1 style={{ fontSize: 20, marginBottom: 8 }}>Something went wrong</h1>
          <p style={{ opacity: 0.7, marginBottom: 16 }}>
            The app hit an unexpected error. It has been reported.
          </p>
          <button
            onClick={() => retry()}
            style={{
              padding: '8px 16px',
              borderRadius: 6,
              border: 'none',
              background: '#7c3aed',
              color: '#fff',
              cursor: 'pointer',
            }}
          >
            Try again
          </button>
        </div>
      </body>
    </html>
  );
}
