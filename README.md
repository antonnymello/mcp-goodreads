# mcp-goodreads

Talk with Claude, or another AI app, about the books you have read, are reading and want to read, using your own Goodreads library.

Unofficial. Not affiliated with Goodreads or Amazon. Version 0.4 reads your library, searches the public catalog, and shows book details and community reviews. It can also add books to your _Want to Read_ (`to-read`) shelf, move them to `currently-reading` or `read`, publish your reviews and ratings (with a spoiler flag and finish date), and remove books from your library (with a safeguard against losing your history by accident), always with your confirmation in your AI app. Using it may go against Goodreads' terms of use, so read [Before you use it](#before-you-use-it).

## What you can ask

- "What am I reading right now?"
- "What were my best books of 2025?"
- "Pick something from my to-read shelf under 300 pages."
- "How many books and pages did I read this year?"
- "What did I write in my review of Dune?"
- "Based on my five-star books, what should I read next?"
- "Look up Project Hail Mary on Goodreads. How long is it and what is it about?"
- "What do readers commonly criticize in Project Hail Mary? Hide spoilers."
- "Add Project Hail Mary to my to-read shelf."
- "Remove Project Hail Mary from my Want to Read list."
- "I started Dune today. Move it to Currently Reading."
- "I finished Dune yesterday. Publish my review with 5 stars, no spoilers: ..."

## Install

You need:

- [Node.js](https://nodejs.org) 20.19 or newer.
- Only if you sign in through the browser window: a graphical desktop and Chrome, Edge, Brave or Chromium already installed (no browser is downloaded). If you set `GOODREADS_EMAIL` and `GOODREADS_PASSWORD` via environment variables or `.env`, the server runs over HTTP with no browser and no graphical desktop.

It runs on your computer (a local "stdio" MCP server). It works with desktop and terminal apps such as Claude Desktop, Claude Code, Cursor, Codex and Gemini CLI. It does **not** work with claude.ai in the browser, the mobile apps or ChatGPT on the web.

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
git clone https://github.com/antonnymello/mcp-goodreads.git
cd mcp-goodreads
npm install
npm run build
node dist/index.js
```

The last command only starts the server, which then waits for an AI app to talk to it. To use this copy, set your app's command to `node` and its argument to the full path of `<your-clone-folder>/dist/index.js`.

## First use

There are two ways to sign in. Both save your session cookies locally to `~/.mcp-goodreads/cookies.json`.

### Option 1: Browser window (recommended, default)

1. Ask your AI app: "Sign me in to Goodreads." (Or call `goodreads_login` with `method: "browser"` to force the window.)
2. A browser window opens on Goodreads' own sign-in page. Sign in there. Never type your password in the chat.
3. Once sign-in is detected, the server saves the cookies to `~/.mcp-goodreads/cookies.json` and closes the window. If the AI says it is still waiting, tell it when you have finished. The window stays open for up to 10 minutes.
4. Ask about your books.

"Sign in with Google" may be refused by Google in an automated window. If so, sign in with email, Amazon or Apple.

### Option 2: Email and password via `env` or `.env` (for headless machines)

Prefer Option 1 whenever you have a graphical desktop. Both your AI app's MCP config file and `.env` store `GOODREADS_PASSWORD` in plain text — do not paste them into bug reports, screenshots or repositories.

1. Set `GOODREADS_EMAIL` and `GOODREADS_PASSWORD` in one of these two ways, then restart your app. Never type your password in the chat.
   - In the `env` field of your MCP server configuration:

     ```json
     {
       "mcpServers": {
         "goodreads": {
           "command": "npx",
           "args": ["-y", "mcp-goodreads"],
           "env": {
             "GOODREADS_EMAIL": "you@example.com",
             "GOODREADS_PASSWORD": "your-password"
           }
         }
       }
     }
     ```

   - In a `.env` file in the directory where the server starts. If you run from source, you can instead copy `.env.example` to `.env` in your clone folder. The file needs these two lines:

     ```dotenv
     GOODREADS_EMAIL=you@example.com
     GOODREADS_PASSWORD=your-password
     ```

2. Call `goodreads_login` (with `method: "auto"` or `method: "credentials"`).
3. If Goodreads requires extra verification or blocks HTTP sign-in, `method: "auto"` automatically falls back to opening the browser window so you can finish sign-in and save fresh cookies. If you use `method: "credentials"` or hit a block during library reads, call `goodreads_login` with `method: "browser"` as a fallback.

### Reading your library

After sign-in, every library read happens over HTTP using `impit` (with Chrome browser emulation) and the session cookies saved in `~/.mcp-goodreads/cookies.json`. No browser window opens during reads. The library is then kept in memory for 15 minutes. To see recent changes sooner, ask the AI to refresh your books. Large libraries take longer, and the AI may ask you to wait and try again.

## Tools

| Tool                              | What it does                                                                                                                                                                                                                                                                                                                                                |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `goodreads_login`                 | Signs in to Goodreads and saves session cookies locally. Supports `method`: `"auto"` (default: uses `env`/`.env` credentials if set and falls back to the browser window if verification or a block occurs, otherwise opens the browser window), `"credentials"` (HTTP login using `env`/`.env` without fallback), or `"browser"` (browser sign-in window). |
| `goodreads_logout`                | Deletes the session stored on your computer. Your Goodreads account does not change.                                                                                                                                                                                                                                                                        |
| `goodreads_list_shelves`          | Lists your shelves and how many books each has.                                                                                                                                                                                                                                                                                                             |
| `goodreads_list_books`            | Lists, searches, filters and sorts your books.                                                                                                                                                                                                                                                                                                              |
| `goodreads_get_book`              | Shows everything about one book in your library, including your review and reading dates.                                                                                                                                                                                                                                                                   |
| `goodreads_reading_stats`         | Books and pages read, ratings, books per year and top authors, based on your `read` shelf.                                                                                                                                                                                                                                                                  |
| `goodreads_search_catalog`        | Searches the public Goodreads catalog by title, author or ISBN, including books outside your library. Works without signing in and sends no session cookies.                                                                                                                                                                                                |
| `goodreads_get_catalog_book`      | Shows the full public details of a book by `book_id`: synopsis, genres, series, ratings, pages, language, ISBN and awards. Works without signing in and sends no session cookies.                                                                                                                                                                           |
| `goodreads_get_catalog_reviews`   | Returns a sample (up to ~30) of public community reviews of a work by `book_id`. Anonymous, no sign-in; shares the cache with `goodreads_get_catalog_book`. Spoilers are hidden by default; filters and sorting apply only to this sample.                                                                                                                  |
| `goodreads_add_to_want_to_read`   | Adds a book by `book_id` to your `to-read` shelf. Refuses to move a book that is already in your library, including books on `read` or `currently-reading`.                                                                                                                                                                                                 |
| `goodreads_update_reading_status` | Moves a book by `book_id` to the shelf given in `status`: `currently-reading` or `read`. Refuses books already on `read` or only on custom shelves.                                                                                                                                                                                                         |
| `goodreads_publish_review`        | Publishes `review_text` for a book in your library (`book_id`), marked with `has_spoilers`, optionally with `rating` (1 to 5 whole stars) and `finished_on` (`YYYY-MM-DD`). Does not change shelves. Overwrites different existing values only with `replace_existing`.                                                                                     |
| `goodreads_remove_from_library`   | Permanently removes a book (`book_id`) from your library. By default, only removes a book that is solely on `to-read` with no rating, review, reading dates or private notes; otherwise requires `confirm_data_loss: true`.                                                                                                                                 |

## Privacy and security

- **Password.** Prefer browser-window sign-in whenever you have a graphical desktop: you type your password only on Goodreads' page (or the sign-in provider you pick) and this server never sees it. When you configure credentials via the MCP server `env` block or a local `.env` file (ignored by Git), your password is stored in plain text on your computer (in your AI app's local config or `.env`), so be careful not to share or paste that config into bug reports or screenshots. It is sent only over HTTPS to Goodreads' sign-in form and is never returned to the AI chat or written to logs.
- **Session.** Session cookies are stored at `~/.mcp-goodreads/cookies.json` (mode `0600` inside a `0700` directory) and restricted to `goodreads.com` domains. Browser-window sign-in also keeps a separate browser profile at `~/.mcp-goodreads/browser-profile`, apart from your everyday browser. Anyone with access to your computer account could use these files, so treat them like a logged-in session. Running `goodreads_logout` deletes both. Public catalog lookups (`goodreads_search_catalog`, `goodreads_get_catalog_book` and `goodreads_get_catalog_reviews`) are anonymous and do not send your session cookies.
- **Limited writes.** Four tools write to your Goodreads account: `goodreads_add_to_want_to_read`, `goodreads_update_reading_status`, `goodreads_publish_review` and `goodreads_remove_from_library`. Each one checks a recent read of your library first. They are marked as write actions, so your AI app can ask you to confirm them, and the AI is instructed to get your confirmation before calling.
  - `goodreads_add_to_want_to_read` only adds books to `to-read` and never moves a book that is already in your library.
  - `goodreads_update_reading_status` never moves a book that is already on `read`, or one that is only on custom shelves.
  - `goodreads_publish_review` refuses by default (`replace_existing: false`) to overwrite an existing review, rating or finish date with a different one. It keeps your private notes and reading date history; with `replace_existing: true`, a new `finished_on` replaces the latest finish date. **Published reviews are visible on your public Goodreads profile** and may appear in your update feed.
  - `goodreads_remove_from_library` **permanently deletes** a book from your library: all its shelves, rating, review, reading dates and private notes. **This cannot be undone.** By default (`confirm_data_loss: false`), it only removes a book that is solely on `to-read` and has no rating, review, reading dates or private notes. If the book is on `read`, `currently-reading` or a custom shelf, or has any of that data, it refuses and lists what would be permanently deleted; it removes the book only after you explicitly confirm (`confirm_data_loss: true`). If the book is not in your library, it returns `not_in_library` and changes nothing. It is marked as destructive.

  All other library and catalog tools send only HTTP `GET` requests to Goodreads, except for Goodreads' own browser check when requested (using generic values, never data from your computer).
- **Where your data goes.** From Goodreads to your computer, then to the AI app you chose, which handles it under its own privacy policy. There is no server of ours and no telemetry.
- **Private notes.** They are returned only when the AI explicitly asks for them for a book, and it is instructed to do that only when you request them.

To check this yourself, start with [`goodreads-http.ts`](src/goodreads/goodreads-http.ts), [`goodreads-account.ts`](src/goodreads/goodreads-account.ts), [`cookie-store.ts`](src/goodreads/cookie-store.ts), [`goodreads-browser.ts`](src/goodreads/goodreads-browser.ts), [`goodreads-catalog.ts`](src/goodreads/goodreads-catalog.ts), [`goodreads-review-edit.ts`](src/goodreads/goodreads-review-edit.ts), [`reading-status.ts`](src/domain/reading-status.ts) and [`create-server.ts`](src/mcp/create-server.ts).

## Before you use it

- [Goodreads' terms of use](https://www.goodreads.com/about/terms) prohibit robots and data gathering tools. You use this at your own risk. Use it only for personal use and at a low volume.
- It reads Goodreads web pages, so it may break when Goodreads changes them.
- Why it works this way: Goodreads stopped issuing API keys in December 2020 and shut down RSS feeds in October 2026.

## Limits

- You can add books to `to-read`, move them to `currently-reading` or `read`, publish reviews and ratings, and remove a whole book from your library (with a safeguard against data loss), always with your confirmation. Rereading (moving a book from `read` back to `currently-reading`) and editing custom shelves are out of scope for safety.
- It reads your own library (up to 10,000 books) and public catalog search and book pages.
- `goodreads_get_catalog_reviews` reads only the sample of about 30 reviews embedded in the public work page, not every review of the book. Long reviews are truncated at 1,500 characters.
- Library and public catalog `GET` reads briefly retry on HTTP `429` or `503`, honoring a short `Retry-After`, and catalog requests are limited in concurrency. This does not get around pages that Goodreads blocks.
- It has been tested only on Linux with Brave so far. macOS, Windows and other browsers should work, but reports are welcome.
- It works on headless servers when you sign in with `GOODREADS_EMAIL` and `GOODREADS_PASSWORD` via environment variables or `.env` (HTTP mode). If Goodreads requires CAPTCHA/2FA or blocks HTTP requests, you will need the browser-window fallback (which requires a graphical desktop).

## Troubleshooting

| Problem                                                       | What to do                                                                                                                                                                                                                                  |
| ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Not signed in to Goodreads"                                  | Ask the AI to sign you in.                                                                                                                                                                                                                  |
| "No supported browser found"                                  | Install Chrome, Edge, Brave or Chromium. If it is in an unusual place, set the `GOODREADS_BROWSER_PATH` environment variable to the browser's program file. On Windows, Chromium always needs this.                                         |
| The server does not start on Windows                          | Use the command `cmd` with the arguments `/c npx -y mcp-goodreads`.                                                                                                                                                                         |
| Chromium installed as a Snap does not open                    | Snap may block access to the session folder. Install Chrome, Edge or Brave instead.                                                                                                                                                         |
| "Goodreads rejected the email or password"                    | Check `GOODREADS_EMAIL` and `GOODREADS_PASSWORD` in `.env` or your MCP server `env` configuration, then try again.                                                                                                                          |
| "Goodreads required additional verification (CAPTCHA or 2FA)" | Call `goodreads_login` with `method: "browser"` to complete verification in the browser window.                                                                                                                                             |
| "GOODREADS_EMAIL and GOODREADS_PASSWORD are not configured"   | Set both variables in your MCP server `env` config or in a `.env` file, or call `goodreads_login` with `method: "browser"`.                                                                                                                 |
| "Goodreads did not serve the page"                            | Wait a few minutes and try again. If it continues, call `goodreads_login` with `method: "browser"` to fall back to the browser window and refresh the session.                                                                              |
| "Goodreads is temporarily unavailable"                        | Wait a moment (or for the time shown in the message), then try again. You do not need to sign in again.                                                                                                                                     |
| "Could not open the browser window"                           | Close any other window opened by mcp-goodreads, including one from a second AI app. Check that you have a graphical desktop. On Linux without systemd, also add your `DISPLAY` and `XAUTHORITY` values to the server's `env` configuration. |
| "A Goodreads sign-in window is still open"                    | Finish signing in, or close that window.                                                                                                                                                                                                    |
| "did not have the expected book data"                         | Check your library on goodreads.com. If it has books, Goodreads may have changed its pages.                                                                                                                                                 |
| "Goodreads did not confirm the change"                        | The change may already have been applied. Check the book on Goodreads before trying again.                                                                                                                                                  |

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
