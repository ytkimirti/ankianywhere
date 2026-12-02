// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * Which shell the main window uses. Touch screens get their own: phones a
 * header and a bottom tab bar, tablets desktop's toolbar with finger-sized
 * targets; both show menus as sheets. Chosen by the primary pointer and the
 * viewport's size, not the user agent (iPads report a Mac's). A phone in
 * landscape and an iPad in a narrow split view count as phones.
 *
 * The choice is also set on <html> as data-layout="phone|tablet|desktop", so
 * styles (plugins' too) can follow it.
 */

import { readable } from "svelte/store";

export type Layout = "phone" | "tablet" | "desktop";

const touch = matchMedia("(pointer: coarse)");
const compact = matchMedia("(max-width: 699px), (max-height: 499px)");

function current(): Layout {
    if (!touch.matches) {
        return "desktop";
    }
    return compact.matches ? "phone" : "tablet";
}

export function getLayout(): Layout {
    return current();
}

export const layout = readable<Layout>(current(), (set) => {
    const update = () => {
        const value = current();
        document.documentElement.dataset.layout = value;
        set(value);
    };
    update();
    touch.addEventListener("change", update);
    compact.addEventListener("change", update);
    return () => {
        touch.removeEventListener("change", update);
        compact.removeEventListener("change", update);
    };
});

// set before the first render, so nothing shows in the wrong shell
document.documentElement.dataset.layout = current();
