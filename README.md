# Fuel Log

A fuel and charging tracker for a plug-in hybrid. It installs on your phone's home screen and works offline. Photograph a receipt and Claude reads it using your own API key.

## 1. Put it online (free, about 5 minutes) with GitHub Pages

1. Sign in at github.com, or create a free account.
2. Click **New repository**. Name it `fuel-log` and set it to **Public**. Free Pages hosting needs a public repo, but none of your data is ever stored there.
3. On the new repo page, click **uploading an existing file**. Drag in **every file in this folder**. There are no subfolders. Then click **Commit changes**.
4. Go to **Settings → Pages**. Under *Branch*, choose `main` and `/ (root)`, then click **Save**.
5. After a minute, your app is at `https://YOUR-USERNAME.github.io/fuel-log/`.

On your own server instead: copy the folder to any HTTPS web root. It's plain static files with no backend.

## 2. Install it on your phone

- **Android (Chrome):** open the address, tap ⋮, then **Add to Home screen** (or **Install app**).
- **iPhone (Safari):** open the address, tap Share, then **Add to Home Screen**.

## 3. Add your Claude API key

1. Go to platform.claude.com → **API keys** and create a key.
2. Under **Billing**, add a few euros of credit and set a low monthly spend limit, such as €2.
3. In the app, open ⚙ **Settings**, paste the key, then tap **Save key** and **Test key**.

The key is stored only on your phone and sent only to Anthropic's API. A receipt costs under 1 cent with Sonnet 5.5, and less with Haiku 5.5.

## Using it

- **Red button → Scan receipt:** pick a receipt photo. To get the km read too, select a dashboard photo at the same time. Check the numbers, then tap **Save**.
- **Enter by hand:** works without signal.
- **Log the odometer and tick "Filled to full"** when you fill up. Averages need two full tanks with km.
- **Back up** (Settings) every month or two: it hands a backup file to your phone's share sheet, where you can save it to Google Drive. **Restore from file** brings it back on a new phone.

## Updating the app later

Upload the changed files to the repo again. In `sw.js`, also raise the number in `fuellog-v3` (and so on) so phones fetch the new version. Open the app twice to see the update.
