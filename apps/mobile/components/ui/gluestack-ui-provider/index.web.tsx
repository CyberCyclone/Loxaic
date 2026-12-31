'use client';
import React, { useEffect, useLayoutEffect } from 'react';
import { OverlayProvider } from '@gluestack-ui/core/overlay/creator';
import { ToastProvider } from '@gluestack-ui/core/toast/creator';
import { Uniwind } from 'uniwind';
import { script } from './script';

export type ModeType = 'light' | 'dark' | 'system';

const useSafeLayoutEffect =
  typeof window !== 'undefined' ? useLayoutEffect : useEffect;

export function GluestackUIProvider({
  mode = 'dark',
  ...props
}: {
  mode?: ModeType;
  children?: React.ReactNode;
}) {
  useSafeLayoutEffect(() => {
    const apply = (theme: 'light' | 'dark') => {
      script(theme);
      Uniwind.setTheme(theme);
    };
    if (mode !== 'system') {
      apply(mode);
      return;
    }
    // Now as well as on a change: going back to the system's theme has to
    // replace the one that was chosen.
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const follow = () => { apply(media.matches ? 'dark' : 'light'); };
    follow();
    media.addEventListener('change', follow);
    return () => { media.removeEventListener('change', follow); };
  }, [mode]);

  return (
    <>
      <script
        suppressHydrationWarning
        dangerouslySetInnerHTML={{
          __html: `(${script.toString()})('${mode}')`,
        }}
      />
      <OverlayProvider>
        <ToastProvider>{props.children}</ToastProvider>
      </OverlayProvider>
    </>
  );
}
