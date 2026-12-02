// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * What the user waits on while a sync runs in the background, so the sync can
 * show its progress, with Cancel, instead of the app seeming stuck (sync.ts
 * watches these).
 */

let waiters = 0;
let inputAt = 0;

/** Waits for `promise` on behalf of something the user did. */
export async function waitOnSyncFor<T>(promise: Promise<T>): Promise<T> {
    waiters++;
    try {
        return await promise;
    } finally {
        waiters--;
    }
}

/** How many things the user did are waiting now. */
export function syncWaiters(): number {
    return waiters;
}

/** When the user last pressed a key, clicked or touched the page. */
export function lastUserInputAt(): number {
    return inputAt;
}

/** The user pressed something, here or in a card frame, which posts its keys. */
export function noteUserInput(): void {
    inputAt = Date.now();
}

let listening = false;

export function watchUserInput(): void {
    if (listening) {
        return;
    }
    listening = true;
    for (const type of ["pointerdown", "keydown", "touchstart"]) {
        window.addEventListener(type, noteUserInput, { capture: true, passive: true });
    }
}
