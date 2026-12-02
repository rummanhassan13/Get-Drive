import { useEffect, useRef, useState } from 'react';

/** Re-render at most every `ms` when `subscribe` fires. */
export function useThrottledSubscription(subscribe: (fn: () => void) => () => unknown, ms = 300) {
  const [, setTick] = useState(0);
  useEffect(() => {
    let pending = false;
    const unsubscribe = subscribe(() => {
      if (pending) return;
      pending = true;
      setTimeout(() => { pending = false; setTick(t => t + 1); }, ms);
    });
    return () => { unsubscribe(); };
  }, [subscribe, ms]);
}

/** Download speed from a growing byte counter, averaged over the last `windowSecs`. */
export function useSpeed(bytes: number | undefined, active: boolean, windowSecs = 10): number {
  const samples = useRef<{ t: number; b: number }[]>([]);
  const [speed, setSpeed] = useState(0);
  useEffect(() => {
    if (!active || bytes === undefined) { samples.current = []; setSpeed(0); return; }
    const now = performance.now();
    const s = samples.current;
    s.push({ t: now, b: bytes });
    while (s.length > 2 && now - s[0].t > windowSecs * 1000) s.shift();
    if (s.length >= 2 && now - s[0].t > 500) setSpeed(Math.max(0, (bytes - s[0].b) / ((now - s[0].t) / 1000)));
  }, [bytes, active, windowSecs]);
  return speed;
}
