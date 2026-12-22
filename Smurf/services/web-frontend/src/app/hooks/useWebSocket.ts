"use client";

import { useEffect, useRef, useState } from "react";
import { notifyUnauthorized, webSocketUrl } from "../lib/api";
import type { WSMessage } from "../lib/types";

export function useWebSocket(onMessage: (event: WSMessage) => void, enabled = true) {
  const callback = useRef(onMessage);
  const [connected, setConnected] = useState(false);

  useEffect(() => { callback.current = onMessage; }, [onMessage]);
  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      return;
    }
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let delay = 1000;

    function reconnect() {
      if (disposed) return;
      setConnected(false);
      timer = setTimeout(connect, delay);
      delay = Math.min(10000, delay * 2);
    }

    function connect() {
      if (disposed) return;
      try {
        socket = new WebSocket(webSocketUrl());
      } catch {
        reconnect();
        return;
      }
      socket.onopen = () => {
        delay = 1000;
        setConnected(true);
      };
      socket.onmessage = ({ data }) => {
        try {
          const message = JSON.parse(data);
          if (typeof message?.type === "string" && message.data && typeof message.data === "object") {
            callback.current(message);
          }
        } catch {
          // Ignore invalid frames. The stream remains available for later messages.
        }
      };
      socket.onclose = event => {
        if (event.code === 1008) {
          setConnected(false);
          notifyUnauthorized();
          return;
        }
        reconnect();
      };
    }

    connect();
    return () => {
      disposed = true;
      clearTimeout(timer);
      if (socket) {
        socket.onclose = null;
        socket.onopen = null;
        socket.onmessage = null;
        socket.close();
      }
    };
  }, [enabled]);

  return connected;
}
