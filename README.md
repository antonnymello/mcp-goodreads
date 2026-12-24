# mcp-goodreads

Talk with Claude, or another AI app, about the books you have read, are reading and want to read, using your own Goodreads library.

Unofficial. Not affiliated with Goodreads or Amazon. Version 0.1 is read-only. Using it may go against Goodreads' terms of use, so read [Before you use it](#before-you-use-it).

## What you can ask

- "What am I reading right now?"
- "What were my best books of 2025?"
- "Pick something from my to-read shelf under 300 pages."
- "How many books and pages did I read this year?"
- "What did I write in my review of Dune?"
- "Based on my five-star books, what should I read next?"

## Install

You need:

- A computer with a graphical desktop (a window has to open).
- [Node.js](https://nodejs.org) 20.19 or newer.
- Chrome, Edge, Brave or Chromium already installed. No browser is downloaded.

It runs on your computer (a local "stdio" MCP server). It works with desktop and terminal apps such as Claude Desktop, Claude Code, Cursor and Codex. It does **not** work with claude.ai in the browser, the mobile apps or ChatGPT on the web.

**Claude Code**

```sh
claude mcp add goodreads -- npx -y mcp-goodreads
```

**Claude Desktop**: add this to your configuration file (Settings, Developer, Edit Config), then restart the app.

```json
{
  "mcpServers": {
    "goodreads": {
      "command": "npx",
      "args": ["-y", "mcp-goodreads"]
    }
  }
}
```

**Other apps**: add a local MCP server with command `npx` and arguments `-y mcp-goodreads`.

### From source

```sh
git clone <your-fork-or-clone-url> mcp-goodreads
cd mcp-goodreads
npm install
npm run build
node dist/index.js
```

The last command only starts the server, which then waits for an AI app to talk to it. To use this copy, set your app's command to `node` and its argument to the full path of `<your-clone-folder>/dist/index.js`.

## First use

1. Ask your AI app: "Sign me in to Goodreads."
2. A browser window opens on Goodreads' own sign-in page. Sign in there. Never type your password in the chat.
3. The window closes when sign-in is detected. If the AI says it is still waiting, tell it when you have finished. The window stays open for up to 10 minutes.
4. Ask about your books.

"Sign in with Google" may be refused by Google in an automated window. If so, sign in with email, Amazon or Apple.

A visible window also opens when your library is read. This is expected: Goodreads refuses invisible browsers, and this project does not disguise itself. The library is then kept in memory for 15 minutes. To see recent changes sooner, ask the AI to refresh your books. Large libraries take longer, and the AI may ask you to wait and try again.

## Tools

| Tool                      | What it does                                                                               |
| ------------------------- | ------------------------------------------------------------------------------------------ |
| `goodreads_login`         | Opens the Goodreads sign-in window.                                                        |
| `goodreads_logout`        | Deletes the session stored on your computer. Your Goodreads account does not change.       |
| `goodreads_list_shelves`  | Lists your shelves and how many books each has.                                            |
| `goodreads_list_books`    | Lists, searches, filters and sorts your books.                                             |
| `goodreads_get_book`      | Shows everything about one book in your library, including your review and reading dates.  |
| `goodreads_reading_stats` | Books and pages read, ratings, books per year and top authors, based on your `read` shelf. |

## Privacy and security

- **Password.** You type it only on Goodreads' page (or the sign-in provider you pick). This server has no code that reads it.
- **Session.** It is stored in a separate browser profile at `~/.mcp-goodreads/browser-profile`, apart from your everyday browser. Anyone with access to your computer account could use that folder, so treat it like a logged-in browser. Sign out to delete it.
- **Read-only.** There are no tools that write to Goodreads. While reading your library, the browser blocks every request that could send data, except to the browser check Goodreads itself requires.
- **Where your data goes.** From Goodreads to your computer, then to the AI app you chose, which handles it under its own privacy policy. There is no server of ours and no telemetry.
- **Private notes.** They are returned only when the AI explicitly asks for them for a book, and it is instructed to do that only when you request them.

To check this yourself, start with [`goodreads-browser.ts`](src/goodreads/goodreads-browser.ts) and [`create-server.ts`](src/mcp/create-server.ts).

## Before you use it

- [Goodreads' terms of use](https://www.goodreads.com/about/terms) prohibit robots and data gathering tools. You use this at your own risk. Use it only for your own library and at a low volume.
- It reads Goodreads web pages, so it may break when Goodreads changes them.
- Why it works this way: Goodreads stopped issuing API keys in December 2020 and shut down RSS feeds in October 2026.

## Limits

- Read-only. Writing reviews is **planned**, always with your confirmation. It is not available yet.
- It reads only your own library, up to 10,000 books.
- It has been tested only on Linux with Brave so far. macOS, Windows and other browsers should work, but reports are welcome.
- It needs a graphical desktop, so it will not run on a headless server.

## Troubleshooting

| Problem                                    | What to do                                                                                                                                                                                          |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Not signed in to Goodreads"               | Ask the AI to sign you in.                                                                                                                                                                          |
| "No supported browser found"               | Install Chrome, Edge, Brave or Chromium. If it is in an unusual place, set the `GOODREADS_BROWSER_PATH` environment variable to the browser's program file. On Windows, Chromium always needs this. |
| The server does not start on Windows       | Use the command `cmd` with the arguments `/c npx -y mcp-goodreads`.                                                                                                                                 |
| Chromium installed as a Snap does not open | Snap may block access to the session folder. Install Chrome, Edge or Brave instead.                                                                                                                 |
| "Goodreads did not serve the page"         | Wait a few minutes and try again. If it continues, sign out and sign in again.                                                                                                                      |
| "Could not open the browser window"        | Close any other window opened by mcp-goodreads, including one from a second AI app. Check that you have a graphical desktop. On Linux without systemd, also add your `DISPLAY` and `XAUTHORITY` values to the server's `env` configuration. |
| "A Goodreads sign-in window is still open" | Finish signing in, or close that window.                                                                                                                                                            |
| "did not have the expected book data"      | Check your library on goodreads.com. If it has books, Goodreads may have changed its pages.                                                                                                         |

To set the browser path, add it to the server's configuration:

```json
"env": { "GOODREADS_BROWSER_PATH": "<full-path-to-browser>" }
```

## Development

```sh
npm install
npm run check
```

`npm run check` runs the type check, lint, tests and build.

**Never commit real Goodreads pages, exports or sessions.** Test data must be invented.

## Disclaimer and license

This is an independent project, not affiliated with, endorsed by or sponsored by Goodreads or Amazon. Goodreads is a trademark of its owner. The software is provided as is, without warranty.

[MIT](LICENSE)
