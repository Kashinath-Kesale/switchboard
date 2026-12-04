import { useEffect, useRef, useState } from 'react';
import type { WsFrame } from './types';

export type SocketState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export function useWorkspaceSocket(
  workspace: string | null,
  onFrame: (frame: WsFrame) => void,
): SocketState {
  const [state, setState] = useState<SocketState>('disconnected');
  const onFrameRef = useRef(onFrame);
  onFrameRef.current = onFrame;

  const lastSeqRef = useRef<number | null>(null);

  useEffect(() => {
    lastSeqRef.current = null;
    if (!workspace) {
      setState('disconnected');
      return;
    }

    let disposed = false;
    let ws: WebSocket | null = null;
    let retryTimer: number | undefined;
    let attempt = 0;

    const connect = () => {
      if (disposed) return;
      setState(attempt === 0 ? 'connecting' : 'reconnecting');

      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const params = new URLSearchParams({ workspace });
      if (lastSeqRef.current !== null) {
        params.set('after', String(lastSeqRef.current));
      }
      const url = `${proto}//${window.location.host}/ws?${params.toString()}`;
      ws = new WebSocket(url);

      ws.addEventListener('open', () => {
        if (disposed) {
          ws?.close();
          return;
        }
        attempt = 0;
        setState('connected');
      });

      ws.addEventListener('message', (ev) => {
        try {
          const frame = JSON.parse(String(ev.data)) as WsFrame;
          if (typeof frame?.seq === 'number') {
            if (lastSeqRef.current !== null && frame.seq <= lastSeqRef.current) return;
            lastSeqRef.current = frame.seq;
            onFrameRef.current(frame);
          }
        } catch {
          // ignore malformed frame
        }
      });

      ws.addEventListener('close', () => {
        if (disposed) return;
        setState('reconnecting');
        const delay = Math.min(4000, 500 * Math.pow(2, Math.min(attempt, 3)));
        attempt++;
        retryTimer = window.setTimeout(connect, delay);
      });

      ws.addEventListener('error', () => {
        ws?.close();
      });
    };

    connect();

    return () => {
      disposed = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      if (ws) ws.close();
    };
  }, [workspace]);

  return state;
}
