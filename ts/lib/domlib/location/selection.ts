// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

import { getRange, getSelection } from "@tslib/cross-browser";

import type { CaretLocation } from "./location";
import { compareLocations, Position } from "./location";
import { getNodeCoordinates } from "./node";

export interface SelectionLocationCollapsed {
    readonly anchor: CaretLocation;
    readonly collapsed: true;
}

export interface SelectionLocationContent {
    readonly anchor: CaretLocation;
    readonly focus: CaretLocation;
    readonly collapsed: false;
    readonly direction: "forward" | "backward";
}

export type SelectionLocation = SelectionLocationCollapsed | SelectionLocationContent;

export function getSelectionLocation(base: Node): SelectionLocation | null {
    const selection = getSelection(base)!;
    const range = getRange(selection);

    if (!range) {
        return null;
    }

    const collapsed = range.collapsed;
    let anchorNode = selection.anchorNode!;
    let anchorOffset = selection.anchorOffset;
    let focusNode = selection.focusNode!;
    let focusOffset = selection.focusOffset;
    if (!anchorNode || !base.contains(anchorNode)) {
        // WebKit reports the shadow host; the range holds the nodes inside it
        anchorNode = range.startContainer;
        anchorOffset = range.startOffset;
        focusNode = range.endContainer;
        focusOffset = range.endOffset;
    }
    const anchorCoordinates = getNodeCoordinates(anchorNode, base);
    const anchor = { coordinates: anchorCoordinates, offset: anchorOffset };

    if (collapsed) {
        return { anchor, collapsed };
    }

    const focusCoordinates = getNodeCoordinates(focusNode, base);
    const focus = { coordinates: focusCoordinates, offset: focusOffset };
    const order = compareLocations(anchor, focus);

    const direction = order === Position.After ? "backward" : "forward";

    return {
        anchor,
        focus,
        collapsed,
        direction,
    };
}
