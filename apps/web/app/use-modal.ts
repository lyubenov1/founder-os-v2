import { useEffect, useRef, type SyntheticEvent } from "react";

/**
 * Opens a dialog as a modal when it is mounted. Closing gives the focus back
 * to where it was, with the caret and selection the text field had: the
 * browser alone may move the caret to the start.
 */
export function useModal(onClose: () => void) {
  const dialog = useRef<HTMLDialogElement>(null);
  const before = useRef<{
    element: Element | null;
    start: number | null;
    end: number | null;
  }>({ element: null, start: null, end: null });

  useEffect(() => {
    if (dialog.current?.open) return;
    const element = document.activeElement;
    const text =
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLInputElement;
    before.current = {
      element,
      start: text ? element.selectionStart : null,
      end: text ? element.selectionEnd : null,
    };
    dialog.current?.showModal();
  }, []);

  /** Also reports the close at once: the close event comes too late for the next shortcut. */
  function close() {
    dialog.current?.close();
    const { element, start, end } = before.current;
    if (
      start !== null &&
      (element instanceof HTMLTextAreaElement ||
        element instanceof HTMLInputElement)
    )
      element.setSelectionRange(start, end);
    onClose();
  }

  return {
    close,
    props: {
      ref: dialog,
      onCancel: (event: SyntheticEvent) => {
        event.preventDefault();
        close();
      },
      onClose,
    },
  };
}
