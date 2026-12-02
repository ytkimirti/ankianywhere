// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/* eslint
@typescript-eslint/triple-slash-reference: "off",
 */
/// <reference path="shadow-dom.d.ts" />

/**
 * Gecko has no .getSelection on ShadowRoot, only .activeElement
 */
export function getSelection(element: Node): Selection | null {
    const root = element.getRootNode();

    if (root.getSelection) {
        return root.getSelection();
    }

    const selection = document.getSelection();
    if (selection && root instanceof ShadowRoot) {
        shadowRoots.set(selection, root);
    }
    return selection;
}

/** The shadow root each document selection was last asked for (see getRange). */
const shadowRoots = new WeakMap<Selection, ShadowRoot>();

type ComposedRanges = (...args: unknown[]) => StaticRange[];

/**
 * WebKit has no .getSelection on ShadowRoot either, and its document
 * selection reports the shadow host instead of the nodes inside the shadow
 * root. getComposedRanges, given the root, reports those nodes.
 */
function composedRange(selection: Selection, root: ShadowRoot): Range | null {
    const getComposedRanges = (selection as unknown as { getComposedRanges?: ComposedRanges })
        .getComposedRanges;
    if (!getComposedRanges) {
        return null;
    }
    for (const args of [[{ shadowRoots: [root] }], [root]]) {
        try {
            const [composed] = getComposedRanges.apply(selection, args);
            if (composed && composed.startContainer.getRootNode() === root) {
                const range = document.createRange();
                range.setStart(composed.startContainer, composed.startOffset);
                range.setEnd(composed.endContainer, composed.endOffset);
                return range;
            }
        } catch {
            // the other signature
        }
    }
    return null;
}

/**
 * Browser has potential support for multiple ranges per selection built in,
 * but in reality only Gecko supports it.
 * If there are multiple ranges, the latest range is the _main_ one.
 */
export function getRange(selection: Selection): Range | null {
    const rangeCount = selection.rangeCount;
    const range = rangeCount === 0 ? null : selection.getRangeAt(rangeCount - 1);

    const root = shadowRoots.get(selection);
    if (root && range?.startContainer.getRootNode() !== root) {
        const inside = composedRange(selection, root);
        if (inside) {
            // a copy: callers that change it must add it to the selection again
            return inside;
        }
    }
    return range;
}

/**
 * Makes the range the selection. WebKit does not add a range inside a shadow
 * root to the selection, but moves the selection to its ends.
 */
export function setRange(selection: Selection, range: Range): void {
    selection.removeAllRanges();
    selection.addRange(range);
    if (selection.rangeCount === 0) {
        selection.setBaseAndExtent(
            range.startContainer,
            range.startOffset,
            range.endContainer,
            range.endOffset,
        );
    }
}

/**
 * Avoid using selection.isCollapsed: it will always return
 * true in shadow root in Gecko
 * (this bug seems to also happens in Blink)
 */
export function isSelectionCollapsed(selection: Selection): boolean {
    return getRange(selection)!.collapsed;
}
