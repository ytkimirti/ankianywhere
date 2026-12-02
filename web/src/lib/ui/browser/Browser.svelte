<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    // desktop's browser/browser.py
    import { SearchNode, SearchNode_Group_Joiner as Joiner } from "@generated/anki/search_pb";
    import {
        getCard,
        getNote,
        getPreferences,
        joinSearchNodes,
        removeDecks,
        removeTags,
        renameDeck,
        renameTags,
        replaceSearchNode,
        setConfigJson,
    } from "@generated/backend";
    import * as tr from "@generated/ftl";
    import * as trq from "@generated/ftl-qt";
    import { onDestroy, onMount, untrack } from "svelte";
    import { get } from "svelte/store";

    import { openAddCards } from "$web/app/actions";
    import { addTagsToNotes, allFlags, removeTagsFromNotes, renameFlag } from "$web/app/cardops";
    import { askUser, errorMessage, getText, showInfo, showWarning, tooltip } from "$web/app/dialogs";
    import { setSearchInBrowserHandler, setWindowCommands } from "$web/app/frontend";
    import { attachFrame } from "$web/app/host";
    import { getLayout, layout } from "$web/app/layout";
    import { mainState } from "$web/app/main";
    import { popupMenu, type MenuEntry, type MenuItem } from "$web/app/menus";
    import {
        blankNote,
        editorNotetypeCommands,
        openCardLayout,
        openFieldsDialog,
    } from "$web/app/notetypes";
    import { onOpChanges } from "$web/app/ops";
    import { openPreviewer } from "$web/app/previewer";
    import { getProfileConfig, setProfileConfig } from "$web/app/profiles";
    import { runOp } from "$web/app/run";
    import { isEditable } from "$web/app/shortcuts";
    import { openWindow, tabBarHidden, windows, type WindowHandle } from "$web/app/windows";
    import { hooks } from "$web/plugins/hooks";

    import {
        addTags,
        browserMenus,
        browserShortcuts,
        changeDeck,
        deleteNotes,
        removeTags as removeTagsFromSelection,
        setFlag,
        toggleMark,
        toggleSuspend,
        type BrowserContext,
    } from "./actions";
    import { BrowserModel } from "./model.svelte";
    import Sidebar from "./Sidebar.svelte";
    import { buildSidebar, SAVED_SEARCHES_KEY, savedSearches, type SidebarItem } from "./sidebar";
    import Table from "./Table.svelte";
    import TouchList from "./TouchList.svelte";

    interface BrowserApi {
        search?: (node: SearchNode) => void;
        canClose?: () => Promise<boolean>;
    }

    let {
        win,
        initialSearch = undefined,
        initialCardId = undefined,
        api,
    }: { win: WindowHandle; initialSearch?: SearchNode; initialCardId?: bigint; api: BrowserApi } = $props();

    const model = new BrowserModel();
    const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

    let searchText = $state("");
    let history = $state<string[]>(getProfileConfig<string[]>("searchHistory", []));
    let searchInput: HTMLInputElement | undefined = $state();
    let sidebarItems = $state.raw<SidebarItem[]>([]);
    const wide = matchMedia("(min-width: 900px)");
    // touch screens open the sidebar with their Filter button, leaving the list and editor the room
    let sidebarVisible = $state(wide.matches && getLayout() === "desktop");
    let wideMatches = $state(wide.matches);
    let sidebar: Sidebar | undefined = $state();
    let editorFrame: HTMLIFrameElement | undefined = $state();
    let editorWindow: (Window & Record<string, any>) | null = null;
    let editorReady = false;
    let editorReadyWaiters: (() => void)[] = [];
    let loadedNoteId: bigint | null = null;
    let previewOpen = $state(false);
    let previewListeners = new Set<() => void>();
    let busy = $state(false);
    const cleanups: (() => void)[] = [];

    /** Touch screens: the browser draws its own header, search and lists for fingers. */
    const touch = $derived($layout !== "desktop");
    /** Touch screens below the split view's width: the editor is a screen of its own, the sidebar a drawer. */
    const narrow = $derived(touch && !wideMatches);
    /**
     * Touch screens pick rows to act on in a selection mode, as a tap cannot
     * add Ctrl or Shift: a tap adds or removes a row, and a bar of actions
     * shows. Touch and hold on a row starts it.
     */
    let selecting = $state(false);
    /** A phone outside the reviewer shows the tab bar (App.svelte), which leads away from the browser. */
    const tabBarExpected = $derived($layout === "phone" && $mainState !== "review");
    const editing = $derived(model.singleSelection !== null && !selecting);

    $effect(() => {
        const hidden = touch;
        untrack(() => win.setHeaderHidden(hidden));
    });

    // the selection's actions take the tab bar's place, and a phone's editor
    // screen has its own way back, so the tab bar leaves it the room
    $effect(() => {
        tabBarHidden.set(touch && (selecting || (narrow && editing)));
    });

    // a mouse (a trackpad attached to an iPad) has no Done: it selects as on desktop
    $effect(() => {
        if (!touch) {
            untrack(() => (selecting = false));
        }
    });

    // the toggles (suspend, mark, flag) follow the current row, as on desktop:
    // while selecting it is a selected row, also after Select All or removing it
    $effect(() => {
        const selected = model.selected;
        if (selecting && selected.size && (model.current === null || !selected.has(model.current))) {
            untrack(() => (model.current = model.selectionInOrder()[0] ?? null));
        }
    });
    onDestroy(() => tabBarHidden.set(false));

    // on touch, more than one selected row (Select All in the ⋯ menu, Select
    // Notes, Shift and the arrows on a tablet's keyboard) shows as the selection mode
    $effect(() => {
        if (touch && !selecting && model.selected.size > 1) {
            untrack(() => (selecting = true));
        }
    });

    function startSelecting(id?: bigint): void {
        if (!selecting) {
            selecting = true;
            if (id !== undefined) {
                model.select(id);
            }
        } else if (id !== undefined) {
            model.select(id, "toggle");
        }
    }

    function stopSelecting(): void {
        selecting = false;
        model.clearSelection();
    }

    function onTouchRow(id: bigint): void {
        if (selecting) {
            model.select(id, "toggle");
        } else {
            model.select(id);
        }
    }

    // Searching
    ////////////////////////////////////////////////////////////////////////

    async function search(text: string | SearchNode, keepPrompt = false): Promise<void> {
        await saveEditor();
        // a new search clears the selection, so it ends the selection mode too;
        // cleared first, so a selected row does not open in the editor meanwhile
        if (selecting) {
            stopSelecting();
        }
        let normalized: string;
        try {
            normalized = await model.normalize(text);
        } catch (err) {
            await showWarning(errorMessage(err));
            searchInput?.focus();
            return;
        }
        busy = true;
        try {
            await model.runSearch(normalized);
        } catch (err) {
            await showWarning(errorMessage(err));
        } finally {
            busy = false;
        }
        if (!keepPrompt) {
            searchText = normalized;
        }
        if (typeof text === "string" && text.trim()) {
            history = [normalized, ...history.filter((h) => h !== normalized)].slice(0, 30);
            setProfileConfig("searchHistory", history);
        }
    }

    async function defaultSearch(): Promise<void> {
        const prefs = await getPreferences({}).catch(() => null);
        const text = prefs?.editing?.defaultSearchText?.trim();
        if (text) {
            await search(text);
        } else {
            await search(new SearchNode({ filter: { case: "deck", value: "current" } }), true);
            searchText = "";
        }
    }

    function onSearchKey(event: KeyboardEvent): void {
        if (event.key === "Enter") {
            event.preventDefault();
            void search(searchText.trim());
        }
    }

    async function onSidebarSearch(item: SidebarItem, mods: { and: boolean; or: boolean; not: boolean }): Promise<void> {
        let node = item.search!;
        if (mods.not) {
            node = new SearchNode({ filter: { case: "negated", value: node } });
        }
        if (mods.and && mods.or && model.search) {
            // ctrl+shift replaces terms of the same kind (desktop's replace_in_search_node)
            try {
                const replaced = await replaceSearchNode({
                    existingNode: new SearchNode({ filter: { case: "parsableText", value: model.search } }),
                    replacementNode: node,
                });
                await search(replaced.val);
            } catch (err) {
                await showWarning(errorMessage(err));
            }
            return;
        }
        if ((mods.and || mods.or) && model.search) {
            try {
                const joined = await joinSearchNodes({
                    joiner: mods.or ? Joiner.OR : Joiner.AND,
                    existingNode: new SearchNode({ filter: { case: "parsableText", value: model.search } }),
                    additionalNode: node,
                });
                await search(joined.val);
            } catch (err) {
                await showWarning(errorMessage(err));
            }
            return;
        }
        await search(node);
    }

    // Editor
    ////////////////////////////////////////////////////////////////////////

    function whenEditorReady(): Promise<void> {
        return editorReady ? Promise.resolve() : new Promise((resolve) => editorReadyWaiters.push(resolve));
    }

    async function saveEditor(): Promise<void> {
        if (editorReady && loadedNoteId !== null) {
            try {
                await editorWindow?.saveNow?.();
            } catch (err) {
                console.warn("saving editor failed", err);
            }
        }
    }

    let loadGeneration = 0;

    // show the selected note in the editor
    $effect(() => {
        const single = model.singleSelection;
        void model.notesMode;
        const generation = ++loadGeneration;
        void (async () => {
            if (single === null) {
                await saveEditor();
                if (generation === loadGeneration) {
                    loadedNoteId = null;
                }
                return;
            }
            const nid = await model.singleNoteId();
            if (generation !== loadGeneration || nid === null || nid === loadedNoteId) {
                return;
            }
            await saveEditor();
            const [note] = await Promise.all([getNote({ nid }), whenEditorReady()]);
            if (generation !== loadGeneration) {
                return;
            }
            loadedNoteId = nid;
            try {
                await editorWindow?.loadNote?.({ nid, notetypeId: note.notetypeId, initial: true, focusTo: undefined });
            } catch (err) {
                console.error("loading note into the editor failed", err);
            }
            if (editorWindow) {
                hooks.editorDidLoadNote.run(editorWindow);
            }
        })();
        for (const listener of previewListeners) {
            listener();
        }
    });

    function attachEditor(node: HTMLIFrameElement): () => void {
        editorWindow = node.contentWindow as Window & Record<string, any>;
        const detach = attachFrame(node.contentWindow!, {
            window: win,
            onBridge: (cmd) => {
                if (cmd === "editorReady") {
                    editorReady = true;
                    editorReadyWaiters.splice(0).forEach((fn) => fn());
                } else if (cmd === "preview") {
                    void preview();
                } else if (cmd === "cards") {
                    notetypeCommands.openCardsDialog?.();
                } else if (cmd === "fields") {
                    notetypeCommands.openFieldsDialog?.();
                }
                return undefined;
            },
            onKey: (event) => handleBrowserKey(event),
            onEscape: () => void win.requestClose(),
        });
        return detach;
    }

    // Preview
    ////////////////////////////////////////////////////////////////////////

    async function preview(): Promise<void> {
        await saveEditor();
        let currentCard: bigint | null = null;
        const refresh = async () => {
            currentCard = await model.singleCardId();
        };
        await refresh();
        previewOpen = true;
        await openPreviewer(
            {
                current: () => currentCard,
                prev: () => {
                    const index = model.indexOf(model.current);
                    if (index <= 0) {
                        return false;
                    }
                    model.move(-1);
                    return true;
                },
                next: () => {
                    const index = model.indexOf(model.current);
                    if (index < 0 || index >= model.ids.length - 1) {
                        return false;
                    }
                    model.move(1);
                    return true;
                },
                canPrev: () => model.indexOf(model.current) > 0,
                canNext: () => {
                    const index = model.indexOf(model.current);
                    return index >= 0 && index < model.ids.length - 1;
                },
                subscribe: (callback) => {
                    const listener = () => void refresh().then(callback);
                    previewListeners.add(listener);
                    return () => previewListeners.delete(listener);
                },
            },
            () => (previewOpen = false),
        );
    }

    // Sidebar
    ////////////////////////////////////////////////////////////////////////

    async function refreshSidebar(): Promise<void> {
        sidebarItems = (await runOp(() => buildSidebar())) ?? sidebarItems;
    }

    async function saveCurrentSearch(): Promise<void> {
        const name = (await getText(tr.browsingPleaseGiveYourFilterAName()))?.trim();
        if (!name) {
            return;
        }
        const saved = await savedSearches();
        if (name in saved && !(await askUser(tr.browsingConfirmSavedSearchOverwrite({ name })))) {
            return;
        }
        saved[name] = model.search;
        await writeSaved(saved);
    }

    async function writeSaved(saved: Record<string, string>): Promise<void> {
        await runOp(() =>
            setConfigJson({
                key: SAVED_SEARCHES_KEY,
                valueJson: new TextEncoder().encode(JSON.stringify(saved)),
                undoable: false,
            })
        );
        await refreshSidebar();
    }

    async function renameItem(item: SidebarItem, withParents: boolean): Promise<void> {
        const full = item.fullName ?? item.name;
        const prefix = withParents ? "" : full.slice(0, full.length - item.name.length);
        const title = item.kind === "tag" ? tr.actionsRenameTag() : item.kind === "deck" ? tr.actionsRenameDeck() : "Anki";
        const input = await getText(tr.actionsNewName(), { value: withParents ? full : item.name, title });
        if (input === null) {
            return;
        }
        const name = input.replace(/"/g, "");
        if (item.kind === "flag") {
            await renameFlag(Number(item.id), name);
            await refreshSidebar();
            return;
        }
        if (item.kind === "savedSearch") {
            const old = String(item.id);
            const saved = await savedSearches();
            if (!name || name === old || !(old in saved)) {
                return;
            }
            if (name in saved && !(await askUser(tr.browsingConfirmSavedSearchOverwrite({ name })))) {
                return;
            }
            saved[name] = saved[old];
            delete saved[old];
            await writeSaved(saved);
            return;
        }
        const newFull = prefix + name;
        if (!name || newFull === full) {
            return;
        }
        if (item.kind === "deck" && typeof item.id === "bigint") {
            const deckId = item.id;
            await runOp(() => renameDeck({ deckId, newName: newFull }));
        } else if (item.kind === "tag") {
            const out = await runOp(() => renameTags({ currentPrefix: full, newPrefix: newFull }));
            if (out?.count) {
                tooltip(tr.browsingNotesUpdated({ count: out.count }));
            } else if (out) {
                await showInfo(tr.browsingTagRenameWarningEmpty());
            }
        }
    }

    async function deleteItem(item: SidebarItem): Promise<void> {
        if (item.kind === "savedSearch") {
            const saved = await savedSearches();
            delete saved[String(item.id)];
            await writeSaved(saved);
        } else if (item.kind === "deck" && typeof item.id === "bigint") {
            const deckId = item.id;
            const out = await runOp(() => removeDecks({ dids: [deckId] }));
            if (out) {
                tooltip(tr.browsingCardsDeleted({ count: out.count }));
            }
        } else if (item.kind === "tag" && item.fullName) {
            const tags = item.fullName;
            const out = await runOp(() => removeTags({ val: tags }));
            if (out) {
                tooltip(tr.browsingNotesUpdated({ count: out.count }));
            }
        }
    }

    function setChildrenExpanded(item: SidebarItem, expanded: boolean): void {
        for (const child of item.children) {
            sidebar?.setExpanded(child, expanded);
        }
    }

    async function sidebarMenu(item: SidebarItem, event: MouseEvent): Promise<void> {
        const items: MenuEntry[] = [];
        const ntid = typeof item.id === "bigint" ? item.id : null;
        // type specific
        if (item.kind === "notetype" || item.kind === "notetypeRoot") {
            items.push({ label: tr.browsingManageNoteTypes(), action: () => void openNoteTypes(ntid) });
        } else if (item.kind === "notetypeTemplate" && ntid !== null) {
            items.push({
                label: tr.notetypesCards(),
                action: async () => openCardLayout(await blankNote(ntid), item.index ?? 0, true),
            });
        } else if (item.kind === "notetypeField" && ntid !== null) {
            items.push({ label: tr.notetypesFields(), action: () => void openFieldsDialog(ntid, item.index ?? 0) });
        } else if (item.kind === "savedSearchRoot") {
            items.push({ label: tr.browsingSidebarSaveCurrentSearch(), action: () => void saveCurrentSearch() });
        } else if (item.kind === "savedSearch") {
            items.push({
                label: tr.browsingUpdateSavedSearch(),
                action: async () => {
                    const saved = await savedSearches();
                    saved[String(item.id)] = model.search;
                    await writeSaved(saved);
                },
            });
        } else if (item.kind === "tag" && item.fullName) {
            const tags = item.fullName;
            items.push(
                {
                    label: tr.browsingAddToSelectedNotes(),
                    action: async () => {
                        await saveEditor();
                        await addTagsToNotes(await model.selectedNoteIds(), tags);
                    },
                },
                {
                    label: tr.browsingRemoveFromSelectedNotes(),
                    action: async () => {
                        await saveEditor();
                        await removeTagsFromNotes(await model.selectedNoteIds(), tags);
                    },
                },
            );
        }
        items.push(null);
        if (item.kind === "deck" && typeof item.id === "bigint") {
            const deckId = item.id;
            items.push({ label: tr.browsingAddNotes(), action: () => openAddCards({ deckId }) });
        }
        const deletable = item.kind === "savedSearch" || (item.kind === "deck" && typeof item.id === "bigint")
            || (item.kind === "tag" && !!item.fullName);
        if (deletable) {
            items.push({ label: tr.actionsDelete(), action: () => void deleteItem(item) });
        }
        const editable = deletable || (item.kind === "flag" && item.id !== undefined);
        if (editable) {
            items.push({ label: tr.actionsRename(), action: () => void renameItem(item, false) });
            if ((item.kind === "tag" || item.kind === "deck") && item.fullName && item.fullName !== item.name) {
                items.push({ label: tr.actionsRenameWithParents(), action: () => void renameItem(item, true) });
            }
        }
        if (item.kind === "notetypeField") {
            const fieldName = item.name;
            items.push({
                label: tr.browsingFindAndReplace(),
                action: async () => {
                    await saveEditor();
                    const { openFindReplace } = await import("./find-replace");
                    await openFindReplace(await model.selectedNoteIds(), fieldName);
                },
            });
        }
        items.push(null);
        if (item.search) {
            items.push({ label: tr.actionsSearch(), action: () => void search(item.search!) });
        }
        if (item.children.length) {
            items.push(
                null,
                { label: tr.browsingSidebarExpandChildren(), action: () => setChildrenExpanded(item, true) },
                { label: tr.browsingSidebarCollapseChildren(), action: () => setChildrenExpanded(item, false) },
            );
        }
        const cleaned = items.filter((entry, i) => entry !== null || (i > 0 && items[i - 1] !== null));
        while (cleaned.length && cleaned.at(-1) === null) {
            cleaned.pop();
        }
        while (cleaned.length && cleaned[0] === null) {
            cleaned.shift();
        }
        if (cleaned.length) {
            popupMenu(cleaned, { x: event.clientX, y: event.clientY });
        }
    }

    async function openNoteTypes(ntid: bigint | null): Promise<void> {
        const { default: NoteTypes } = await import("../notetypes/NoteTypes.svelte");
        openWindow({
            key: "noteTypes",
            title: tr.notetypesNoteTypes(),
            component: NoteTypes,
            props: { selectedNotetypeId: ntid ?? undefined },
            size: "md",
        });
    }

    // Menus and shortcuts
    ////////////////////////////////////////////////////////////////////////

    const ctx: BrowserContext = {
        model,
        saveEditor,
        preview: () => void preview(),
        focusSearch: () => {
            searchInput?.focus();
            searchInput?.select();
        },
        focusSidebar: () => {
            sidebarVisible = true;
            queueMicrotask(() => sidebar?.focusFilter());
        },
        findReplace: () => void openFindReplace(),
        findDuplicates: () => void openFindDuplicates(),
        searchFor: (text) => search(text),
        toggleMode: async () => {
            await saveEditor();
            await model.toggleMode();
        },
        toggleSidebar: () => (sidebarVisible = !sidebarVisible),
    };

    const notetypeCommands = editorNotetypeCommands(
        () => editorWindow,
        async () => {
            const cid = await model.singleCardId();
            return cid === null ? 0 : (await getCard({ cid })).templateIdx;
        },
    );

    async function openFindReplace(): Promise<void> {
        await saveEditor();
        const noteIds = await model.selectedNoteIds();
        const { openFindReplace } = await import("./find-replace");
        await openFindReplace(noteIds);
    }

    async function openFindDuplicates(): Promise<void> {
        await saveEditor();
        const { openFindDuplicates } = await import("./find-duplicates");
        await openFindDuplicates((text) => void search(text));
    }

    async function showMenus(event: MouseEvent): Promise<void> {
        // currentTarget is cleared once the handler awaits
        const button = event.currentTarget as Element;
        const sections = await browserMenus(ctx);
        const items: MenuItem[] = sections.map((section) => ({ label: section.title, submenu: section.items }));
        // touch screens show each menu as a section of one sheet
        popupMenu(items, button, { sections: true, title: trq.qtMiscBrowse() });
    }

    async function showRowMenu(event: MouseEvent, title?: string): Promise<void> {
        const at = event.type === "click" ? (event.currentTarget as Element) : { x: event.clientX, y: event.clientY };
        const sections = await browserMenus(ctx);
        const byTitle = (i: number) => sections[i].items;
        // desktop's row context menu: the Cards and Notes menus
        const items: MenuEntry[] = [...byTitle(2), null, ...byTitle(1)];
        popupMenu(items, at, { title });
    }

    /** Touch screens: the menu bar, with a View section for what the table's header does with a mouse. */
    async function showTouchMenus(event: MouseEvent): Promise<void> {
        const button = event.currentTarget as Element;
        const sections = await browserMenus(ctx);
        const sortable = model.allColumns
            .filter((column) => model.sortable(column))
            .map((column) => ({
                label: model.label(column),
                checked: model.sortColumn === column.key,
                // choosing the sorted column again keeps its order (Reverse Sort Order flips it)
                action: () => model.sortColumn !== column.key && void model.setSort(column.key),
            }))
            .sort((a, b) => a.label.localeCompare(b.label));
        // Toggle Cards/Notes and Toggle Sidebar are in the Edit section, as on desktop
        const view: MenuEntry[] = [
            { label: "Sort By", submenu: sortable },
            { label: "Reverse Sort Order", action: () => void model.setSort(model.sortColumn) },
            { label: "Columns", submenu: columnItems() },
            {
                // the list shows the first column as each row's title (the table drags columns to order them)
                label: "Title Column",
                submenu: model.activeColumns
                    .map((key) => model.column(key))
                    .filter((column) => !!column)
                    .map((column, i) => ({
                        label: model.label(column),
                        checked: i === 0,
                        action: () => void model.moveColumn(column.key, 0),
                    })),
            },
        ];
        if (!selecting) {
            view.unshift({ label: tr.actionsSelect(), action: () => startSelecting() });
        }
        const items: MenuItem[] = [
            { label: "View", submenu: view },
            ...sections.map((section) => ({ label: section.title, submenu: section.items })),
        ];
        popupMenu(items, button, { sections: true, title: trq.qtMiscBrowse() });
    }

    function columnItems(): MenuEntry[] {
        return model.allColumns
            .map((column) => ({
                label: model.label(column),
                checked: model.activeColumns.includes(column.key),
                action: () => void model.toggleColumn(column.key),
            }))
            .sort((a, b) => a.label.localeCompare(b.label));
    }

    async function showFlagMenu(event: MouseEvent): Promise<void> {
        const button = event.currentTarget as Element;
        const flags = await allFlags();
        popupMenu(
            [
                ...flags.map((flag) => ({ label: flag.label, action: () => void setFlag(ctx, flag.index) })),
                null,
                { label: tr.browsingNoFlag(), action: () => void setFlag(ctx, 0) },
            ],
            button,
            { title: tr.studyingFlagCard() },
        );
    }

    function showTagsMenu(event: MouseEvent): void {
        popupMenu(
            [
                { label: tr.browsingAddTags2(), action: () => void addTags(ctx) },
                { label: tr.browsingRemoveTags(), action: () => void removeTagsFromSelection(ctx) },
                { label: tr.browsingToggleMark(), action: () => void toggleMark(ctx) },
            ],
            event.currentTarget as Element,
            { title: tr.editingTags() },
        );
    }

    const sortLabel = $derived.by(() => {
        const column = model.column(model.sortColumn);
        return column ? model.label(column) : "";
    });

    async function showHeaderMenu(event: MouseEvent): Promise<void> {
        popupMenu(columnItems(), { x: event.clientX, y: event.clientY });
    }

    function matches(spec: string, event: KeyboardEvent): boolean {
        const parts = spec.split("+");
        const key = parts.pop()!;
        const mods = new Set(parts.map((p) => p.toLowerCase()));
        const ctrl = isMac ? event.metaKey : event.ctrlKey;
        if (mods.has("ctrl") !== ctrl || mods.has("alt") !== event.altKey || mods.has("shift") !== event.shiftKey) {
            return false;
        }
        if (key.length === 1 && /[a-z0-9]/i.test(key)) {
            return event.code === `Key${key.toUpperCase()}` || event.code === `Digit${key}`;
        }
        return event.key === key;
    }

    function handleBrowserKey(event: KeyboardEvent): boolean {
        // built per key, so plugins turned on or off since apply
        for (const [spec, handler] of browserShortcuts(ctx)) {
            if (matches(spec, event)) {
                handler();
                return true;
            }
        }
        return false;
    }

    const TEXT_EDITING_KEYS = new Set([
        "backspace",
        "delete",
        "arrowleft",
        "arrowright",
        "arrowup",
        "arrowdown",
        "home",
        "end",
        "a",
        "c",
        "v",
        "x",
        "z",
        "y",
    ]);

    /** Ctrl/Cmd (or Alt on macOS, for words) with an editing key; Shift only extends selections and redoes. */
    function isTextEditingCombo(event: KeyboardEvent): boolean {
        const key = event.key.toLowerCase();
        if (!TEXT_EDITING_KEYS.has(key)) {
            return false;
        }
        if (event.shiftKey && !/^(arrow|home|end|z)/.test(key)) {
            return false;
        }
        const ctrl = event.ctrlKey || event.metaKey;
        return ctrl !== event.altKey;
    }

    /** Escape (a tablet's keyboard) leaves the selection mode before it closes the browser. */
    function onEscapeSelecting(event: KeyboardEvent): void {
        if (event.key === "Escape" && selecting && get(windows).at(-1)?.handle === win && !event.defaultPrevented) {
            event.preventDefault();
            event.stopPropagation();
            stopSelecting();
        }
    }

    function onWindowKey(event: KeyboardEvent): void {
        const isTop = get(windows).at(-1)?.handle === win;
        if (!isTop || event.defaultPrevented) {
            return;
        }
        // text fields keep plain keys and their own editing shortcuts (delete word, select all...)
        const modified = event.ctrlKey || event.metaKey || event.altKey;
        if (isEditable(event.target) && (!modified || isTextEditingCombo(event))) {
            return;
        }
        if (handleBrowserKey(event)) {
            event.preventDefault();
        }
    }

    // Lifecycle
    ////////////////////////////////////////////////////////////////////////

    onMount(async () => {
        api.search = (node) => void search(node);
        api.canClose = async () => {
            await saveEditor();
            return true;
        };
        setSearchInBrowserHandler((node) => void search(node));
        const onWide = () => (wideMatches = wide.matches);
        wide.addEventListener("change", onWide);
        cleanups.push(() => wide.removeEventListener("change", onWide));
        setWindowCommands(win, notetypeCommands);
        cleanups.push(() => setSearchInBrowserHandler(null));
        cleanups.push(
            onOpChanges((changes, initiator) => {
                if (changes.browserTable) {
                    model.clearRows();
                }
                if (changes.deck || changes.tag || changes.notetype || changes.config) {
                    void refreshSidebar();
                }
                // removed notes leave the table; other changes keep it as it is, like desktop
                if (changes.note && changes.card && initiator !== editorWindow) {
                    void model.redoSearch();
                }
            }),
        );
        await runOp(() => model.init());
        void refreshSidebar();
        if (initialSearch) {
            await search(initialSearch);
        } else {
            await defaultSearch();
        }
        if (initialCardId !== undefined) {
            await model.selectCard(initialCardId);
        } else if (model.ids.length && !narrow) {
            // touch screens with separate list and editor screens start on the list
            model.move("first");
        }
    });

    onDestroy(() => {
        api.search = undefined;
        api.canClose = undefined;
        cleanups.forEach((fn) => fn());
    });

    // desktop shows the counts in the window title
    const title = $derived(
        (model.notesMode ? tr.browsingWindowTitleNotes : tr.browsingWindowTitle)({
            total: model.ids.length,
            selected: model.selected.size,
        }),
    );

    $effect(() => {
        const text = title;
        untrack(() => win.setTitle(text));
    });
</script>

<svelte:window onkeydown={onWindowKey} onkeydowncapture={onEscapeSelecting} />

<div
    class="browser {$layout}"
    class:editing
    class:with-sidebar={sidebarVisible}
    class:touch
    class:narrow
    class:selecting
>
    {#if touch}
        <header class="touch-header">
            {#if selecting}
                <button type="button" class="text-button" onclick={stopSelecting}>Done</button>
                <div class="heading center">
                    <h2 class="title">{model.selected.size} selected</h2>
                </div>
                <button
                    type="button"
                    class="text-button"
                    onclick={() =>
                        model.selected.size === model.ids.length && model.ids.length
                            ? model.clearSelection()
                            : model.selectAll()}
                >
                    {model.selected.size === model.ids.length && model.ids.length ? "Deselect All" : trq.qtAccelSelectAll().replace(/&/g, "")}
                </button>
            {:else}
                <div class="heading">
                    <h2 class="title">{trq.qtMiscBrowse()}</h2>
                    <p class="subtitle">
                        {(model.notesMode ? tr.browsingNoteCount({ count: model.ids.length }) : tr.statisticsCards({ cards: model.ids.length }))}
                    </p>
                </div>
                <button type="button" class="text-button" disabled={!model.ids.length} onclick={() => startSelecting()}>
                    {tr.actionsSelect()}
                </button>
                <button type="button" class="round-button" aria-label="Menu" onclick={(e) => void showTouchMenus(e)}>
                    <svg viewBox="0 0 24 24" aria-hidden="true">
                        <circle cx="5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="19" cy="12" r="1.3" />
                    </svg>
                </button>
                <!-- a phone's tab bar leads away (it may still be measuring itself, just back from the editor) -->
                {#if !tabBarExpected}
                    <button
                        type="button"
                        class="round-button"
                        aria-label={tr.actionsClose()}
                        title={tr.actionsClose()}
                        onclick={() => void win.requestClose()}
                    >
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                    </button>
                {/if}
            {/if}
        </header>
        <div class="touch-search">
            <button
                type="button"
                class="round-button filter"
                aria-label={tr.browsingSidebar()}
                title={tr.browsingSidebar()}
                aria-pressed={sidebarVisible}
                onclick={() => (sidebarVisible = !sidebarVisible)}
            >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 6h16M7 12h10M10 18h4" /></svg>
            </button>
            <label class="search-field">
                <svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6" /><path d="M15 15l5 5" /></svg>
                <input
                    class="search"
                    type="search"
                    enterkeyhint="search"
                    autocapitalize="off"
                    autocomplete="off"
                    spellcheck="false"
                    list="browser-search-history"
                    aria-label={tr.actionsSearch()}
                    placeholder={tr.actionsSearch()}
                    bind:value={searchText}
                    bind:this={searchInput}
                    onkeydown={onSearchKey}
                />
            </label>
        </div>
        <div class="touch-view">
            <div class="segmented" role="group" aria-label={tr.browsingToggleShowingCardsNotes()}>
                <button
                    type="button"
                    aria-pressed={!model.notesMode}
                    onclick={() => model.notesMode && void ctx.toggleMode()}
                >
                    {tr.browsingCards()}
                </button>
                <button
                    type="button"
                    aria-pressed={model.notesMode}
                    onclick={() => !model.notesMode && void ctx.toggleMode()}
                >
                    {tr.browsingNotes()}
                </button>
            </div>
            {#if sortLabel}
                <button
                    type="button"
                    class="sort-button"
                    title="Reverse Sort Order"
                    aria-label="{sortLabel}, {model.sortBackwards ? 'descending' : 'ascending'}"
                    onclick={() => void model.setSort(model.sortColumn)}
                >
                    <span class="sort-label">{sortLabel}</span>
                    <svg viewBox="0 0 24 24" aria-hidden="true" class:down={model.sortBackwards}>
                        <path d="M12 19V5M6 11l6-6 6 6" />
                    </svg>
                </button>
            {/if}
        </div>
        <datalist id="browser-search-history">
            {#each history as entry (entry)}
                <option value={entry}></option>
            {/each}
        </datalist>
    {:else}
        <header class="toolbar">
            <button type="button" class="icon-button" aria-label="Menu" onclick={(e) => void showMenus(e)}>☰</button>
            <button
                type="button"
                class="icon-button"
                aria-label={trq.qtAccelToggleSidebar().replace(/&/g, "")}
                aria-pressed={sidebarVisible}
                onclick={() => (sidebarVisible = !sidebarVisible)}
            >
                ◧
            </button>
            <input
                class="search"
                type="search"
                list="browser-search-history"
                placeholder={tr.browsingSearchBarHint()}
                bind:value={searchText}
                bind:this={searchInput}
                onkeydown={onSearchKey}
                onfocus={() => searchInput?.select()}
            />
            <datalist id="browser-search-history">
                {#each history as entry (entry)}
                    <option value={entry}></option>
                {/each}
            </datalist>
            <button
                type="button"
                class="mode"
                title={tr.browsingToggleShowingCardsNotes()}
                onclick={() => void ctx.toggleMode()}
            >
                {model.notesMode ? tr.browsingNotes() : tr.browsingCards()}
            </button>
            <button type="button" class="btn btn-secondary btn-sm" class:active={previewOpen} onclick={() => void preview()}>
                {tr.actionsPreview()}
            </button>
        </header>
    {/if}

    <div class="body">
        {#if sidebarVisible && $layout !== "desktop"}
            <button
                type="button"
                class="drawer-backdrop"
                aria-label={tr.actionsClose()}
                tabindex="-1"
                onclick={() => (sidebarVisible = false)}
            ></button>
        {/if}
        {#if sidebarVisible}
            <aside class="side">
                {#if narrow}
                    <header class="drawer-header">
                        <h3>{tr.browsingSidebar()}</h3>
                        <button
                            type="button"
                            class="round-button"
                            aria-label={tr.actionsClose()}
                            onclick={() => (sidebarVisible = false)}
                        >
                            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" /></svg>
                        </button>
                    </header>
                {/if}
                <Sidebar
                    bind:this={sidebar}
                    items={sidebarItems}
                    onSearch={(item, mods) => {
                        // the drawer gets out of the way of the results
                        if (narrow) {
                            sidebarVisible = false;
                        }
                        void onSidebarSearch(item, mods);
                    }}
                    onContextMenu={(item, e) => void sidebarMenu(item, e)}
                />
            </aside>
        {/if}
        <section class="list" aria-busy={busy}>
            {#if touch}
                <TouchList
                    {model}
                    {selecting}
                    emptyText={busy
                        ? ""
                        : model.notesMode
                        ? tr.browsingNoteCount({ count: 0 })
                        : tr.statisticsCards({ cards: 0 })}
                    onTap={onTouchRow}
                    onHold={(id) => startSelecting(id)}
                />
            {:else}
                <Table
                    {model}
                    onActivate={() => editorFrame?.focus()}
                    onContextMenu={(e) => void showRowMenu(e)}
                    onHeaderMenu={(e) => void showHeaderMenu(e)}
                />
            {/if}
            {#if !touch}
                <footer class="status">
                    {title}
                </footer>
            {/if}
        </section>
        <section class="editor" class:hidden={!editing}>
            {#if narrow}
                <header class="editor-header">
                    <button type="button" class="back-button" onclick={() => model.clearSelection()}>
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 5l-7 7 7 7" /></svg>
                        {trq.qtMiscBrowse()}
                    </button>
                    <span class="position">
                        {model.indexOf(model.current) + 1} / {model.ids.length}
                    </span>
                    <button
                        type="button"
                        class="round-button"
                        aria-label={trq.qtAccelPreviousCard().replace(/&/g, "")}
                        disabled={model.indexOf(model.current) <= 0}
                        onclick={() => model.move(-1)}
                    >
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 15l6-6 6 6" /></svg>
                    </button>
                    <button
                        type="button"
                        class="round-button"
                        aria-label={trq.qtAccelNextCard().replace(/&/g, "")}
                        disabled={model.indexOf(model.current) >= model.ids.length - 1}
                        onclick={() => model.move(1)}
                    >
                        <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9l6 6 6-6" /></svg>
                    </button>
                    <button
                        type="button"
                        class="round-button"
                        aria-label={tr.actionsPreview()}
                        title={tr.actionsPreview()}
                        onclick={() => void preview()}
                    >
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                            <path d="M2.5 12s3.5-6.5 9.5-6.5 9.5 6.5 9.5 6.5-3.5 6.5-9.5 6.5S2.5 12 2.5 12z" /><circle cx="12" cy="12" r="2.8" />
                        </svg>
                    </button>
                    <button
                        type="button"
                        class="round-button"
                        aria-label={tr.actionsOptions()}
                        onclick={(e) => void showRowMenu(e)}
                    >
                        <svg viewBox="0 0 24 24" aria-hidden="true">
                            <circle cx="5" cy="12" r="1.3" /><circle cx="12" cy="12" r="1.3" /><circle cx="19" cy="12" r="1.3" />
                        </svg>
                    </button>
                </header>
            {:else if !touch}
                <button type="button" class="back" onclick={() => model.clearSelection()}>‹ {trq.qtMiscBrowse()}</button>
            {/if}
            <iframe
                bind:this={editorFrame}
                title={tr.editingEditCurrent()}
                src="/editor?mode=browser"
                {@attach attachEditor}
            ></iframe>
        </section>
    </div>

    {#if touch && selecting}
        <div class="action-bar" role="toolbar" aria-label={tr.actionsOptions()}>
            {#snippet action(label: string, icon: string, onclick: (e: MouseEvent) => void, danger = false)}
                <button type="button" class="action" class:danger disabled={!model.selected.size} {onclick}>
                    <svg viewBox="0 0 24 24" aria-hidden="true">{@html icon}</svg>
                    <span>{label}</span>
                </button>
            {/snippet}
            {@render action("Flag", '<path d="M5 21V4"/><path d="M5 4h11l-2 4 2 4H5"/>', (e) => void showFlagMenu(e))}
            {@render action(
                "Suspend",
                '<circle cx="12" cy="12" r="8.5"/><path d="M10 9v6M14 9v6"/>',
                () => void toggleSuspend(ctx),
            )}
            {@render action(
                "Deck",
                '<rect x="3.5" y="8" width="17" height="12" rx="2.5"/><path d="M6 5h12M8.5 2.5h7"/>',
                () => void changeDeck(ctx),
            )}
            {@render action(
                tr.editingTags(),
                '<path d="M3.5 12.5V4.5a1 1 0 0 1 1-1h8l8 8-9 9z"/><circle cx="8" cy="8" r="1.3"/>',
                (e) => showTagsMenu(e),
            )}
            {@render action(
                tr.actionsDelete(),
                '<path d="M4 7h16M9 7V4h6v3M6.5 7l1 13h9l1-13"/>',
                () => void deleteNotes(ctx),
                true,
            )}
            {@render action(
                "More",
                '<circle cx="5" cy="12" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="19" cy="12" r="1.3"/>',
                (e) => void showRowMenu(e, `${model.selected.size} selected`),
            )}
        </div>
    {/if}
</div>

<style lang="scss">
    .browser {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
    }

    .toolbar {
        display: flex;
        align-items: center;
        gap: 0.4rem;
        padding: 0.4rem 0.5rem;
        border-bottom: 1px solid var(--border-subtle);
    }

    .icon-button {
        width: 2rem;
        height: 2rem;
        border: 0;
        border-radius: var(--border-radius);
        background: transparent;
        color: var(--fg);
        // the global button:hover and :active add a border and shadow
        &:hover,
        &:active {
            border: 0;
            box-shadow: none;
        }
        &:hover,
        &[aria-pressed="true"] {
            background: var(--canvas-inset);
        }
    }

    .search {
        flex: 1;
        min-width: 0;
        padding: 0.3rem 0.6rem;
        border: 1px solid var(--border);
        border-radius: var(--border-radius);
        background: var(--canvas-inset);
        color: var(--fg);
    }

    .mode {
        padding: 0.3rem 0.6rem;
        border: 1px solid var(--border);
        border-radius: var(--border-radius);
        background: var(--canvas-elevated);
        color: var(--fg);
        white-space: nowrap;
    }

    .body {
        flex: 1;
        min-height: 0;
        display: grid;
        grid-template-columns: 1fr 1fr;
    }

    .with-sidebar .body {
        grid-template-columns: 14rem 1fr 1fr;
    }

    .side {
        min-height: 0;
        border-inline-end: 1px solid var(--border-subtle);
    }

    .list {
        display: flex;
        flex-direction: column;
        min-height: 0;
        min-width: 0;
    }

    .status {
        padding: 0.2rem 0.6rem;
        border-top: 1px solid var(--border-subtle);
        font-size: 0.85em;
        color: var(--fg-subtle);
    }

    .editor {
        display: flex;
        flex-direction: column;
        min-height: 0;
        min-width: 0;
        border-inline-start: 1px solid var(--border-subtle);
        iframe {
            flex: 1;
            border: 0;
            width: 100%;
            min-height: 0;
        }
        &.hidden iframe {
            visibility: hidden;
        }
    }

    .back {
        display: none;
    }

    // narrow screens show the list or the editor, and the sidebar over the list
    @media (max-width: 899px) {
        .body,
        .with-sidebar .body {
            grid-template-columns: 1fr;
            position: relative;
        }
        .side {
            position: absolute;
            inset: 0 auto 0 0;
            width: min(18rem, 85vw);
            z-index: 2;
            box-shadow: 4px 0 16px rgba(0, 0, 0, 0.25);
        }
        .editor {
            position: absolute;
            inset: 0;
            z-index: 3;
            background: var(--canvas);
            border: 0;
            &.hidden {
                display: none;
            }
        }
        .back {
            display: block;
            align-self: flex-start;
            margin: 0.3rem;
            padding: 0.25rem 0.5rem;
            border: 0;
            background: none;
            color: var(--fg-link);
        }
        .browser:not(.editing) .editor {
            display: none;
        }
    }
    .drawer-backdrop {
        display: none;
    }

    /* touch screens: the browser's own header, a search and a view row for
       fingers; below the split view's width, the sidebar is a drawer over the
       list that a tap beside it closes, and the editor a screen of its own */
    .touch {
        svg {
            width: 22px;
            height: 22px;
            fill: none;
            stroke: currentColor;
            stroke-width: 1.9;
            stroke-linecap: round;
            stroke-linejoin: round;
        }
        // unset in every state: the global button:hover and :active add a border and shadow
        .round-button,
        .round-button:hover,
        .round-button:active,
        .text-button,
        .text-button:hover,
        .text-button:active,
        .back-button,
        .back-button:hover,
        .back-button:active {
            all: unset;
            flex: none;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            min-width: 44px;
            height: 44px;
            box-sizing: border-box;
            border-radius: 22px;
            color: var(--fg-link);
            cursor: pointer;
            -webkit-tap-highlight-color: transparent;
        }
        .round-button:active,
        .text-button:active,
        .back-button:active,
        .round-button[aria-pressed="true"] {
            background: var(--canvas-inset);
        }
        .round-button:disabled,
        .text-button:disabled {
            color: var(--fg-subtle);
            opacity: 0.45;
            cursor: default;
        }
        .text-button {
            padding: 0 0.75rem;
            font-size: 16px;
            font-weight: 500;
        }
    }

    .touch-header {
        flex: none;
        display: flex;
        align-items: center;
        gap: 0.25rem;
        min-height: 52px;
        // the window pads the sides for the safe area; the hidden window header left the top to the browser
        padding: max(0.25rem, env(safe-area-inset-top)) 0.4rem 0.15rem 1rem;
        background: var(--canvas-elevated);
        .selecting & {
            padding-inline-start: 0.4rem;
        }
    }

    .heading {
        flex: 1;
        min-width: 0;
        &.center {
            text-align: center;
        }
    }

    .title {
        margin: 0;
        font-size: 1.25rem;
        font-weight: 700;
        line-height: 1.2;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        .center & {
            font-size: 1.05rem;
            font-weight: 600;
        }
    }

    .subtitle {
        margin: 0;
        font-size: 0.8rem;
        color: var(--fg-subtle);
    }

    .touch-search {
        flex: none;
        display: flex;
        align-items: center;
        gap: 0.35rem;
        padding: 0.25rem 0.75rem 0.35rem 0.35rem;
        background: var(--canvas-elevated);
    }

    .search-field {
        flex: 1;
        min-width: 0;
        display: flex;
        align-items: center;
        gap: 0.35rem;
        height: 40px;
        padding: 0 0.6rem;
        box-sizing: border-box;
        border-radius: 10px;
        background: color-mix(in srgb, var(--fg) 8%, transparent);
        color: var(--fg-subtle);
        svg {
            flex: none;
            width: 18px;
            height: 18px;
        }
        .search {
            flex: 1;
            min-width: 0;
            height: 100%;
            padding: 0;
            border: 0;
            outline: none;
            background: transparent;
            color: var(--fg);
            // 16px keeps iOS from zooming in on focus
            font-size: 16px;
        }
        &:focus-within {
            box-shadow: 0 0 0 2px var(--border-focus);
        }
    }

    .touch-view {
        flex: none;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 0.5rem;
        padding: 0 0.75rem 0.5rem;
        border-bottom: 1px solid var(--border-subtle);
        background: var(--canvas-elevated);
    }

    .segmented {
        display: inline-flex;
        padding: 2px;
        border-radius: 9px;
        background: color-mix(in srgb, var(--fg) 8%, transparent);
        button,
        button:hover,
        button:active {
            all: unset;
            min-width: 4.5rem;
            height: 30px;
            padding: 0 0.75rem;
            box-sizing: border-box;
            border-radius: 7px;
            text-align: center;
            font-size: 14px;
            font-weight: 500;
            color: var(--fg);
            cursor: pointer;
            -webkit-tap-highlight-color: transparent;
        }
        button[aria-pressed="true"] {
            background: color-mix(in srgb, var(--canvas-elevated) 80%, white);
            box-shadow: 0 1px 3px rgba(0, 0, 0, 0.18);
            font-weight: 600;
        }
    }

    .sort-button,
    .sort-button:hover,
    .sort-button:active {
        all: unset;
        display: inline-flex;
        align-items: center;
        gap: 0.25rem;
        min-width: 0;
        height: 34px;
        padding: 0 0.5rem;
        border-radius: 8px;
        font-size: 14px;
        color: var(--fg-link);
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
        svg {
            flex: none;
            width: 16px;
            height: 16px;
            transition: transform 0.15s;
            &.down {
                transform: rotate(180deg);
            }
        }
    }
    .sort-button:active {
        background: var(--canvas-inset);
    }

    .sort-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .drawer-header {
        display: flex;
        align-items: center;
        justify-content: space-between;
        // below the browser's header, which took the top safe area
        padding: 0.25rem 0.25rem 0 1rem;
        background: var(--canvas-elevated);
        h3 {
            margin: 0;
            font-size: 1.1rem;
            font-weight: 700;
        }
    }

    .touch .side {
        display: flex;
        flex-direction: column;
        > :global(.sidebar) {
            flex: 1;
            min-height: 0;
        }
    }

    .editor-header {
        flex: none;
        display: flex;
        align-items: center;
        gap: 0.1rem;
        min-height: 52px;
        padding: max(0.25rem, env(safe-area-inset-top)) 0.25rem 0.15rem;
        border-bottom: 1px solid var(--border-subtle);
        background: var(--canvas-elevated);
        .back-button {
            padding: 0 0.6rem 0 0.15rem;
            font-size: 17px;
            gap: 0.1rem;
            svg {
                width: 24px;
                height: 24px;
            }
        }
        .position {
            flex: 1;
            min-width: 0;
            text-align: center;
            font-size: 0.8rem;
            color: var(--fg-subtle);
            white-space: nowrap;
            overflow: hidden;
        }
    }

    .action-bar {
        flex: none;
        display: flex;
        padding: 0 0.25rem;
        // a phone's window pads its bottom for the home indicator; a tablet's leaves it to the bar
        :global(:where([data-layout="tablet"])) & {
            padding-bottom: env(safe-area-inset-bottom);
        }
        border-top: 1px solid var(--border-subtle);
        background: var(--canvas-elevated);
        .action,
        .action:hover,
        .action:active {
            all: unset;
            flex: 1 1 0;
            min-width: 0;
            min-height: 54px;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            gap: 3px;
            color: var(--fg-link);
            cursor: pointer;
            -webkit-tap-highlight-color: transparent;
            span {
                max-width: 100%;
                font-size: 0.7rem;
                font-weight: 500;
                overflow: hidden;
                text-overflow: ellipsis;
                white-space: nowrap;
            }
        }
        .action:active {
            opacity: 0.6;
        }
        .action.danger {
            color: var(--accent-danger);
        }
        .action:disabled {
            color: var(--fg-subtle);
            opacity: 0.45;
            cursor: default;
        }
    }

    // the split view on a touch screen (a turned iPad): the list beside the editor
    .touch:not(.narrow) {
        .touch-view {
            padding-top: 0.15rem;
        }
    }

    @media (max-width: 899px) {
        // the editor's screen covers the browser's header too
        .narrow.editing {
            .touch-header,
            .touch-search,
            .touch-view {
                display: none;
            }
        }
        .browser:not(.desktop) .drawer-backdrop {
            display: block;
            position: absolute;
            inset: 0;
            z-index: 2;
            border: 0;
            border-radius: 0;
            background: rgba(0, 0, 0, 0.3);
            box-shadow: none;
        }
        .browser:not(.desktop) .side {
            z-index: 3;
        }
        .browser:not(.desktop) .editor {
            z-index: 4;
        }
    }

    @media (max-height: 499px) {
        // a landscape phone keeps rows in view: a shorter header, and Cards/Notes
        // and the sort in the ⋯ menu's View section
        .touch-header {
            min-height: 44px;
            padding-top: env(safe-area-inset-top);
            padding-bottom: 0;
        }
        .subtitle,
        .touch-view {
            display: none;
        }
        .touch-search {
            padding-bottom: 0.25rem;
            border-bottom: 1px solid var(--border-subtle);
        }
        // a landscape phone keeps the editor's field in view
        .editor-header {
            min-height: 44px;
            padding-top: env(safe-area-inset-top);
            padding-bottom: 0;
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .sort-button svg {
            transition: none;
        }
    }
</style>
