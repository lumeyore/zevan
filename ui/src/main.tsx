import React from 'react';
import ReactDOM from 'react-dom/client';
import { App } from '@/App';
import { AppErrorBoundary } from '@/components/error-boundary';
import { bootstrapTokenFromHash } from '@/lib/api';
import { ThemeProvider } from '@/lib/theme';
import '@/index.css';

bootstrapTokenFromHash();

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('未找到 #root 挂载节点');
}

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <ThemeProvider>
      <AppErrorBoundary>
        <App />
      </AppErrorBoundary>
    </ThemeProvider>
  </React.StrictMode>,
);
