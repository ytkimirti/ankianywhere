// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/** Popup menus (desktop's QMenu), rendered by MenuHost.svelte. */

import { writable } from "svelte/store";

export interface MenuItem {
    label: string;
    shortcut?: string;
    action?: () => void;
    checked?: boolean;
    disabled?: boolean;
    submenu?: MenuEntry[];
}

/** null draws a separator. */
export type MenuEntry = MenuItem | null;

/** How a menu is shown on touch screens; desktop ignores these. */
export interface MenuOptions {
    /** Shows each top-level item's submenu as a titled section, rather than a row to open. */
    sections?: boolean;
    /** A heading over the sheet. */
    title?: string;
}

export interface OpenMenu extends MenuOptions {
    id: number;
    items: MenuEntry[];
    x: number;
    y: number;
    /** The top of the element the menu opened below, if any. */
    anchorTop?: number;
    /** That element, so a tablet's popover can follow it when the screen turns or resizes. */
    anchor?: Element;
}

export const openMenus = writable<OpenMenu[]>([]);

let nextId = 1;

/**
 * Shows a menu at a point, or below an element. Plugins can add items to
 * menus through the hooks in $web/plugins before they are shown.
 */
export function popupMenu(
    items: MenuEntry[],
    at: { x: number; y: number } | Element,
    options: MenuOptions = {},
): void {
    let x: number;
    let y: number;
    let anchorTop: number | undefined;
    if (at instanceof Element) {
        const rect = at.getBoundingClientRect();
        x = rect.left;
        y = rect.bottom;
        anchorTop = rect.top;
    } else {
        ({ x, y } = at);
    }
    openMenus.set([{ id: nextId++, items, x, y, anchorTop, anchor: at instanceof Element ? at : undefined, ...options }]);
}

export function closeMenus(): void {
    openMenus.set([]);
}
