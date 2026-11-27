import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { DocumentDetailPage } from './pages/DocumentDetailPage';
import { DocumentListPage } from './pages/DocumentListPage';
import './index.css';

const queryClient = new QueryClient({
  defaultOptions: { queries: { refetchOnWindowFocus: true, staleTime: 1_000, retry: 1 } },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <BrowserRouter>
        <header className="border-b border-slate-200 bg-white">
          <div className="mx-auto flex max-w-7xl items-center gap-3 px-6 py-3">
            <Link to="/" className="font-semibold tracking-tight">
              Lomi <span className="font-normal text-slate-500">· Document review</span>
            </Link>
          </div>
        </header>
        <main className="mx-auto max-w-7xl px-6 py-6">
          <Routes>
            <Route path="/" element={<DocumentListPage />} />
            <Route path="/documents/:id" element={<DocumentDetailPage />} />
          </Routes>
        </main>
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
