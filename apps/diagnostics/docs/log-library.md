# Log Library and Google Drive setup

Open **Log Library** in Greybots Diagnostics. Click a store name to open its settings. Use **Matches** to select a session or **Files** to select individual logs. Select a local log to open it in Signals. Refresh the inventory after connecting a device.

The check mark means a copy was found. A dash means the last scan did not find a copy. A question mark means the location could not be checked. The robot uses an approximate match by name and size to avoid downloading files over the robot network. Local, USB and Drive copies with identical SHA-256 hashes share a row. The first inventory reads each local and USB log, so it can take time on a large archive. After that only new and changed logs are read, even after a restart: their hashes are kept in `index/hashes.json` (`src/main/log-library/hashes.ts`). For USB that needs a folder chosen in the library. Logs on other drives are read again each launch.

## Stores

- **Local** is always on. Choosing another data directory leaves the old files in place.
- **Robot** is pull only. Pull uses the same on-connect download and date window as Log Import. The library switch pauses automatic downloads. Manual imports remain available.
- **USB** Pull controls automatic imports from detected drives. Choose a USB root or backup folder for manual exports and periodic sync. Diagnostics looks under `logs` and `GreybotsDiagnostics-logs` and writes under `GreybotsDiagnostics-logs`. Push asks for the folder when you turn it on. The choice is remembered: plug the same drive back in, or restart the app, and syncing carries on. Diagnostics knows the drive by a small hidden file it leaves in the chosen folder (`.greybots-diagnostics-usb.json`), so another drive with the same name isn't written to. The hidden `._` files macOS leaves on a stick are ignored.
- **Google Drive** is optional. Sign-in and destination selection leave both automatic directions off. After choosing a folder, try a manual transfer with one selected file first.

**Pull** copies missing logs to this computer. **Push** copies missing local logs to the chosen destination. The checkboxes control automatic transfers. Selected transfers work independently. Turning on a Drive direction starts syncing immediately. Opening the library reuses a recent inventory. **Refresh** forces a new scan and runs enabled Drive directions. The table keeps its previous rows until the replacement inventory is ready. Drive scans can be reused for 30 seconds within the same account and archive, and uploads invalidate that cache. Periodic checks start 30 seconds after launch and repeat every two minutes while the app is running. A log pulled from one store becomes eligible for push to other enabled destinations. Enable automatic directions only if you want the *whole* archive copied, including future logs. Deletions do not propagate. A deleted copy may return on the next pull.

## Different lengths of the same log

A log downloaded while the robot is still writing it is the start of the finished one. Two people can end up with different lengths of the same log, and so can one person who downloads twice. The library keeps the longest (`src/main/log-library/versions.ts`):

- **Push** uploads a log if yours is longer than Drive's, and skips it if Drive already has a longer version. The longer one goes beside the shorter one. Nothing in Drive is replaced or deleted, so Drive's own folder view can show several files with the same name: the largest is the most complete.
- **Pull** takes only the longest version. It replaces a shorter copy on this computer, and that log's reports run again.
- **The table** shows the log once, at its longest. ◐ marks a store that only has a shorter version.

Sharing a name isn't enough. A shorter file counts as an earlier version only if its bytes are the start of the longer one. When the longer copy is only on Drive, the library compares up to 64 KB at the start and end of the shorter one. Before replacing a file on this computer, it checks every byte. Logs that share a name but differ are both kept. They stay separate in the table, and pulling one onto the other reports an error.

The same applies to copies to and from the USB folder chosen in the library. Automatic imports from a USB drive (Log Import) still leave an existing file alone, whichever is longer.

Drive is only as complete as the longest copy anyone has downloaded.

## A laptop connected to the robot and to Drive

With Robot **Pull** and Drive **Push** on, a laptop with both connections (USB to the robot and Wi-Fi to the internet, for example) passes logs along by itself. Everything new is fetched when the robot connects. After that, each log is fetched within about a minute or two of finishing, then pushed. Fetching waits while the robot is enabled or on a field.

**Recent transfers** shows each fetch from the robot beside the transfers to and from Drive and USB: the files coming in, how far along they are, and how the last one went. If finished logs are waiting because the robot is enabled or on a field, it says so.

The log the robot is writing now is marked **Still being written**, with when it was last fetched. It isn't pushed automatically, so Drive doesn't fill with copies of it. It's pushed once:

- the robot or its code restarts, which starts a new log,
- it stops growing for 2 minutes, or
- the robot has been disconnected for a minute.

After a disconnect, what's pushed is the log as last fetched. Press **Fetch again** (or **Download now** on Log Import) before unplugging to include everything up to then. Otherwise the rest is fetched and pushed the next time the robot connects. You can also select the log and push it at any time.

## Set up a Google Desktop OAuth client

1. In the [Google Cloud console](https://console.cloud.google.com/), choose a team-controlled project and enable the [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com).
2. In **Google Auth Platform**, configure branding, support email and audience. For an external app in testing, add the Google accounts that will try Diagnostics as test users. Each account needs access to the team folder.
3. In **Data Access**, configure `https://www.googleapis.com/auth/drive.readonly` and `https://www.googleapis.com/auth/drive.file`. Read access covers the account's Drive, including existing team logs. Diagnostics scans the selected folder and its subfolders. The app uses file access to create and rename its uploads. Review Google's [restricted scope requirements](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) before broader distribution.
4. In **Clients**, create an OAuth client of type **Desktop app**. Download the JSON and keep it outside the repository. Never paste it into chat or attach it to a PR.
5. In **Log Library → Google Drive → Sign in with Google**, choose that JSON and finish consent in the browser on the same computer. The [desktop flow](https://developers.google.com/identity/protocols/oauth2/native-app) uses PKCE and a temporary loopback listener. No hosted callback is needed.
6. Choose **Configure Google Drive destination**, paste the archive root folder URL or ID, then **Check and use folder**. Start with an empty test folder. Push one small log, check its final name in Drive, and pull it into a second test data directory. Verify the bytes before using the team archive. Check shared drive permissions separately.

Diagnostics checks secure storage for Drive only after Google sign-in or when it finds a saved Drive session. Browsing the library while signed out does not require a Drive Keychain check. The main process uses [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) to remember the client, refresh token, account, folder and choices. Without secure storage, including Linux's basic text backend, the connection lasts only until exit. **Sign out** forgets the local connection. To revoke the app's grant, remove access in your Google account. If authorization expires, sign out and repeat sign-in.

## Transfer safety and limits

Library downloads and USB copies stream into a temporary sibling ending in `.partial`, check byte count and SHA-256, sync the file, close it and rename it. Existing import, offload and export paths retain their `.part` convention. They also flush the staged file before rename. Diagnostics attempts to sync the containing directory where supported. Always eject removable drives safely. A controller or filesystem may still lose cached writes on sudden removal.

Drive uploads use [resumable sessions](https://developers.google.com/workspace/drive/api/guides/manage-uploads) with sequential chunks up to 8 MiB. The final name appears only after Drive reports the expected size and SHA-256. Failed verification or rename can leave a `.partial` object that the library ignores. Retry starts a new upload. Recovery of unfinished sessions after restarting the app is future work. Drive downloads require a SHA-256 checksum. Choose the **archive root** above `logs/`. A local file under `logs/frc973/2026-11-07/ctre-hoot/` goes into the same folders below that root. Diagnostics reuses existing folders, creates missing ones and restores safe paths under `logs/` on download. Older flat uploads stay in place and count as existing copies by checksum. For those files the app derives a local path from the available metadata.

## Monitoring transfers and choosing upload workers

The top bar shows ⏳ next to **Log Library** during transfers and ✅ after successful completion. A warning means a transfer needs attention. A stop symbol indicates a previous cancellation or interruption. Expand Google Drive and set **Upload workers** to 1–4, even during an upload. Raising the limit starts additional queued files immediately. Lowering it lets active files finish and limits how many start next. Use **Stop upload** if you need to free bandwidth immediately. The setting is saved on this computer and defaults to 1. Both automatic and selected Drive uploads use it. Each worker uploads a different file, keeping that file's chunks in order. Drive downloads and library USB copies still run one at a time.

Start with one worker on limited Wi-Fi. On a faster link, try two workers with a comparable batch of new logs. Compare the elapsed time and average speed in Recent transfers. The rate covers the whole batch from the first file, excluding inventory scans. Already-present files do not count toward throughput. Extra workers can overlap Drive request delays but share your available upload bandwidth. Reduce the count if you see rate-limit errors.

## Stopping Drive transfers on limited Wi-Fi

Use **Stop upload** or **Stop download** in Log Library to interrupt all active workers and the rest of the batch. This also switches off automatic Push or Pull for that direction. Unchecking the corresponding box has the same effect. Switching off Google Drive stops Drive transfers and keeps your account and direction settings for when you enable it again.

Completed files stay in place. An upload already being finalized may finish or leave a `.partial` file. To continue, repeat the selected transfer or re-enable the automatic direction. The library skips completed copies and starts an unfinished file from the beginning.

## Troubleshooting a stopped transfer

The library shows the current file, stage, acknowledged upload bytes and totals. Counts are for unique log contents. Already present files are skipped. A file-specific error such as a checksum mismatch allows the next file to run. A network, quota or authorization failure can stop a batch. After correcting the problem, select the files again and repeat the transfer. Completed files will be skipped.

Hover over either log button in Debug or focus it with Tab to compare the two formats. Press Escape to dismiss the explanation.

Look for **UI request** in the library rows to see source and direction switches, manual transfers, refreshes and stops submitted by the user. OK on a request means the app received it. Check subsequent rows for the result. **UI setting saved** records changes made through settings, including Robot Pull, USB Pull and Drive upload workers. These events appear in both formats. They exclude file selections and folder addresses.

Before quitting, choose **View transfer log → Export redacted log** or **Debug → Export redacted log**. One file covers all transfer types from the most recent 5,000 events this session, independent of display filters. Each row includes a timestamp, transfer type, operation and outcome, plus byte counts and timings where available. The export keeps structured library diagnostics and strips paths and free-form messages from other transfer types. Review the file before sharing it. **Show raw local log** reveals the same event stream on disk across launches, including potentially private paths, hostnames and errors. You usually only need the redacted export.

Run `npm test` from `apps/diagnostics` for mocked OAuth and Drive tests plus filesystem failure cases. These tests require no credentials. Real Google consent, shared drive permissions and physical device removal need separate testing.
