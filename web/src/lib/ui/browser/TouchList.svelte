<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    // touch screens: the browser's table as a list
    // of two-line rows (the first column, then the others), a finger's size
    import { BrowserRow_Color, type BrowserRow } from "@generated/anki/search_pb";
    
    import { longPress } from "../long-press";
    import type { BrowserModel } from "./model.svelte";

    let {
        model,
        selecting,
        onTap,
        onHold,
        emptyText,
    }: {
        model: BrowserModel;
        /** Rows show a check mark, and a tap adds or removes a row. */
        selecting: boolean;
        onTap: (id: bigint) => void;
        onHold: (id: bigint) => void;
        /** Shown when nothing matches the search. */
        emptyText: string;
    } = $props();

    const ROW_HEIGHT = 64;
    const OVERSCAN = 8;

    let viewport: HTMLDivElement;
    let scrollTop = $state(0);
    let height = $state(600);
    let rows = $state.raw<Map<bigint, BrowserRow>>(new Map());

    const first = $derived(Math.max(0, Math.floor(scrollTop / ROW_HEIGHT) - OVERSCAN));
    const last = $derived(Math.min(model.ids.length, Math.ceil((scrollTop + height) / ROW_HEIGHT) + OVERSCAN));
    const visible = $derived(model.ids.slice(first, last));

    // fetch rows as they come into view, as the table does
    $effect(() => {
        void model.rowsVersion;
        const ids = visible;
        let cancelled = false;
        const missing = ids.filter((id) => !model.cachedRow(id));
        const known = new Map<bigint, BrowserRow>();
        for (const id of ids) {
            const row = model.cachedRow(id);
            if (row) {
                known.set(id, row);
            }
        }
        rows = known;
        if (missing.length) {
            void Promise.all(missing.map((id) => model.fetchRow(id).then((row) => [id, row] as const))).then(
                (fetched) => {
                    if (cancelled) {
                        return;
                    }
                    const next = new Map(rows);
                    for (const [id, row] of fetched) {
                        if (row) {
                            next.set(id, row);
                        }
                    }
                    rows = next;
                },
            );
        }
        return () => {
            cancelled = true;
        };
    });

    function scrollToCurrent(): void {
        const index = model.indexOf(model.current);
        if (index < 0 || !viewport) {
            return;
        }
        const top = index * ROW_HEIGHT;
        if (top < viewport.scrollTop) {
            viewport.scrollTop = top;
        } else if (top + ROW_HEIGHT > viewport.scrollTop + viewport.clientHeight) {
            viewport.scrollTop = top + ROW_HEIGHT - viewport.clientHeight;
        }
    }

    // keep the current row in view (previous and next in the editor move it);
    // not while selecting, where taps and Select All move it and the list
    // should stay put (the keyboard scrolls itself, below)
    $effect(() => {
        void model.current;
        if (!selecting) {
            scrollToCurrent();
        }
    });

    const COLORS: Partial<Record<BrowserRow_Color, string>> = {
        [BrowserRow_Color.MARKED]: "--state-marked",
        [BrowserRow_Color.SUSPENDED]: "--state-suspended",
        [BrowserRow_Color.BURIED]: "--state-buried",
        [BrowserRow_Color.FLAG_RED]: "--flag-1",
        [BrowserRow_Color.FLAG_ORANGE]: "--flag-2",
        [BrowserRow_Color.FLAG_GREEN]: "--flag-3",
        [BrowserRow_Color.FLAG_BLUE]: "--flag-4",
        [BrowserRow_Color.FLAG_PINK]: "--flag-5",
        [BrowserRow_Color.FLAG_TURQUOISE]: "--flag-6",
        [BrowserRow_Color.FLAG_PURPLE]: "--flag-7",
    };

    function color(row: BrowserRow | undefined): string | undefined {
        const variable = row ? COLORS[row.color] : undefined;
        return variable ? `var(${variable})` : undefined;
    }

    /** A tablet's keyboard: the table's arrows, Shift to extend, Enter to open. */
    function onKeydown(event: KeyboardEvent): void {
        // the list or a row in it (a tap focuses the row)
        if (!viewport.contains(event.target as Node) || event.ctrlKey || event.metaKey || event.altKey) {
            return;
        }
        const page = Math.max(1, Math.floor(viewport.clientHeight / ROW_HEIGHT) - 1);
        const map: Record<string, number | "first" | "last"> = {
            ArrowDown: 1,
            ArrowUp: -1,
            PageDown: page,
            PageUp: -page,
            Home: "first",
            End: "last",
        };
        const delta = map[event.key];
        if (delta !== undefined) {
            event.preventDefault();
            model.move(delta, event.shiftKey);
            scrollToCurrent();
        } else if ((event.key === "Enter" || event.key === " ") && model.current !== null) {
            event.preventDefault();
            onTap(model.current);
        }
    }

    function meta(row: BrowserRow | undefined): string {
        return row?.cells.slice(1).map((cell) => cell.text.trim()).filter(Boolean).join("  ·  ") ?? "";
    }
</script>

<div
    class="touch-list"
    class:selecting
    role="grid"
    tabindex="0"
    aria-rowcount={model.ids.length}
    aria-multiselectable="true"
    bind:this={viewport}
    bind:clientHeight={height}
    onscroll={() => (scrollTop = viewport.scrollTop)}
    onkeydown={onKeydown}
>
    {#if model.ids.length === 0 && emptyText}
        <p class="empty">{emptyText}</p>
    {/if}
    <div class="spacer" style:height="{model.ids.length * ROW_HEIGHT}px">
        {#each visible as id, i (id)}
            {@const row = rows.get(id)}
            {@const selected = model.selected.has(id)}
            {@const lead = row?.cells[0]}
            <div
                class="row"
                role="row"
                tabindex="-1"
                aria-selected={selected}
                class:selected
                class:current={!selecting && model.current === id}
                style:top="{(first + i) * ROW_HEIGHT}px"
                style:--row-color={color(row)}
                onclick={(e) =>
                    // a tablet's keyboard or trackpad: Shift extends, Cmd/Ctrl adds, as in the table
                    e.shiftKey
                        ? model.select(id, "range")
                        : e.metaKey || e.ctrlKey
                        ? model.select(id, "toggle")
                        : onTap(id)}
                onkeydown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                        e.preventDefault();
                        onTap(id);
                    }
                }}
                oncontextmenu={(e) => (e.preventDefault(), onHold(id))}
                use:longPress={() => onHold(id)}
            >
                {#if selecting}
                    <span class="check" aria-hidden="true">
                        {#if selected}
                            <svg viewBox="0 0 24 24"><path d="M6 12.5l4 4 8-9" /></svg>
                        {/if}
                    </span>
                {/if}
                <div class="text" role="gridcell">
                    <div
                        class="title"
                        dir={lead?.isRtl ? "rtl" : undefined}
                        style:font-family={row?.fontName || undefined}
                    >
                        {lead?.text ?? ""}
                    </div>
                    <div class="meta">{meta(row)}</div>
                </div>
            </div>
        {/each}
    </div>
</div>

<style lang="scss">
    .touch-list {
        flex: 1;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        outline: none;
        overscroll-behavior: contain;
        -webkit-overflow-scrolling: touch;
    }

    .spacer {
        position: relative;
    }

    .empty {
        margin: 3rem 1rem;
        text-align: center;
        color: var(--fg-subtle);
    }

    .row {
        position: absolute;
        left: 0;
        right: 0;
        height: 64px;
        box-sizing: border-box;
        display: flex;
        align-items: center;
        gap: 0.75rem;
        padding: 0 1rem;
        border-bottom: 1px solid var(--border-subtle);
        cursor: pointer;
        user-select: none;
        -webkit-user-select: none;
        -webkit-touch-callout: none;
        -webkit-tap-highlight-color: transparent;
        // a flag, mark, suspension or burial: a stripe and a tint, as the table's colours
        &[style*="--row-color"] {
            background: color-mix(in srgb, var(--row-color) 14%, transparent);
            box-shadow: inset 4px 0 0 var(--row-color);
        }
        &:active {
            background: var(--canvas-inset);
        }
        &.current,
        &.selected {
            background: color-mix(in srgb, var(--border-focus) 18%, transparent);
        }
    }

    .text {
        flex: 1;
        min-width: 0;
        display: flex;
        flex-direction: column;
        gap: 3px;
    }

    .title,
    .meta {
        overflow: hidden;
        white-space: nowrap;
        text-overflow: ellipsis;
    }

    .title {
        font-size: 16px;
        color: var(--fg);
    }

    .meta {
        font-size: 13px;
        color: var(--fg-subtle);
    }

    .check {
        flex: none;
        width: 24px;
        height: 24px;
        box-sizing: border-box;
        border-radius: 50%;
        border: 2px solid var(--fg-subtle);
        display: flex;
        align-items: center;
        justify-content: center;
        svg {
            width: 16px;
            height: 16px;
            fill: none;
            stroke: #fff;
            stroke-width: 3;
            stroke-linecap: round;
            stroke-linejoin: round;
        }
    }

    .selected .check {
        border-color: var(--button-primary-bg, #2563eb);
        background: var(--button-primary-bg, #2563eb);
    }
</style>
