/*
 * AutoReconnect - native tray integration
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

// AUTORECONNECT_TRAY_NATIVE

import { RendererSettings } from "@main/settings";

import {
    app,
    Menu
} from "electron";

import type {
    IpcMainInvokeEvent,
    MenuItemConstructorOptions
} from "electron";

import {
    mkdirSync,
    readFileSync,
    unlinkSync,
    writeFileSync
} from "fs";

import {
    dirname,
    join
} from "path";

type LaunchIntent =
    | "quit"
    | "restart-reconnect";

interface StoredLaunchIntent {
    kind: LaunchIntent;
    createdAt: number;
}

const RESTART_ITEM_ID =
    "vencord-autoreconnect-restart-reconnect";

function getIntentPath(): string {
    const vencordDataDir =
        process.env.DATA_DIR
        ?? join(
            app.getPath("userData"),
            "..",
            "Vencord"
        );

    return join(
        vencordDataDir,
        "AutoReconnect.launch-intent.json"
    );
}

function writeLaunchIntent(kind: LaunchIntent) {
    const path = getIntentPath();

    mkdirSync(dirname(path), {
        recursive: true
    });

    const value: StoredLaunchIntent = {
        kind,
        createdAt: Date.now()
    };

    writeFileSync(
        path,
        JSON.stringify(value),
        "utf8"
    );
}

function autoReconnectEnabled(): boolean {
    return Boolean(
        (RendererSettings.store as any)
            .plugins
            ?.AutoReconnect
            ?.enabled
    );
}

function normaliseLabel(item: any): string {
    if (typeof item?.label !== "string") {
        return "";
    }

    return item.label
        .replace(/&/g, "")
        .trim()
        .toLowerCase();
}

function isDiscordTrayTemplate(
    template: readonly any[]
): boolean {
    const labels =
        template.map(normaliseLabel);

    return (
        labels.includes("mute")
        && labels.includes("deafen")
    );
}

function isQuitItem(item: any): boolean {
    const label = normaliseLabel(item);

    return (
        item?.role === "quit"
        || label === "quit discord"
        || label === "salir de discord"
        || label === "cerrar discord"
    );
}

const originalBuildFromTemplate =
    Menu.buildFromTemplate;

Menu.buildFromTemplate = function (template) {
    if (
        !autoReconnectEnabled()
        || !isDiscordTrayTemplate(template)
        || template.some(
            item => (item as any)?.id === RESTART_ITEM_ID
        )
    ) {
        return originalBuildFromTemplate.call(
            this,
            template
        );
    }

    const quitIndex =
        template.findIndex(isQuitItem);

    if (quitIndex < 0) {
        return originalBuildFromTemplate.call(
            this,
            template
        );
    }

    const quitItem =
        template[quitIndex] as any;

    const originalQuitClick =
        quitItem.click;

    /*
     * Si Discord usa role:"quit", Electron ignora click.
     * Lo convertimos a click explicito para poder registrar
     * que fue una salida intencionada.
     */
    if (quitItem.role === "quit") {
        delete quitItem.role;
    }

    quitItem.click = (
        menuItem: any,
        window: any,
        event: any
    ) => {
        writeLaunchIntent("quit");

        if (
            typeof originalQuitClick === "function"
        ) {
            return originalQuitClick(
                menuItem,
                window,
                event
            );
        }

        app.quit();
    };

    const restartItem: MenuItemConstructorOptions = {
        id: RESTART_ITEM_ID,
        label: "Restart && Reconnect",

        click: () => {
            writeLaunchIntent(
                "restart-reconnect"
            );

            /*
             * relaunch() programa la nueva instancia.
             * quit() cierra correctamente la actual.
             */
            app.relaunch();
            app.quit();
        }
    };

    template.splice(
        quitIndex,
        0,
        restartItem
    );

    return originalBuildFromTemplate.call(
        this,
        template
    );
};

export function consumeLaunchIntent(
    _: IpcMainInvokeEvent
): LaunchIntent | null {
    const path = getIntentPath();

    try {
        const value =
            JSON.parse(
                readFileSync(path, "utf8")
            ) as StoredLaunchIntent;

        unlinkSync(path);

        if (
            value?.kind === "quit"
            || value?.kind === "restart-reconnect"
        ) {
            return value.kind;
        }
    } catch (error: any) {
        if (error?.code !== "ENOENT") {
            console.error(
                "[AutoReconnect] Failed to consume launch intent:",
                error
            );
        }
    }

    return null;
}