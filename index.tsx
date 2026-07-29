/*
 * Vencord, a modification for Discord's desktop app
 * Copyright (c) 2026 Feve
 *
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { del, get, set } from "@api/DataStore";
import { definePluginSettings } from "@api/Settings";
import { Logger } from "@utils/Logger";
import definePlugin, { OptionType } from "@utils/types";
import { findByPropsLazy } from "@webpack";
import {
    ChannelRouter,
    ChannelStore,
    NavigationRouter,
    SelectedChannelStore,
    showToast,
    Toasts,
    UserStore
} from "@webpack/common";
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

const logger = new Logger("AutoReconnect");
const VoiceActions = findByPropsLazy("selectVoiceChannel", "disconnect") as VoiceActionsModule;
const ConnectionStore = findByPropsLazy("isConnected", "isConnecting") as ConnectionStoreModule;

const STORAGE_PREFIX = "AutoReconnect:lastVoiceTarget";
const MONITOR_INTERVAL_MS = 1500;
const VERIFY_JOIN_DELAY_MS = 1800;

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
    await new Promise(resolve => window.setTimeout(resolve, VERIFY_JOIN_DELAY_MS));
    return getCurrentVoiceChannelId() === channelId;
}

async function reconnect(reason: ReconnectReason) {
    if (!started || reconnecting) return false;
    if (Date.now() < suppressReconnectUntil) return false;
    if (!isDiscordConnected()) return false;

    const currentChannelId = getCurrentVoiceChannelId();
    if (currentChannelId) {
        lastObservedChannelId = currentChannelId;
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

    if (reason !== "manual" && reconnectAttempts >= Number(settings.store.maxAttempts)) {
        return false;
    }

    const channel = ChannelStore.getChannel(target.channelId);
    if (!channel) {
        reconnectAttempts++;
        nextAllowedAttemptAt = Date.now() + 10000;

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
    nextAllowedAttemptAt = Date.now() + Math.max(
        1200,
        configuredReconnectDelayMs()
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
        if (currentChannelId !== lastObservedChannelId) {
            lastObservedChannelId = currentChannelId;
            reconnectAttempts = 0;
            nextAllowedAttemptAt = 0;
            void rememberVoiceChannel(currentChannelId);
        }
        return;
    }

    if (lastObservedChannelId) {
        lastObservedChannelId = null;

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
    for (let attempt = 0; started && attempt < 20 && !currentUserId(); attempt++) {
        await new Promise(resolve => window.setTimeout(resolve, 500));
    }

    if (!started) return;

    await loadStoredTarget();
    patchDisconnectAction();

    const currentChannelId = getCurrentVoiceChannelId();
    if (currentChannelId) {
        lastObservedChannelId = currentChannelId;
        await rememberVoiceChannel(currentChannelId);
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
