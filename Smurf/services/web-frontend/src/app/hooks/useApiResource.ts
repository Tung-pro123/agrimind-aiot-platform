"use client";

import { useEffect, useState } from "react";
import { readApi } from "../lib/api";

export function useApiResource<T>(path: string, interval = 10000) {
  const [state, setState] = useState<{ path: string; data?: T; error?: string; startedAt?: number }>();
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      const startedAt = Date.now();
      try {
        const data = await readApi<T>(path, { signal: controller.signal });
        if (!controller.signal.aborted) setState({ path, data, startedAt });
      } catch (error) {
        if (!controller.signal.aborted) {
          setState(previous => ({
            path,
            data: previous?.path === path ? previous.data : undefined,
            startedAt: previous?.path === path ? previous.startedAt : undefined,
            error: error instanceof Error ? error.message : "Không kết nối được API.",
          }));
        }
      } finally {
        if (!controller.signal.aborted && interval > 0) timer = setTimeout(load, interval);
      }
    }
    load();
    return () => { controller.abort(); clearTimeout(timer); };
  }, [path, interval, reloadKey]);

  return { ...(state?.path === path ? state : undefined), refresh: () => setReloadKey(value => value + 1) };
}

