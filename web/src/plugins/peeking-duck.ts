// Copyright: Ankitects Pty Ltd and contributors
// License: GNU AGPL, version 3 or later; http://www.gnu.org/licenses/agpl.html

/**
 * Peeking Duck, an original add-on (no desktop counterpart): while you
 * review, a duck slides in from the left or right edge of the screen every
 * few cards with a word of encouragement, then slides back out. Clicking it
 * makes it quack.
 */

import type { Plugin } from "$web/plugins/loader";

interface Config {
    /** About how many answered cards between visits; 0 turns the visits off. */
    every: number;
    /** Says hello when a review session starts. */
    greet: boolean;
    /** Quacks when it peeks in, not only when clicked. */
    sound: boolean;
    /** One message per line; {n} is the number of cards answered so far. */
    messages: string;
}

const TURKISH = navigator.language.toLowerCase().startsWith("tr");

const GREETING = TURKISH ? "Vak! Hadi başlayalım!" : "Quack! Let's go!";

const DEFAULT_MESSAGES = TURKISH
    ? [
        "Vak! {n} kart oldu!",
        "Çok iyi gidiyorsun 🐥",
        "Böyle devam, vak vak!",
        "Su içmeyi unutma 💧",
        "{n} kart! Ördek gururlu.",
        "Bir kart daha... sonra bir daha!",
    ]
    : [
        "Quack! That's {n} so far!",
        "You're doing great 🐥",
        "Keep going, quack quack!",
        "Remember to drink some water 💧",
        "{n} down! The duck is proud.",
        "One more card... then one more!",
    ];

const DEFAULTS: Config = { every: 10, greet: true, sound: false, messages: DEFAULT_MESSAGES.join("\n") };

const MAX_EVERY = 500;

/** How long the duck stays out, in ms. */
const STAY_MS = 3200;

const DUCK_SVG = `
<svg viewBox="0 0 130 110" aria-hidden="true">
  <path d="M14 66 L2 52 L24 58 Z" fill="#f5b800"/>
  <ellipse cx="50" cy="74" rx="40" ry="28" fill="#ffd23f"/>
  <ellipse cx="44" cy="74" rx="20" ry="12" fill="#f5c000" transform="rotate(-12 44 74)"/>
  <circle cx="84" cy="42" r="26" fill="#ffd23f"/>
  <path d="M104 40 Q126 42 124 50 Q114 58 102 52 Z" fill="#ff8c1a"/>
  <path d="M104 49 Q114 52 122 50" stroke="#d96a00" stroke-width="1.5" fill="none"/>
  <circle cx="92" cy="35" r="5" fill="#222"/>
  <circle cx="93.6" cy="33.4" r="1.7" fill="#fff"/>
  <circle cx="88" cy="50" r="4.5" fill="#ff7a9a" opacity="0.45"/>
</svg>`;

const CSS = `
.peeking-duck {
    position: fixed;
    z-index: 700;
    width: 96px;
    pointer-events: none;
    visibility: hidden;
    transition: transform 0.45s ease-in, visibility 0s 0.45s;
}
.peeking-duck.left { left: 0; transform: translateX(-105%) rotate(0deg); }
.peeking-duck.right { right: 0; transform: translateX(105%) rotate(0deg); }
.peeking-duck.left.out { transform: translateX(-30%) rotate(14deg); }
.peeking-duck.right.out { transform: translateX(30%) rotate(-14deg); }
.peeking-duck.out {
    visibility: visible;
    transition: transform 0.55s cubic-bezier(0.34, 1.56, 0.64, 1), visibility 0s;
}
.peeking-duck .duck {
    display: block;
    width: 100%;
    pointer-events: auto;
    cursor: pointer;
    filter: drop-shadow(0 3px 4px rgba(0, 0, 0, 0.25));
    -webkit-tap-highlight-color: transparent;
}
.peeking-duck.right .duck svg { transform: scaleX(-1); }
.peeking-duck .duck svg { display: block; width: 100%; height: auto; }
.peeking-duck.hop .duck { animation: peeking-duck-hop 0.35s ease-out 2; }
@keyframes peeking-duck-hop {
    50% { transform: translateY(-14px); }
}
.peeking-duck .bubble {
    position: absolute;
    bottom: 88%;
    width: max-content;
    max-width: min(220px, 60vw);
    padding: 6px 10px;
    border-radius: 12px;
    background: #fff;
    color: #222;
    font-size: 14px;
    line-height: 1.3;
    overflow-wrap: anywhere;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.2);
    opacity: 0;
    transition: opacity 0.2s;
}
.peeking-duck.left .bubble { left: 70%; transform: rotate(-14deg); transform-origin: bottom left; }
.peeking-duck.right .bubble { right: 70%; transform: rotate(14deg); transform-origin: bottom right; }
.peeking-duck.out .bubble.shown { opacity: 1; transition-delay: 0.3s; }
@media (max-width: 600px) {
    .peeking-duck { width: 72px; }
}
@media (prefers-reduced-motion: reduce) {
    .peeking-duck, .peeking-duck.out { transition: opacity 0.3s, visibility 0s 0.3s; opacity: 0; }
    .peeking-duck.out { opacity: 1; transition: opacity 0.3s, visibility 0s; }
    .peeking-duck.left, .peeking-duck.left.out { transform: translateX(-30%) rotate(14deg); }
    .peeking-duck.right, .peeking-duck.right.out { transform: translateX(30%) rotate(-14deg); }
    .peeking-duck.hop .duck { animation: none; }
}
`;

/** The saved config, with anything missing or of the wrong type (e.g. hand-edited) replaced by the default. */
function readConfig(saved: Partial<Record<keyof Config, unknown>> | null): Config {
    const every = typeof saved?.every === "number" || (typeof saved?.every === "string" && saved.every.trim() !== "")
        ? Number(saved.every)
        : NaN;
    return {
        every: Number.isFinite(every) && every >= 0 ? Math.min(MAX_EVERY, Math.round(every)) : DEFAULTS.every,
        greet: typeof saved?.greet === "boolean" ? saved.greet : DEFAULTS.greet,
        sound: typeof saved?.sound === "boolean" ? saved.sound : DEFAULTS.sound,
        messages: typeof saved?.messages === "string" ? saved.messages : DEFAULTS.messages,
    };
}

function messageList(config: Config): string[] {
    const lines = config.messages.split("\n").map((line) => line.trim()).filter(Boolean);
    return lines.length ? lines : DEFAULT_MESSAGES;
}

/** Visits come every `every` cards, give or take a third, so they stay a surprise. */
function nextGap(every: number): number {
    const spread = Math.floor(every / 3);
    return every + Math.floor(Math.random() * (2 * spread + 1)) - spread;
}

export default {
    name: "Peeking Duck",
    setup(api) {
        const config = (): Config => readConfig(api.getConfig<Partial<Record<keyof Config, unknown>> | null>({}));
        api.addStyle(CSS);

        const root = document.createElement("div");
        root.className = "peeking-duck left";
        const bubble = document.createElement("div");
        bubble.className = "bubble";
        bubble.setAttribute("role", "status");
        const duck = document.createElement("div");
        duck.className = "duck";
        duck.title = TURKISH ? "Vak!" : "Quack!";
        duck.innerHTML = DUCK_SVG;
        root.append(bubble, duck);
        document.body.append(root);

        let audio: AudioContext | null = null;
        /** Quacks not yet finished, so hiding the duck can silence them. */
        const sounding = new Set<OscillatorNode>();
        /** `fromTap`: called from a click, when browsers allow audio to start. */
        const quack = (delay: number, fromTap: boolean) => {
            try {
                audio ??= new AudioContext();
                if (audio.state !== "running") {
                    audio.resume().catch((err) => console.warn("peeking duck: no sound", err));
                    // Outside a tap the browser may keep it paused, and paused
                    // quacks would all play at once later: skip this one.
                    if (!fromTap) {
                        return;
                    }
                }
                const t = audio.currentTime + delay;
                const osc = audio.createOscillator();
                osc.type = "sawtooth";
                osc.frequency.setValueAtTime(560, t);
                osc.frequency.exponentialRampToValueAtTime(280, t + 0.18);
                const filter = audio.createBiquadFilter();
                filter.type = "bandpass";
                filter.frequency.value = 1300;
                filter.Q.value = 3;
                const gain = audio.createGain();
                gain.gain.setValueAtTime(0.0001, t);
                gain.gain.exponentialRampToValueAtTime(0.3, t + 0.02);
                gain.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
                osc.connect(filter).connect(gain).connect(audio.destination);
                sounding.add(osc);
                osc.onended = () => sounding.delete(osc);
                osc.start(t);
                osc.stop(t + 0.25);
            } catch (err) {
                console.warn("peeking duck: no sound", err);
            }
        };

        // iOS only lets audio start inside a tap: with peek quacks on, start it
        // on the first tap or key press, so later peeks can quack.
        const unlockAudio = () => {
            if (config().sound && audio?.state !== "running") {
                try {
                    audio ??= new AudioContext();
                    audio.resume().catch((err) => console.warn("peeking duck: no sound", err));
                } catch (err) {
                    console.warn("peeking duck: no sound", err);
                }
            }
        };
        document.addEventListener("pointerdown", unlockAudio, true);
        document.addEventListener("keydown", unlockAudio, true);

        let inReview = false;
        let answered = 0;
        let nextAt = nextGap(config().every);
        let hideTimer: ReturnType<typeof setTimeout> | undefined;
        let greetTimer: ReturnType<typeof setTimeout> | undefined;

        const hide = () => {
            clearTimeout(hideTimer);
            for (const osc of sounding) {
                osc.stop();
            }
            sounding.clear();
            root.classList.remove("out", "hop");
            bubble.classList.remove("shown");
        };

        /** Slides the duck in; false if it could not come out now. */
        const peek = (text: string, withSound: boolean): boolean => {
            if (!inReview || root.classList.contains("out")) {
                return false;
            }
            // Jump to the hidden spot of the chosen side without animating, so
            // it slides in from that edge rather than from where it last was.
            root.style.transition = "none";
            root.classList.remove("left", "right");
            root.classList.add(Math.random() < 0.5 ? "left" : "right");
            // Upper half of the app's visible area, clear of the bottom bar on short screens.
            const h = "var(--app-height, 100dvh)";
            const f = (0.2 + Math.random() * 0.25).toFixed(3);
            root.style.top = `calc(var(--app-top, 0px) + max(8px, min(${h} * ${f}, ${h} - 190px)))`;
            void root.offsetWidth;
            root.style.transition = "";
            bubble.textContent = text.replaceAll("{n}", String(answered));
            bubble.classList.add("shown");
            root.classList.add("out");
            if (withSound) {
                quack(0.25, false);
            }
            hideTimer = setTimeout(hide, STAY_MS);
            return true;
        };

        duck.addEventListener("click", (event) => {
            event.stopPropagation();
            quack(0, true);
            quack(0.28, true);
            // Before the first answer, "{n} cards done" would say 0.
            const all = messageList(config());
            const fitting = answered === 0 ? all.filter((m) => !m.includes("{n}")) : all;
            const messages = fitting.length ? fitting : all;
            bubble.textContent = messages[Math.floor(Math.random() * messages.length)].replaceAll(
                "{n}",
                String(answered),
            );
            bubble.classList.add("shown");
            root.classList.remove("hop");
            void root.offsetWidth;
            root.classList.add("hop");
            clearTimeout(hideTimer);
            hideTimer = setTimeout(hide, STAY_MS);
        });

        api.hooks.stateDidChange.append((state) => {
            const wasInReview = inReview;
            inReview = state === "review";
            clearTimeout(greetTimer);
            if (!inReview) {
                hide();
                return;
            }
            if (!wasInReview) {
                answered = 0;
                const c = config();
                nextAt = nextGap(c.every);
                if (c.greet) {
                    greetTimer = setTimeout(() => peek(GREETING, c.sound), 1200);
                }
            }
        });
        api.hooks.reviewerDidShowQuestion.append(() => {
            inReview = true;
        });
        api.hooks.reviewerDidAnswerCard.append(() => {
            answered += 1;
            const c = config();
            if (c.every > 0 && answered >= nextAt) {
                const messages = messageList(c);
                // If the duck is still out, it comes on the next card instead.
                if (peek(messages[Math.floor(Math.random() * messages.length)], c.sound)) {
                    nextAt = answered + nextGap(c.every);
                }
            }
        });

        api.onUnload(() => {
            clearTimeout(hideTimer);
            clearTimeout(greetTimer);
            document.removeEventListener("pointerdown", unlockAudio, true);
            document.removeEventListener("keydown", unlockAudio, true);
            root.remove();
            void audio?.close();
        });

        api.setConfigAction(async () => {
            const c = config();
            const values = await api.dialogs.openForm(
                [
                    {
                        key: "every",
                        label: TURKISH ? "Kaç kartta bir gelsin (0: hiç)" : "Visit about every N cards (0: never)",
                        type: "number",
                        value: c.every,
                        min: 0,
                        max: MAX_EVERY,
                    },
                    {
                        key: "greet",
                        label: TURKISH ? "Tekrar başlarken selam versin" : "Say hello when reviews start",
                        type: "checkbox",
                        value: c.greet,
                    },
                    {
                        key: "sound",
                        label: TURKISH ? "Gelince vaklasın" : "Quack when it peeks in",
                        type: "checkbox",
                        value: c.sound,
                    },
                    {
                        key: "messages",
                        label: TURKISH
                            ? "Mesajlar (her satıra bir tane, {n}: kart sayısı)"
                            : "Messages (one per line, {n}: cards answered)",
                        type: "textarea",
                        value: c.messages,
                        rows: 6,
                    },
                ],
                { title: "Peeking Duck" },
            );
            if (values) {
                // An emptied or invalid field keeps the old value.
                const typed = typeof values.every === "number" ? values.every : NaN;
                const every = Number.isFinite(typed) && typed >= 0 ? Math.min(MAX_EVERY, Math.round(typed)) : c.every;
                api.setConfig(
                    {
                        every,
                        greet: Boolean(values.greet),
                        sound: Boolean(values.sound),
                        messages: String(values.messages ?? ""),
                    } satisfies Config,
                );
                nextAt = answered + nextGap(every);
            }
        });
    },
} satisfies Plugin;
