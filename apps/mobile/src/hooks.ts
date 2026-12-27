import { useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState } from 'react-native';

/**
 * Runs `fn` when the screen gains focus and then every `ms` while it stays focused and the app
 * is in the foreground.
 */
export function useFocusPolling(fn: () => void, ms: number): void {
  const ref = useRef(fn);
  useEffect(() => {
    ref.current = fn;
  }, [fn]);

  useFocusEffect(
    useCallback(() => {
      ref.current();
      const timer = setInterval(() => {
        if (AppState.currentState === 'active') ref.current();
      }, ms);
      const sub = AppState.addEventListener('change', (state) => {
        if (state === 'active') ref.current();
      });
      return () => {
        clearInterval(timer);
        sub.remove();
      };
    }, [ms]),
  );
}

/** The value, once it has stopped changing for `ms`. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setV(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return v;
}
