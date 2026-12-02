// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

// @ts-nocheck: run with `bun test web/tests`; bun:test has no types in this repo

// What a background sync guarantees the user: it is done before it shows a
// dialog, its progress window closes as it ends or is cancelled, and a failure
// backs it off until a success, a manual sync or the connection coming back.
// sync.ts runs here with the engine, the backend and the screens faked.

import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { get, writable } from "svelte/store";

import { mockTranslations } from "./ftl-mock";

mockTranslations();

const { BackendError: BackendErrorProto, BackendError_Kind } = await import("@generated/anki/backend_pb");
const { SyncCollectionResponse_ChangesRequired, SyncStatusResponse_Required } = await import("@generated/anki/sync_pb");
const { BackendError } = await import("../src/lib/engine/client");

// the page
const listeners = { window: new Map(), document: new Map() };
const target = (map) => ({
    addEventListener: (type, fn) => map.set(type, [...(map.get(type) ?? []), fn]),
    removeEventListener: () => {},
});
globalThis.window = target(listeners.window);
globalThis.document = { ...target(listeners.document), visibilityState: "visible" };
Object.defineProperty(globalThis.navigator, "onLine", { configurable: true, get: () => true });
const fire = (map, type) => (map.get(type) ?? []).forEach((fn) => fn(new Event(type)));

// the engine and backend
let pending = null;
const calls = { syncCollection: 0, syncStatus: 0, dialogs: [] };
let nextSync = () => Promise.resolve(syncOk());
const syncOk = () => ({
    required: SyncCollectionResponse_ChangesRequired.NO_CHANGES,
    hostNumber: 0,
    newEndpoint: "",
    serverMessage: "",
    serverMediaUsn: 0,
});
const authError = () =>
    new BackendError(new BackendErrorProto({ kind: BackendError_Kind.SYNC_AUTH_ERROR, message: "login refused" }));
const networkError = () =>
    new BackendError(new BackendErrorProto({ kind: BackendError_Kind.NETWORK_ERROR, message: "timed out" }));
const interrupted = () =>
    new BackendError(new BackendErrorProto({ kind: BackendError_Kind.INTERRUPTED, message: "500: Interrupted" }));

/** A sync request that answers when the test says. */
function heldSync() {
    let answer;
    const promise = new Promise((resolve, reject) => (answer = { resolve, reject }));
    pending = answer;
    return promise;
}

let engineRequests = 1;
let abortError = interrupted;
const engine = {
    busyRequests: () => engineRequests,
    waitIdle: async () => {},
    setNetworkTimeout: () => {},
    onProgress: () => () => {},
    onBackground: () => () => {},
    abort: () => pending?.reject(abortError()),
};

mock.module("@generated/backend", () => ({
    syncCollection: () => {
        calls.syncCollection++;
        return nextSync();
    },
    syncStatus: async () => {
        calls.syncStatus++;
        return { required: SyncStatusResponse_Required.NORMAL_SYNC, newEndpoint: "" };
    },
    syncLogin: async () => ({}),
    syncMedia: async () => {},
    abortMediaSync: async () => {},
    fullUploadOrDownload: async () => {},
    getDeckNames: async () => ({ entries: [{}] }),
}));
mock.module("../src/lib/app/backend", () => ({ getEngine: () => engine, engineBusy: () => false }));
const mainState = writable("deckBrowser");
mock.module("../src/lib/app/main", () => ({ mainState, reset: () => {}, updateUndoActions: async () => {} }));
mock.module("../src/lib/app/media", () => ({ mediaArrived: writable(0) }));
mock.module("../src/lib/app/menus", () => ({ openMenus: writable([]) }));
mock.module("../src/lib/app/ops", () => ({ onOpChanges: () => () => {} }));
const config = new Map();
mock.module("../src/lib/app/profiles", () => ({
    backupBeforeChange: async () => true,
    backupNow: async () => {},
    currentProfile: writable("User 1"),
    forceMediaResync: async () => {},
    getProfileConfig: (key, fallback) => (config.has(key) ? config.get(key) : fallback),
    setProfileConfig: (key, value) => config.set(key, value),
}));
mock.module(
    "../src/lib/app/pwa",
    () => ({ requestPersistentStorage: async () => true, storagePersisted: writable(true) }),
);
mock.module("../src/lib/app/reviewer", () => ({
    reviewer: { beforeSync: async () => null, afterSync: async () => {}, state: null },
    reviewerState: writable(null),
}));
const windows = writable([]);
mock.module("../src/lib/app/windows", () => ({ closeAllWindows: async () => true, windows }));

const sync = await import("../src/lib/app/sync");
const { cancelProgress, progressState } = await import("../src/lib/app/progress");
const { waitOnSyncFor } = await import("../src/lib/app/syncwait");
const { dialogs } = await import("../src/lib/app/dialogs");
sync.watchForChanges();
// what is true as each dialog opens; then the user taps OK
const seen = new Set();
dialogs.subscribe((list) => {
    for (const dialog of list.filter((d) => !seen.has(d.id))) {
        seen.add(dialog.id);
        const kind = dialog.kind ?? "info";
        calls.dialogs.push({
            kind,
            text: dialog.text,
            syncing: get(sync.syncState).syncing,
            progress: get(progressState),
        });
        queueMicrotask(() => dialog.resolve({ button: "ok" }));
    }
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
    config.clear();
    config.set("syncKey", "key");
    config.set("syncMedia", false);
    calls.syncCollection = calls.syncStatus = 0;
    calls.dialogs = [];
    nextSync = () => Promise.resolve(syncOk());
    sync.syncState.update((s) => ({ ...s, required: "normal" }));
});
let stopWaiting = () => {};
afterEach(() => {
    stopWaiting();
    setSystemTime();
});

/** Something the user did waits on the running sync, as an answer does, until the test ends. */
function userWaits() {
    void waitOnSyncFor(new Promise((resolve) => (stopWaiting = resolve)));
}

describe("a background sync", () => {
    test("is done, with its progress closed, before it shows the login warning", async () => {
        nextSync = heldSync;
        const run = sync.syncCollectionAndMedia({ background: true });
        userWaits();
        await sleep(600);
        expect(get(progressState)).not.toBeNull();
        pending.reject(authError());
        await run;
        expect(calls.dialogs).toHaveLength(1);
        expect(calls.dialogs[0]).toMatchObject({ kind: "warning", syncing: false, progress: null });
        expect(config.get("syncKey")).toBeNull();
    });

    test("is done before it shows AnkiWeb's message", async () => {
        nextSync = heldSync;
        const run = sync.syncCollectionAndMedia({ background: true });
        userWaits();
        await sleep(600);
        pending.resolve({ ...syncOk(), serverMessage: "<b>notice</b>" });
        await run;
        expect(calls.dialogs).toEqual([{ kind: "info", text: "<b>notice</b>", syncing: false, progress: null }]);
    });

    test("shows no progress when nobody waits on it", async () => {
        nextSync = heldSync;
        const run = sync.syncCollectionAndMedia({ background: true });
        await sleep(600);
        expect(get(progressState)).toBeNull();
        pending.resolve(syncOk());
        await run;
    });

    test("closes its progress when it finishes", async () => {
        nextSync = heldSync;
        const run = sync.syncCollectionAndMedia({ background: true });
        userWaits();
        await sleep(600);
        expect(get(progressState)?.cancellable).toBe(true);
        pending.resolve(syncOk());
        await run;
        expect(get(progressState)).toBeNull();
        expect(get(sync.syncState).syncing).toBe(false);
    });

    test("closes its progress when cancelled, quietly", async () => {
        nextSync = heldSync;
        const run = sync.syncCollectionAndMedia({ background: true });
        userWaits();
        await sleep(600);
        cancelProgress();
        await run;
        expect(get(progressState)).toBeNull();
        expect(get(sync.syncState).syncing).toBe(false);
        expect(calls.dialogs).toEqual([]);
    });
});

describe("a Sync the user pressed during a background sync", () => {
    test("is cancelled with it from the progress window", async () => {
        // a request cut off mid-transfer fails as a network error
        abortError = networkError;
        nextSync = heldSync;
        const background = sync.syncCollectionAndMedia({ background: true });
        const pressed = sync.syncCollectionAndMedia();
        await sleep(600);
        expect(get(progressState)?.cancellable).toBe(true);
        cancelProgress();
        await Promise.all([background, pressed]);
        abortError = interrupted;
        expect(calls.syncCollection).toBe(1);
        expect(get(progressState)).toBeNull();
    });

    test("runs after it otherwise", async () => {
        nextSync = heldSync;
        const background = sync.syncCollectionAndMedia({ background: true });
        const pressed = sync.syncCollectionAndMedia();
        await sleep(50);
        nextSync = () => Promise.resolve(syncOk());
        pending.resolve(syncOk());
        await Promise.all([background, pressed]);
        expect(calls.syncCollection).toBe(2);
    });
});

describe("leaving during a background sync", () => {
    afterEach(() => (engineRequests = 1));

    test("asks only when something the user started waits behind it", async () => {
        nextSync = heldSync;
        const background = sync.syncCollectionAndMedia({ background: true });
        await sleep(50);
        expect(sync.userWaitsBehindSync()).toBe(false);
        // an import or a save waits in the engine
        engineRequests = 2;
        expect(sync.userWaitsBehindSync()).toBe(true);
        engineRequests = 1;
        // a Sync the user pressed
        const pressed = sync.syncCollectionAndMedia();
        expect(sync.userWaitsBehindSync()).toBe(true);
        nextSync = () => Promise.resolve(syncOk());
        pending.resolve(syncOk());
        await Promise.all([background, pressed]);
    });
});

describe("AnkiWeb's messages", () => {
    const withMessage = (serverMessage) => () => Promise.resolve({ ...syncOk(), serverMessage });

    test("from background syncs show once a session", async () => {
        nextSync = withMessage("once");
        await sync.syncCollectionAndMedia({ background: true });
        await sync.syncCollectionAndMedia({ background: true });
        expect(calls.dialogs.map((d) => d.text)).toEqual(["once"]);
        // a sync the user started shows it again
        await sync.syncCollectionAndMedia();
        expect(calls.dialogs.map((d) => d.text)).toEqual(["once", "once"]);
    });

    test("wait until no window is open", async () => {
        windows.set([{ id: 1 }]);
        nextSync = withMessage("later");
        await sync.syncCollectionAndMedia({ background: true });
        expect(calls.dialogs).toEqual([]);
        windows.set([]);
        expect(calls.dialogs.map((d) => d.text)).toEqual(["later"]);
    });
});

describe("after a failed background sync", () => {
    // a frozen clock, moved by hand, from a clean success
    let now;
    const wait = (ms) => setSystemTime(new Date(now += ms));
    beforeEach(async () => {
        now = Date.now();
        setSystemTime(new Date(now));
        await sync.syncCollectionAndMedia();
        calls.syncCollection = 0;
    });
    async function fail() {
        nextSync = () => Promise.reject(networkError());
        await sync.syncCollectionAndMedia({ background: true });
        nextSync = () => Promise.resolve(syncOk());
        calls.syncCollection = 0;
    }
    const tryAuto = async () => {
        await sync.autoSync("hidden");
        return calls.syncCollection;
    };

    test("syncing on its own waits a minute, then two after another failure", async () => {
        await fail();
        expect(await tryAuto()).toBe(0);
        wait(61_000);
        nextSync = () => Promise.reject(networkError());
        await sync.autoSync("hidden");
        nextSync = () => Promise.resolve(syncOk());
        calls.syncCollection = 0;
        wait(61_000);
        expect(await tryAuto()).toBe(0);
        wait(60_000);
        expect(await tryAuto()).toBe(1);
    });

    test("a success ends the backoff", async () => {
        await fail();
        wait(61_000);
        expect(await tryAuto()).toBe(1);
        // back to the first step
        await fail();
        wait(61_000);
        expect(await tryAuto()).toBe(1);
    });

    test("a manual sync ends the backoff", async () => {
        await fail();
        await sync.syncCollectionAndMedia();
        calls.syncCollection = 0;
        expect(await tryAuto()).toBe(1);
    });

    test("coming back online ends the backoff", async () => {
        await fail();
        fire(listeners.window, "online");
        await sleep(50);
        calls.syncCollection = 0;
        expect(await tryAuto()).toBe(1);
    });

    test("a failure does not try again by itself", async () => {
        await fail();
        await sleep(400);
        expect(calls.syncCollection).toBe(0);
    });
});
