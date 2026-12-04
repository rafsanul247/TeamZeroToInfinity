'use client';

import React, { createContext, useContext, useEffect, useState } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DICTIONARY, Locale, UiDictionary } from '@/lib/i18n';

interface AppUiContextValue {
  theme: 'dark' | 'light';
  toggleTheme: () => void;
  locale: Locale;
  toggleLocale: () => void;
  t: UiDictionary;
}

const AppUiContext = createContext<AppUiContextValue | null>(null);

export function useAppUi(): AppUiContextValue {
  const ctx = useContext(AppUiContext);
  if (!ctx) {
    throw new Error('useAppUi must be used within Providers');
  }
  return ctx;
}

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(
    () =>
      new QueryClient({
        defaultOptions: {
          queries: {
            staleTime: 2000,
            refetchOnWindowFocus: false,
            retry: 1,
          },
        },
      })
  );

  const [theme, setTheme] = useState<'dark' | 'light'>('dark');
  const [locale, setLocale] = useState<Locale>('en');

  useEffect(() => {
    const root = document.documentElement;
    root.classList.remove('dark', 'light');
    root.classList.add(theme);
  }, [theme]);

  return (
    <QueryClientProvider client={queryClient}>
      <AppUiContext.Provider
        value={{
          theme,
          toggleTheme: () => setTheme((prev) => (prev === 'dark' ? 'light' : 'dark')),
          locale,
          toggleLocale: () => setLocale((prev) => (prev === 'en' ? 'bn' : 'en')),
          t: DICTIONARY[locale],
        }}
      >
        {children}
      </AppUiContext.Provider>
    </QueryClientProvider>
  );
}
