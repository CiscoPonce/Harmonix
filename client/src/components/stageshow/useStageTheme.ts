'use client';

import { useSyncExternalStore } from 'react';
import { useTheme } from 'next-themes';

const emptySubscribe = () => () => {};

/**
 * Hydration-safe theme resolver for Stageshow stages:
 * returns 'light' during SSR and matches next-themes on the client.
 */
export function useStageTheme(): 'light' | 'dark' {
  const { resolvedTheme } = useTheme();
  const mounted = useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
  if (!mounted) return 'light';
  return resolvedTheme === 'dark' ? 'dark' : 'light';
}
