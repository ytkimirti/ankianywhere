// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

import { getRange, getSelection, setRange } from "./cross-browser";

function wrappedExceptForWhitespace(text: string, front: string, back: string): string {
    const normalizedText = text
        .replace(/&nbsp;/g, " ")
        .replace(/&#160;/g, " ")
        .replace(/\u00A0/g, " ");

    const match = normalizedText.match(/^(\s*)([^]*?)(\s*)$/)!;
    return match[1] + front + match[2] + back + match[3];
}

function moveCursorInside(selection: Selection, postfix: string): void {
    const range = getRange(selection)!;
    let node = range.endContainer;
    let offset = range.endOffset;

    if (node.nodeType !== Node.TEXT_NODE) {
        // Safari leaves the caret between nodes after inserting the HTML:
        // move it to the end of the text just before it
        let before: Node | null = node.childNodes[offset - 1] ?? null;
        while (before && before.nodeType !== Node.TEXT_NODE && before.lastChild) {
            before = before.lastChild;
        }
        if (!before || before.nodeType !== Node.TEXT_NODE) {
            return;
        }
        node = before;
        offset = before.textContent!.length;
    }
    if (!node.textContent!.slice(0, offset).endsWith(postfix)) {
        return;
    }

    range.setEnd(node, offset - postfix.length);
    range.collapse(false);

    setRange(selection, range);
}

export function wrapInternal(
    base: Element,
    front: string,
    back: string,
    plainText: boolean,
): void {
    const selection = getSelection(base)!;
    const range = getRange(selection);

    if (!range) {
        return;
    }

    const wasCollapsed = range.collapsed;
    const content = range.cloneContents();
    const span = document.createElement("span");
    span.appendChild(content);

    if (plainText) {
        const new_ = wrappedExceptForWhitespace(span.innerText, front, back);
        document.execCommand("inserttext", false, new_);
    } else {
        const new_ = wrappedExceptForWhitespace(span.innerHTML, front, back);
        document.execCommand("inserthtml", false, new_);
    }

    if (
        wasCollapsed
        /* ugly solution: treat <anki-mathjax> differently than other wraps */ && !front.includes(
            "<anki-mathjax",
        )
    ) {
        moveCursorInside(selection, back);
    }
}
