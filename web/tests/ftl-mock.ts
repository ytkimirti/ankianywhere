// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

// @ts-nocheck: run with `bun test web/tests`; bun:test has no types in this repo

// Translations for tests: every string the generated modules export, each
// returning its own name. A module mock lasts for the whole `bun test` run,
// and `import * as tr` only sees the keys a mock lists, so a Proxy here would
// leave other test files with no strings at all.

import { mock } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function strings(file: string): Record<string, () => string> {
    const source = readFileSync(resolve(import.meta.dir, "../../out/ts/lib/generated", file), "utf8");
    const names = [...source.matchAll(/^export function (\w+)/gm)].map((m) => m[1]);
    return Object.fromEntries(names.map((name) => [name, () => name]));
}

export function mockTranslations(): void {
    mock.module("@generated/ftl", () => strings("ftl.ts"));
    mock.module("@generated/ftl-qt", () => strings("ftl-qt.ts"));
}
