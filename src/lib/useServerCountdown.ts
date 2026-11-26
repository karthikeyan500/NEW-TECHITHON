import { useEffect, useRef, useState } from 'react';

export function computeCountdownRemainingMs(
  deadlineTimestamp: number | null | undefined,
  isPaused: boolean,
  pausedRemainingMs?: number | null,
  nowMs: number = Date.now(),
): number {
  if (isPaused) {
    return typeof pausedRemainingMs === 'number' && Number.isFinite(pausedRemainingMs)
      ? Math.max(0, Math.trunc(pausedRemainingMs))
      : 0;
  }

  if (
    typeof deadlineTimestamp !== 'number' ||
    !Number.isFinite(deadlineTimestamp) ||
    deadlineTimestamp <= 0
  ) {
    return 0;
  }

  return Math.max(0, Math.trunc(deadlineTimestamp - nowMs));
}

export function useServerCountdown(
  deadlineTimestamp: number | null | undefined,
  _serverTime: number | null | undefined,
  isPaused: boolean,
  pausedRemainingMs?: number | null,
): number {
  const prevKeyRef = useRef<string>('');
  const currentKey = `${deadlineTimestamp ?? ''}|${isPaused ? 1 : 0}|${pausedRemainingMs ?? ''}`;
  const [tickNow, setTickNow] = useState<number>(() => Date.now());

  // Sample fresh Date.now() synchronously whenever countdown inputs change so Render #1
  // never returns a stale 0 or an outdated pre-auction tickNow before useEffect runs.
  const effectiveNow = prevKeyRef.current !== currentKey ? Date.now() : tickNow;
  const remainingMs = computeCountdownRemainingMs(
    deadlineTimestamp,
    isPaused,
    pausedRemainingMs,
    effectiveNow,
  );

  useEffect(() => {
    prevKeyRef.current = currentKey;
    const initialNow = Date.now();
    setTickNow(initialNow);

    if (
      isPaused ||
      typeof deadlineTimestamp !== 'number' ||
      !Number.isFinite(deadlineTimestamp) ||
      deadlineTimestamp <= 0
    ) {
      return;
    }

    if (initialNow >= deadlineTimestamp) {
      return;
    }

    const interval = setInterval(() => {
      const now = Date.now();
      setTickNow(now);
      if (now >= deadlineTimestamp) {
        clearInterval(interval);
      }
    }, 100);

    return () => {
      clearInterval(interval);
    };
  }, [currentKey, deadlineTimestamp, isPaused]);

  return remainingMs;
}
