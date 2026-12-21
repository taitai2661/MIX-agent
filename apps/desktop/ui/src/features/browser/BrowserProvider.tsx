import { createContext, useContext, useRef, type ReactNode } from "react";
import { useUi } from "@/lib/ui";
import { useWebviewBrowser, type WebviewBrowser } from "./useWebviewBrowser";

/**
 * One browser connection for the whole shell.
 *
 * The right panel's unified tab strip needs the page list, and the panel needs
 * the same instance so a tab switch or panel reopen never tears down a native
 * child WebView. Mounting `useWebviewBrowser` here above the panel keeps the
 * browser state, polling and session restore in one place. Restoring
 * yesterday's tabs is deferred until the browser is opened for the first time
 * in this session; the strip itself must not navigate on app start.
 */
const BrowserContext = createContext<WebviewBrowser | null>(null);

export function BrowserProvider({ children }: { children: ReactNode }) {
  const workspaceId = useUi((s) => s.workspaceId);
  const opened = useUi((s) => s.rightPanel === "browser");
  const everOpened = useRef(false);
  if (opened) everOpened.current = true;
  const browser = useWebviewBrowser(
    workspaceId,
    everOpened.current,
    everOpened.current,
  );
  return (
    <BrowserContext.Provider value={browser}>
      {children}
    </BrowserContext.Provider>
  );
}

/** Must be called below `BrowserProvider`. */
export function useBrowser(): WebviewBrowser {
  const browser = useContext(BrowserContext);
  if (!browser) throw new Error("BrowserProvider is missing");
  return browser;
}
