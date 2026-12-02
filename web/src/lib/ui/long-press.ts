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
/** How long after the finger lifts its click may still arrive. */
const RELEASE_CLICK_MS = 400;

const capture = { capture: true };

/**
 * Keeps the finger that opened a menu from also picking something in it: the
 * click its release sends would otherwise land on the menu's backdrop or an
 * item under the finger. Clicks are swallowed for as long as the finger stays
 * down, then the one its release sends, and only briefly after that so a hold
 * that ends without a click cannot eat the next real tap.
 */
function guardRelease(pointerId: number): void {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const done = () => {
        if (timer !== null) {
            clearTimeout(timer);
        }
        removeEventListener("click", onClick, capture);
        removeEventListener("pointerup", onRelease, capture);
        removeEventListener("pointercancel", onRelease, capture);
        removeEventListener("contextmenu", onContextMenu, capture);
    };
    const onClick = (event: Event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        done();
    };
    const onRelease = (event: PointerEvent) => {
        if (event.pointerId === pointerId && timer === null) {
            timer = setTimeout(done, RELEASE_CLICK_MS);
        }
    };
    // the same hold also fires `contextmenu` on Android, which must not reopen the menu
    const onContextMenu = (event: Event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    addEventListener("click", onClick, capture);
    addEventListener("pointerup", onRelease, capture);
    addEventListener("pointercancel", onRelease, capture);
    addEventListener("contextmenu", onContextMenu, capture);
}

export function longPress(node: HTMLElement, onPress: (event: PointerEvent) => void) {
    let handler = onPress;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let start: PointerEvent | null = null;

    const cancel = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
        start = null;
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
                guardRelease(at.pointerId);
                handler(at);
            }
        }, HOLD_MS);
    };

    const onPointerMove = (event: PointerEvent) => {
        if (start && Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) > SLOP_PX) {
            cancel();
        }
    };

    const onContextMenu = () => {
        if (start) {
            // the browser opens the menu itself (Android): let it, but still
            // keep the release from picking an item
            guardRelease(start.pointerId);
            cancel();
        }
    };

    node.addEventListener("pointerdown", onPointerDown);
    node.addEventListener("pointermove", onPointerMove);
    node.addEventListener("pointerup", cancel);
    node.addEventListener("pointercancel", cancel);
    node.addEventListener("contextmenu", onContextMenu);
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
            node.removeEventListener("contextmenu", onContextMenu);
        },
    };
}
