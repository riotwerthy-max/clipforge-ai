# CLIPFORGE AI — Twitch VOD version

## What it does
- Twitch OAuth login.
- Accepts Twitch VOD URLs (`https://www.twitch.tv/videos/ID`).
- Requests five 40-second clips at evenly spaced offsets using Twitch's official Create Clip From VOD API.
- Retrieves authorized clip download URLs via Twitch Get Clips Download API.
- Downloads each clip and renders vertical 1080x1920 MP4 with FFmpeg.
- Optional image/video ad banner uploaded from phone; shown centered and uncropped for 5 seconds over a frozen background.
- Optional automatic speech subtitles using OpenAI Whisper API.

This version does not extract arbitrary Twitch live streams or download VODs without account authorization. The connected Twitch account must be the broadcaster or an authorized channel editor. Twitch API may reject clips if channel settings/permissions do not allow clipping.

## Required setup in Twitch Developer Console
Create an application at https://dev.twitch.tv/console/apps
- OAuth Redirect URL must exactly match your Render URL + `/auth/twitch/callback`
- Category: Website Integration
- Copy Client ID and generate Client Secret.

## Render environment variables
- `TWITCH_CLIENT_ID` — Twitch app client ID
- `TWITCH_CLIENT_SECRET` — Twitch app client secret
- `TWITCH_REDIRECT_URI` — `https://YOUR-SERVICE.onrender.com/auth/twitch/callback`
- `SESSION_SECRET` — random long secret (Render can generate)
- `OPENAI_API_KEY` — optional, enables Whisper captions (billed separately)

Deploy as Docker service (Dockerfile installs FFmpeg). Use a paid Render instance with persistent disk for production; free instances may sleep, have limited disk, and lose local files/restart in-memory jobs. For persistent production, mount disk at `/app/output` and `/app/uploads`.

## Important limitations
- Twitch API Create Clip From VOD is permission-gated; the authenticated user must be the broadcaster or channel editor.
- This is not a general-purpose downloader for any channel's stream.
- API-created clips can take time to appear; download URLs are temporary.
- Five clips are sampled evenly across the VOD, not AI-selected by semantic highlights.
- Subtitle generation is enabled only when OPENAI_API_KEY is configured.
- The current session store and job store are in memory for MVP testing; use a database and secure cookie/session store before public commercial launch.
