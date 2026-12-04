'use client';

import { Monitor, Moon, Sun } from 'lucide-react';
import { useEffect, useState } from 'react';
import { Button } from '@servora/ui';

type Mode = 'system' | 'light' | 'dark';
const NEXT: Record<Mode, Mode> = { system: 'light', light: 'dark', dark: 'system' };
const LABEL: Record<Mode, string> = {
  system: 'System theme',
  light: 'Light theme',
  dark: 'Dark theme',
};

export function ThemeToggle() {
  const [mode, setMode] = useState<Mode>('system');
  useEffect(() => {
    try {
      const t = localStorage.getItem('svr-theme');
      if (t === 'light' || t === 'dark') setMode(t);
    } catch {
      /* storage unavailable */
    }
  }, []);
  const change = () => {
    const next = NEXT[mode];
    setMode(next);
    try {
      if (next === 'system') localStorage.removeItem('svr-theme');
      else localStorage.setItem('svr-theme', next);
    } catch {
      /* storage unavailable */
    }
    if (next === 'system') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = next;
  };
  const Icon = mode === 'dark' ? Moon : mode === 'light' ? Sun : Monitor;
  return (
    <Button
      variant="ghost"
      size="icon"
      onClick={change}
      aria-label={`${LABEL[mode]} (change)`}
      title={LABEL[mode]}
    >
      <Icon className="size-5" aria-hidden="true" />
    </Button>
  );
}
