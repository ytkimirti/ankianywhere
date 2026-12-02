<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    // phones: the toolbar's links and the menu bar as a tab bar in thumb reach
    import * as tr from "@generated/ftl";
    import * as trq from "@generated/ftl-qt";
    import { get } from "svelte/store";

    import * as actions from "$web/app/actions";
    import { showMainMenu } from "$web/app/mainmenu";
    import { mainState, moveToState } from "$web/app/main";
    import { openMenus } from "$web/app/menus";
    import { currentProfile } from "$web/app/profiles";
    import { mediaSyncLog, onSync, syncPanelOpen, syncState } from "$web/app/sync";
    import { TAB_WINDOWS, tabBarHeight, windows } from "$web/app/windows";

    import refreshSvg from "./refresh.svg?raw";

    const ICONS = {
        decks: '<rect x="3.5" y="8" width="17" height="12" rx="2.5"/><path d="M6 5h12M8.5 2.5h7"/>',
        add: '<circle cx="12" cy="12" r="9"/><path d="M12 7.5v9M7.5 12h9"/>',
        browse: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="M15.5 15.5l5 5"/>',
        stats: '<path d="M5 20v-8M12 20V4M19 20v-12"/>',
        more: '<circle cx="5" cy="12" r="1.2"/><circle cx="12" cy="12" r="1.2"/><circle cx="19" cy="12" r="1.2"/>',
    };

    /** The tab whose window is in front; the decks when none is. */
    const current = $derived.by(() => {
        const key = $windows.at(-1)?.key;
        if (!$windows.length) {
            return $mainState === "deckBrowser" || $mainState === "overview" ? "decks" : null;
        }
        return key ? TAB_WINDOWS[key] ?? null : null;
    });

    /**
     * Back to the decks: the windows close from the front, Add asking first if
     * it has input; one the user keeps open stops the rest closing behind it.
     */
    async function decks(): Promise<void> {
        for (const win of [...$windows].reverse()) {
            await win.handle.requestClose();
            if (get(windows).some((w) => w.id === win.id)) {
                return;
            }
        }
        moveToState("deckBrowser");
    }

    const tabs = $derived([
        { key: "decks", label: tr.actionsDecks(), action: () => void decks() },
        { key: "add", label: tr.actionsAdd(), action: actions.onAddCard },
        { key: "browse", label: trq.qtMiscBrowse(), action: actions.onBrowse },
        { key: "stats", label: trq.qtMiscStats(), action: actions.onStats },
    ] as const);

    let height = $state(0);
    $effect(() => {
        tabBarHeight.set(height);
    });
    $effect(() => () => tabBarHeight.set(0));

    /** The menu the More tab opened, while it is open. */
    let moreMenu = $state<number | null>(null);

    function more(event: MouseEvent): void {
        showMainMenu(event.currentTarget as Element, { title: $currentProfile ?? undefined });
        moreMenu = $openMenus[0]?.id ?? null;
    }
</script>

<nav class="tab-bar" aria-label="Anki" bind:offsetHeight={height}>
    {#each tabs as tab (tab.key)}
        <button type="button" class="tab" aria-current={current === tab.key ? "page" : undefined} onclick={tab.action}>
            <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS[tab.key]}</svg>
            <span class="label">{tab.label}</span>
        </button>
    {/each}
    <button
        type="button"
        class="tab sync"
        class:normal-sync={$syncState.required === "normal"}
        class:full-sync={$syncState.required === "full"}
        title={$syncState.mediaSyncing ? $mediaSyncLog : undefined}
        aria-expanded={$syncState.mediaSyncing ? $syncPanelOpen : undefined}
        data-sync-button
        onclick={() => void onSync()}
    >
        <span class="icon sync-icon" class:spin={$syncState.syncing || $syncState.mediaSyncing} aria-hidden="true">
            {@html refreshSvg}
        </span>
        <span class="label">{trq.qtMiscSync()}</span>
    </button>
    <button type="button" class="tab" aria-expanded={moreMenu !== null && $openMenus[0]?.id === moreMenu} onclick={more}>
        <svg class="icon" viewBox="0 0 24 24" aria-hidden="true">{@html ICONS.more}</svg>
        <span class="label">More</span>
    </button>
</nav>

<style lang="scss">
    .tab-bar {
        flex: none;
        display: flex;
        padding: 0 max(0.25rem, env(safe-area-inset-right)) env(safe-area-inset-bottom)
            max(0.25rem, env(safe-area-inset-left));
        border-top: 1px solid var(--border-subtle);
        background: var(--canvas-elevated);
        user-select: none;
        -webkit-user-select: none;
        -webkit-touch-callout: none;
    }

    // unset in every state: the global button:hover and :active add a border and shadow
    .tab,
    .tab:hover,
    .tab:active {
        all: unset;
        flex: 1 1 0;
        min-width: 0;
        min-height: 52px;
        display: flex;
        flex-direction: column;
        align-items: center;
        justify-content: center;
        gap: 3px;
        color: var(--fg-subtle);
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
    }

    .tab:active {
        opacity: 0.6;
    }

    .tab:focus-visible {
        outline: 2px solid var(--border-focus);
        outline-offset: -4px;
        border-radius: 8px;
    }

    .tab[aria-current="page"] {
        color: var(--fg-link);
    }

    .icon {
        width: 24px;
        height: 24px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
    }

    .label {
        max-width: 100%;
        font-size: 0.7rem;
        font-weight: 500;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .sync-icon {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        :global(svg) {
            width: 22px;
            height: 22px;
            fill: currentColor;
            stroke: none;
        }
        &.spin {
            animation: spin 1.5s linear infinite;
        }
    }

    // a change waiting to be synced, as the toolbar's colours
    .normal-sync {
        color: var(--state-new);
    }

    .full-sync {
        color: var(--state-learn);
    }

    // landscape phones: icons beside their labels, in a shorter bar
    @media (max-height: 499px) {
        .tab,
        .tab:hover,
        .tab:active {
            flex-direction: row;
            gap: 6px;
            min-height: 44px;
        }
        .icon {
            width: 20px;
            height: 20px;
        }
        .label {
            font-size: 0.8rem;
        }
    }

    @keyframes spin {
        to {
            transform: rotate(360deg);
        }
    }
</style>
