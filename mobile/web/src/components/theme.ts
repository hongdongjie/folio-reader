import type {
  FolioNativeEventMap,
  MobileResolvedTheme,
  MobileThemePreference,
} from "@shared/contracts";

export const THEME_APPEARANCE: Record<
  MobileResolvedTheme,
  { dark: boolean; bgHex: string; canvasHex: string; label: string }
> = {
  sugar: {
    dark: false,
    bgHex: "#F0ECE5",
    canvasHex: "#F9F8F5",
    label: "写味 · 糖",
  },
  light: {
    dark: false,
    bgHex: "#F5F5F3",
    canvasHex: "#FFFFFF",
    label: "写味 · 浅白",
  },
  dark: {
    dark: true,
    bgHex: "#151412",
    canvasHex: "#1C1B19",
    label: "写味 · 墨",
  },
};

export function getThemeAppearance(theme: MobileResolvedTheme): {
  dark: boolean;
  bgHex: string;
  canvasHex: string;
  label: string;
} {
  return THEME_APPEARANCE[theme];
}

export function resolveMobileTheme(
  preference: MobileThemePreference,
  systemPrefersDark: boolean,
): MobileResolvedTheme {
  if (preference === "system") {
    return systemPrefersDark ? "dark" : "sugar";
  }
  return preference;
}

export function applyThemeToDocument(theme: MobileResolvedTheme): void {
  const root = document.documentElement;
  root.setAttribute("data-theme", theme);
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) {
    meta.setAttribute("content", THEME_APPEARANCE[theme].bgHex);
  }
}

export function applyNativeInsets(
  insets: Partial<FolioNativeEventMap["insets-changed"]>,
): void {
  const style = document.documentElement.style;
  if (typeof insets.top === "number" && Number.isFinite(insets.top)) {
    style.setProperty("--native-inset-top", `${Math.max(0, insets.top)}px`);
  }
  if (typeof insets.bottom === "number" && Number.isFinite(insets.bottom)) {
    style.setProperty("--native-inset-bottom", `${Math.max(0, insets.bottom)}px`);
  }
  if (typeof insets.left === "number" && Number.isFinite(insets.left)) {
    style.setProperty("--native-inset-left", `${Math.max(0, insets.left)}px`);
  }
  if (typeof insets.right === "number" && Number.isFinite(insets.right)) {
    style.setProperty("--native-inset-right", `${Math.max(0, insets.right)}px`);
  }
  if (typeof insets.imeBottom === "number" && Number.isFinite(insets.imeBottom)) {
    style.setProperty("--native-inset-ime", `${Math.max(0, insets.imeBottom)}px`);
  }
}

/**
 * Safely subscribes to native `insets-changed` events without clobbering
 * any existing `window.__folioNativeEvent` listener installed by `mobile-core`.
 * Also falls back to `window.visualViewport` resize when running in a standard mobile browser.
 */
export function installInsetsBridge(): () => void {
  let receivedNativeIme = false;

  const handleEventPayload = (eventName: string, payloadJson: string) => {
    if (eventName !== "insets-changed") return;
    try {
      const parsed = JSON.parse(payloadJson) as Partial<
        FolioNativeEventMap["insets-changed"]
      >;
      if (typeof parsed.imeBottom === "number") {
        receivedNativeIme = true;
      }
      applyNativeInsets(parsed);
    } catch {
      // ignore malformed inset payload
    }
  };

  const prevHandler = window.__folioNativeEvent;
  const wrappedHandler = (eventName: string, payloadJson: string) => {
    handleEventPayload(eventName, payloadJson);
    prevHandler?.(eventName, payloadJson);
  };
  window.__folioNativeEvent = wrappedHandler;

  const onCustomInsets = (ev: Event) => {
    const detail = (ev as CustomEvent<Partial<FolioNativeEventMap["insets-changed"]>>).detail;
    if (detail) {
      if (typeof detail.imeBottom === "number") {
        receivedNativeIme = true;
      }
      applyNativeInsets(detail);
    }
  };
  window.addEventListener("folio-insets-changed", onCustomInsets);

  const vv = window.visualViewport;
  const onViewportResize = () => {
    if (receivedNativeIme || !vv) return;
    const keyboardHeight = Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop));
    document.documentElement.style.setProperty(
      "--native-inset-ime",
      keyboardHeight > 80 ? `${keyboardHeight}px` : "0px",
    );
  };
  vv?.addEventListener("resize", onViewportResize);

  return () => {
    if (window.__folioNativeEvent === wrappedHandler) {
      window.__folioNativeEvent = prevHandler;
    }
    window.removeEventListener("folio-insets-changed", onCustomInsets);
    vv?.removeEventListener("resize", onViewportResize);
  };
}
