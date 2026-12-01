// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * Touch and hold opens an element's context menu. iOS and iPadOS Safari
 * never fire `contextmenu` for a touch, so without this, menus that desktop
 * opens with a right click (the browser sidebar's rename and delete, the
 * table's row menu) cannot be reached on a phone or tablet.
 */

const HOLD_MS = 500;
/** A finger moving further than this is scrolling, not holding. */
const SLOP_PX = 10;

export function longPress(node: HTMLElement, onPress: (event: PointerEvent) => void) {
    let handler = onPress;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let start: PointerEvent | null = null;
    // the contextmenu event the same hold fires on Android, which already opened the menu
    let pressedAt = 0;

    const cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        start = null;
    };

    /** Swallows the click the lifted finger sends, which would otherwise pick a menu item. */
    const swallowClick = () => {
        const stop = (event: Event) => {
            event.preventDefault();
            event.stopPropagation();
        };
        addEventListener("click", stop, { capture: true, once: true });
        // a hold that ends without a click must not eat the next real tap
        setTimeout(() => removeEventListener("click", stop, { capture: true }), 800);
    };

    const onPointerDown = (event: PointerEvent) => {
        if (event.pointerType === "mouse" || !event.isPrimary) {
            return;
        }
        cancel();
        start = event;
        timer = setTimeout(() => {
            const at = start;
            cancel();
            if (at) {
                pressedAt = Date.now();
                swallowClick();
                handler(at);
            }
        }, HOLD_MS);
    };

    const onPointerMove = (event: PointerEvent) => {
        if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > SLOP_PX) {
            cancel();
        }
    };

    const onContextMenu = (event: Event) => {
        if (timer !== null) {
            // the browser opens it itself (Android): let it
            cancel();
        } else if (Date.now() - pressedAt < 1500) {
            event.preventDefault();
            event.stopImmediatePropagation();
        }
    };

    node.addEventListener("pointerdown", onPointerDown);
    node.addEventListener("pointermove", onPointerMove);
    node.addEventListener("pointerup", cancel);
    node.addEventListener("pointercancel", cancel);
    node.addEventListener("contextmenu", onContextMenu, { capture: true });
    return {
        update(next: (event: PointerEvent) => void) {
            handler = next;
        },
        destroy() {
            cancel();
            node.removeEventListener("pointerdown", onPointerDown);
            node.removeEventListener("pointermove", onPointerMove);
            node.removeEventListener("pointerup", cancel);
            node.removeEventListener("pointercancel", cancel);
            node.removeEventListener("contextmenu", onContextMenu, { capture: true });
        },
    };
}
