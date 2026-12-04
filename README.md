# CLIPFORGE AI — update 2.0

## What this build includes
- New dark responsive interface.
- YouTube reference URL field.
- Direct video-file URL input (no phone upload).
- Optional ad banner URL (image or video).
- Five 40-second vertical 1080x1920 MP4 renders.
- 5-second mid-clip freeze using Shotstack speed tween.
- Banner shown with `contain`/no crop over the freeze.
- Shotstack rich-caption auto transcription and styled captions.
- Status polling and real MP4 download links after render completion.

## Important source limitation
A normal YouTube watch/share URL is not a direct MP4 asset URL. The YouTube embedded player does not expose the original MP4 stream for arbitrary downloading/editing. This project intentionally does not bypass YouTube bot checks, access controls, or download restrictions. To render, provide a direct HTTPS MP4 URL for media you own or are authorized to process. No phone upload is required.

The five clips are evenly spaced 35-second source sections, each extended by a 5-second freeze to make a 40-second output. This is automatic segmentation, not AI semantic highlight detection.

## Deploy on Render
1. Upload/replace repository files with the contents of this ZIP.
2. In Render, open the existing Web Service → Environment.
3. Add `SHOTSTACK_API_KEY` from your Shotstack dashboard.
4. Set `SHOTSTACK_ENV` to `stage` for sandbox tests, or `production` for paid production renders.
5. Set `APP_BASE_URL` to your Render service URL (reserved for future callback support).
6. Redeploy.

Shotstack uses API keys in the `x-api-key` header. Keep the key only in Render Environment; never put it in `index.html` or GitHub.

## Costs
Shotstack sandbox output may contain a watermark. Production renders consume credits according to the Shotstack plan. Render free services may sleep when idle.

## Files
- `server.js` — API and Shotstack integration
- `public/index.html` — website UI
- `package.json` — dependencies
- `render.yaml` — Render service blueprint
- 
