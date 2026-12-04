# CLIPFORGE AI — Twitch OAuth VOD build

This build adds a Twitch sign-in button (OAuth authorization-code flow) and processes Twitch VOD URLs using Twitch's official Create Clip From VOD and Get Clips Download APIs. It does **not** scrape Twitch pages or bypass access controls.

## Render environment variables (required)

Create a Twitch application in the Twitch Developer Console and set:

- `TWITCH_CLIENT_ID` — application client ID
- `TWITCH_CLIENT_SECRET` — application client secret (keep secret; never put it in frontend code)
- `TWITCH_REDIRECT_URI` — exact callback URL: `https://YOUR-RENDER-SERVICE.onrender.com/auth/twitch/callback`

In the Twitch application settings, register that exact callback URL as an OAuth Redirect URL. In Render → your service → Environment, add the three variables above, then redeploy. No source-code edits are needed to configure credentials.

## User flow

1. Visitor clicks **Войти через Twitch** and is redirected to Twitch's own authorization page.
2. Twitch redirects back to `/auth/twitch/callback`; the server exchanges the code and stores the access/refresh tokens in the server-side session.
3. Visitor pastes a VOD URL such as `https://www.twitch.tv/videos/123456789` and uploads an optional banner.
4. The backend checks that the signed-in user owns the VOD, creates five 40-second clips at spaced offsets, downloads those clips through Twitch's documented clips-download API, and uses FFmpeg to overlay the banner for five seconds in the middle.

## Access limitations (Twitch API)

- This version intentionally supports VOD URLs (`/videos/ID`), not channel-page URLs or arbitrary live-stream URLs.
- The signed-in Twitch user must own the VOD. The API also supports authorized channel editors; this starter implementation restricts to the logged-in broadcaster to avoid claiming access the app has not verified.
- The OAuth scope requested is `channel:manage:clips`, used by Twitch's Create Clip From VOD and Get Clips Download endpoints.
- Twitch can reject VODs that are unavailable, deleted, restricted, or not accessible to the logged-in user.
- The app creates clips at evenly spaced positions. It is not yet semantic AI highlight detection.

## Deployment notes

- Docker installs FFmpeg (see Dockerfile).
- Render's free filesystem is ephemeral and free instances can sleep. For a public paid service, add persistent storage and a database-backed session/job store before launch.
- This starter uses in-memory sessions and job status; a restart logs users out and clears active job state.
- Protect this service with rate limits, file retention cleanup, and a persistent job queue before accepting public traffic.
