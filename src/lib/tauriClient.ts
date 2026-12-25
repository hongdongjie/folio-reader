import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { FolioEvents, FolioIpcCommands } from "@/contracts/ipc";

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export async function callIpc<K extends keyof FolioIpcCommands>(
  command: K,
  args: FolioIpcCommands[K]["args"],
): Promise<FolioIpcCommands[K]["result"]> {
  if (!isTauriRuntime()) {
    throw new Error(`IPC 命令 ${String(command)} 仅在 Folio 桌面端可用`);
  }
  return invoke<FolioIpcCommands[K]["result"]>(String(command), args as Record<string, unknown>);
}

export async function subscribeEvent<K extends keyof FolioEvents>(
  event: K,
  handler: (payload: FolioEvents[K]) => void,
): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return () => {};
  }
  return listen<FolioEvents[K]>(String(event), (ev) => handler(ev.payload));
}
