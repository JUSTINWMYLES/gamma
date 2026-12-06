/**
 * client/app/src/stores/toast.ts
 *
 * Lightweight, non-blocking notifications (e.g. server "error" messages such
 * as "Waiting for 2 players to ready up", which used to be dropped with a
 * console warning because nothing listened for them).
 */
import { writable } from "svelte/store";

export type ToastTone = "info" | "success" | "error";

export interface Toast {
  id: number;
  message: string;
  tone: ToastTone;
}

export const toasts = writable<Toast[]>([]);

let nextId = 1;
const MAX_TOASTS = 3;

export function dismissToast(id: number): void {
  toasts.update((list) => list.filter((t) => t.id !== id));
}

export function showToast(message: string, tone: ToastTone = "info", durationMs = 4500): void {
  const text = message.trim();
  if (!text) return;
  const id = nextId++;
  toasts.update((list) => {
    // Collapse duplicates (servers can repeat the same message quickly).
    const without = list.filter((t) => t.message !== text);
    return [...without, { id, message: text, tone }].slice(-MAX_TOASTS);
  });
  setTimeout(() => dismissToast(id), durationMs);
}
