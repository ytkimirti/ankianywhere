<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    // desktop's reviewer.py: the card frame and the bottom bar (reviewer-bottom)
    import * as tr from "@generated/ftl";
    import { onDestroy, onMount } from "svelte";
    import { get } from "svelte/store";

    import {
        confirmDeckThenDisplayOptions,
        onCreateCopy,
        onEditCurrent,
        openCardInfo,
        openPreviousCardInfo,
    } from "$web/app/actions";
    import { CardFrame, cardFrameUrl } from "$web/app/cardframe";
    import { getLayout } from "$web/app/layout";
    import { moveToState, undoAction, undoInfo } from "$web/app/main";
    import { popupMenu, type MenuEntry } from "$web/app/menus";
    import { matches } from "$web/app/keys";
    import { bar, DELETE_NOTE_KEY, reviewer, selectedEase } from "$web/app/reviewer";
    import {
        bottomBarHideMode,
        fullScreen,
        hideBottomBar,
        hideTopBar,
        topBarHideMode,
    } from "$web/app/settings";
    import { handleKey, mainWindowBlocked, setStateShortcuts, shortcutKeys, shortcutLabel } from "$web/app/shortcuts";
    import { windows } from "$web/app/windows";

    let frame: HTMLIFrameElement;
    let moreButton: HTMLButtonElement;
    let cardFrame: CardFrame | null = null;
    let now = $state(Date.now());

    /** The top bar is hidden while reviewing (App.svelte), and with it a phone's header. */
    const headerHidden = $derived($hideTopBar && ($topBarHideMode === 1 || $fullScreen));

    async function showContextMenu(): Promise<void> {
        const menu: MenuEntry[] = await reviewer.contextMenu();
        // a phone's header has the way back and Undo; without it, the sheet does
        if (headerHidden && getLayout() === "phone") {
            const undo = get(undoInfo);
            menu.unshift(
                { label: tr.actionsDecks(), action: () => moveToState("deckBrowser") },
                { label: undo.undoText, disabled: !undo.canUndo, action: () => void undoAction() },
                null,
            );
        }
        popupMenu(menu, moreButton, { title: tr.studyingMore() });
    }

    onMount(() => {
        cardFrame = new CardFrame(frame, {
            onBridge: (cmd) => {
                if (cmd === "more") {
                    void showContextMenu();
                    return undefined;
                }
                return reviewer.onBridge(cmd);
            },
            onKey: (event) => {
                // as installShortcuts: only answer keys repeat
                if (event.repeat && !/^[1-4 ]$/.test(event.key)) {
                    return;
                }
                // card scripts can fake keys from the frame, so deleting asks first
                if (matches(DELETE_NOTE_KEY, event)) {
                    if (!mainWindowBlocked()) {
                        void reviewer.confirmDeleteCurrentNote();
                    }
                    return;
                }
                handleKey(event);
            },
            keys: shortcutKeys,
            // a window opened with a shortcut from the card leaves focus here
            onEscape: () => void get(windows).at(-1)?.handle.requestClose(),
            onReload: () => reviewer.onFrameReload(),
        });
        reviewer.attachFrame(cardFrame);
        setStateShortcuts(
            reviewer.shortcuts({
                onEditCurrent,
                showContextMenu: () => void showContextMenu(),
                onOptions: () => reviewer.card && void confirmDeckThenDisplayOptions(reviewer.card),
                onCardInfo: () => openCardInfo(),
                onPreviousCardInfo: openPreviousCardInfo,
                onCreateCopy: () => reviewer.card && onCreateCopy(reviewer.card),
                undo: () => void undoAction(),
            }),
        );
        cardFrame.sendKeys();
        void reviewer.show();
        const timer = setInterval(() => (now = Date.now()), 1000);
        return () => clearInterval(timer);
    });

    onDestroy(() => {
        reviewer.cleanup();
        cardFrame?.destroy();
    });

    const timeText = $derived.by(() => {
        const { startedAt, maxSecs, stoppedAt } = $bar.timer;
        if (!maxSecs || $bar.mode === "none") {
            return null;
        }
        const secs = Math.min(maxSecs, Math.max(0, Math.floor(((stoppedAt ?? now) - startedAt) / 1000)));
        return { text: `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`, capped: secs >= maxSecs };
    });
</script>

<div class="reviewer">
    <iframe bind:this={frame} class="card-frame" src={cardFrameUrl()} title={tr.studyingStudyNow()}></iframe>

    <footer
        class="reviewer-bar"
        class:no-header={headerHidden}
        hidden={$hideBottomBar && ($bottomBarHideMode === 1 || $fullScreen)}
    >
        <div class="side start">
            <button
                type="button"
                title={tr.actionsShortcutKey({ val: "E" })}
                disabled={$bar.mode === "none"}
                onclick={onEditCurrent}
            >
                {tr.studyingEdit()}
            </button>
        </div>

        <div class="middle">
            {#if $bar.mode === "question"}
                <button
                    type="button"
                    class="show-answer"
                    title={tr.actionsShortcutKey({ val: tr.studyingSpace() })}
                    onclick={() => void reviewer.getTypedAnswer()}
                >
                    {#if $bar.remaining}
                        {@const [n, l, r] = $bar.remaining.counts}
                        {@const idx = $bar.remaining.idx}
                        <span class="stattxt">
                            <span class="new-count" class:current={idx === 0}>{n}</span>
                            +
                            <span class="learn-count" class:current={idx === 1}>{l}</span>
                            +
                            <span class="review-count" class:current={idx === 2}>{r}</span>
                        </span>
                    {/if}
                    {tr.studyingShowAnswer()}
                </button>
            {:else if $bar.mode === "answer"}
                {#each $bar.buttons as button (button.ease)}
                    <button
                        type="button"
                        class="ease ease{button.ease}"
                        class:default={button.isDefault}
                        data-ease={button.ease}
                        title={button.key ? tr.actionsShortcutKey({ val: button.key }) : undefined}
                        onfocus={() => selectedEase.set(button.ease)}
                        onblur={() => selectedEase.set(null)}
                        onclick={() => void reviewer.answerCard(button.ease)}
                    >
                        {#if button.due}
                            <span class="stattxt">{button.due}</span>
                        {/if}
                        {button.label}
                    </button>
                {/each}
            {/if}
        </div>

        <div class="side end">
            <button
                type="button"
                bind:this={moreButton}
                title={tr.actionsShortcutKey({ val: shortcutLabel("M") })}
                onclick={() => void showContextMenu()}
            >
                {#if timeText}
                    <span class="stattxt" class:capped={timeText.capped}>{timeText.text}</span>
                {/if}
                {tr.studyingMore()} ▾
            </button>
        </div>
    </footer>
</div>

<style lang="scss">
    @use "$ts/lib/sass/card-counts";

    .reviewer {
        display: flex;
        flex-direction: column;
        height: 100%;
        min-height: 0;
    }

    .card-frame {
        flex: 1;
        min-height: 0;
        width: 100%;
        border: 0;
        background: var(--canvas);
    }

    /* desktop's reviewer bottom bar (reviewer-bottom.scss): buttons 9px apart
       below a 10px gap, Show Answer 2px lower in its inner table, and the
       height it sizes to with Show Answer showing */
    .reviewer-bar {
        &[hidden] {
            display: none;
        }
        display: grid;
        grid-template-columns: auto 1fr auto;
        align-items: start;
        min-height: 56.5px;
        padding: 10px 0 env(safe-area-inset-bottom);
        border-top: 1px solid var(--border);
        :global(.night-mode) & {
            border-top-color: var(--border-subtle);
        }
        background: var(--canvas);
        user-select: none;
        -webkit-user-select: none;
    }

    .middle {
        display: flex;
        justify-content: center;
        // desktop's cells are top-aligned, so plugin buttons beside Show Answer keep their height
        align-items: flex-start;
        flex-wrap: wrap;
    }

    .stattxt {
        position: absolute;
        top: -3px;
        left: 50%;
        transform: translate(-50%, -100%);
        white-space: nowrap;
        font-size: small;
        font-weight: normal;
        color: var(--fg);
    }

    .current {
        text-decoration: underline;
    }

    .capped {
        color: red;
    }

    @media (max-width: 583px) {
        .side.start,
        .side.end .stattxt {
            display: none;
        }
        .reviewer-bar {
            grid-template-columns: 1fr auto;
        }
    }
    /* phones: Show Answer and the answer buttons fill the bar, with their
       counts and times inside them, and More beside them. Edit, Flag and Undo
       are in the header, so the bar's Edit shows only when the header is
       hidden. Buttons plugins add to either side or beside the answer buttons
       go on a row of their own above them. */
    :global(:where([data-layout="phone"])) {
        .reviewer-bar {
            display: flex;
            flex-wrap: wrap;
            align-items: stretch;
            gap: 6px;
            min-height: 0;
            padding: 8px max(8px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom))
                max(8px, env(safe-area-inset-left));
        }
        // the sides' and middle's buttons share the bar's rows
        .side.start,
        .middle {
            display: contents;
        }
        .reviewer-bar:not(.no-header) .side.start > button:first-child {
            display: none;
        }
        // plugins' buttons are not this component's, so these selectors are global
        .side.start > :global(*),
        .middle > :global(:not(.ease, .show-answer)) {
            order: -1;
            flex: 1 1 auto;
        }
        .side.end {
            display: contents;
        }
        .side.end > :global(:not(:last-child)) {
            order: -1;
            flex: 1 1 auto;
        }
        // More, after the answer buttons
        .side.end > button:last-child {
            order: 2;
            flex: none;
            min-width: 0;
            padding-inline: 12px;
        }
        .side.end .stattxt {
            display: none;
        }
        // a break between the row of other buttons and the answer buttons
        .reviewer-bar:has(
                .side.start > :global(:nth-child(2)),
                .middle > :global(:not(.ease, .show-answer)),
                .side.end > :global(:not(:last-child))
            ),
        .reviewer-bar.no-header {
            &::before {
                content: "";
                order: 0;
                flex-basis: 100%;
                height: 0;
                margin-bottom: -6px;
            }
        }
        .show-answer,
        .ease {
            order: 1;
        }
        .stattxt {
            position: static;
            display: block;
            transform: none;
            margin-bottom: 1px;
            font-size: 0.75rem;
            opacity: 0.8;
        }
    }

    /* tablets: desktop's bar, with buttons a finger can hit */
    :global(:where([data-layout="tablet"])) {
        .reviewer-bar {
            padding: 22px max(4px, env(safe-area-inset-right)) max(8px, env(safe-area-inset-bottom))
                max(4px, env(safe-area-inset-left));
        }
    }
</style>
