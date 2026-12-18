"use client";

import { useCallback, useEffect, useState } from "react";

// A boolean UI preference persisted in localStorage. The server render and
// first client render use `initial`, then the stored value is applied after
// mount so hydration never mismatches.
export function usePersistentToggle(
  key: string,
  initial: boolean,
): [boolean, (next: boolean) => void] {
  const [value, setValue] = useState(initial);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(key);
      if (stored === "1") setValue(true);
      else if (stored === "0") setValue(false);
    } catch {
      // Storage unavailable (privacy mode): keep the in-memory default.
    }
  }, [key]);

  const update = useCallback(
    (next: boolean) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next ? "1" : "0");
      } catch {
        // Ignore persistence failures; the toggle still works for the session.
      }
    },
    [key],
  );

  return [value, update];
}

export function usePersistentChoice<T extends string>(
  key: string,
  initial: T,
  allowed: readonly T[],
): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(initial);

  useEffect(() => {
    try {
      const stored = window.localStorage.getItem(key);
      if (stored && (allowed as readonly string[]).includes(stored)) {
        setValue(stored as T);
      }
    } catch {
      // Storage unavailable: keep the default.
    }
    // `allowed` is a static tuple at every call site.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  const update = useCallback(
    (next: T) => {
      setValue(next);
      try {
        window.localStorage.setItem(key, next);
      } catch {
        // Ignore persistence failures.
      }
    },
    [key],
  );

  return [value, update];
}
