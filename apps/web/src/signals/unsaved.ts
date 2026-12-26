import { useEffect, useRef } from "react";

/**
 * Asks before the page is left while `unsaved` is true. Call the answer just
 * before the page navigates itself after a save.
 */
export function useUnsavedWarning(unsaved: boolean) {
  const released = useRef(false);
  useEffect(() => {
    if (!unsaved) return;
    released.current = false;
    const warn = (event: BeforeUnloadEvent) => {
      if (!released.current) event.preventDefault();
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsaved]);
  return () => {
    released.current = true;
  };
}
