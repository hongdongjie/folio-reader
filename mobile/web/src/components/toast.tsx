import { useSyncExternalStore } from "react";

export interface ToastAction {
  label: string;
  onClick: () => void | Promise<void>;
}

export interface ToastItem {
  id: number;
  message: string;
  action?: ToastAction;
}

let nextToastId = 1;
let toasts: ToastItem[] = [];
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit() {
  for (const listener of listeners) {
    listener();
  }
}

export function dismissToast(id: number): void {
  const timer = timers.get(id);
  if (timer) {
    clearTimeout(timer);
    timers.delete(id);
  }
  toasts = toasts.filter((t) => t.id !== id);
  emit();
}

export function clearToasts(): void {
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
  if (toasts.length === 0) return;
  toasts = [];
  emit();
}

export function showToast(
  message: string,
  options?: { action?: ToastAction; durationMs?: number },
): number {
  const id = nextToastId++;
  const duration = options?.durationMs ?? (options?.action ? 4800 : 2400);
  // Keep only the latest single toast so banners never stack into tall towers on mobile.
  for (const timer of timers.values()) {
    clearTimeout(timer);
  }
  timers.clear();
  toasts = [{ id, message, action: options?.action }];
  emit();

  const timer = setTimeout(() => {
    dismissToast(id);
  }, duration);
  timers.set(id, timer);
  return id;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getSnapshot() {
  return toasts;
}

export function ToastViewport() {
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  if (items.length === 0) return null;

  return (
    <div className="m-toast-host" role="status" aria-live="polite">
      {items.map((item) => (
        <div key={item.id} className="m-toast">
          <span>{item.message}</span>
          {item.action && (
            <button
              type="button"
              className="m-toast-action"
              onClick={() => {
                const fn = item.action?.onClick;
                dismissToast(item.id);
                if (fn) void fn();
              }}
            >
              {item.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
