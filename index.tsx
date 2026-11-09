/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2026 Feve
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { del, get, set } from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType, type PluginSettingComponentProps, PluginNative } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import {
    ChannelRouter,
    ChannelStore,
    NavigationRouter,
    SelectedChannelStore,
    showToast as nativeShowToast,
    useEffect,
    useRef,
    useState,
    UserStore
} from "@webpack/common";

const Toasts = {
    Type: {
        MESSAGE: "message",
        SUCCESS: "success",
        FAILURE: "critical",
        ERROR: "critical"
    }
};

function showToast(
    message: string,
    type: string = Toasts.Type.MESSAGE,
    options?: { duration?: number }
) {
    const payload: {
        text: string;
        variant?: "success" | "critical";
        duration?: number;
    } = { text: message };

    if (type === Toasts.Type.SUCCESS) {
        payload.variant = "success";
    } else if (type === Toasts.Type.FAILURE) {
        payload.variant = "critical";
    }

    if (options?.duration !== undefined) {
        payload.duration = options.duration;
    }

    nativeShowToast(payload);
}

import { t } from "./i18n";

interface VoiceActionsModule {
    selectVoiceChannel(channelId: string, ...args: unknown[]): unknown;
    disconnect(...args: unknown[]): unknown;
}

interface ConnectionStoreModule {
    isConnected?(): boolean;
    isConnecting?(): boolean;
}

interface StoredVoiceTarget {
    version: 1;
    channelId: string;
    guildId: string | null;
    channelName: string;
    privateCall: boolean;
    armed: boolean;
    updatedAt: number;
}

type ReconnectReason = "startup" | "connection-loss" | "manual";

const Native = VencordNative.pluginHelpers.AutoReconnect as PluginNative<typeof import("./native")>;

const logger = new Logger("AutoReconnect");
const VoiceActions = findByPropsLazy("selectVoiceChannel", "disconnect") as VoiceActionsModule;
const ConnectionStore = findByPropsLazy("isConnected", "isConnecting") as ConnectionStoreModule;

const STORAGE_PREFIX = "AutoReconnect:lastVoiceTarget";
const MONITOR_INTERVAL_MS = 250;
const LAST_ACTIVITY_PERSIST_INTERVAL_MS = 15000;

let started = false;
let monitorTimer = 0;
let reconnectTimer = 0;
let reconnecting = false;
let loadedTarget: StoredVoiceTarget | null = null;
let storageKey = `${STORAGE_PREFIX}:unknown`;
let lastObservedChannelId: string | null = null;
let reconnectAttempts = 0;
let nextAllowedAttemptAt = 0;
let suppressReconnectUntil = 0;
let lastActivityPersistedAt = 0;
let internalDisconnect = false;

let originalDisconnect: VoiceActionsModule["disconnect"] | null = null;
let wrappedDisconnect: VoiceActionsModule["disconnect"] | null = null;

export const settings = definePluginSettings({
    reconnectOnStartup: {
        get displayName() {
            return t("Reconectar al iniciar", "Reconnect on Startup");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Vuelve automáticamente a la última llamada al abrir Discord.",
                "Automatically rejoin the last call when Discord opens."
            );
        },
        default: true
    },
    reconnectAfterConnectionLoss: {
        get displayName() {
            return t("Reconectar tras perder conexión", "Reconnect after Connection Loss");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Vuelve a entrar si Discord pierde la conexión o te expulsa temporalmente de la llamada.",
                "Rejoin when Discord loses its connection or temporarily removes you from the call."
            );
        },
        default: true
    },
    maxReconnectAgeSeconds: {
        type: OptionType.COMPONENT,
        component: ReconnectWindowSetting,
        default: 600
    },
    openCallScreen: {
        get displayName() {
            return t("Abrir pantalla de llamada", "Open Call Screen");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Al reconectar, abre en pantalla el canal de voz o la llamada privada/grupal.",
                "Open the voice channel, private call, or group call after reconnecting."
            );
        },
        default: true
    },
    reconnectServerChannels: {
        get displayName() {
            return t("Canales de servidor", "Server Channels");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Permite reconectar a canales de voz y escenarios de servidores.",
                "Allow reconnecting to server voice channels and stages."
            );
        },
        default: true
    },
    reconnectPrivateCalls: {
        get displayName() {
            return t("Llamadas privadas", "Private Calls");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Permite reconectar a llamadas privadas y llamadas de grupos.",
                "Allow reconnecting to private and group calls."
            );
        },
        default: true
    },
    useReconnectDelay: {
        get displayName() {
            return t("Usar retraso", "Use Reconnect Delay");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Espera unos segundos antes de reconectar. Si está desactivado, reconecta tan pronto como Discord esté listo.",
                "Wait a few seconds before reconnecting. When disabled, reconnect as soon as Discord is ready."
            );
        },
        default: true
    },
    reconnectDelay: {
        get displayName() {
            return t("Retraso de reconexión", "Reconnect Delay");
        },
        type: OptionType.SLIDER,
        get description() {
            return t(
                "Segundos de espera cuando el retraso de reconexión está activado.",
                "Seconds to wait when the reconnect delay is enabled."
            );
        },
        markers: [1, 2, 3, 5, 8, 10, 15],
        default: 3,
        stickToMarkers: true
    },
    maxAttempts: {
        get displayName() {
            return t("Intentos máximos", "Maximum Attempts");
        },
        type: OptionType.SLIDER,
        get description() {
            return t(
                "Número máximo de intentos automáticos por pérdida de conexión.",
                "Maximum number of automatic attempts after losing the connection."
            );
        },
        markers: [1, 2, 3, 5, 8, 10],
        default: 5,
        stickToMarkers: true
    },
    showNotifications: {
        get displayName() {
            return t("Mostrar avisos", "Show Notifications");
        },
        type: OptionType.BOOLEAN,
        get description() {
            return t(
                "Muestra avisos al reconectar o cuando no sea posible hacerlo.",
                "Show notifications after reconnecting or when reconnection is not possible."
            );
        },
        default: true
    }
});

const RECONNECT_WINDOW_PRESETS = [600, 1200, 1800, 2400] as const;

function normaliseReconnectDuration(value: number): number {
    if (!Number.isFinite(value)) return 600;
    return Math.max(1, Math.floor(value));
}

function splitReconnectDuration(totalSeconds: number) {
    const total = normaliseReconnectDuration(totalSeconds);

    const days = Math.floor(total / 86400);
    const hours = Math.floor((total % 86400) / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const seconds = total % 60;

    return { days, hours, minutes, seconds };
}

function formatReconnectDuration(totalSeconds: number): string {
    const { days, hours, minutes, seconds } = splitReconnectDuration(totalSeconds);
    const parts: string[] = [];

    if (days) parts.push(`${days} d`);
    if (hours) parts.push(`${hours} h`);
    if (minutes) parts.push(`${minutes} min`);
    if (seconds) parts.push(`${seconds} s`);

    return parts.join(" ") || "1 s";
}

function DurationInput({
    label,
    value,
    onChange
}: {
    label: string;
    value: number;
    onChange(value: number): void;
}) {
    return (
        <label
            style={{
                display: "flex",
                flexDirection: "column",
                gap: "6px",
                flex: "1 1 88px",
                minWidth: "78px"
            }}
        >
            <span
                style={{
                    color: "var(--text-muted)",
                    fontSize: "12px",
                    fontWeight: 600
                }}
            >
                {label}
            </span>

            <input
                type="number"
                min={0}
                step={1}
                value={value}
                onChange={event => {
                    const parsed = Number(event.currentTarget.value);
                    const next = Number.isFinite(parsed)
                        ? Math.max(0, Math.floor(parsed))
                        : 0;

                    onChange(next);
                }}
                style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "9px 10px",
                    borderRadius: "7px",
                    border: "1px solid var(--background-modifier-accent)",
                    background: "var(--input-background)",
                    color: "var(--text-normal)",
                    fontSize: "14px",
                    outline: "none"
                }}
            />
        </label>
    );
}

function ReconnectWindowSetting({ setValue }: PluginSettingComponentProps) {
    const initialSeconds = normaliseReconnectDuration(
        Number(settings.store.maxReconnectAgeSeconds)
    );

    const [localSeconds, setLocalSeconds] = useState(initialSeconds);
    const persistTimer = useRef<number | null>(null);

    const parts = splitReconnectDuration(localSeconds);

    const updateValue = (value: number) => {
        const next = normaliseReconnectDuration(value);

        // Actualizacion visual inmediata.
        setLocalSeconds(next);

        // Evita escribir al store en cada tecla/click.
        if (persistTimer.current !== null) {
            window.clearTimeout(persistTimer.current);
        }

        persistTimer.current = window.setTimeout(() => {
            persistTimer.current = null;
            setValue(next);
        }, 80);
    };

    useEffect(() => {
        return () => {
            if (persistTimer.current !== null) {
                window.clearTimeout(persistTimer.current);
            }
        };
    }, []);

    const updatePart = (
        part: "days" | "hours" | "minutes" | "seconds",
        value: number
    ) => {
        const next = {
            ...parts,
            [part]: Math.max(0, Math.floor(value))
        };

        const nextTotal =
            next.days * 86400
            + next.hours * 3600
            + next.minutes * 60
            + next.seconds;

        updateValue(Math.max(1, nextTotal));
    };

    return (
        <div
            style={{
                display: "flex",
                flexDirection: "column",
                gap: "12px",
                padding: "14px",
                marginBottom: "16px",
                borderRadius: "10px",
                background: "var(--background-secondary)"
            }}
        >
            <div>
                <div
                    style={{
                        color: "var(--header-primary)",
                        fontSize: "16px",
                        fontWeight: 600,
                        marginBottom: "4px"
                    }}
                >
                    {t(
                        "Tiempo máximo para reconectar",
                        "Maximum Reconnect Time"
                    )}
                </div>

                <div
                    style={{
                        color: "var(--text-muted)",
                        fontSize: "13px",
                        lineHeight: "18px"
                    }}
                >
                    {t(
                        "Tiempo máximo que puede pasar desde que sales de una llamada antes de que AutoReconnect deje de volver automáticamente.",
                        "Maximum time that may pass after leaving a call before AutoReconnect stops automatically rejoining."
                    )}
                </div>
            </div>

            <div
                style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "8px"
                }}
            >
                {RECONNECT_WINDOW_PRESETS.map(seconds => {
                    const selected = localSeconds === seconds;

                    return (
                        <button
                            key={seconds}
                            type="button"
                            aria-pressed={selected}
                            onClick={() => updateValue(seconds)}
                            style={{
                                minWidth: "82px",
                                padding: "8px 14px",
                                borderRadius: "7px",
                                border: selected
                                    ? "1px solid var(--brand-500)"
                                    : "1px solid var(--background-modifier-accent)",
                                background: selected
                                    ? "var(--brand-500)"
                                    : "var(--background-modifier-hover)",
                                color: selected
                                    ? "white"
                                    : "var(--text-normal)",
                                fontWeight: 600,
                                cursor: "pointer"
                            }}
                        >
                            {seconds / 60} min
                        </button>
                    );
                })}
            </div>

            <div
                style={{
                    color: "var(--header-secondary)",
                    fontSize: "13px",
                    fontWeight: 600
                }}
            >
                {t("Duración personalizada", "Custom Duration")}
            </div>

            <div
                style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: "10px"
                }}
            >
                <DurationInput
                    label={t("Días", "Days")}
                    value={parts.days}
                    onChange={value => updatePart("days", value)}
                />

                <DurationInput
                    label={t("Horas", "Hours")}
                    value={parts.hours}
                    onChange={value => updatePart("hours", value)}
                />

                <DurationInput
                    label={t("Minutos", "Minutes")}
                    value={parts.minutes}
                    onChange={value => updatePart("minutes", value)}
                />

                <DurationInput
                    label={t("Segundos", "Seconds")}
                    value={parts.seconds}
                    onChange={value => updatePart("seconds", value)}
                />
            </div>

            <div
                style={{
                    color: "var(--text-muted)",
                    fontSize: "12px"
                }}
            >
                {t("Duración efectiva", "Effective Duration")}:{" "}
                <strong style={{ color: "var(--text-normal)" }}>
                    {formatReconnectDuration(localSeconds)}
                </strong>
            </div>
        </div>
    );
}

function currentUserId(): string | null {
    return UserStore.getCurrentUser?.()?.id ?? null;
}

function makeStorageKey(): string {
    return `${STORAGE_PREFIX}:${currentUserId() ?? "unknown"}`;
}

function getCurrentVoiceChannelId(): string | null {
    const store = SelectedChannelStore as unknown as {
        getVoiceChannelId?: () => string | null;
        getVoiceChannel?: () => { id?: string; } | null;
    };

    return store.getVoiceChannelId?.()
        ?? store.getVoiceChannel?.()?.id
        ?? null;
}

function isDiscordConnected(): boolean {
    try {
        if (typeof ConnectionStore.isConnected === "function") {
            return ConnectionStore.isConnected() !== false;
        }
    } catch (error) {
        logger.warn("No se pudo consultar el estado de conexión:", error);
    }

    return navigator.onLine !== false;
}

function isTargetAllowed(target: StoredVoiceTarget): boolean {
    return target.privateCall
        ? settings.store.reconnectPrivateCalls
        : settings.store.reconnectServerChannels;
}

function targetDisplayName(target: StoredVoiceTarget): string {
    const name = target.channelName.trim();

    if (name === "canal de voz" || name === "voice channel") {
        return t("canal de voz", "voice channel");
    }

    if (name === "llamada privada" || name === "private call") {
        return t("llamada privada", "private call");
    }

    return target.channelName;
}

function notify(message: string, type = Toasts.Type.MESSAGE) {
    if (!settings.store.showNotifications) return;
    showToast(message, type);
}

function configuredMaxReconnectAgeMs(): number {
    return normaliseReconnectDuration(
        Number(settings.store.maxReconnectAgeSeconds)
    ) * 1000;
}

function isAutomaticReconnectFresh(target: StoredVoiceTarget): boolean {
    const elapsed = Math.max(0, Date.now() - target.updatedAt);
    return elapsed <= configuredMaxReconnectAgeMs();
}

function configuredReconnectDelayMs(): number {
    if (!settings.store.useReconnectDelay) {
        return 0;
    }

    return Math.max(0, Number(settings.store.reconnectDelay) * 1000);
}

function openTargetOnScreen(target: StoredVoiceTarget) {
    if (!settings.store.openCallScreen) return;

    try {
        // Discord expone una navegación específica para canales. La ruta
        // genérica puede ser ignorada o reemplazada durante una reconexión.
        if (target.guildId) {
            NavigationRouter.transitionToGuild(target.guildId);
        }

        ChannelRouter.transitionToChannel(target.channelId);
    } catch (error) {
        logger.error("No se pudo abrir la llamada en pantalla:", error);
    }
}

function enforceTargetOnScreen(target: StoredVoiceTarget) {
    openTargetOnScreen(target);

    // selectVoiceChannel y la restauración de sesión pueden volver a cambiar
    // la ruta. Repetimos la selección cuando la llamada ya se ha asentado.
    window.setTimeout(() => {
        if (
            started
            && settings.store.openCallScreen
            && getCurrentVoiceChannelId() === target.channelId
        ) {
            openTargetOnScreen(target);
        }
    }, 450);
}

async function loadStoredTarget() {
    storageKey = makeStorageKey();

    try {
        const value = await get<StoredVoiceTarget>(storageKey);
        loadedTarget = value?.version === 1 ? value : null;
    } catch (error) {
        logger.error("No se pudo cargar la última llamada:", error);
        loadedTarget = null;
    }
}

async function saveTarget(target: StoredVoiceTarget) {
    loadedTarget = target;

    try {
        await set(storageKey, target);
    } catch (error) {
        logger.error("No se pudo guardar la última llamada:", error);
    }
}

async function rememberVoiceChannel(channelId: string) {
    const channel = ChannelStore.getChannel(channelId);
    if (!channel) return;

    const guildId = typeof channel.guild_id === "string"
        ? channel.guild_id
        : null;

    const target: StoredVoiceTarget = {
        version: 1,
        channelId,
        guildId,
        channelName: typeof channel.name === "string" && channel.name
            ? channel.name
            : guildId
                ? "voice channel"
                : "private call",
        privateCall: guildId === null,
        armed: true,
        updatedAt: Date.now()
    };

    await saveTarget(target);
}

function markVoiceDisconnected() {
    if (!loadedTarget?.armed) return;

    void saveTarget({
        ...loadedTarget,
        updatedAt: Date.now()
    });
}

async function disarmStoredTarget() {
    if (!loadedTarget) return;

    await saveTarget({
        ...loadedTarget,
        armed: false,
        updatedAt: Date.now()
    });
}

async function forgetStoredTarget(showConfirmation = true) {
    loadedTarget = null;
    reconnectAttempts = 0;
    nextAllowedAttemptAt = 0;

    try {
        await del(storageKey);
    } catch (error) {
        logger.error("No se pudo borrar la última llamada:", error);
    }

    if (showConfirmation) {
        notify(
            t(
                "AutoReconnect ha olvidado la última llamada.",
                "AutoReconnect forgot the last call."
            ),
            Toasts.Type.SUCCESS
        );
    }
}

function markIntentionalDisconnect() {
    if (internalDisconnect) return;

    // Cuando Discord pierde la conexión, su código interno también puede llamar
    // a disconnect(). Solo desarmamos el objetivo si Discord sigue conectado.
    if (!isDiscordConnected()) return;

    suppressReconnectUntil = Date.now() + 7000;
    cancelScheduledReconnect();
    void disarmStoredTarget();
}

function patchDisconnectAction() {
    try {
        if (originalDisconnect) return;

        const current = VoiceActions.disconnect;
        if (typeof current !== "function") {
            logger.warn("No se encontró VoiceActions.disconnect.");
            return;
        }

        originalDisconnect = current;
        wrappedDisconnect = function (this: VoiceActionsModule, ...args: unknown[]) {
            markIntentionalDisconnect();
            return originalDisconnect!.apply(this, args);
        };

        VoiceActions.disconnect = wrappedDisconnect;
    } catch (error) {
        logger.error("No se pudo interceptar la desconexión manual:", error);
    }
}

function restoreDisconnectAction() {
    if (!originalDisconnect || !wrappedDisconnect) return;

    try {
        if (VoiceActions.disconnect === wrappedDisconnect) {
            VoiceActions.disconnect = originalDisconnect;
        }
    } catch (error) {
        logger.error("No se pudo restaurar VoiceActions.disconnect:", error);
    }

    originalDisconnect = null;
    wrappedDisconnect = null;
}

function cancelScheduledReconnect() {
    if (!reconnectTimer) return;

    window.clearTimeout(reconnectTimer);
    reconnectTimer = 0;
}

function scheduleReconnect(reason: ReconnectReason, delayMs?: number) {
    if (!started || reconnecting || reconnectTimer) return;
    if (!loadedTarget?.armed || !isTargetAllowed(loadedTarget)) return;
    if (reason !== "manual" && !isAutomaticReconnectFresh(loadedTarget)) return;
    if (Date.now() < suppressReconnectUntil) return;
    if (getCurrentVoiceChannelId()) return;

    const wait = delayMs
        ?? configuredReconnectDelayMs();

    reconnectTimer = window.setTimeout(() => {
        reconnectTimer = 0;
        void reconnect(reason);
    }, wait);
}

async function waitForVoiceJoin(channelId: string): Promise<boolean> {
    const timeoutMs = settings.store.useReconnectDelay
        ? 1800
        : 300;

    const deadline = Date.now() + timeoutMs;

    do {
        if (getCurrentVoiceChannelId() === channelId) {
            return true;
        }

        await new Promise(resolve =>
            window.setTimeout(resolve, 25)
        );
    } while (Date.now() < deadline);

    return getCurrentVoiceChannelId() === channelId;
}
async function reconnect(reason: ReconnectReason) {
    if (!started || reconnecting) return false;
    if (Date.now() < suppressReconnectUntil) return false;
    if (!isDiscordConnected()) {
        if (reason !== "manual" && !settings.store.useReconnectDelay) {
            scheduleReconnect(reason, 100);
        }

        return false;
    }

    const currentChannelId = getCurrentVoiceChannelId();
    if (currentChannelId) {
        lastObservedChannelId = currentChannelId;
        lastActivityPersistedAt = Date.now();
        await rememberVoiceChannel(currentChannelId);
        return true;
    }

    if (!loadedTarget) {
        await loadStoredTarget();
    }

    const target = loadedTarget;
    if (!target?.armed || !isTargetAllowed(target)) {
        return false;
    }

    if (reason !== "manual" && !isAutomaticReconnectFresh(target)) {
        return false;
    }

    if (reason !== "manual" && reconnectAttempts >= Number(settings.store.maxAttempts)) {
        return false;
    }

    const channel = ChannelStore.getChannel(target.channelId);
    if (!channel) {
        reconnectAttempts++;
        nextAllowedAttemptAt = Date.now() + (
            settings.store.useReconnectDelay
                ? 10000
                : 100
        );

        if (reconnectAttempts === 1) {
            notify(
                t(
                    "AutoReconnect todavía no encuentra la última llamada. Volverá a intentarlo.",
                    "AutoReconnect cannot find the last call yet. It will try again."
                ),
                Toasts.Type.FAILURE
            );
        }
        return false;
    }

    reconnecting = true;
    reconnectAttempts++;
    nextAllowedAttemptAt = Date.now() + (
        settings.store.useReconnectDelay
            ? Math.max(1200, configuredReconnectDelayMs())
            : 100
    );

    try {
        // Navegamos antes y después: en llamadas privadas abre el DM/grupo y,
        // en servidores, deja visible el propio canal de voz.
        enforceTargetOnScreen(target);

        const result = VoiceActions.selectVoiceChannel(target.channelId);
        await Promise.resolve(result);

        const joined = await waitForVoiceJoin(target.channelId);
        if (!joined) {
            if (reason === "manual") {
                notify(
                    t(
                        "No se pudo volver a la última llamada.",
                        "The last call could not be rejoined."
                    ),
                    Toasts.Type.FAILURE
                );
            }
            return false;
        }

        lastObservedChannelId = target.channelId;
        lastActivityPersistedAt = Date.now();
        reconnectAttempts = 0;
        nextAllowedAttemptAt = 0;

        await rememberVoiceChannel(target.channelId);
        enforceTargetOnScreen(target);

        const channelName = targetDisplayName(target);
        notify(
            t(
                `Reconectado a ${channelName}.`,
                `Reconnected to ${channelName}.`
            ),
            Toasts.Type.SUCCESS
        );

        return true;
    } catch (error) {
        logger.error("Falló la reconexión:", error);

        if (reason === "manual") {
            notify(
                    t(
                        "No se pudo volver a la última llamada.",
                        "The last call could not be rejoined."
                    ),
                    Toasts.Type.FAILURE
                );
        }

        return false;
    } finally {
        reconnecting = false;
    }
}

function monitorVoiceState() {
    if (!started) return;

    const currentChannelId = getCurrentVoiceChannelId();

    if (currentChannelId) {
        const now = Date.now();

        if (currentChannelId !== lastObservedChannelId) {
            lastObservedChannelId = currentChannelId;
            lastActivityPersistedAt = now;
            reconnectAttempts = 0;
            nextAllowedAttemptAt = 0;
            void rememberVoiceChannel(currentChannelId);
        } else if (
            now - lastActivityPersistedAt >= LAST_ACTIVITY_PERSIST_INTERVAL_MS
        ) {
            lastActivityPersistedAt = now;
            void rememberVoiceChannel(currentChannelId);
        }

        return;
    }

    if (lastObservedChannelId) {
        lastObservedChannelId = null;
        markVoiceDisconnected();

        if (
            settings.store.reconnectAfterConnectionLoss
            && Date.now() >= suppressReconnectUntil
        ) {
            scheduleReconnect("connection-loss");
        }
        return;
    }

    if (
        settings.store.reconnectAfterConnectionLoss
        && loadedTarget?.armed
        && isAutomaticReconnectFresh(loadedTarget)
        && Date.now() >= suppressReconnectUntil
        && Date.now() >= nextAllowedAttemptAt
        && reconnectAttempts < Number(settings.store.maxAttempts)
        && isDiscordConnected()
    ) {
        scheduleReconnect("connection-loss", 0);
    }
}

async function initialise() {
    // Espera a que la cuenta y los stores de Discord estén disponibles.
    for (let attempt = 0; started && attempt < 100 && !currentUserId(); attempt++) {
        await new Promise(resolve => window.setTimeout(resolve, 100));
    }

    if (!started) return;

    await loadStoredTarget();
    const launchIntent = await Native.consumeLaunchIntent();
    patchDisconnectAction();

    const currentChannelId = getCurrentVoiceChannelId();
    if (currentChannelId) {
        lastObservedChannelId = currentChannelId;
        lastActivityPersistedAt = Date.now();
        await rememberVoiceChannel(currentChannelId);
    } else if (launchIntent === "quit") {
        await disarmStoredTarget();
    } else if (launchIntent === "restart-reconnect") {
        if (loadedTarget?.armed) {
            await saveTarget({
                ...loadedTarget,
                updatedAt: Date.now()
            });
        }

        scheduleReconnect("startup", 0);
    } else if (settings.store.reconnectOnStartup) {
        scheduleReconnect("startup");
    }

    monitorTimer = window.setInterval(monitorVoiceState, MONITOR_INTERVAL_MS);
}

export default definePlugin({
    name: "AutoReconnect",
    get description() {
        return t(
            "Vuelve automáticamente a tu última llamada y la abre en pantalla.",
            "Automatically rejoin your last call and open it on screen."
        );
    },
    authors: [{ name: "Feve", id: 0n }],
    tags: ["Voice", "Utility"],
    settings,
    requiresRestart: false,

    toolboxActions: {
        [t("Reconectar a la última llamada", "Reconnect to the last call")]: () => {
            reconnectAttempts = 0;
            nextAllowedAttemptAt = 0;
            void reconnect("manual");
        },
        [t("Olvidar la última llamada", "Forget the last call")]: () => {
            void forgetStoredTarget();
        }
    },

    flux: {
        CONNECTION_OPEN() {
            if (!started || !settings.store.reconnectAfterConnectionLoss) return;

            window.setTimeout(() => {
                if (!getCurrentVoiceChannelId()) {
                    reconnectAttempts = 0;
                    nextAllowedAttemptAt = 0;
                    scheduleReconnect("connection-loss");
                }
            }, settings.store.useReconnectDelay ? 1200 : 0);
        }
    },

    start() {
        started = true;
        lastObservedChannelId = null;
        reconnectAttempts = 0;
        nextAllowedAttemptAt = 0;
        suppressReconnectUntil = 0;
        lastActivityPersistedAt = 0;

        void initialise();
    },

    stop() {
        started = false;
        reconnecting = false;
        internalDisconnect = true;

        cancelScheduledReconnect();

        if (monitorTimer) {
            window.clearInterval(monitorTimer);
            monitorTimer = 0;
        }

        restoreDisconnectAction();
        internalDisconnect = false;
    }
});
