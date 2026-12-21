import React, { useEffect } from 'react';
import ReactDOM from 'react-dom/client';
import { App } from '@/App';
import { AppErrorBoundary } from '@/components/error-boundary';
import { bootstrapTokenFromHash } from '@/lib/api';
import { hydrateBootLocale } from '@/lib/locale-store';
import { scheduleMainWindowReady } from '@/lib/tauri';
import { ThemeProvider } from '@/lib/theme';
import '@/index.css';

bootstrapTokenFromHash();
const bootLocalePromise = hydrateBootLocale();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root mount node #root not found');
}
const root = ReactDOM.createRoot(rootEl);

/** Signals the desktop shell to show the main window after React commits its first painted frame. */
function DesktopFirstFrameHost({ children }: { children: React.ReactNode }) {
  useEffect(() => scheduleMainWindowReady(), []);
  return children;
}

const BOOT_LOCALE_TIMEOUT_MS = 1500;

/** Races boot locale hydration against a bounded timeout so slow asset loads never block first paint. */
function awaitBoundedBootLocale(): Promise<void> {
  let timerId: number | null = null;
  return Promise.race([
    bootLocalePromise.then(() => undefined),
    new Promise<void>((resolve) => {
      timerId = window.setTimeout(resolve, BOOT_LOCALE_TIMEOUT_MS);
    }),
  ])
    .catch(() => {})
    .finally(() => {
      if (timerId !== null) {
        window.clearTimeout(timerId);
        timerId = null;
      }
    });
}

// Wait briefly for boot locale hydration before mounting to avoid bare i18n keys without blocking indefinitely.
void awaitBoundedBootLocale().finally(() => {
  root.render(
    <React.StrictMode>
      <ThemeProvider>
        <DesktopFirstFrameHost>
          <AppErrorBoundary>
            <App />
          </AppErrorBoundary>
        </DesktopFirstFrameHost>
      </ThemeProvider>
    </React.StrictMode>,
  );
});
