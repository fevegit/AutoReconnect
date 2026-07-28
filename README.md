# AutoReconnect

AutoReconnect remembers your last Discord voice connection, reconnects automatically and opens the recovered server channel, DM or group call on screen.

## Features

- Reconnects when Discord starts.
- Reconnects after temporary connection loss.
- Supports server voice channels, stages, private calls and group calls.
- Automatically opens the recovered call or channel on screen.
- Optional reconnect delay; disabling it reconnects as soon as Discord is ready.
- Detects intentional disconnections and does not force you back into the call.
- Configurable retry limit and notifications.
- Includes manual reconnect and forget-last-call toolbox actions.

## Requirements

Custom Vencord plugins require a Vencord installation built from source.

Before continuing, follow the official Vencord source installation guide:

- https://docs.vencord.dev/installing/
- https://docs.vencord.dev/installing/custom-plugins/

You need Git, Node.js and pnpm available in your terminal.

## Manual installation

1. Open your Vencord source folder.
2. Create src/userplugins if it does not already exist.
3. Open a terminal inside src/userplugins.
4. Clone this repository using the exact destination folder shown below:

`sh
git clone https://github.com/fevegit/AutoReconnect.git autoReconnect
`

5. Return to the Vencord root folder and build it:

`sh
pnpm build
`

6. For Discord Desktop, inject the custom build:

`sh
pnpm inject
`

7. Fully restart Discord.
8. Open **Settings → Vencord → Plugins** and enable **AutoReconnect**.

The plugin folder must end up at:

`	ext
Vencord/src/userplugins/autoReconnect/
`

## Updating

Open a terminal in the plugin folder and pull the latest version:

`sh
git pull
`

Then return to the Vencord root folder and run:

`sh
pnpm build
pnpm inject
`

Fully restart Discord after rebuilding.

## Uninstalling

1. Disable **AutoReconnect** in Vencord.
2. Delete Vencord/src/userplugins/autoReconnect.
3. Rebuild and inject Vencord again.
4. Restart Discord.

## Notes

- This is an unofficial custom userplugin and is not supported by the Vencord team.
- Custom plugins require rebuilding Vencord whenever their source changes.
- This repository does not include executables, personal synchronization tools or automatic installation scripts.

## License

GPL-3.0-or-later.