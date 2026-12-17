<h1 align="center">Stack?</h1>

<p align="center">A Discord bot that gets a group together for a game.</p>

<p align="center">
  <a href="https://discord.com/oauth2/authorize?client_id=1582494582581493812"><b>Add to Discord</b></a>
  &nbsp;·&nbsp;
  <a href="PRIVACY.md">Privacy</a>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white" alt="Node 22.13 or newer">
  <img src="https://img.shields.io/badge/TypeScript-strict-3178c6?logo=typescript&logoColor=white" alt="TypeScript">
  <img src="https://img.shields.io/badge/discord.js-v14-5865f2?logo=discord&logoColor=white" alt="discord.js v14">
  <img src="https://img.shields.io/badge/license-MIT-green" alt="MIT license">
</p>

<p align="center">
  <img src="docs/panel.png" width="660" alt="A Stack? panel for Valorant: 3 of 5 players are in, one is tentative and one is out, with In, Tentative, Out, Change time and End stack buttons">
</p>

---

"Anyone want to play tonight?" usually turns into a long thread of maybes.
Stack? replaces that thread with one panel.
Run `/stack`, and everyone answers with a button.
The panel always shows who is in, who might be, how many spots are left, and when you are playing.

## Features

* **One command to start.** `/stack game:Valorant players:5 time:8pm` posts the panel, and the person who ran it is already in.
* **In, Tentative and Out buttons.** Tentative shows interest without holding a spot.
* **Reserves.** Once the stack is full, anyone else who presses In joins a waiting line and moves up automatically when a player drops out.
* **A panel that stays in view.** The panel keeps itself at the bottom of the channel as people chat, without pinging anyone.
* **Temporary roles.** The host can create a role such as `@Valorant 4827` that reaches everyone with a spot.
  Players gain and lose it as they join and leave, and it is deleted when the stack ends.
* **Flexible time.** The time is free text, such as `8pm` or `after dinner`, and can be added, changed or removed from the panel.
* **Restart.** An ended stack can be restarted with the same players in the same order, and it gets a new role.
* **Survives restarts.** Stacks are saved in SQLite, so a redeploy or crash loses nothing.
  On startup the bot reconciles each panel and role with what is saved.

## Usage

```
/stack game:<name> players:<2 to 40> [time:<text>]
```

| Option    | Required | Description                                                      |
| --------- | -------- | ---------------------------------------------------------------- |
| `game`    | Yes      | What you are playing, up to 100 characters.                      |
| `players` | Yes      | How many players in total, including you, from 2 to 40.          |
| `time`    | No       | When you are playing, in any words, up to 100 characters.        |

### Who can do what

| Action                    | Who                                                          |
| ------------------------- | ------------------------------------------------------------ |
| In, Tentative, Out        | Anyone in the channel                                        |
| Add, change or clear time | The host, or anyone with the Manage Messages permission      |
| Create role               | The host                                                     |
| End the stack             | Anyone in the channel                                        |
| Restart the stack         | The host, or the server owner                                |

When someone presses a button they are not allowed to use, only they see the reply.

A server can have up to 10 active stacks at once.
Ending one makes room for the next.

## Add it to your server

[Add Stack? to Discord](https://discord.com/oauth2/authorize?client_id=1582494582581493812), choose a server, and keep the permissions it asks for.
You need the Manage Server permission in that server.
Then run `/stack` in any channel the bot can see.

To use your own copy instead, see [Self-hosting](#self-hosting).

## Self-hosting

Node 22.13 or newer is required, because the bot uses Node's built-in SQLite and TypeScript support.

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications).
2. On the **Bot** page, reset the token and copy it.
   No privileged intents are needed.
3. On the **Installation** page, choose Guild Install with the scopes `bot` and `applications.commands`, and these permissions:
   View Channels, Send Messages, Send Messages in Threads, Embed Links and Manage Roles.
4. Open the install link and add the bot to your server.
5. Clone this repository and configure it:

   ```sh
   cp .env.example .env   # then paste your token into .env
   npm install
   npm run build
   npm start
   ```

The `/stack` command is registered when the bot logs in.
For production, run `npm start` under any process manager, such as systemd, pm2 or a container.
Keep `data/` on persistent storage so stacks outlive the process.

Only run one copy of the bot per token, because two copies would both answer every command.

### Configuration

| Variable        | Default          | Description                          |
| --------------- | ---------------- | ------------------------------------ |
| `DISCORD_TOKEN` |                  | The bot token. Required.             |
| `DATABASE_PATH` | `data/stacks.db` | Where the SQLite database is stored. |

## Privacy

Stack? does not use Discord's Message Content intent.
It uses only the fact that a message was posted, so it knows when to move the panel down.
It stores each stack's game, size, time, server, channel and role, and the user IDs of the people who answered.
Removing the bot from a server deletes all of that server's stacks.
See the [privacy policy](PRIVACY.md) for the details.

## How it works

Discord has no sticky messages, so "staying at the bottom" means reposting the panel and deleting the old one.
Reposting on every message would be noisy and hit rate limits, so the bot waits until chat pauses for 2 seconds, and moves the panel at least every 10 seconds when chat never pauses.
Reposts are sent silently, so nobody gets a notification.

| File                  | Responsibility                                                                                       |
| --------------------- | ---------------------------------------------------------------------------------------------------- |
| `src/index.ts`        | Starts the Discord client, registers `/stack` and shuts down cleanly on `SIGINT` and `SIGTERM`.      |
| `src/interactions.ts` | Handles the slash command, buttons and the time form, and checks who may do what.                   |
| `src/board.ts`        | Keeps every panel current and at the bottom of its channel, and keeps role members in sync.         |
| `src/panel.ts`        | Renders a stack as a Discord embed with buttons.                                                    |
| `src/store.ts`        | Saves stacks, answers and roles in SQLite.                                                           |
| `src/messenger.ts`    | The thin layer that talks to the Discord API.                                                        |

A few design choices keep it reliable:

* **One write queue per channel.** Every edit, repost and delete for a channel runs in order, so a repost can never race an edit and leave two panels behind.
* **A separate queue per stack for roles.** Slow role updates never hold up the panel.
* **Discord behind a small interface.** `board.ts` talks to Discord only through a `Messenger` interface, so the tests run against a fake with no network.
* **Self-healing.** If a panel is deleted by hand, the bot posts a fresh one.
  If a role or channel disappears, the bot forgets it and cleans up instead of failing.
* **Clean removal.** When the bot is removed from a server, it forgets that server's stacks.
  If that happened while it was offline, it notices on startup by comparing its saved servers with the ones Discord lists.
* **A limit per server.** Every active stack costs Discord requests as its panel moves, so one server is capped at 10, and a busy server cannot slow the bot down for everyone else.
* **Graceful shutdown.** On a stop signal the bot stops taking new button presses, then finishes the ones in flight and every queued Discord write before it exits.

## Development

```sh
npm run dev        # run from source and restart on changes
npm test           # unit tests with node:test
npm run typecheck  # tsc --noEmit
npm run lint       # ESLint with typescript-eslint
```

The scripts run TypeScript with Node's built-in type stripping, so there is no bundler and no `tsx`.

## License

[MIT](LICENSE)
