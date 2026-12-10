'use client';

// Error boundary for dashboard pages (fork). Keeps the sidebar and
// header on screen, reports the crash to Sentry when it is configured,
// and offers a retry.

import { useEffect } from 'react';
import * as Sentry from '@sentry/nextjs';
import { useTranslations } from 'next-intl';
import { AlertTriangle } from 'lucide-react';
import { Button } from '@/components/ui/button';

export default function DashboardError({
  error,
  retry,
}: {
  error: unknown;
  retry: () => void;
}) {
  const t = useTranslations('ErrorBoundary');
  const digest =
    error instanceof Error && 'digest' in error ? String((error as { digest?: string }).digest ?? '') : '';

  useEffect(() => {
    console.error(error);
    Sentry.captureException(error);
  }, [error]);

  return (
    <div className="flex min-h-[60vh] flex-col items-center justify-center gap-4 p-6 text-center">
      <AlertTriangle className="h-10 w-10 text-destructive" aria-hidden />
      <div className="space-y-1">
        <h2 className="text-lg font-semibold">{t('title')}</h2>
        <p className="max-w-md text-sm text-muted-foreground">{t('description')}</p>
        {digest && <p className="text-xs text-muted-foreground">{t('reference', { digest })}</p>}
      </div>
      <Button onClick={() => retry()}>{t('retry')}</Button>
    </div>
  );
}
