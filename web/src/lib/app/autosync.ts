// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * When the app syncs on its own while it is open (sync.ts runs it). Desktop
 * only syncs when a profile opens and closes, but a browser tab is seldom
 * closed in a way the page hears of: it is hidden, then frozen or evicted. So
 * the collection also syncs after changes, when the page is hidden, now and
 * then while there are changes, and when it comes back online or into view
 * after a while. It never interrupts the user: not while they review a card in
 * view, nor with a window, dialog, menu or operation open, and never a one-way
 * sync, which needs them to choose.
 */

/** Minutes between syncs while there are changes, unless set in Preferences. */
export const DEFAULT_AUTO_SYNC_MINUTES = 5;
/** A sync follows this long after the last change. */
export const AUTO_SYNC_IDLE_MS = 60_000;
/** Once the app is free again after a sync had to wait, it tries this much later. */
export const AUTO_SYNC_RETRY_MS = 10_000;
/** Coming back online or into view, it also fetches other devices' changes if it last synced this long ago. */
export const AUTO_SYNC_STALE_MS = 10 * 60_000;

export type AutoSyncTrigger = "idle" | "periodic" | "hidden" | "visible" | "online" | "retry";

export interface AutoSyncSituation {
    profileOpen: boolean;
    /** The open/close preference is on, the while-open one too, and automatic syncs are not suspended. */
    enabled: boolean;
    loggedIn: boolean;
    online: boolean;
    /** A sync of the collection is running. */
    syncing: boolean;
    /** A window, dialog, menu or progress window is open. */
    busy: boolean;
    mainState: string;
    hidden: boolean;
    /** The reviewer is between showing and answering a card. */
    answering: boolean;
    /** AnkiWeb needs a one-way sync, which the user has to choose. */
    fullSyncRequired: boolean;
}

/**
 * Why an automatic sync cannot run now, or null when it can. The ones in
 * WAIT_FOR_USER clear by themselves, so the sync is tried again then.
 */
export type AutoSyncBlock = "off" | "loggedOut" | "offline" | "fullSync" | "syncing" | "busy" | "reviewing" | "screen";

export const WAIT_FOR_USER: ReadonlySet<AutoSyncBlock> = new Set(["syncing", "busy", "reviewing", "screen"]);

export function autoSyncBlock(s: AutoSyncSituation): AutoSyncBlock | null {
    if (!s.profileOpen || !s.enabled) {
        return "off";
    }
    if (!s.loggedIn) {
        return "loggedOut";
    }
    if (!s.online) {
        return "offline";
    }
    if (s.fullSyncRequired) {
        return "fullSync";
    }
    if (s.syncing) {
        return "syncing";
    }
    if (s.busy) {
        return "busy";
    }
    if (s.mainState === "review") {
        // a sync ends the study queue and undo; out of view, the reviewer
        // keeps its card unless the sync changed it
        return s.hidden && !s.answering ? null : "reviewing";
    }
    return s.mainState === "deckBrowser" || s.mainState === "overview" ? null : "screen";
}

/**
 * Whether there is reason to sync: changes made here, or ones AnkiWeb is
 * known to have; or, with `pull`, possibly ones from other devices.
 */
export function autoSyncWanted(
    options: { localChanges: boolean; required: "none" | "normal" | "full"; pull: boolean },
): boolean {
    return options.pull || options.localChanges || options.required === "normal";
}

/** Minutes from the preference, kept between 1 and 999, or 0 when off. */
export function autoSyncMinutesFrom(value: unknown): number {
    const minutes = Math.round(Number(value));
    if (!Number.isFinite(minutes) || minutes <= 0) {
        return 0;
    }
    return Math.min(minutes, 999);
}
