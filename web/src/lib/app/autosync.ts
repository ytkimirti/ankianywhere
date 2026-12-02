// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * When the app syncs on its own while it is open (sync.ts runs it). Desktop
 * only syncs when a profile opens and closes, but a browser tab is seldom
 * closed in a way the page hears of: it is hidden, then frozen or evicted. So
 * the collection also syncs when the page is hidden, once changes have rested
 * a while, and when it comes back online or into view after a while away.
 *
 * A sync drops the undo steps, so changes are left to rest for
 * AUTO_SYNC_QUIET_MS first, giving time to undo a mistake; a long session of
 * changes still syncs every so often (the preference). Hiding the page syncs
 * at once, as it may never be shown again. It never interrupts the user: not
 * while they review a card in view, nor with a window, dialog, menu or
 * operation open, and never a one-way sync, which needs them to choose.
 */

/** Changes wait this long without another change before they sync, so they can be undone. */
export const AUTO_SYNC_QUIET_MS = 5 * 60_000;
/** Minutes changes wait at most during a long session of them, unless set in Preferences. */
export const DEFAULT_AUTO_SYNC_MINUTES = 15;
/** The longest wait can be set no shorter than the quiet time. */
export const MIN_AUTO_SYNC_MINUTES = AUTO_SYNC_QUIET_MS / 60_000;
/** How often the timer looks for changes that have waited too long. */
export const AUTO_SYNC_TICK_MS = 60_000;
/** Once the app is free again after a sync had to wait, it tries this much later. */
export const AUTO_SYNC_RETRY_MS = 10_000;
/** A sync that hiding started, and that had to wait, tries again this soon: the page may soon be frozen. */
export const AUTO_SYNC_HIDDEN_RETRY_MS = 300;
/** Back online or in view after this long away, it also fetches other devices' changes. */
export const AUTO_SYNC_STALE_MS = 10 * 60_000;

export type AutoSyncTrigger = "idle" | "periodic" | "hidden" | "hiddenRetry" | "visible" | "online" | "retry";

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

export const WAIT_FOR_USER: ReadonlySet<AutoSyncBlock> = new Set(["busy", "reviewing", "screen"]);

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

/**
 * Whether changes made here may sync now, as far as undo goes: the page is
 * hidden as this runs, so it may never be shown again, or the changes have
 * rested long enough, or have waited `maxWaitMs` during a long session of
 * changes. Answers rest anyway: a long review would otherwise sync as soon
 * as the user leaves it, dropping the undo of the last answers. Without
 * changes here there is nothing to undo, so other devices' changes can be
 * fetched at any time.
 */
export function autoSyncDue(options: {
    trigger: AutoSyncTrigger;
    hidden: boolean;
    localChanges: boolean;
    now: number;
    lastChangeAt: number;
    firstChangeAt: number;
    /** The last change made in the reviewer, such as an answer. */
    lastReviewChangeAt: number;
    maxWaitMs: number;
}): boolean {
    const o = options;
    if (!o.localChanges || ((o.trigger === "hidden" || o.trigger === "hiddenRetry") && o.hidden)) {
        return true;
    }
    if (o.now - o.lastChangeAt >= AUTO_SYNC_QUIET_MS) {
        return true;
    }
    return o.now - o.firstChangeAt >= o.maxWaitMs && o.now - o.lastReviewChangeAt >= AUTO_SYNC_QUIET_MS;
}

/** After background syncs failed in a row, the next waits this long: a network that hangs would hold the app. */
const BACKOFF_MINUTES = [1, 2, 5, 10, 15];

export function autoSyncBackoffMs(failures: number): number {
    if (failures <= 0) {
        return 0;
    }
    return BACKOFF_MINUTES[Math.min(failures, BACKOFF_MINUTES.length) - 1] * 60_000;
}

/** Something the user did waits on a background sync, after which it shows its progress (see sync.ts). */
export const SYNC_PROGRESS_DELAY_MS = 300;

/**
 * Whether the user waits on a background sync: something they did awaits it
 * (an answer, a queued sync), or requests are queued behind it and the user
 * has pressed or typed since it started. Requests the app makes on its own
 * (a status check, a backup) do not count.
 */
export function userWaitsOnSync(options: {
    waiters: number;
    busyRequests: number;
    inputAt: number;
    syncStartedAt: number;
    hidden: boolean;
}): boolean {
    if (options.hidden) {
        return false;
    }
    // the sync itself is one request
    return options.waiters > 0 || (options.busyRequests > 1 && options.inputAt > options.syncStartedAt);
}

/** Minutes from the preference, kept between MIN_AUTO_SYNC_MINUTES and 999, or 0 when off. */
export function autoSyncMinutesFrom(value: unknown): number {
    const minutes = Math.round(Number(value));
    if (!Number.isFinite(minutes) || minutes <= 0) {
        return 0;
    }
    return Math.min(Math.max(minutes, MIN_AUTO_SYNC_MINUTES), 999);
}
