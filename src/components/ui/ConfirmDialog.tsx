import { createRoot } from 'react-dom/client';
import ConfirmDialogView from './ConfirmDialogView';

/**
 * The application's own confirmation window (14/12/2026). The browser's confirm() box opened, in
 * the installed application, like a page inside the page (« un onglet dans l'onglet ») on every
 * deletion of every screen. `await confirmDialog('Supprimer cette gare ?')` returns true or false.
 */
export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button (deletions). Default: guessed from the words of the message. */
  danger?: boolean;
  /** A text to write before confirming (reason of a forced deletion): its minimum length */
  reasonMinLength?: number;
  reasonLabel?: string;
  /**
   * A name to type before the button is enabled, like deleting a GitHub repository (14/12/2026):
   * « Adjame – Daloa » typed as « adjame - daloa » counts (case, accents, dashes, spaces).
   */
  typeToConfirm?: string;
  /** What the name is: « de la gare », « de l'itinéraire »… */
  typeToConfirmWhat?: string;
}

function open(options: ConfirmOptions): Promise<string | null> {
  return new Promise(resolve => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const done = (value: string | null) => {
      root.unmount();
      host.remove();
      resolve(value);
    };
    root.render(<ConfirmDialogView options={options} onDone={done} />);
  });
}

/** true when the user confirms, false when he cancels (button, Échap or a click outside) */
export async function confirmDialog(options: string | ConfirmOptions): Promise<boolean> {
  const value = await open(typeof options === 'string' ? { message: options } : options);
  return value !== null;
}

/** The reason written by the user, or null when he cancels */
export function reasonDialog(options: ConfirmOptions & { reasonMinLength: number }): Promise<string | null> {
  return open(options);
}
