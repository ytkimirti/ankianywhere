<!--
Copyright: Ankitects Pty Ltd and contributors
License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html
-->
<script lang="ts">
    // Makes a link an AI assistant (Claude, ChatGPT) adds as an MCP connector to
    // read and change this account's collection on AnkiWeb (web/api/mcp.py).
    import { getProfileConfig } from "$web/app/profiles";

    let link = $state<string | null>(null);
    let error = $state<string | null>(null);
    let busy = $state(false);
    let copied = $state(false);

    async function createLink(): Promise<void> {
        const hkey = getProfileConfig<string | null>("syncKey", null);
        if (!hkey) {
            error = "Log in to AnkiWeb first.";
            return;
        }
        if (getProfileConfig<string | null>("customSyncUrl", null)) {
            error = "AI assistants work with AnkiWeb accounts only, not a custom sync server.";
            return;
        }
        busy = true;
        error = null;
        try {
            const endpoint = getProfileConfig<string | null>("currentSyncUrl", null) ?? "";
            const res = await fetch("/mcp-link", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ hkey, endpoint }),
            });
            const out = res.ok ? ((await res.json().catch(() => null)) as { url?: string } | null) : null;
            if (!out?.url) {
                throw new Error(`the server answered ${res.status}`);
            }
            link = out.url;
        } catch (err) {
            error = `Couldn't create a link: ${err instanceof Error ? err.message : String(err)}. This server may not offer AI assistants.`;
        } finally {
            busy = false;
        }
    }

    async function copy(): Promise<void> {
        if (link) {
            await navigator.clipboard.writeText(link);
            copied = true;
            setTimeout(() => (copied = false), 2000);
        }
    }
</script>

<section>
    <h3>AI assistants</h3>
    <p class="note">
        Let Claude or ChatGPT manage your cards: add, edit, search, organize and study, from any chat. Changes sync
        through AnkiWeb to all your devices.
    </p>
    {#if link}
        <div class="link">
            <input type="text" readonly value={link} onfocus={(e) => e.currentTarget.select()} />
            <button type="button" class="btn btn-primary" onclick={() => void copy()}>{copied ? "Copied" : "Copy"}</button>
        </div>
        <ul class="note">
            <li><b>Claude</b>: Settings &gt; Connectors &gt; Add custom connector, then paste the link.</li>
            <li><b>ChatGPT</b>: turn on Developer mode in Settings, then add the link as a custom connector.</li>
            <li><b>Claude Code</b>: <code>claude mcp add --transport http anki &lt;link&gt;</code></li>
        </ul>
        <p class="warning">
            Anyone with this link can read and change all your cards, so keep it private like a password.
        </p>
    {:else}
        <button type="button" class="btn btn-secondary" disabled={busy} onclick={() => void createLink()}>
            {busy ? "Creating..." : "Create connection link"}
        </button>
    {/if}
    {#if error}
        <p class="warning">{error}</p>
    {/if}
</section>

<style lang="scss">
    section {
        display: flex;
        flex-direction: column;
        gap: 0.5rem;
        align-items: flex-start;
    }

    h3 {
        margin: 0;
        font-size: 0.95rem;
        font-weight: 600;
    }

    .note {
        margin: 0;
        color: var(--fg-subtle);
        font-size: 0.9em;
    }

    ul.note {
        padding-left: 1.2rem;
        display: flex;
        flex-direction: column;
        gap: 0.25rem;
    }

    .warning {
        margin: 0;
        font-size: 0.9em;
        color: var(--accent-danger);
    }

    .link {
        display: flex;
        gap: 0.5rem;
        width: 100%;
        input {
            flex: 1;
            min-width: 0;
            font-family: monospace;
            font-size: 0.8rem;
        }
    }

    code {
        font-size: 0.8rem;
        overflow-wrap: anywhere;
    }
</style>
