<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    // phones: a header with the way back and, while reviewing, the card's actions
    // (the tab bar has the toolbar's links)
    import { getCurrentDeck } from "@generated/backend";
    import * as tr from "@generated/ftl";

    import { onEditCurrent } from "$web/app/actions";
    import { allFlags } from "$web/app/cardops";
    import { mainState, moveToState, undoAction, undoInfo } from "$web/app/main";
    import { popupMenu } from "$web/app/menus";
    import { bar, reviewer } from "$web/app/reviewer";

    let deckName = $state("");

    $effect(() => {
        if ($mainState === "overview" || $mainState === "review") {
            let stale = false;
            getCurrentDeck({}, { alertOnError: false })
                .then((deck) => !stale && (deckName = deck.name.split("::").at(-1) ?? deck.name))
                .catch(() => {});
            return () => {
                stale = true;
            };
        }
    });

    const title = $derived($mainState === "deckBrowser" ? tr.actionsDecks() : $mainState === "review" ? deckName : "");

    async function flag(event: MouseEvent): Promise<void> {
        const button = event.currentTarget as Element;
        const current = (reviewer.card?.flags ?? 0) & 0b111;
        const flags = await allFlags();
        popupMenu(
            flags.map((f) => ({
                label: f.label,
                checked: current === f.index,
                action: () => void reviewer.setFlag(f.index),
            })),
            button,
            { title: tr.studyingFlagCard() },
        );
    }
</script>

<header class="mobile-header" class:home={$mainState === "deckBrowser"}>
    <div class="start">
        {#if $mainState === "overview"}
            <button type="button" class="back" onclick={() => moveToState("deckBrowser")}>
                <span class="chevron" aria-hidden="true">‹</span>{tr.actionsDecks()}
            </button>
        {:else if $mainState === "review"}
            <button type="button" class="back" aria-label={deckName || tr.actionsDecks()} onclick={() => moveToState("overview")}>
                <span class="chevron" aria-hidden="true">‹</span>
            </button>
        {/if}
    </div>
    <h1 class="title">{title}</h1>
    <div class="end">
        {#if $mainState === "review"}
            <button
                type="button"
                class="icon-button"
                aria-label={$undoInfo.undoText}
                title={$undoInfo.undoText}
                disabled={!$undoInfo.canUndo}
                onclick={() => void undoAction()}
            >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14L4 9l5-5" /><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11" /></svg>
            </button>
            <button
                type="button"
                class="icon-button"
                aria-label={tr.studyingFlagCard()}
                disabled={$bar.mode === "none"}
                onclick={(e) => void flag(e)}
            >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 21V4" /><path d="M5 4h11l-2 4 2 4H5" /></svg>
            </button>
            <button
                type="button"
                class="icon-button"
                aria-label={tr.studyingEdit()}
                disabled={$bar.mode === "none"}
                onclick={onEditCurrent}
            >
                <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z" /><path d="M13.5 6.5l4 4" /></svg>
            </button>
        {/if}
    </div>
</header>

<style lang="scss">
    .mobile-header {
        flex: none;
        display: grid;
        grid-template-columns: 1fr auto 1fr;
        align-items: center;
        min-height: 44px;
        padding: env(safe-area-inset-top) max(0.25rem, env(safe-area-inset-right)) 0
            max(0.25rem, env(safe-area-inset-left));
        background: var(--canvas);
        user-select: none;
        -webkit-user-select: none;
    }

    // a landscape phone keeps its height for the decks; the tab bar says where it is
    @media (max-height: 499px) {
        .home {
            display: none;
        }
    }

    .start,
    .end {
        display: flex;
        align-items: center;
        min-width: 0;
    }

    .end {
        justify-content: flex-end;
    }

    .title {
        margin: 0;
        max-width: 60vw;
        font-size: 1.05rem;
        font-weight: 600;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    // unset in every state: the global button:hover and :active add a border and shadow
    .back,
    .back:hover,
    .back:active,
    .icon-button,
    .icon-button:hover,
    .icon-button:active,
    .icon-button:disabled {
        all: unset;
        display: inline-flex;
        align-items: center;
        justify-content: center;
        min-width: 44px;
        height: 44px;
        color: var(--fg-link);
        cursor: pointer;
        -webkit-tap-highlight-color: transparent;
    }

    .back {
        padding-inline-end: 0.5rem;
        font-size: 1.05rem;
    }

    .chevron {
        font-size: 2rem;
        line-height: 1;
        margin: -0.2rem 0.25rem 0 0.25rem;
    }

    .back:active,
    .icon-button:active {
        opacity: 0.5;
    }

    .back:focus-visible,
    .icon-button:focus-visible {
        outline: 2px solid var(--border-focus);
        outline-offset: -4px;
        border-radius: 8px;
    }

    .icon-button:disabled {
        opacity: 0.35;
        cursor: default;
    }

    svg {
        width: 22px;
        height: 22px;
        fill: none;
        stroke: currentColor;
        stroke-width: 1.8;
        stroke-linecap: round;
        stroke-linejoin: round;
    }
</style>
