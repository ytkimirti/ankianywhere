// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/** The main window's menu bar (desktop's forms/main.ui), shown from the toolbar or the phone's More tab. */

import * as trq from "@generated/ftl-qt";
import { get } from "svelte/store";

import { hooks } from "$web/plugins/hooks";

import * as actions from "./actions";
import { switchProfile } from "./boot";
import { redoAction, undoAction, undoInfo } from "./main";
import { popupMenu, type MenuEntry, type MenuItem } from "./menus";
import { fullScreen, toggleFullScreen, uiScale, zoomBy } from "./settings";

const isMac = /Mac|iPhone|iPad/.test(navigator.platform);

/** Removes Qt's & accelerator markers. */
function accel(label: string): string {
    return label.replace(/&(.)/g, "$1");
}

export function mainMenu(): { title: string; items: MenuEntry[] }[] {
    const undo = get(undoInfo);
    return [
        {
            title: accel(trq.qtAccelFile()),
            items: [
                { label: accel(trq.qtAccelSwitchProfile()), shortcut: "Ctrl+Shift+P", action: () => void switchProfile() },
                null,
                { label: accel(trq.qtAccelImport()), shortcut: "Ctrl+Shift+I", action: () => void actions.onImport() },
                { label: accel(trq.qtAccelExport()), shortcut: "Ctrl+E", action: () => void actions.onExport() },
                null,
                { label: accel(trq.qtAccelCreateBackup()), action: () => void actions.onCreateBackup() },
                { label: accel(trq.qtAccelLoadBackup()), action: () => void actions.onOpenBackup() },
            ],
        },
        {
            title: accel(trq.qtAccelEdit()),
            items: [
                {
                    label: undo.undoText,
                    shortcut: "Ctrl+Z",
                    disabled: !undo.canUndo,
                    action: () => void undoAction(),
                },
                {
                    label: undo.redoText,
                    shortcut: isMac ? "Ctrl+Shift+Z" : "Ctrl+Y",
                    disabled: !undo.canRedo,
                    action: () => void redoAction(),
                },
            ],
        },
        {
            title: accel(trq.qtAccelView()),
            items: [
                {
                    label: accel(trq.qtAccelFullScreen()),
                    shortcut: "F11",
                    checked: get(fullScreen),
                    action: toggleFullScreen,
                },
                null,
                { label: accel(trq.qtAccelZoomIn()), action: () => zoomBy(0.1) },
                { label: accel(trq.qtAccelZoomOut()), action: () => zoomBy(-0.1) },
                { label: accel(trq.qtAccelResetZoom()), action: () => uiScale.set(1) },
            ],
        },
        {
            title: accel(trq.qtAccelTools()),
            items: [
                { label: trq.qtMiscStudyDeck(), shortcut: "/", action: () => void actions.onStudyDeck() },
                { label: trq.qtMiscCreateFilteredDeck(), shortcut: "F", action: () => void actions.onFilteredDeck() },
                null,
                { label: accel(trq.qtAccelCheckDatabase()), action: () => void actions.onCheckDB() },
                { label: accel(trq.qtAccelCheckMedia()), action: () => void actions.onCheckMedia() },
                { label: trq.qtMiscEmptyCards(), action: () => void actions.onEmptyCards() },
                null,
                { label: trq.qtMiscManageNoteTypes(), shortcut: "Ctrl+Shift+N", action: () => void actions.onNoteTypes() },
                { label: trq.qtMiscAddons(), action: () => void actions.onPlugins() },
                { label: accel(trq.qtAccelPreferences()), shortcut: "Ctrl+P", action: () => void actions.onPrefs() },
            ],
        },
        {
            title: accel(trq.qtAccelHelp()),
            items: [
                { label: accel(trq.qtAccelGuide()), shortcut: "F1", action: actions.onDocumentation },
                {
                    label: accel(trq.qtAccelSupportAnki()),
                    action: () => window.open("https://apps.ankiweb.net/support/", "_blank", "noopener"),
                },
                {
                    label: "Report a Problem",
                    action: () => window.open("https://github.com/ytkimirti/ankianywhere/issues", "_blank", "noopener"),
                },
                null,
                { label: accel(trq.qtAccelAbout()), action: () => void actions.onAbout() },
            ],
        },
    ];
}

/**
 * Shows the menu bar's menus below an element. On touch screens each menu is a
 * section of one sheet, rather than a submenu to open first.
 */
export function showMainMenu(at: Element, options: { title?: string } = {}): void {
    const sections = mainMenu();
    hooks.mainMenuWillShow.run(sections);
    const items: MenuItem[] = sections.map((section) => ({ label: section.title, submenu: section.items }));
    popupMenu(items, at, { sections: true, title: options.title });
}
