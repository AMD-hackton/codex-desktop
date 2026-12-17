import { invoke } from "@tauri-apps/api/core";

export type DesktopTrayStatus = {
  keepInMenuBar: boolean;
  trayAvailable: boolean;
};

export function desktopTrayStatus(): Promise<DesktopTrayStatus> {
  return invoke<DesktopTrayStatus>("desktop_tray_status");
}

export function desktopSetKeepInMenuBar(enabled: boolean): Promise<DesktopTrayStatus> {
  return invoke<DesktopTrayStatus>("desktop_set_keep_in_menu_bar", { enabled });
}

export function desktopCloseWindow(): Promise<boolean> {
  return invoke<boolean>("desktop_close_window");
}

export function desktopQuit(): Promise<void> {
  return invoke<void>("desktop_quit");
}
