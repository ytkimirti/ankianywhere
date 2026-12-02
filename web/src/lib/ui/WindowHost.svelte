<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    import * as tr from "@generated/ftl";

    import { engineCrash } from "$web/app/backend";
    import { progressState } from "$web/app/progress";
    import { TAB_WINDOWS, tabBarHeight, windows, type AppWindow } from "$web/app/windows";

    const top = $derived($windows[$windows.length - 1] as AppWindow | undefined);

    /** A phone's tab bar window, shown above the tab bar while it is in view. */
    function tabbed(win: AppWindow): boolean {
        return $tabBarHeight > 0 && !!win.key && win.key in TAB_WINDOWS;
    }

    function frame(node: HTMLIFrameElement, win: AppWindow): void {
        win.handle.setFrame(node.contentWindow!);
        node.addEventListener("load", () => {
            // the frame's window object stays the same across reloads
            win.handle.setFrame(node.contentWindow!);
            win.handle.frameLoaded();
        });
    }

    function onKeydown(event: KeyboardEvent): void {
        // wherever focus was left (a window opened with a shortcut leaves it behind
        // the window); dialogs and menus above take their Escape first
        // not past the crash notice or a running operation's progress, which take no Escape
        if (event.key === "Escape" && top && !event.defaultPrevented && !$engineCrash && !$progressState) {
            event.preventDefault();
            void top.handle.requestClose();
        }
    }
</script>

<svelte:window onkeydown={onKeydown} />

{#each $windows as win (win.id)}
    <div
        class="window-backdrop"
        class:inactive={win !== top}
        class:tabbed={tabbed(win)}
        style:--tab-bar-height={tabbed(win) ? `${$tabBarHeight}px` : undefined}
    >
        <section
            class="app-window size-{win.size}"
            role="dialog"
            aria-modal="true"
            aria-label={win.title}
        >
            {#if !win.headerHidden}
                <header class="window-header">
                    <h2 class="window-title">{win.title}</h2>
                    <!-- the tab bar leads away from a tab's window -->
                    {#if !tabbed(win)}
                        <button
                            type="button"
                            class="window-close"
                            title={tr.actionsClose()}
                            aria-label={tr.actionsClose()}
                            onclick={() => win.handle.requestClose()}
                        >
                            ✕
                        </button>
                    {/if}
                </header>
            {/if}
            <div class="window-body">
                {#if win.url}
                    <iframe title={win.title} src={win.url} use:frame={win}></iframe>
                {:else if win.component}
                    <win.component {...win.props ?? {}} win={win.handle} />
                {/if}
            </div>
        </section>
    </div>
{/each}

<style lang="scss">
    .window-backdrop {
        position: fixed;
        inset: var(--app-top, 0px) 0 auto;
        height: var(--app-height, 100dvh);
        z-index: 900;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(0, 0, 0, 0.3);
        &.inactive {
            background: transparent;
        }
    }

    .app-window {
        background: var(--canvas);
        color: var(--fg);
        border: 1px solid var(--border);
        border-radius: var(--border-radius-medium, 8px);
        box-shadow: 0 12px 48px rgba(0, 0, 0, 0.35);
        display: flex;
        flex-direction: column;
        overflow: hidden;
        max-width: calc(100vw - 2rem);
        max-height: calc(var(--app-height, 100dvh) - 2rem);
        &.size-sm {
            width: 28rem;
        }
        &.size-md {
            width: 42rem;
            height: min(36rem, calc(var(--app-height, 100dvh) - 2rem));
        }
        &.size-lg {
            width: 64rem;
            height: min(48rem, calc(var(--app-height, 100dvh) - 2rem));
        }
        &.size-xl {
            width: 90rem;
            height: calc(var(--app-height, 100dvh) - 2rem);
        }
        &.size-full {
            width: 100vw;
            height: var(--app-height, 100dvh);
            max-width: 100vw;
            max-height: var(--app-height, 100dvh);
            border-radius: 0;
            border: none;
        }
    }

    @media (max-width: 700px) {
        .app-window:not(.size-sm) {
            width: 100vw;
            height: var(--app-height, 100dvh);
            max-width: 100vw;
            max-height: var(--app-height, 100dvh);
            border-radius: 0;
            border: none;
        }
    }

    .window-header {
        display: flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.4rem 0.5rem 0.4rem 1rem;
        border-bottom: 1px solid var(--border-subtle);
        background: var(--canvas-elevated);
        padding-top: max(0.4rem, env(safe-area-inset-top));
    }

    .window-title {
        flex: 1;
        font-size: 1rem;
        font-weight: 600;
        margin: 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    // unset in every state: the global button:hover and :active add a border,
    // growing the button and the header
    .window-close,
    .window-close:hover,
    .window-close:active {
        all: unset;
        cursor: pointer;
        width: 2rem;
        height: 2rem;
        display: flex;
        align-items: center;
        justify-content: center;
        border-radius: 50%;
    }

    .window-close:hover {
        background: var(--canvas-inset);
    }

    .window-body {
        flex: 1;
        min-height: 0;
        display: flex;
        flex-direction: column;
        overflow: auto;
        > iframe {
            flex: 1;
            border: none;
            width: 100%;
            height: 100%;
        }
    }
    /* touch screens: a header and close button a finger can hit; phones show
       windows full screen (in landscape too), small ones as a sheet from the bottom */
    :global(:where([data-layout="phone"], [data-layout="tablet"])) {
        .window-header {
            min-height: 52px;
            padding: max(0.25rem, env(safe-area-inset-top)) max(0.35rem, env(safe-area-inset-right)) 0.25rem
                max(1rem, env(safe-area-inset-left));
            box-sizing: border-box;
        }
        .window-title {
            font-size: 1.05rem;
        }
        .window-close,
        .window-close:hover,
        .window-close:active {
            width: 44px;
            height: 44px;
            font-size: 1.1rem;
            color: var(--fg-subtle);
        }
        .window-close:active {
            background: var(--canvas-inset);
        }
    }

    :global(:where([data-layout="tablet"])) .app-window:not(.size-full) .window-header {
        padding-top: 0.25rem;
    }

    /* tablets: windows use most of the tall screen rather than a desktop-sized
       box with its own scrolling, with the rounder corners of the touch pages */
    :global(:where([data-layout="tablet"])) .app-window {
        &:not(.size-full) {
            border-radius: 14px;
        }
        &.size-md,
        &.size-lg {
            height: min(60rem, calc(var(--app-height, 100dvh) - 2rem));
        }
    }

    :global(:where([data-layout="phone"])) {
        .app-window:not(.size-sm) {
            width: 100vw;
            height: var(--app-height, 100dvh);
            max-width: 100vw;
            max-height: var(--app-height, 100dvh);
            border-radius: 0;
            border: none;
            box-shadow: none;
        }
        .window-backdrop:has(> .size-sm) {
            align-items: flex-end;
        }
        .app-window.size-sm {
            width: 100%;
            max-width: 36rem;
            max-height: calc(var(--app-height, 100dvh) - max(1.5rem, env(safe-area-inset-top)));
            border: none;
            border-radius: 14px 14px 0 0;
            padding-bottom: env(safe-area-inset-bottom);
            animation: slide-up 0.2s ease-out;
            .window-header {
                padding-top: 0.25rem;
            }
        }
        .window-body {
            padding-inline: env(safe-area-inset-left) env(safe-area-inset-right);
        }
        .app-window:not(.size-sm) .window-body {
            padding-bottom: env(safe-area-inset-bottom);
        }
    }

    /* a phone's tab windows end at the tab bar, which stays in view below them */
    .window-backdrop.tabbed {
        height: calc(var(--app-height, 100dvh) - var(--tab-bar-height));
        > .app-window {
            height: 100%;
            max-height: 100%;
            padding-bottom: 0;
            .window-body {
                padding-bottom: 0;
            }
        }
        .window-title {
            font-size: 1.25rem;
            font-weight: 700;
        }
    }

    @keyframes slide-up {
        from {
            transform: translateY(100%);
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .app-window {
            animation: none !important;
        }
    }
    // Anki's own Reduce motion preference
    :global(body.reduce-motion) .app-window {
        animation: none !important;
    }
</style>
