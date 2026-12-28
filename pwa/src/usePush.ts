import { useCallback, useEffect, useState, type RefObject } from "react";
import { existingSubscription, pushSupported, subscribe, unsubscribe } from "./push";
import type { WsClient } from "./wsClient";

export type PushState = "checking" | "unsupported" | "default" | "denied" | "on";

export function usePush(client: RefObject<WsClient | null>, vapidKey: string | null, connected: boolean) {
  const [state, setState] = useState<PushState>("checking");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!pushSupported()) return setState("unsupported");
    if (Notification.permission === "denied") return setState("denied");
    if (Notification.permission === "default") return setState("default");
    void existingSubscription().then((sub) => setState(sub ? "on" : "default"));
  }, []);

  // Re-register after every reconnect: the PC may have restarted or dropped the subscription.
  useEffect(() => {
    if (state !== "on" || !vapidKey || !connected) return;
    void subscribe(vapidKey)
      .then((subscription) => client.current?.send({ type: "PHONE_PUSH_SUBSCRIBE", subscription }))
      .catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }, [state, vapidKey, connected, client]);

  const enable = useCallback(async () => {
    setError(null);
    const permission = await Notification.requestPermission();
    if (permission !== "granted") return setState(permission === "denied" ? "denied" : "default");
    if (!vapidKey) return setError("Not connected to the PC yet. Try again in a moment.");
    try {
      const subscription = await subscribe(vapidKey);
      client.current?.send({ type: "PHONE_PUSH_SUBSCRIBE", subscription });
      setState("on");
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [client, vapidKey]);

  const disable = useCallback(async () => {
    const endpoint = await unsubscribe();
    if (endpoint) client.current?.send({ type: "PHONE_PUSH_UNSUBSCRIBE", endpoint });
    setState("default");
  }, [client]);

  const test = useCallback(() => client.current?.send({ type: "PHONE_PUSH_TEST" }), [client]);

  return { state, error, enable, disable, test };
}
