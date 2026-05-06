# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm run dev        # Run directly with ts-node (no build step)
npm run build      # Compile TypeScript to dist/
npm run watch      # Watch mode for TypeScript compilation
npm start          # Run compiled JS from dist/
```

Docker:
```bash
cp .env.example .env   # Then set TELEGRAM_BOT_TOKEN
docker-compose up -d
docker-compose logs -f tgtg-bot
docker-compose down
```

## Architecture

Single-file TypeScript bot (`src/tgtg-telegram-bot.ts`) with one class `TGTGTelegramBot` that combines:

1. **Telegram bot** (`node-telegram-bot-api`, polling mode) — handles user commands
2. **TGTG API client** (`axios`) — talks to `apptoogoodtogo.com/api` impersonating an iOS app
3. **Per-user session persistence** — each Telegram `chatId` gets its own `data/session_<chatId>.json` file; sessions hold TGTG credentials, tracked favorites (`Map<itemId, FavoriteStore>`), and notification preferences

**Auth flow:** `/login <email>` → TGTG sends a magic link → user clicks it on PC → `/pin <code>` → bot stores `accessToken` + `refreshToken`. Tokens auto-refresh after 3 hours.

**Polling loop:** `startPolling()` fires `checkAndNotify()` immediately, then on a `setInterval`. For each authenticated session, it calls the TGTG `/discover/v1/feed` endpoint (centered on Paris, 50 km radius), filters for tracked item IDs, compares current stock vs. `lastAvailable`, and sends Telegram messages for new stock, sold-out, and stock-change events. Minimum poll interval is enforced at 60 s.

**Data flow note:** `session.favorites` is a `Map` in memory but serialized as a plain object to JSON (via `Object.fromEntries`) and deserialized back (`new Map(Object.entries(...)`) on load.

## Environment variables

| Variable | Default | Description |
|---|---|---|
| `TELEGRAM_BOT_TOKEN` | — | Required; obtain from @BotFather |
| `POLL_INTERVAL` | `900` | Polling interval in seconds |
| `DATA_DIR` | `./data` | Directory for session JSON files |
