/**
 * How long to wait between two parses of a streaming reply. Parsing cost grows
 * with length, so long replies refresh less often and input stays responsive.
 */
export function refreshInterval(length: number) {
  return Math.max(150, Math.ceil(length / 50));
}

/**
 * Passes on the newest value at most once per refresh interval of its length.
 * A later value never postpones an update that is already scheduled.
 */
export function createThrottle(emit: (value: string) => void) {
  let latest = "";
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    push(value: string) {
      latest = value;
      if (timer !== undefined) return;
      const wait = last + refreshInterval(value.length) - Date.now();
      timer = setTimeout(
        () => {
          timer = undefined;
          last = Date.now();
          emit(latest);
        },
        Math.max(0, wait),
      );
    },
    cancel() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}
