import { sameKey, urlBase64ToUint8Array } from "./push-core";

export function pushSupported(): boolean {
  return typeof navigator !== "undefined" && "serviceWorker" in navigator && "PushManager" in window && "Notification" in window;
}

export async function registerWorker(): Promise<ServiceWorkerRegistration | null> {
  if (!pushSupported()) return null;
  try {
    return await navigator.serviceWorker.register("/sw.js");
  } catch {
    return null;
  }
}

export async function existingSubscription(): Promise<PushSubscription | null> {
  if (!(await registerWorker())) return null;
  const ready = await navigator.serviceWorker.ready;
  return ready.pushManager.getSubscription();
}

/** Subscribes, replacing a subscription made with a different server key. Permission must already be granted. */
export async function subscribe(vapidPublicKey: string): Promise<PushSubscriptionJSON> {
  if (!(await registerWorker())) throw new Error("Push is not supported here.");
  const ready = await navigator.serviceWorker.ready;
  const key = urlBase64ToUint8Array(vapidPublicKey);
  let sub = await ready.pushManager.getSubscription();
  if (sub && !sameKey(sub.options.applicationServerKey, key)) {
    await sub.unsubscribe();
    sub = null;
  }
  sub ??= await ready.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
  return sub.toJSON();
}

export async function unsubscribe(): Promise<string | null> {
  const sub = await existingSubscription();
  if (!sub) return null;
  const endpoint = sub.endpoint;
  await sub.unsubscribe();
  return endpoint;
}
