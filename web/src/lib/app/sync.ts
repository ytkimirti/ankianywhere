// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * Syncing with AnkiWeb (desktop's sync.py and mediasync.py). The engine talks
 * to AnkiWeb through the same-origin /ankiweb-proxy/, since AnkiWeb does not
 * allow cross-origin requests.
 */

import { BackendError_Kind } from "@generated/anki/backend_pb";
import {
    MediaSyncStatusResponse,
    SyncAuth,
    SyncCollectionResponse_ChangesRequired,
    SyncStatusResponse_Required,
} from "@generated/anki/sync_pb";
import {
    abortMediaSync,
    fullUploadOrDownload,
    getDeckNames,
    syncCollection,
    syncLogin,
    syncMedia,
    syncStatus,
} from "@generated/backend";
import * as tr from "@generated/ftl";
import * as trq from "@generated/ftl-qt";
import { get, writable } from "svelte/store";

import { BackendError } from "../engine/client";
import { hooks } from "../plugins/hooks";
import {
    AUTO_SYNC_HIDDEN_RETRY_MS,
    autoSyncBackoffMs,
    AUTO_SYNC_QUIET_MS,
    AUTO_SYNC_RETRY_MS,
    AUTO_SYNC_STALE_MS,
    AUTO_SYNC_TICK_MS,
    autoSyncBlock,
    autoSyncDue,
    autoSyncMinutesFrom,
    type AutoSyncTrigger,
    autoSyncWanted,
    DEFAULT_AUTO_SYNC_MINUTES,
    SYNC_PROGRESS_DELAY_MS,
    userWaitsOnSync,
    WAIT_FOR_USER,
} from "./autosync";
import { getEngine } from "./backend";
import { dialogs, errorMessage, openDialog, showInfo, showWarning, tooltip } from "./dialogs";
import { mainState, reset, updateUndoActions } from "./main";
import { mediaArrived } from "./media";
import { describeMediaSync, type MediaSyncStatus, MediaSyncTracker } from "./mediasync";
import { openMenus } from "./menus";
import { onOpChanges } from "./ops";
import { backupBeforeChange, backupNow, currentProfile, forceMediaResync, getProfileConfig, setProfileConfig } from "./profiles";
import { requestPersistentStorage, storagePersisted } from "./pwa";
import { progressCancels, progressState, withProgress } from "./progress";
import { reviewer, reviewerState } from "./reviewer";
import { lastUserInputAt, syncWaiters, waitOnSyncFor, watchUserInput } from "./syncwait";
import { closeAllWindows, windows } from "./windows";

/** The toolbar's sync button state; `background` while the sync running is one the app started on its own. */
export const syncState = writable<
    { required: "none" | "normal" | "full"; mediaSyncing: boolean; syncing: boolean; background: boolean }
>({
    required: "none",
    mediaSyncing: false,
    syncing: false,
    background: false,
});

export const mediaSyncLog = writable<string>("");

/** The current or last media sync, for the status bar and sync panel. */
export const mediaSyncStatus = writable<MediaSyncStatus | null>(null);

/** What syncing did lately, oldest first (desktop's media sync log). */
export const syncLog = writable<{ time: number; text: string }[]>([]);

/** The sync panel, under the toolbar, is open. */
export const syncPanelOpen = writable(false);

function logSync(text: string): void {
    syncLog.update((log) => [...log.slice(-99), { time: Date.now(), text }]);
}

export function syncAuth(): SyncAuth | null {
    const hkey = getProfileConfig<string | null>("syncKey", null);
    if (!hkey) {
        return null;
    }
    const ioTimeoutSecs = getProfileConfig<number>("networkTimeout", 60);
    // the engine fails a request that stalls for this long (see engine/http.ts)
    getEngine().setNetworkTimeout(ioTimeoutSecs);
    return new SyncAuth({ hkey, endpoint: syncEndpoint() ?? undefined, ioTimeoutSecs });
}

function syncEndpoint(): string | null {
    return getProfileConfig<string | null>("currentSyncUrl", null) || getProfileConfig<string | null>("customSyncUrl", null)
        || null;
}

export function mediaSyncingEnabled(): boolean {
    return getProfileConfig<boolean>("syncMedia", true);
}

let automaticSuspended = false;

/** After restoring a backup, until the profile is reopened (desktop does the same). */
export function suspendAutomaticSyncAndBackups(suspend = true): void {
    automaticSuspended = suspend;
}

export function automaticSyncAndBackupsSuspended(): boolean {
    return automaticSuspended;
}

export function autoSyncingEnabled(): boolean {
    return !automaticSuspended && getProfileConfig<boolean>("autoSync", true);
}

function isAuthError(err: unknown): boolean {
    return err instanceof BackendError && err.kind === BackendError_Kind.SYNC_AUTH_ERROR;
}

async function handleSyncError(err: unknown): Promise<void> {
    logSync(errorMessage(err));
    if (isAuthError(err)) {
        setProfileConfig("syncKey", null);
    } else if (err instanceof BackendError && err.interrupted) {
        return;
    } else if (errorMessage(err) === "500: Interrupted") {
        return;
    }
    await showWarning(errorMessage(err));
}

/**
 * Refreshes the sync button colour (desktop's toolbar sync status check),
 * resolving to what it found, or null if it could not tell.
 */
export async function updateSyncStatus(): Promise<"none" | "normal" | "full" | null> {
    const auth = syncAuth();
    if (!auth) {
        syncState.update((s) => ({ ...s, required: "none" }));
        return "none";
    }
    try {
        const out = await syncStatus(auth, { alertOnError: false });
        if (out.newEndpoint) {
            setProfileConfig("currentSyncUrl", out.newEndpoint);
        }
        if (out.required === SyncStatusResponse_Required.FULL_SYNC) {
            fullSyncPending = true;
        }
        // with changes here, the backend answers without asking AnkiWeb,
        // which may already have said a one-way sync is needed
        const required = fullSyncPending
            ? "full"
            : out.required === SyncStatusResponse_Required.NORMAL_SYNC
            ? "normal"
            : "none";
        syncState.update((s) => ({ ...s, required }));
        return required;
    } catch (err) {
        console.log("sync status check failed:", errorMessage(err));
        return null;
    }
}

// AnkiWeb refuses requests from other sites, so the login and sync go through
// this site's server (vercel.json rewrites and api/), which stores nothing.
const LOGIN_PRIVACY = "<p><small>This site passes your login and syncs on to AnkiWeb and stores nothing on its server. "
    + '<a href="https://github.com/ytkimirti/ankianywhere#privacy" target="_blank" rel="noopener">How sync works</a></small></p>';

/** Login dialog; resolves true once a key is stored. */
export async function syncLoginDialog(username = "", password = ""): Promise<boolean> {
    for (;;) {
        const result = await openDialog({
            title: trq.qtMiscSync(),
            text: tr.syncAccountRequired({ link: "https://ankiweb.net/account/signup" }) + LOGIN_PRIVACY,
            html: true,
            form: [
                { key: "user", label: tr.syncAnkiwebIdLabel(), type: "text", value: username },
                { key: "pass", label: tr.syncPasswordLabel(), type: "password", value: password },
            ],
            buttons: [
                { label: tr.actionsCancel(), value: "cancel" },
                { label: tr.helpOk(), value: "ok", primary: true },
            ],
        });
        if (result.button !== "ok") {
            return false;
        }
        username = String(result.form?.user ?? "").trim();
        password = String(result.form?.pass ?? "");
        if (!username || !password) {
            continue;
        }
        try {
            const auth = await withProgress(
                () => syncLogin({ username, password, endpoint: syncEndpoint() ?? undefined }, { alertOnError: false }),
            );
            setProfileConfig("syncKey", auth.hkey);
            setProfileConfig("syncUser", username);
            return true;
        } catch (err) {
            if (isAuthError(err)) {
                await showWarning(errorMessage(err));
                continue;
            }
            await handleSyncError(err);
            return false;
        }
    }
}

export async function logout(): Promise<void> {
    if (get(syncState).mediaSyncing || syncing) {
        await showWarning("Can't log out while sync in progress.");
        return;
    }
    setProfileConfig("syncKey", null);
    setProfileConfig("syncUser", null);
    setProfileConfig("currentSyncUrl", null);
    fullSyncPending = false;
    await withProgress(() => forceMediaResync()).catch(handleSyncError);
    void updateSyncStatus();
}

let syncing = false;
/** A sync found a one-way sync is needed, which only a full sync clears. */
let fullSyncPending = false;
/** The collection sync running, if any. */
let runningSync: Promise<void> | null = null;

/** The toolbar's sync button (desktop's on_sync_button_clicked). */
export async function onSync(): Promise<void> {
    if (get(syncState).mediaSyncing) {
        syncPanelOpen.update((open) => !open);
        return;
    }
    if (!syncAuth() && !(await syncLoginDialog())) {
        return;
    }
    await syncCollectionAndMedia();
}

/**
 * Syncs the collection, then media in the background. A background sync
 * (see autoSync) shows no progress window or dialog unless the user is
 * waiting on it: it logs its result and errors to the sync panel, and leaves
 * a one-way sync for the user to choose with the sync button. Otherwise one
 * that is already running is waited for first, with its progress shown, and
 * syncs that ask meanwhile run once; closing the profile then still syncs what
 * changed meanwhile.
 */
export async function syncCollectionAndMedia(options: { background?: boolean } = {}): Promise<void> {
    if (runningSync) {
        if (options.background) {
            return;
        }
        queuedSync ??= (async () => {
            let cancelled = false;
            while (runningSync) {
                // a background one shows its progress, with Cancel, while this waits
                await waitOnSyncFor(runningSync);
                // which cancels this one too
                cancelled ||= backgroundCancelled;
            }
            queuedSync = null;
            if (!cancelled) {
                await startSync(false);
            }
        })();
        return queuedSync;
    }
    await startSync(!!options.background);
}

/** A sync asked for while another ran; it runs once that one is done. */
let queuedSync: Promise<void> | null = null;
/** Cancel was pressed during the last background sync (its request may then fail as a network error). */
let backgroundCancelled = false;

/**
 * During a background sync, whether leaving now would drop something the
 * user started: a sync they asked for, an answer, or a request (an import, a
 * save) waiting behind it. Its progress window opens only for those.
 */
export function userWaitsBehindSync(): boolean {
    return !!queuedSync || syncWaiters() > 0 || getEngine().busyRequests() > 1 || get(progressState) !== null;
}

/**
 * What a sync has to tell the user. One the user started shows it at once; a
 * background sync keeps it until it is done, so nothing the user does waits
 * on the sync behind a dialog.
 */
type Tell = (show: () => Promise<unknown>) => Promise<void>;

async function startSync(background: boolean): Promise<void> {
    const auth = syncAuth();
    if (!auth) {
        return;
    }
    const notices: (() => Promise<unknown>)[] = [];
    const tell: Tell = async (show) => {
        if (background) {
            notices.push(show);
        } else {
            await show();
        }
    };
    const cancelsBefore = progressCancels();
    const run = syncCollectionRun(auth, background, tell);
    runningSync = run;
    const stopWatching = background ? showProgressIfWaitedOn(run) : null;
    try {
        await run;
    } finally {
        runningSync = null;
        backgroundCancelled = background && progressCancels() > cancelsBefore;
        // its progress is closed before anything is said
        await stopWatching?.();
    }
    for (const show of notices) {
        await show();
    }
    showServerMessageWhenFree();
}

/** AnkiWeb's notices shown this session, and one from a background sync waiting until the user is free. */
const shownServerMessages = new Set<string>();
let pendingServerMessage: string | null = null;

function showServerMessageWhenFree(): void {
    const message = pendingServerMessage;
    // after the sync is done, its waiters released and its progress closed
    const busy = runningSync !== null || get(windows).length > 0 || get(dialogs).length > 0
        || get(openMenus).length > 0 || get(progressState) !== null;
    if (!message || busy || document.visibilityState === "hidden") {
        return;
    }
    pendingServerMessage = null;
    shownServerMessages.add(message);
    void showInfo(message, { html: true });
}

/**
 * The engine answers one request at a time, so what the user does during a
 * background sync waits for it; once something has waited a moment, the sync
 * shows its progress, which can cancel it, rather than the app seeming stuck.
 * The progress closes as the sync ends. Returns a function that stops
 * watching, resolving once the progress is closed.
 */
function showProgressIfWaitedOn(run: Promise<void>): () => Promise<void> {
    const startedAt = Date.now();
    let waitingSince: number | null = null;
    let progress: Promise<void> = Promise.resolve();
    const timer = setInterval(() => {
        const waiting = userWaitsOnSync({
            waiters: syncWaiters(),
            busyRequests: getEngine().busyRequests(),
            inputAt: lastUserInputAt(),
            syncStartedAt: startedAt,
            hidden: document.visibilityState === "hidden",
        });
        if (!waiting) {
            waitingSince = null;
            return;
        }
        waitingSince ??= Date.now();
        if (Date.now() - waitingSince >= SYNC_PROGRESS_DELAY_MS) {
            clearInterval(timer);
            progress = withProgress(() => run, {
                label: tr.syncChecking(),
                title: tr.syncChecking(),
                cancellable: true,
                delay: 0,
            });
        }
    }, 100);
    return () => {
        clearInterval(timer);
        return progress;
    };
}

async function syncCollectionRun(auth: SyncAuth, background: boolean, tell: Tell): Promise<void> {
    syncing = true;
    syncState.update((s) => ({ ...s, syncing: true, background }));
    hooks.syncWillStart.run();
    if (!background) {
        // the user asked: syncing on its own starts afresh too
        backgroundFailures = 0;
        backoffUntil = 0;
    }
    const reviewing = get(mainState) === "review";
    const cardBefore = reviewing ? await reviewer.beforeSync() : null;
    try {
        await syncCollectionInner(auth, background, tell);
    } finally {
        syncing = false;
        syncState.update((s) => ({ ...s, syncing: false, background: false }));
        hooks.syncDidFinish.run();
        reset();
        // the sync dropped the undo steps and study queue
        void updateUndoActions();
        if (reviewing) {
            // answers wait for this too
            await reviewer.afterSync(cardBefore);
        }
        void updateSyncStatus();
        // the browser is likelier to agree once the site is used
        if (!get(storagePersisted)) {
            void requestPersistentStorage();
        }
    }
}

async function syncCollectionInner(auth: SyncAuth, background: boolean, tell: Tell): Promise<void> {
    // media syncing occupies the engine, so a background sync from the
    // reviewer leaves it for later, as the periodic media sync does
    const withMedia = mediaSyncingEnabled() && !(background && get(mainState) === "review");
    let out;
    try {
        const request = () => syncCollection({ auth, syncMedia: withMedia }, { alertOnError: false });
        out = background
            ? await request()
            : await withProgress(request, {
                label: tr.syncChecking(),
                title: tr.syncChecking(),
                cancellable: true,
                delay: 0,
            });
    } catch (err) {
        if (background) {
            await handleBackgroundSyncError(err, tell);
        } else {
            await handleSyncError(err);
        }
        return;
    }
    if (out.required === SyncCollectionResponse_ChangesRequired.NO_CHANGES) {
        // before anything awaits, so changes made after it stay noted
        noteSynced();
    } else {
        fullSyncPending = true;
    }
    setProfileConfig("hostNum", out.hostNumber);
    if (out.newEndpoint) {
        setProfileConfig("currentSyncUrl", out.newEndpoint);
        // a full sync must go to the new endpoint too; the old one redirects
        // downloads, which the browser follows to a response without its size
        auth.endpoint = out.newEndpoint;
    }
    const serverMessage = out.serverMessage;
    if (serverMessage && !background) {
        shownServerMessages.add(serverMessage);
        await showInfo(serverMessage, { html: true });
    } else if (serverMessage && !shownServerMessages.has(serverMessage)) {
        // AnkiWeb's notices about the account, which desktop shows after its automatic syncs too; once a
        // session, as AnkiWeb may repeat one at every sync, and not over what the user has open
        pendingServerMessage = serverMessage;
    }
    if (out.required === SyncCollectionResponse_ChangesRequired.NO_CHANGES) {
        if (withMedia) {
            startMediaMonitoring();
        }
        if (background) {
            logSync("Synced on its own.");
            return;
        }
        logSync(tr.syncCollectionComplete());
        const user = getProfileConfig<string | null>("syncUser", null)?.toLowerCase() ?? null;
        if (getProfileConfig("emptyAccountNoted", null) !== user && await nothingOnEitherSide()) {
            // once per account, as automatic syncs would repeat it at every start
            setProfileConfig("emptyAccountNoted", user);
            await showInfo(EMPTY_ACCOUNT);
        } else {
            tooltip(tr.syncCollectionComplete());
        }
        return;
    }
    if (background) {
        // the sync button turns red; pressing it asks which way
        syncState.update((s) => ({ ...s, required: "full" }));
        logSync(FULL_SYNC_WAITS);
        return;
    }
    await fullSync(auth, out.required, withMedia ? out.serverMediaUsn : undefined);
}

const FULL_SYNC_WAITS = "AnkiWeb needs a one-way sync, so syncing on its own has stopped. Press Sync to choose.";

/**
 * A background sync's errors go to the sync panel, as the user did not ask
 * for it and will see the sync button still wanting a sync. A login AnkiWeb no
 * longer accepts is said once, as the key is then dropped and nothing syncs
 * until the user logs in again.
 */
async function handleBackgroundSyncError(err: unknown, tell: Tell): Promise<void> {
    const message = errorMessage(err);
    console.warn("automatic sync failed:", message);
    logSync(`Syncing on its own failed: ${message}`);
    if (isAuthError(err)) {
        setProfileConfig("syncKey", null);
        await tell(() => showWarning(message));
        return;
    }
    // a network that fails or hangs would otherwise hold the app again and again
    backgroundFailures++;
    backoffUntil = Date.now() + autoSyncBackoffMs(backgroundFailures);
    deferred = null;
}

// a new collection matches an account that has never synced, so that sync
// changes nothing and would otherwise just say it is done, with no decks
const EMPTY_ACCOUNT = "This AnkiWeb account has no cards. If your cards are in Anki on another device, "
    + "sync there first and check it uses the same AnkiWeb account, then sync here again.";

async function nothingOnEitherSide(): Promise<boolean> {
    try {
        const decks = await getDeckNames({ skipEmptyDefault: true, includeFiltered: true }, { alertOnError: false });
        return decks.entries.length === 0;
    } catch {
        return false;
    }
}

async function fullSync(auth: SyncAuth, required: SyncCollectionResponse_ChangesRequired, serverUsn?: number): Promise<void> {
    let upload: boolean;
    if (required === SyncCollectionResponse_ChangesRequired.FULL_DOWNLOAD) {
        if (!(await confirm(tr.syncConfirmEmptyDownload()))) {
            return;
        }
        upload = false;
    } else if (required === SyncCollectionResponse_ChangesRequired.FULL_UPLOAD) {
        if (!(await confirm(tr.syncConfirmEmptyUpload()))) {
            return;
        }
        upload = true;
    } else {
        const result = await openDialog({
            title: trq.qtMiscSync(),
            text: tr.syncConflictExplanation2(),
            buttons: [
                { label: tr.syncUploadToAnkiweb(), value: "upload" },
                { label: tr.syncDownloadFromAnkiweb(), value: "download" },
                { label: tr.syncCancelButton(), value: "cancel", primary: true },
            ],
        });
        if (result.button !== "upload" && result.button !== "download") {
            return;
        }
        upload = result.button === "upload";
    }
    if (!(await closeAllWindows()) || (!upload && !(await backupBeforeChange()))) {
        return;
    }
    try {
        await withProgress(async () => {
            await fullUploadOrDownload({ auth, upload, serverUsn }, { alertOnError: false });
        }, {
            label: upload ? tr.syncUploadingToAnkiweb() : tr.syncDownloadingFromAnkiweb(),
            cancellable: true,
            delay: 0,
        });
    } catch (err) {
        await handleSyncError(err);
        return;
    } finally {
        reset();
    }
    noteSynced();
    logSync(upload ? "Uploaded the collection to AnkiWeb." : "Downloaded the collection from AnkiWeb.");
    if (serverUsn !== undefined) {
        startMediaMonitoring();
    }
}

async function confirm(text: string): Promise<boolean> {
    const result = await openDialog({
        text,
        buttons: [
            { label: tr.actionsCancel(), value: "cancel" },
            { label: tr.helpOk(), value: "ok", primary: true },
        ],
    });
    return result.button === "ok";
}

// Media sync
//////////////////////////////////////////////////////////////////////////////

let unlistenMedia: (() => void) | null = null;
/** The user (or closing the profile) stopped media sync, so don't resume it. */
let mediaAborted = false;
let checkingMedia = false;
let recheckMedia = false;
let tracker = new MediaSyncTracker();
/** Stages this sync has logged; each is logged once, not after every pause. */
let loggedStages = new Set<string>();

const mediaLabels = () => ({
    starting: tr.syncMediaStarting(),
    complete: tr.syncMediaComplete(),
    aborted: tr.syncMediaAborted(),
});

/** The status bar's line for a media sync. */
export function mediaSyncText(status: MediaSyncStatus): string {
    return describeMediaSync(status, mediaLabels());
}

let mediaArrivedAt = 0;
let mediaArrivedTimer: ReturnType<typeof setTimeout> | null = null;

/** Tells cards at most every 2 seconds, so they do not ask again with every zip. */
function noteMediaArrived(): void {
    if (mediaArrivedTimer) {
        return;
    }
    mediaArrivedTimer = setTimeout(() => {
        mediaArrivedTimer = null;
        mediaArrivedAt = Date.now();
        mediaArrived.update((n) => n + 1);
    }, Math.max(0, mediaArrivedAt + 2000 - Date.now()));
}

function setMediaStatus(status: MediaSyncStatus): void {
    if (status.downloaded > (get(mediaSyncStatus)?.downloaded ?? 0)) {
        noteMediaArrived();
    }
    mediaSyncStatus.set(status);
    const line = mediaSyncText(status);
    mediaSyncLog.set(status.detail && status.active ? `${line}\n${status.detail}` : line);
    // the log keeps each step, not every count, nor each pause for other work
    if (!loggedStages.has(status.stage) && status.stage !== "checking") {
        loggedStages.add(status.stage);
        logSync(
            status.stage === "downloading"
                ? `Media to download: ${status.total.toLocaleString()} files`
                : status.stage === "uploading"
                ? `Media to upload: ${status.toSend.toLocaleString()} files`
                : line,
        );
    }
}

function newTracker(): void {
    tracker = new MediaSyncTracker();
    loggedStages = new Set();
}

/**
 * Media syncing runs in the engine between requests, once the call that
 * started it returns. It gives way to any request the app makes meanwhile
 * (see engine/worker.ts), which interrupts it; it resumes from where it
 * stopped when started again, so we restart it until it finishes.
 */
function startMediaMonitoring(): void {
    if (unlistenMedia) {
        return;
    }
    mediaAborted = false;
    syncState.update((s) => ({ ...s, mediaSyncing: true }));
    newTracker();
    setMediaStatus(tracker.status());
    const engine = getEngine();
    const offProgress = engine.onProgress((progress) => {
        // after an abort the log says so until the sync stops
        if (progress.value.case === "mediaSync" && !mediaAborted) {
            const p = progress.value.value;
            setMediaStatus(tracker.progress(p, `${p.added}, ${p.removed}, ${p.checked}`));
        }
    });
    const offBackground = engine.onBackground(() => void checkMediaSync());
    // a sync can also end inside a request (importing a colpkg aborts it),
    // which posts no "background" message, so look now and then as well
    const poll = setInterval(() => void checkMediaSync(), 5000);
    unlistenMedia = () => {
        offProgress();
        offBackground();
        clearInterval(poll);
    };
    // it may have run before we listened
    void checkMediaSync();
}

function finishMediaSync(stage: "complete" | "aborted" | "failed", error: string | null = null): void {
    unlistenMedia?.();
    unlistenMedia = null;
    syncState.update((s) => ({ ...s, mediaSyncing: false }));
    setMediaStatus(tracker.finish(stage, error));
}

/**
 * One check at a time: the status call takes a finished sync's result, so a
 * second overlapping call would see no sync and think it complete.
 */
async function checkMediaSync(): Promise<void> {
    if (checkingMedia) {
        recheckMedia = true;
        return;
    }
    checkingMedia = true;
    try {
        do {
            recheckMedia = false;
            await checkMediaSyncOnce();
        } while (recheckMedia && unlistenMedia);
    } finally {
        checkingMedia = false;
    }
}

async function checkMediaSyncOnce(): Promise<void> {
    if (!unlistenMedia) {
        return;
    }
    let error: unknown = null;
    try {
        // quiet, so asking does not interrupt the sync it asks about
        const output = await getEngine().callMethod("mediaSyncStatus", new Uint8Array(), { quiet: true });
        if (MediaSyncStatusResponse.fromBinary(output).active) {
            return;
        }
    } catch (err) {
        error = err;
    }
    if (!unlistenMedia) {
        return;
    }
    const interrupted = error instanceof BackendError && error.interrupted;
    if (interrupted && !mediaAborted) {
        setMediaStatus(tracker.pause());
        // let a burst of requests (opening the reviewer, say) finish first, as
        // each would interrupt it again before it got anywhere
        await getEngine().waitIdle(1000);
        if (!unlistenMedia) {
            return;
        }
    }
    const auth = syncAuth();
    // not after restoring a backup either, which closed the collection under it
    if (interrupted && !mediaAborted && !automaticSuspended && auth) {
        // it continues from the last files it recorded, counting from zero
        setMediaStatus(tracker.resume());
        try {
            await syncMedia(auth, { alertOnError: false });
        } catch (err) {
            finishMediaSync("failed", errorMessage(err));
        }
        return;
    }
    if (interrupted) {
        finishMediaSync("aborted");
    } else if (error === null) {
        finishMediaSync("complete");
    } else {
        finishMediaSync("failed", errorMessage(error));
    }
}

/** Stops following media sync and keeps it from resuming (closing the profile). */
export function stopMediaMonitoring(): void {
    mediaAborted = true;
    if (unlistenMedia) {
        finishMediaSync("aborted");
    }
    // the next profile starts afresh
    mediaSyncStatus.set(null);
    syncLog.set([]);
    syncPanelOpen.set(false);
}

/**
 * Waits for media sync to finish, showing its log with an abort button, as
 * desktop does before closing a profile: closing sooner would leave this
 * session's media unsynced.
 */
export async function waitForMediaSync(): Promise<void> {
    if (!get(syncState).mediaSyncing) {
        return;
    }
    const finished = new AbortController();
    const unsubscribe = syncState.subscribe((s) => {
        if (!s.mediaSyncing) {
            finished.abort();
        }
    });
    let aborting = false;
    try {
        // stays up until the sync ends, aborted or not, so nothing else
        // happens meanwhile
        while (!finished.signal.aborted) {
            const result = await openDialog(
                {
                    title: tr.syncMediaLogTitle(),
                    text: get(mediaSyncLog),
                    liveText: mediaSyncLog,
                    dismissable: false,
                    buttons: aborting ? [] : [{ label: tr.syncAbortButton(), value: "abort" }],
                },
                finished.signal,
            );
            if (result.button === "abort" && !aborting) {
                aborting = true;
                void abortMediaSyncNow();
            }
        }
    } finally {
        unsubscribe();
    }
}

export async function abortMediaSyncNow(): Promise<void> {
    mediaAborted = true;
    mediaSyncLog.set(tr.syncMediaAborting());
    logSync(tr.syncMediaAborting());
    getEngine().abort();
    await abortMediaSync({}, { alertOnError: false }).catch(() => {});
    await getEngine().cancelDownloads().catch(() => {});
}

/** Starts media sync on its own, as the periodic sync does (the status bar's retry). */
export async function startMediaSync(): Promise<void> {
    const auth = syncAuth();
    if (!auth || syncing || get(syncState).mediaSyncing || !mediaSyncingEnabled()) {
        return;
    }
    try {
        await syncMedia(auth, { alertOnError: false });
    } catch (err) {
        newTracker();
        setMediaStatus(tracker.finish("failed", errorMessage(err)));
        return;
    }
    startMediaMonitoring();
}

/** Hides a finished sync's result from the status bar. */
export function dismissMediaSyncStatus(): void {
    const status = get(mediaSyncStatus);
    if (status && !status.active) {
        mediaSyncStatus.set(null);
    }
}

// Periodic media sync (desktop's MediaSyncer timer)
//////////////////////////////////////////////////////////////////////////////

let periodicTimer: ReturnType<typeof setInterval> | null = null;

export function periodicMediaSyncMinutes(): number {
    return getProfileConfig<number>("periodicSyncMediaMinutes", 15);
}

/** (Re)starts the timer for the open profile; stopped when minutes is 0. */
export function startPeriodicMediaSync(): void {
    stopPeriodicMediaSync();
    const minutes = periodicMediaSyncMinutes();
    if (minutes > 0) {
        periodicTimer = setInterval(() => void periodicMediaSync(), minutes * 60_000);
    }
}

export function stopPeriodicMediaSync(): void {
    if (periodicTimer) {
        clearInterval(periodicTimer);
        periodicTimer = null;
    }
}

async function periodicMediaSync(): Promise<void> {
    const auth = syncAuth();
    // media syncing occupies the engine, so only start it from the deck list
    if (
        !auth || automaticSuspended || !mediaSyncingEnabled() || syncing || get(syncState).mediaSyncing || !navigator.onLine
        || get(mainState) !== "deckBrowser"
    ) {
        return;
    }
    await startMediaSync();
}

// Syncing on its own while open (see autosync.ts)
//////////////////////////////////////////////////////////////////////////////

/** Changes were made since the last sync. */
let localChanges = false;
/** When the last change, and the first since the last sync, were made. */
let lastChangeAt = 0;
let firstChangeAt = 0;
/** When the last change was made in the reviewer (an answer, say), whose undo the long-session cap spares. */
let lastReviewChangeAt = 0;
/** When the page was last hidden, and the connection last lost, if it is still. */
let hiddenAt: number | null = null;
let offlineAt: number | null = null;
/** Fetch other devices' changes at the next chance (back after a while away). */
let wantPull = false;
/** Background syncs that failed in a row, and when the next may run. */
let backgroundFailures = 0;
let backoffUntil = 0;
/** A sync had to wait for the user; "hidden" when hiding started it, so it runs without waiting for changes to rest. */
let deferred: "hidden" | "changes" | null = null;
let autoSyncTimer: ReturnType<typeof setInterval> | null = null;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let statusTimer: ReturnType<typeof setTimeout> | null = null;
let hiddenTimer: ReturnType<typeof setTimeout> | null = null;

function noteSynced(): void {
    backgroundFailures = 0;
    backoffUntil = 0;
    fullSyncPending = false;
    localChanges = false;
    wantPull = false;
    deferred = null;
}

/** Minutes changes wait at most during a long session of them; 0 when syncing while open is off. */
export function autoSyncMinutes(): number {
    return autoSyncMinutesFrom(getProfileConfig<number>("autoSyncMinutes", DEFAULT_AUTO_SYNC_MINUTES));
}

/** (Re)starts the timer for the open profile, as it opens or the preference changes. */
export function startAutoSyncTimer(): void {
    if (autoSyncTimer) {
        clearInterval(autoSyncTimer);
        autoSyncTimer = null;
    }
    if (autoSyncMinutes() > 0) {
        autoSyncTimer = setInterval(() => void autoSync("periodic"), AUTO_SYNC_TICK_MS);
    }
}

/** Stops syncing on its own as the profile closes; the next one starts afresh. */
export function stopAutoSyncTimer(): void {
    for (const timer of [idleTimer, retryTimer]) {
        if (timer) {
            clearTimeout(timer);
        }
    }
    idleTimer = retryTimer = null;
    if (autoSyncTimer) {
        clearInterval(autoSyncTimer);
        autoSyncTimer = null;
    }
    localChanges = wantPull = fullSyncPending = false;
    deferred = null;
    pendingServerMessage = null;
    backgroundFailures = 0;
    backoffUntil = 0;
}

function blockedBy() {
    return autoSyncBlock({
        profileOpen: !!get(currentProfile),
        enabled: autoSyncingEnabled() && autoSyncMinutes() > 0,
        loggedIn: !!getProfileConfig<string | null>("syncKey", null),
        online: navigator.onLine,
        syncing: syncing || get(syncState).syncing,
        busy: get(windows).length > 0 || get(dialogs).length > 0 || get(openMenus).length > 0
            || get(progressState) !== null,
        mainState: get(mainState),
        hidden: document.visibilityState === "hidden",
        answering: get(reviewerState) === "transition",
        fullSyncRequired: get(syncState).required === "full",
    });
}

/**
 * Syncs the collection in the background if there is something to sync, the
 * changes have rested long enough to be undone, and it interrupts nothing.
 * With `away`, the user is back after a while, so it also looks for other
 * devices' changes. A sync that has to wait for the user runs once they are
 * done.
 */
export async function autoSync(trigger: AutoSyncTrigger, options: { away?: boolean } = {}): Promise<void> {
    const pull = wantPull || !!options.away;
    if (Date.now() < backoffUntil) {
        // after failures; a manual sync, a success or coming back online ends the wait
        if (pull) {
            wantPull = true;
        }
        return;
    }
    // hidden mid-answer, the answer is a change yet to be made: try again once it is
    if ((trigger === "hidden" || trigger === "hiddenRetry") && mustWait(trigger, pull)) {
        return;
    }
    if (!autoSyncWanted({ localChanges, required: get(syncState).required, pull })) {
        return;
    }
    const due = () =>
        autoSyncDue({
            trigger,
            hidden: document.visibilityState === "hidden",
            localChanges,
            now: Date.now(),
            lastChangeAt,
            firstChangeAt,
            lastReviewChangeAt,
            maxWaitMs: autoSyncMinutes() * 60_000,
        });
    // the timer set at the last change, or the next tick, comes back for it
    if (!due() || mustWait(trigger, pull)) {
        return;
    }
    // what the app is doing (a backup, a save) finishes first, as the sync
    // would wait behind it in the engine anyway
    await getEngine().waitIdle(300);
    if (!due() || mustWait(trigger, pull)) {
        return;
    }
    // looking for other devices' changes is a sync, which asks AnkiWeb once
    // and stops there when nothing changed; otherwise the backend tells from
    // the collection whether there is anything to send, without asking
    if (!pull) {
        const required = await updateSyncStatus();
        if (required === null) {
            return;
        }
        if (required === "none") {
            localChanges = false;
            return;
        }
        if (required === "full") {
            logSync(FULL_SYNC_WAITS);
            return;
        }
    }
    // the user may have started something while it asked
    if (!due() || mustWait(trigger, pull)) {
        return;
    }
    console.debug(`syncing on its own (${trigger})`);
    await syncCollectionAndMedia({ background: true });
}

/** True if the sync cannot run now; notes it to run later if it can then. */
function mustWait(trigger: AutoSyncTrigger, pull: boolean): boolean {
    const block = blockedBy();
    if (!block) {
        return false;
    }
    if (pull && block !== "off" && block !== "loggedOut") {
        wantPull = true;
    }
    if (WAIT_FOR_USER.has(block)) {
        const leaving = (trigger === "hidden" || trigger === "hiddenRetry") && document.visibilityState === "hidden";
        deferred = leaving ? "hidden" : (deferred ?? "changes");
    }
    return true;
}

/**
 * Tries a sync that had to wait once the user is done: soon for one that
 * hiding started, as the page may soon be frozen; otherwise a little later,
 * and only for changes that have rested long enough.
 */
function retryWhenFree(): void {
    if (!deferred || retryTimer) {
        return;
    }
    const block = blockedBy();
    if (block && WAIT_FOR_USER.has(block)) {
        // still busy: the next change of screen, window, dialog or card tries again
        return;
    }
    const hidden = deferred === "hidden";
    retryTimer = setTimeout(() => {
        retryTimer = null;
        const block = blockedBy();
        if (block && WAIT_FOR_USER.has(block)) {
            return;
        }
        deferred = null;
        void autoSync(hidden ? "hiddenRetry" : "retry");
    }, hidden ? AUTO_SYNC_HIDDEN_RETRY_MS : AUTO_SYNC_RETRY_MS);
}

/** Syncs on open/close when enabled (desktop's maybe_auto_sync_on_open_close). */
export async function maybeAutoSync(): Promise<void> {
    if (syncAuth() && autoSyncingEnabled() && navigator.onLine) {
        await syncCollectionAndMedia();
    } else {
        void updateSyncStatus();
    }
}

// Following changes
//////////////////////////////////////////////////////////////////////////////

/**
 * Refreshes the sync button after changes (desktop's update_sync_status on
 * operations that set mtime), and syncs on its own: a while after the last
 * change, when the page is hidden, as it may not be shown again, and when it
 * is back online or in view. It backs up when hidden as well: desktop does
 * both when it closes.
 */
export function watchForChanges(): void {
    watchUserInput();
    onOpChanges((changes) => {
        if (changes.mtime) {
            const now = Date.now();
            if (!localChanges) {
                firstChangeAt = now;
            }
            localChanges = true;
            lastChangeAt = now;
            if (get(mainState) === "review") {
                lastReviewChangeAt = now;
            }
            if (statusTimer) {
                clearTimeout(statusTimer);
            }
            statusTimer = setTimeout(() => {
                statusTimer = null;
                if (get(currentProfile)) {
                    void updateSyncStatus();
                }
            }, 1000);
            if (idleTimer) {
                clearTimeout(idleTimer);
            }
            idleTimer = setTimeout(() => {
                idleTimer = null;
                void autoSync("idle");
            }, AUTO_SYNC_QUIET_MS);
        }
    });
    document.addEventListener("visibilitychange", () => {
        if (hiddenTimer) {
            clearTimeout(hiddenTimer);
            hiddenTimer = null;
        }
        if (document.visibilityState === "hidden") {
            hiddenAt = Date.now();
            // at once: iOS freezes a page soon after the user leaves it
            void autoSync("hidden");
            // not for a quick look at another tab
            hiddenTimer = setTimeout(() => void onHidden(), 2000);
        } else {
            const away = hiddenAt !== null && Date.now() - hiddenAt >= AUTO_SYNC_STALE_MS;
            hiddenAt = null;
            if (deferred === "hidden") {
                // the user is back, so their changes rest first like any others
                deferred = "changes";
            }
            showServerMessageWhenFree();
            void autoSync("visible", { away });
        }
    });
    // closing the tab or leaving the page, where browsers allow it
    window.addEventListener("pagehide", () => void autoSync("hidden"));
    window.addEventListener("offline", () => (offlineAt ??= Date.now()));
    window.addEventListener("online", () => {
        backgroundFailures = 0;
        backoffUntil = 0;
        const away = offlineAt !== null && Date.now() - offlineAt >= AUTO_SYNC_STALE_MS;
        offlineAt = null;
        void autoSync("online", { away });
    });
    // a sync that waited for the user runs once they are done
    for (const store of [mainState, windows, dialogs, openMenus, progressState, syncState, reviewerState]) {
        store.subscribe(() => {
            retryWhenFree();
            showServerMessageWhenFree();
        });
    }
}

/** Whether something the user started (a dialog, an operation, a sync) is still going on. */
export function appBusy(): boolean {
    return syncing || get(progressState) !== null || get(dialogs).length > 0;
}

async function onHidden(): Promise<void> {
    hiddenTimer = null;
    // after the sync that hiding started
    await runningSync;
    if (!get(currentProfile) || appBusy() || automaticSuspended || document.visibilityState !== "hidden") {
        return;
    }
    await backupNow(false).catch((err) => console.warn("backup failed", err));
}
