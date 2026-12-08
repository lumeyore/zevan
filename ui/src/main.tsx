import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from '@/App';
import { AppErrorBoundary } from '@/components/error-boundary';
import { bootstrapTokenFromHash } from '@/lib/api';
import { hydrateBootLocale } from '@/lib/locale-store';
import { ThemeProvider } from '@/lib/theme';
import '@/index.css';

bootstrapTokenFromHash();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root mount node #root not found');
}

// Hydrate the resolved boot locale into the shared store before first mount to avoid bare keys or flash.
void hydrateBootLocale().finally(() => {
  ReactDOM.createRoot(rootEl).render(
    <React.StrictMode>
      <ThemeProvider>
        <AppErrorBoundary>
          <App />
        </AppErrorBoundary>
      </ThemeProvider>
    </React.StrictMode>,
  );
});
