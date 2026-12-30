import { useEffect, useState } from "react";

/**
 * True once the page script runs. Text, a choice or a click before that would
 * be lost, so the controls the server sends stay disabled until then.
 */
export function useReady() {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);
  return ready;
}
