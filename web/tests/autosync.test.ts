// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

// @ts-nocheck: run with `bun test web/tests`; bun:test has no types in this repo

import { describe, expect, test } from "bun:test";

import {
    AUTO_SYNC_QUIET_MS,
    autoSyncBlock,
    autoSyncDue,
    autoSyncMinutesFrom,
    autoSyncWanted,
    DEFAULT_AUTO_SYNC_MINUTES,
    WAIT_FOR_USER,
} from "../src/lib/app/autosync";

const free = (over = {}) => ({
    profileOpen: true,
    enabled: true,
    loggedIn: true,
    online: true,
    syncing: false,
    busy: false,
    mainState: "deckBrowser",
    hidden: false,
    answering: false,
    fullSyncRequired: false,
    ...over,
});

describe("autoSyncBlock", () => {
    test("runs on the deck list and overview when nothing is going on", () => {
        expect(autoSyncBlock(free())).toBeNull();
        expect(autoSyncBlock(free({ mainState: "overview" }))).toBeNull();
        expect(autoSyncBlock(free({ hidden: true }))).toBeNull();
    });

    test("needs it turned on, a login and a connection", () => {
        expect(autoSyncBlock(free({ enabled: false }))).toBe("off");
        expect(autoSyncBlock(free({ profileOpen: false }))).toBe("off");
        expect(autoSyncBlock(free({ loggedIn: false }))).toBe("loggedOut");
        expect(autoSyncBlock(free({ online: false }))).toBe("offline");
    });

    test("leaves a one-way sync to the user", () => {
        expect(autoSyncBlock(free({ fullSyncRequired: true }))).toBe("fullSync");
        expect(autoSyncBlock(free({ fullSyncRequired: true, hidden: true }))).toBe("fullSync");
    });

    test("waits for syncs, windows, dialogs and operations", () => {
        expect(autoSyncBlock(free({ syncing: true }))).toBe("syncing");
        expect(autoSyncBlock(free({ busy: true }))).toBe("busy");
        expect(autoSyncBlock(free({ busy: true, hidden: true }))).toBe("busy");
    });

    test("reviews only sync out of view, and not mid-answer", () => {
        expect(autoSyncBlock(free({ mainState: "review" }))).toBe("reviewing");
        expect(autoSyncBlock(free({ mainState: "review", hidden: true }))).toBeNull();
        expect(autoSyncBlock(free({ mainState: "review", hidden: true, answering: true }))).toBe("reviewing");
    });

    test("other screens wait", () => {
        expect(autoSyncBlock(free({ mainState: "profiles" }))).toBe("screen");
        expect(autoSyncBlock(free({ mainState: "startup" }))).toBe("screen");
    });

    test("only what the user is doing is waited out", () => {
        for (const block of ["syncing", "busy", "reviewing", "screen"]) {
            expect(WAIT_FOR_USER.has(block)).toBe(true);
        }
        for (const block of ["off", "loggedOut", "offline", "fullSync"]) {
            expect(WAIT_FOR_USER.has(block)).toBe(false);
        }
    });
});

describe("autoSyncWanted", () => {
    test("only with something to sync", () => {
        expect(autoSyncWanted({ localChanges: false, required: "none", pull: false })).toBe(false);
        expect(autoSyncWanted({ localChanges: true, required: "none", pull: false })).toBe(true);
        expect(autoSyncWanted({ localChanges: false, required: "normal", pull: false })).toBe(true);
        expect(autoSyncWanted({ localChanges: false, required: "none", pull: true })).toBe(true);
        expect(autoSyncWanted({ localChanges: false, required: "full", pull: false })).toBe(false);
    });
});

describe("autoSyncDue", () => {
    const MIN = 60_000;
    const due = (over = {}) =>
        autoSyncDue({
            trigger: "idle",
            pull: false,
            localChanges: true,
            now: 100 * MIN,
            lastChangeAt: 100 * MIN,
            firstChangeAt: 100 * MIN,
            maxWaitMs: DEFAULT_AUTO_SYNC_MINUTES * MIN,
            ...over,
        });

    test("changes rest 5 minutes first, so they can be undone", () => {
        expect(AUTO_SYNC_QUIET_MS).toBe(5 * MIN);
        expect(due({ lastChangeAt: 99 * MIN })).toBe(false);
        expect(due({ lastChangeAt: 95 * MIN + 1 })).toBe(false);
        expect(due({ lastChangeAt: 95 * MIN, firstChangeAt: 95 * MIN })).toBe(true);
        for (const trigger of ["idle", "periodic", "retry", "online", "visible"]) {
            expect(due({ trigger, lastChangeAt: 98 * MIN })).toBe(false);
        }
    });

    test("a long session of changes still syncs every 15 minutes", () => {
        expect(due({ lastChangeAt: 99 * MIN, firstChangeAt: 86 * MIN })).toBe(false);
        expect(due({ lastChangeAt: 99 * MIN, firstChangeAt: 85 * MIN })).toBe(true);
        expect(due({ lastChangeAt: 99 * MIN, firstChangeAt: 90 * MIN, maxWaitMs: 10 * MIN })).toBe(true);
    });

    test("leaving the page, or coming back after a while, syncs at once", () => {
        expect(due({ trigger: "hidden" })).toBe(true);
        expect(due({ trigger: "hiddenRetry" })).toBe(true);
        expect(due({ trigger: "visible", pull: true })).toBe(true);
        expect(due({ trigger: "online", pull: true })).toBe(true);
    });

    test("without changes here there is nothing to undo", () => {
        expect(due({ localChanges: false })).toBe(true);
    });
});

describe("autoSyncMinutesFrom", () => {
    test("keeps the preference sensible", () => {
        expect(autoSyncMinutesFrom(15)).toBe(15);
        expect(autoSyncMinutesFrom("10")).toBe(10);
        expect(autoSyncMinutesFrom(0)).toBe(0);
        expect(autoSyncMinutesFrom(-3)).toBe(0);
        expect(autoSyncMinutesFrom(null)).toBe(0);
        expect(autoSyncMinutesFrom(undefined)).toBe(0);
        expect(autoSyncMinutesFrom("x")).toBe(0);
        expect(autoSyncMinutesFrom(7.4)).toBe(7);
        expect(autoSyncMinutesFrom(5000)).toBe(999);
    });

    test("never shorter than the time changes rest", () => {
        expect(autoSyncMinutesFrom(1)).toBe(5);
        expect(autoSyncMinutesFrom(4)).toBe(5);
    });
});
