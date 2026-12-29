import type {KeyboardEvent} from 'react';

/** True for a field that takes typed text, where editor shortcuts stay out of the way. */
export function isTextInput(target: EventTarget | null): boolean {
    const el = target as HTMLElement | null;
    return !!el && (el.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName));
}

/** The Delete key, or the one marked so on a Mac, which sends Backspace. */
export function isDeleteKey(e: {key: string}): boolean {
    return e.key === 'Delete' || (e.key === 'Backspace' && /^Mac/.test(navigator.platform));
}

/**
 * For the `onKeyDown` of a widget with a selection of its own: while the focus is inside it, Delete is
 * about that selection, and the editor's shortcut, which deletes from the scene, leaves the key alone.
 */
export function takeDeleteKey(e: KeyboardEvent, remove?: () => void): void {
    if (!isDeleteKey(e) || isTextInput(e.target)) {
        return;
    }
    e.preventDefault();
    // A key held down deletes one thing only.
    if (!e.repeat) {
        remove?.();
    }
}
