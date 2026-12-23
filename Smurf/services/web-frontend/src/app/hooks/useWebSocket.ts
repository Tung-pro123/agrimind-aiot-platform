"use client";

import { useEffect, useRef, useState } from "react";
import { notifyUnauthorized, webSocketUrl } from "../lib/api";
import type { WSMessage } from "../lib/types";

export interface WsSubscriptionScope {
  zoneIds?: string[];
  deviceIds?: string[];
  sources?: ("live" | "test" | "sim")[];
}

export function useWebSocket(
  onMessage: (event: WSMessage) => void,
  enabled = true,
  scope?: WsSubscriptionScope,
) {
  const callback = useRef(onMessage);
  const socketRef = useRef<WebSocket | null>(null);
  const [connected, setConnected] = useState(false);
  const scopeKey = JSON.stringify(scope ?? null);

  useEffect(() => {
    callback.current = onMessage;
  }, [onMessage]);

  useEffect(() => {
    if (!enabled) {
      setConnected(false);
      return;
    }
    let socket: WebSocket | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let delay = 1000;

    function sendSubscribe(ws: WebSocket) {
      if (ws.readyState !== WebSocket.OPEN) return;
      const parsed: WsSubscriptionScope | null = JSON.parse(scopeKey);
      if (parsed) {
        ws.send(JSON.stringify({ action: "subscribe", ...parsed }));
      }
    }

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
        socketRef.current = socket;
      } catch {
        reconnect();
        return;
      }
      socket.onopen = () => {
        delay = 1000;
        setConnected(true);
        if (socket) sendSubscribe(socket);
      };
      socket.onmessage = ({ data }) => {
        try {
          const message = JSON.parse(data) as WSMessage;
          if (message?.type === "ACCESS_REVOKED") {
            setConnected(false);
            notifyUnauthorized();
            return;
          }
          if (typeof message?.type === "string") {
            callback.current(message);
          }
        } catch {
          // Ignore invalid frames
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
      socketRef.current = null;
      if (socket) {
        socket.onclose = null;
        socket.onopen = null;
        socket.onmessage = null;
        socket.close();
      }
    };
  }, [enabled, scopeKey]);

  return connected;
}
