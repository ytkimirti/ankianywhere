<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    import { tick } from "svelte";

    import * as tr from "@generated/ftl";

    import { layout } from "$web/app/layout";
    import { closeMenus, openMenus, type MenuEntry, type MenuItem } from "$web/app/menus";
    import { shortcutLabel } from "$web/app/shortcuts";

    // open submenus, by nesting level
    let path = $state<{ items: MenuEntry[]; x: number; y: number }[]>([]);
    let rootEl = $state<HTMLElement | null>(null);
    let pos = $state({ x: 0, y: 0 });

    const menu = $derived($openMenus[0]);
    // touch screens: a sheet (phones) or a large popover (tablets), whose
    // submenus open in place with a way back, rather than beside it on hover
    const touch = $derived($layout !== "desktop");
    let stack = $state<{ title: string; items: MenuEntry[] }[]>([]);
    const shown = $derived(stack.at(-1));

    /** Tablets: the popover's height, so it stays below (or above) what opened it. */
    let maxHeight = $state<number | null>(null);

    /** Places a tablet's popover beside what opened it: below, or above if more room is there. */
    function placeTablet(): void {
        if (!rootEl || !menu) {
            return;
        }
        const top = visualViewport?.offsetTop ?? 0;
        const bottom = top + (visualViewport?.height ?? innerHeight);
        // the sheet's natural height: its body scrolls once the sheet is capped
        const body = rootEl.querySelector<HTMLElement>(".sheet-body");
        const height = rootEl.offsetHeight + (body ? body.scrollHeight - body.clientHeight : 0);
        // where the element that opened it is now, as the screen may have turned since
        const anchor = menu.anchor?.isConnected ? menu.anchor.getBoundingClientRect() : null;
        const left = anchor?.left ?? menu.x;
        // a point from before a resize may be past the screen's new edge
        const anchorBottom = Math.min(anchor?.bottom ?? menu.y, bottom - 4);
        const anchorTop = Math.min(anchor?.top ?? menu.anchorTop ?? menu.y, anchorBottom);
        const below = bottom - anchorBottom - 8;
        const above = anchorTop - top - 8;
        const rect = rootEl.getBoundingClientRect();
        const x = Math.max(4, Math.min(left, innerWidth - rect.width - 4));
        if (height <= below || below >= above) {
            maxHeight = Math.max(below, 120);
            pos = { x, y: Math.min(anchorBottom + 4, bottom - maxHeight - 4) };
        } else {
            maxHeight = above;
            pos = { x, y: Math.max(top + 4, anchorTop - Math.min(height, above) - 4) };
        }
    }

    // a turned screen, a resized split view, or a move between phone and
    // tablet sizes: the sheet or popover is placed again, so it stays on screen
    $effect(() => {
        if (!menu || !touch) {
            return;
        }
        if ($layout === "tablet") {
            void tick().then(placeTablet);
        }
        const replace = () => {
            void tick().then(() => {
                if ($layout === "tablet") {
                    placeTablet();
                }
            });
        };
        addEventListener("resize", replace);
        visualViewport?.addEventListener("resize", replace);
        return () => {
            removeEventListener("resize", replace);
            visualViewport?.removeEventListener("resize", replace);
        };
    });

    // what opened the menu may go with a resize, as the phone's tab bar does on
    // a wider screen: the menu closes rather than float beside nothing
    $effect(() => {
        const anchor = menu?.anchor;
        if (!anchor) {
            return;
        }
        void $layout;
        const check = () => {
            void tick().then(() => {
                if (!anchor.isConnected && $openMenus[0]?.anchor === anchor) {
                    closeMenus();
                }
            });
        };
        check();
        addEventListener("resize", check);
        return () => removeEventListener("resize", check);
    });

    /** Touch screens: the first item takes focus, so Enter runs it rather than closing the sheet. */
    function focusFirstItem(): void {
        rootEl?.querySelector<HTMLElement>(".sheet-item:not(:disabled)")?.focus();
    }

    $effect(() => {
        if (menu) {
            path = [];
            stack = [];
            maxHeight = null;
            pos = { x: menu.x, y: menu.y };
            void tick().then(() => {
                if (!rootEl) {
                    return;
                }
                if (touch) {
                    if ($layout === "tablet") {
                        placeTablet();
                    }
                    focusFirstItem();
                    return;
                }
                const rect = rootEl.getBoundingClientRect();
                // the visible part of the page, which iOS Safari can leave panned
                const top = visualViewport?.offsetTop ?? 0;
                const bottom = top + (visualViewport?.height ?? innerHeight);
                pos = {
                    x: Math.max(4, Math.min(menu.x, innerWidth - rect.width - 4)),
                    y: menu.y + rect.height > bottom - 4 ? Math.max(top + 4, bottom - rect.height - 4) : menu.y,
                };
                rootEl.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
            });
        }
    });

    /** Opens a submenu in place, or goes back from one, and keeps the popover by what opened it. */
    function setStack(next: { title: string; items: MenuEntry[] }[]): void {
        stack = next;
        void tick().then(() => {
            if ($layout === "tablet") {
                placeTablet();
            }
            focusFirstItem();
        });
    }

    function activate(item: MenuItem, level: number, event: MouseEvent | KeyboardEvent): void {
        if (item.disabled) {
            return;
        }
        if (item.submenu && touch) {
            setStack([...stack, { title: item.label, items: item.submenu }]);
            return;
        }
        if (item.submenu) {
            const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
            path = [...path.slice(0, level), {
                items: item.submenu,
                x: rect.right + 200 > innerWidth ? Math.max(4, rect.left - 200) : rect.right,
                y: rect.top,
            }];
            return;
        }
        closeMenus();
        item.action?.();
    }

    function onKeydown(event: KeyboardEvent): void {
        if (!menu) {
            return;
        }
        if (event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            if (stack.length) {
                setStack(stack.slice(0, -1));
            } else if (path.length) {
                path = path.slice(0, -1);
            } else {
                closeMenus();
            }
            return;
        }
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const container = (document.activeElement as HTMLElement)?.closest(".menu, .sheet") ?? rootEl;
            const buttons = [...(container?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
            const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const next = buttons[(index + (event.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length];
            next?.focus();
        }
    }
</script>

<svelte:window onkeydowncapture={onKeydown} />

{#snippet entries(items: MenuEntry[], level: number)}
    {#each items as item, i (i)}
        {#if item === null}
            <div class="separator" role="separator"></div>
        {:else}
            <button
                type="button"
                class="menu-item"
                role="menuitem"
                disabled={item.disabled}
                onclick={(e) => activate(item, level, e)}
                onmouseenter={(e) => {
                    if (item.submenu) {
                        activate(item, level, e);
                    } else if (path.length > level) {
                        path = path.slice(0, level);
                    }
                }}
            >
                <span class="check">{item.checked ? "✓" : ""}</span>
                <span class="label">{item.label}</span>
                {#if item.submenu}
                    <span class="shortcut">▸</span>
                {:else if item.shortcut}
                    <span class="shortcut">{shortcutLabel(item.shortcut)}</span>
                {/if}
            </button>
        {/if}
    {/each}
{/snippet}

{#snippet rows(items: MenuEntry[], level: number)}
    {#each items as item, i (i)}
        {#if item === null}
            <div class="sheet-separator" role="separator"></div>
        {:else}
            <button
                type="button"
                class="sheet-item"
                role="menuitem"
                disabled={item.disabled}
                aria-haspopup={item.submenu ? "menu" : undefined}
                onclick={(e) => activate(item, level, e)}
            >
                <span class="label">{item.label}</span>
                {#if item.checked}
                    <span class="sheet-check" aria-label="✓">✓</span>
                {/if}
                {#if item.submenu}
                    <span class="chevron" aria-hidden="true">›</span>
                {:else if item.shortcut && $layout === "tablet"}
                    <span class="shortcut">{shortcutLabel(item.shortcut)}</span>
                {/if}
            </button>
        {/if}
    {/each}
{/snippet}

{#if menu && touch}
    <div
        class="sheet-layer {$layout}"
        role="presentation"
        onclick={(e) => e.target === e.currentTarget && closeMenus()}
        oncontextmenu={(e) => {
            e.preventDefault();
            closeMenus();
        }}
    >
        <div
            class="sheet {$layout}"
            role="menu"
            aria-label={shown?.title ?? menu.title}
            bind:this={rootEl}
            style:left={$layout === "tablet" ? `${pos.x}px` : undefined}
            style:top={$layout === "tablet" ? `${pos.y}px` : undefined}
            style:max-height={$layout === "tablet" && maxHeight !== null ? `${maxHeight}px` : undefined}
        >
            {#if shown || menu.title || $layout === "phone"}
                <!-- without a title, a phone's sheet has a grabber and its close button -->
                <header class="sheet-header" class:bare={!shown && !menu.title}>
                    {#if shown}
                        <button
                            type="button"
                            class="sheet-icon back"
                            aria-label="Back"
                            onclick={() => setStack(stack.slice(0, -1))}
                        >
                            ‹
                        </button>
                    {/if}
                    <span class="sheet-title">{shown?.title ?? menu.title ?? ""}</span>
                    <button
                        type="button"
                        class="sheet-icon"
                        aria-label={tr.actionsClose()}
                        data-sheet-close
                        onclick={closeMenus}
                    >
                        ✕
                    </button>
                </header>
            {/if}
            <div class="sheet-body">
                {#if shown}
                    <div class="sheet-group">{@render rows(shown.items, 1)}</div>
                {:else if menu.sections}
                    {#each menu.items as item, i (i)}
                        {#if item?.submenu}
                            <section class="sheet-section">
                                <h3 class="sheet-section-title">{item.label}</h3>
                                <div class="sheet-group">{@render rows(item.submenu, 1)}</div>
                            </section>
                        {:else if item}
                            <div class="sheet-group">{@render rows([item], 0)}</div>
                        {/if}
                    {/each}
                {:else}
                    <div class="sheet-group">{@render rows(menu.items, 0)}</div>
                {/if}
            </div>
        </div>
    </div>
{:else if menu}
    <div
        class="menu-backdrop"
        role="presentation"
        onclick={closeMenus}
        oncontextmenu={(e) => {
            e.preventDefault();
            closeMenus();
        }}
    ></div>
    <div class="menu" role="menu" bind:this={rootEl} style:left="{pos.x}px" style:top="{pos.y}px">
        {@render entries(menu.items, 0)}
    </div>
    {#each path as sub, level (level)}
        <div class="menu" role="menu" style:left="{sub.x}px" style:top="{Math.min(sub.y, innerHeight - 40)}px">
            {@render entries(sub.items, level + 1)}
        </div>
    {/each}
{/if}

<style lang="scss">
    .menu-backdrop {
        position: fixed;
        inset: var(--app-top, 0px) 0 auto;
        height: var(--app-height, 100dvh);
        z-index: 1200;
    }

    .menu {
        position: fixed;
        z-index: 1201;
        min-width: 12rem;
        max-width: calc(100vw - 8px);
        max-height: calc(var(--app-height, 100vh) - 8px);
        overflow-y: auto;
        background: var(--canvas-elevated);
        color: var(--fg);
        border: 1px solid var(--border);
        border-radius: 6px;
        box-shadow: 0 8px 28px rgba(0, 0, 0, 0.28);
        padding: 4px;
        display: flex;
        flex-direction: column;
    }

    // unset in every state: the global button:hover and :active add a border,
    // growing the item and moving the ones below
    .menu-item,
    .menu-item:hover,
    .menu-item:active {
        all: unset;
        display: flex;
        align-items: center;
        gap: 0.5rem;
        padding: 0.35rem 0.6rem 0.35rem 0.25rem;
        border-radius: 4px;
        cursor: pointer;
        white-space: nowrap;
    }

    .menu-item:hover,
    .menu-item:focus-visible {
        background: var(--button-primary-bg, #3b82f6);
        color: white;
    }

    .menu-item:disabled,
    .menu-item:disabled:hover {
        opacity: 0.45;
        cursor: default;
        background: none;
        color: inherit;
    }

    .check {
        width: 1rem;
        text-align: center;
    }

    .label {
        flex: 1;
    }

    .shortcut {
        opacity: 0.6;
        font-size: 0.85em;
        margin-inline-start: 1.5rem;
    }

    .separator {
        height: 1px;
        background: var(--border-subtle);
        margin: 4px 0;
    }
    /* touch screens: phones get a sheet from the bottom, tablets a popover
       with finger-sized rows */
    .sheet-layer {
        position: fixed;
        inset: var(--app-top, 0px) 0 auto;
        height: var(--app-height, 100dvh);
        z-index: 1200;
        &.phone {
            display: flex;
            flex-direction: column;
            justify-content: flex-end;
            align-items: center;
            background: rgba(0, 0, 0, 0.35);
            animation: fade-in 0.15s ease-out;
        }
    }

    .sheet {
        display: flex;
        flex-direction: column;
        background: var(--canvas-elevated);
        color: var(--fg);
        overflow: hidden;
        &.phone {
            width: 100%;
            max-width: 36rem;
            max-height: calc(100% - max(1.5rem, env(safe-area-inset-top)));
            border-radius: 14px 14px 0 0;
            box-shadow: 0 -8px 32px rgba(0, 0, 0, 0.25);
            padding-bottom: env(safe-area-inset-bottom);
            animation: slide-up 0.2s ease-out;
        }
        &.tablet {
            position: fixed;
            width: 22rem;
            max-width: calc(100vw - 16px);
            max-height: calc(var(--app-height, 100vh) - 16px);
            border: 1px solid var(--border);
            border-radius: 12px;
            box-shadow: 0 12px 40px rgba(0, 0, 0, 0.3);
        }
    }

    .sheet-header {
        flex: none;
        display: flex;
        align-items: center;
        gap: 0.25rem;
        min-height: 52px;
        padding: 0 0.35rem 0 0.5rem;
        border-bottom: 1px solid var(--border-subtle);
    }

    .sheet-header.bare {
        min-height: 44px;
        justify-content: flex-end;
        border-bottom: none;
        position: relative;
        &::before {
            content: "";
            position: absolute;
            top: 8px;
            left: 50%;
            width: 36px;
            height: 5px;
            margin-left: -18px;
            border-radius: 3px;
            background: var(--border);
        }
        .sheet-title {
            display: none;
        }
    }

    .sheet-title {
        flex: 1;
        min-width: 0;
        padding-inline-start: 0.5rem;
        font-weight: 600;
        font-size: 1.05rem;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .sheet-icon,
    .sheet-icon:hover,
    .sheet-icon:active {
        all: unset;
        flex: none;
        display: flex;
        align-items: center;
        justify-content: center;
        width: 44px;
        height: 44px;
        border-radius: 50%;
        font-size: 1.1rem;
        color: var(--fg-subtle);
        cursor: pointer;
    }

    .sheet-icon.back {
        font-size: 2rem;
        line-height: 1;
        color: var(--fg-link);
        order: -1;
    }

    .sheet-icon:active {
        background: var(--canvas-inset);
    }

    .sheet-icon:focus-visible,
    .sheet-item:focus-visible {
        outline: 2px solid var(--border-focus);
        outline-offset: -2px;
    }

    .sheet-body {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overscroll-behavior: contain;
        padding: 0.4rem 0.6rem 0.75rem;
    }

    .sheet-section-title {
        margin: 0.85rem 0.6rem 0.35rem;
        font-size: 0.78rem;
        font-weight: 600;
        letter-spacing: 0.04em;
        text-transform: uppercase;
        color: var(--fg-subtle);
    }

    .sheet-group {
        display: flex;
        flex-direction: column;
        border-radius: 10px;
        background: var(--canvas);
        overflow: hidden;
        .tablet & {
            background: transparent;
        }
    }

    .sheet-item,
    .sheet-item:hover,
    .sheet-item:active {
        all: unset;
        display: flex;
        align-items: center;
        gap: 0.5rem;
        width: 100%;
        min-height: 48px;
        padding: 0 0.75rem 0 1rem;
        box-sizing: border-box;
        cursor: pointer;
        font-size: 1rem;
        .tablet & {
            min-height: 44px;
            border-radius: 8px;
        }
    }

    .sheet-item + .sheet-item {
        box-shadow: inset 0 1px 0 var(--border-subtle);
    }

    .sheet-item:active:not(:disabled) {
        background: var(--canvas-inset);
    }

    @media (hover: hover) {
        .sheet-item:hover:not(:disabled) {
            background: var(--canvas-inset);
        }
    }

    .sheet-item:disabled {
        opacity: 0.45;
        cursor: default;
    }

    .sheet-check {
        flex: none;
        font-weight: 600;
        color: var(--fg-link);
    }

    .chevron {
        font-size: 1.4rem;
        line-height: 1;
        color: var(--fg-subtle);
    }

    .sheet-separator {
        height: 6px;
        background: var(--canvas-elevated);
    }

    // tablets: a popover's plain rows, with a line between groups
    .sheet.tablet {
        .sheet-item + .sheet-item {
            box-shadow: none;
        }
        .sheet-separator {
            height: 1px;
            margin: 4px 0.75rem;
            background: var(--border-subtle);
        }
    }

    @keyframes slide-up {
        from {
            transform: translateY(100%);
        }
    }

    @keyframes fade-in {
        from {
            opacity: 0;
        }
    }

    @media (prefers-reduced-motion: reduce) {
        .sheet-layer.phone,
        .sheet.phone {
            animation: none;
        }
    }
    // Anki's own Reduce motion preference
    :global(body.reduce-motion) {
        .sheet-layer.phone,
        .sheet.phone {
            animation: none;
        }
    }
</style>
