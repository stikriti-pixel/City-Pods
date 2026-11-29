# Room Visualizer: setup

The Room Visualizer lives at **/visualizer/** on the site. A homeowner picks a room (bathroom, kitchen or living room), uploads a photo, chooses Refresh or Full redesign, a budget, a room size and up to four styles. The site sends the photo to Google's Gemini image model once per style and shows each redesign next to the original with a before/after slider and a ballpark price. The lead form sends the contact details, the original photo and the chosen design to the office.

## How it fits together
- `visualizer/index.html` is the page homeowners see.
- `server.js` replaces the old `serve` command. It serves the site exactly as before and adds:
  - `POST /api/visualize`: sends the photo and design instructions to Gemini (the API key never reaches the browser)
  - `POST /api/lead`: saves the lead and emails it to the office
  - `GET /api/health`: shows whether the engine and email are configured
- Nothing changes in Hostinger's build settings: `npm install`, `npm run build`, `npm start`.

## 1. Get a Google AI API key (about 10 minutes)
1. Go to https://aistudio.google.com and sign in with the Google account City Pods will use for billing.
2. Choose **Get API key**, then **Create API key**.
3. Image generation is billed per image (a few cents each; check Google's current price list). If Google asks you to set up billing for the key's project, follow its prompt.
4. Copy the key. Treat it like a password: never put it in the website code or in GitHub.

## 2. Add the key in Hostinger
In hPanel, open the City Pods Node.js app's settings and find **Environment variables**. Add:

| Name | Value | Required |
|---|---|---|
| `GEMINI_API_KEY` | the key from step 1 | Yes |
| `GEMINI_MODEL` | `gemini-3.1-flash-image` (default). Use `gemini-3-pro-image` for higher quality at a higher price. | No |
| `RENDERS_PER_HOUR` | designs one visitor can create per hour (default 24) | No |
| `RENDERS_PER_DAY` | designs one visitor can create per day (default 60) | No |

Redeploy or restart the app after adding variables.

## 3. Email leads to the office (recommended)
Leads are always saved on the server in `data/leads.jsonl` with their photos in `data/leads/`, but that folder may be wiped when the app is redeployed. To receive every lead by email, add:

| Name | Value |
|---|---|
| `SMTP_HOST` | `smtp.hostinger.com` |
| `SMTP_PORT` | `465` |
| `SMTP_USER` | the mailbox that sends, for example `info@citypodsphilly.com` |
| `SMTP_PASS` | that mailbox's password |
| `LEAD_TO` | where leads go (default `info@citypodsphilly.com`) |

Each email includes the contact details, room, budget, chosen style, ballpark estimate and the before photo and chosen design as attachments.

## 4. Check it
1. Visit `https://citypodsphilly.com/api/health`. You should see `"engine": true` (and `"email": true` if you set up email).
2. Open `https://citypodsphilly.com/visualizer/`, upload a photo and create designs.
3. Send a test lead and confirm the email arrives.

## Things to adjust
- **Pricing:** the ballpark ranges are placeholders. Edit the `PRICE`, `SIZE` and style factors at the top of the script in `visualizer/index.html` so they match the estimators.
- **Styles:** the design instructions for each style live in `STYLES` in `server.js`. The names and swatches on the page are in `STYLES` in `visualizer/index.html`. Keep the ids matched.
- **Free designs before the lead form:** `FREE_IMAGES` in `visualizer/index.html` (default 10). The server limits above still apply.
- **Link from other pages:** `/visualizer/?room=kitchen` or `?room=living` opens with that room selected.

## Costs and limits
- Each style is one image request. Four styles is four requests.
- The per-visitor hourly and daily limits protect against runaway costs. Set a budget alert in Google Cloud billing as well.
- Results are AI concept renderings. The page labels them that way and doesn't promise exact products.
