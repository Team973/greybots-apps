# Log Library and Google Drive setup

Open **Log Library** in Greybots Diagnostics. Click a store name to open its settings. Use **Matches** to select a session or **Files** to select individual logs. Select a local log to open it in Signals.

Each store is checked when it connects, and kept up to date after that. The check mark means a copy was found. A dash means there's no copy there. ⋯ means one is waiting to be copied: point at it, or expand the match, to see why. A question mark means the location could not be checked. The robot uses an approximate match by name and size to avoid downloading files over the robot network. Local, USB and Drive copies with identical SHA-256 hashes share a row. The first time, each local and USB log is read, which can take a while on a large archive. After that only new and changed logs are read, even after a restart: their hashes are kept in `index/hashes.json` (`src/main/log-library/hashes.ts`). For USB that needs a folder chosen in the library. Logs on other drives are read again each launch.

## Stores

- **Local** is always on. Choosing another data directory leaves the old files in place.
- **Robot** is pull only. Pull uses the same on-connect download and date window as Log Import. The library switch pauses automatic downloads. Manual imports remain available.
- **USB** Pull imports new logs from any USB drive that's plugged in, from its `logs` and `GreybotsDiagnostics-logs` folders. Push copies logs to `GreybotsDiagnostics-logs` in the one folder you choose. Push asks for the folder when you turn it on. The choice is remembered: plug the same drive back in, or restart the app, and syncing carries on. Diagnostics knows the drive by a small hidden file it leaves in the chosen folder (`.greybots-diagnostics-usb.json`), so another drive with the same name isn't written to. The hidden `._` files macOS leaves on a stick are ignored.
- **Google Drive** is optional. Sign-in and destination selection leave both automatic directions off. After choosing a folder, try a manual transfer with one selected file first.

**Pull** copies missing logs to this computer. A log that's on both USB and Drive comes from USB, which is quicker, while Drive brings the ones only it has. **Push** copies missing local logs to the chosen destination. The checkboxes control automatic transfers. Selected transfers work independently. Turning a direction on starts copying immediately. New logs are copied as soon as they arrive. While a Drive direction is on, Drive is checked for other people's logs every two minutes. **Rescan** on a store's card checks that store now, and **Rescan all** checks every one. USB, Drive and the robot each work at their own pace, so a slow stick doesn't hold up the others. A log pulled from one store becomes eligible for push to other enabled destinations. Enable automatic directions only if you want the *whole* archive copied, including future logs. Deletions do not propagate. A log deleted here may return from Drive, or when the robot reconnects, but not from a USB drive it already came from. Select it to bring it back.

## What each card says

Each card compares its store with this computer, counting each log once:

- **In sync**: in both places. For the robot that's by name and size.
- **Pending pull** and **pending push**: to be copied, including those being copied now. If they're waiting for something, the card says what.
- **Checking**: not read yet, so it may turn out to be in both.
- **Not on USB**, **not on Google Drive** or **not on this computer**: not being copied, because that direction is off or the log was deleted here.
- **Left on the robot**: older than the days set in Log Import, or never named.
- **Need attention**: these won't copy by themselves. Click it to see each log and why. The usual reason is a different log with the same name, which happens when the robot's clock wasn't set. Both are kept where they are.

While a store is being scanned, its card says so. Google Drive is read a folder at a time, so its card shows which folder it's on. The first scan finds folders as it goes, so that total can grow.

**Last scanned** can be a while ago on USB without being out of date: it's scanned when it's plugged in or something on it changes.

## Different lengths of the same log

A log downloaded while the robot is still writing it is the start of the finished one. Two people can end up with different lengths of the same log, and so can one person who downloads twice. The library keeps the longest (`src/main/log-library/versions.ts`):

- **Push** uploads a log if yours is longer than Drive's, and skips it if Drive already has a longer version. The longer one goes beside the shorter one. Nothing in Drive is replaced or deleted, so Drive's own folder view can show several files with the same name: the largest is the most complete.
- **Pull** takes only the longest version. It replaces a shorter copy on this computer, and that log's reports run again.
- **The table** shows the log once, at its longest. ◐ marks a store that only has a shorter version.

Sharing a name isn't enough. A shorter file counts as an earlier version only if its bytes are the start of the longer one. When the longer copy is only on Drive, the library compares up to 64 KB at the start and end of the shorter one. Before replacing a file on this computer, it checks every byte. Logs that share a name but differ are both kept. They stay separate in the table, and pulling one onto the other reports an error.

The same applies to USB drives, and to files imported by hand.

Drive is only as complete as the longest copy anyone has downloaded.

## A laptop connected to the robot and to Drive

With Robot **Pull** and Drive **Push** on, a laptop with both connections (USB to the robot and Wi-Fi to the internet, for example) passes logs along by itself. Everything new is fetched when the robot connects. After that, each log is fetched within about a minute or two of finishing, then pushed. Fetching waits while the robot is enabled or on a field.

**Recent transfers** shows each fetch from the robot beside the transfers to and from Drive and USB: the files coming in, how far along they are, and how the last one went. If finished logs are waiting because the robot is enabled or on a field, it says so.

The log the robot is writing now is marked **Still being written**, with when it was last fetched. It isn't pushed automatically, so Drive doesn't fill with copies of it. It's pushed once:

- the robot or its code restarts, which starts a new log,
- it stops growing for 2 minutes, or
- the robot has been disconnected for a minute.

After a disconnect, what's pushed is the log as last fetched. Press **Fetch again** (or **Download now** on Log Import) before unplugging to include everything up to then. Otherwise the rest is fetched and pushed the next time the robot connects. You can also select the log and push it at any time.

## Set up Google Drive

1. In **Log Library**, turn on **Google Drive**, then choose **Sign in with Google** and finish in the browser on the same computer. Use a Google account that can open the team's logs folder: a regular Gmail account is fine. If Google says it hasn't verified the app, choose **Advanced**, then **Go to Greybots Diagnostics**.
   Tick **Stay signed in on this computer** to skip this next time.
2. Choose **Configure Google Drive destination**, paste the archive root folder's URL or ID, then **Check and use folder**.
3. Turn on **Pull**, **Push** or both.

Google Drive is off until you turn it on, and the app remembers which. While it's off, Diagnostics never reads the saved sign-in or contacts Google. Signing out turns it off. If authorization expires, sign out and sign in again.

### On a shared laptop

Sign in with the team's **logs-only account**, not your own. It's an ordinary account in the team's Workspace that only has the logs folder shared with it, as an editor. Then the sign-in saved on that laptop can't open anyone's other files. Don't share anything else with that account, or add it to groups that have other folders.

### Where the sign-in is kept

Unless you tick **Stay signed in on this computer**, nowhere: it's gone when Diagnostics closes. Only the chosen folder and the Pull and Push switches are kept, in `drive-folder.json`, and signing in brings them back if that account can open the folder.

If you tick it, Diagnostics saves a Google refresh token in its data folder, encrypted:

- **Windows:** `drive-session.bin`, encrypted for your Windows user with [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage).
- **macOS and Linux:** `drive-session.enc`, encrypted with a random key made on that computer, `drive-session.key`. Only your user can read either file. The system's keyring would be stronger, but it can ask for a password, and on a Mac asks again after updates because the app isn't signed.

The key helps if the sign-in's file gets out by itself. It **doesn't** stop a program running as you, or anyone with a copy of the whole folder, such as a backup: they'd have the key too. They could read everything that account can open in Drive, not only the logs, and change or delete the files Diagnostics uploaded with it. They couldn't reach Gmail, Calendar or the account's password. Google has no permission that covers only one folder, which is why shared laptops use an account that only has the logs.

**Sign out** deletes all of these but doesn't tell Google, since that might sign out other laptops using the same account. If a laptop is lost, remove Diagnostics' access in the [Google account's settings](https://myaccount.google.com/connections). A Workspace admin can also do it for the logs-only account.

## The team's Google client

Released versions have the team's Google client built in, so nobody has to supply one. Someone who manages the team's Google Workspace sets it up once:

1. In the [Google Cloud console](https://console.cloud.google.com/), choose a project that belongs to the team's Workspace organization and enable the [Google Drive API](https://console.cloud.google.com/apis/library/drive.googleapis.com).
2. In **Google Auth Platform**, configure branding and a support email, and set the audience to **External**, since most of the team uses regular Gmail accounts. Then choose **Publish app**, so its status is **In production**: while it's **Testing**, everyone is [signed out after 7 days](https://developers.google.com/identity/protocols/oauth2#expiration). Without Google's verification, people see a warning as they sign in, and only [100 accounts](https://support.google.com/cloud/answer/15549945) can ever use it.
3. In **Data Access**, add `https://www.googleapis.com/auth/drive.readonly` and `https://www.googleapis.com/auth/drive.file`. Read access covers the account's Drive, including existing team logs, though Diagnostics only scans the chosen folder. File access lets it create and rename its own uploads.
4. In **Clients**, create an OAuth client of type **Desktop app** and download its JSON.
5. In the GitHub repository's **Settings → Secrets and variables → Actions**, add a repository secret named `GOOGLE_DESKTOP_CLIENT` with the whole text of that JSON.

To sign in from a build made on your own computer, put the downloaded `client_secret….json` in `apps/diagnostics` before building. Git ignores it. Without a client the app still builds, but **Sign in with Google** says it can't.

Google [doesn't treat a desktop app's client secret as a secret](https://developers.google.com/identity/protocols/oauth2#installed), since anyone can extract it from the app. The [sign-in](https://developers.google.com/identity/protocols/oauth2/native-app) is protected by PKCE and a temporary loopback listener. It's kept out of the public repository so that others don't build apps that use the team's name and quota.

On a Mac or Linux, anyone signed in with an earlier version signs in and chooses the folder once more. The old file is deleted once Drive is on. On Windows they stay signed in with the client they used, until they sign out.

## Transfer safety and limits

Drive downloads can take as long as needed while data keeps arriving. If Drive sends no data for 60 seconds, Diagnostics stops the download. The next attempt starts from the beginning.

Drive downloads and copies to USB stream into a temporary sibling ending in `.partial`, check byte count and SHA-256, sync the file, close it and rename it. Existing import, offload and export paths retain their `.part` convention. They also flush the staged file before rename. Diagnostics attempts to sync the containing directory where supported. Always eject removable drives safely. One pulled out during a copy can keep a leftover `.partial` file, which is ignored and safe to delete. A controller or filesystem may still lose cached writes on sudden removal.

Drive uploads use [resumable sessions](https://developers.google.com/workspace/drive/api/guides/manage-uploads) with sequential chunks up to 8 MiB. The final name appears only after Drive reports the expected size and SHA-256. Failed verification or rename can leave a `.partial` object that the library ignores. Retry starts a new upload. Recovery of unfinished sessions after restarting the app is future work. Drive downloads require a SHA-256 checksum. Choose the **archive root** above `logs/`. A local file under `logs/frc973/2026-11-07/ctre-hoot/` goes into the same folders below that root. Diagnostics reuses existing folders, creates missing ones and restores safe paths under `logs/` on download. Older flat uploads stay in place and count as existing copies by checksum. For those files the app derives a local path from the available metadata.

## Monitoring transfers and choosing upload workers

The top bar shows ⏳ next to **Log Library** during transfers and ✅ after successful completion. A warning means a transfer needs attention. A stop symbol indicates a previous cancellation or interruption. Expand Google Drive and set **Upload workers** to 1–4, even during an upload. Raising the limit starts additional queued files immediately. Lowering it lets active files finish and limits how many start next. Use **Stop upload** if you need to free bandwidth immediately. The setting is saved on this computer and defaults to 1. Both automatic and selected Drive uploads use it. Each worker uploads a different file, keeping that file's chunks in order. Drive downloads and USB copies run one at a time.

Start with one worker on limited Wi-Fi. On a faster link, try two workers with a comparable batch of new logs. Compare the elapsed time and average speed in Recent transfers. The rate covers the whole batch from the first file, excluding inventory scans. Already-present files do not count toward throughput. Extra workers can overlap Drive request delays but share your available upload bandwidth. Reduce the count if you see rate-limit errors.

## Stopping Drive transfers on limited Wi-Fi

Use **Stop upload** or **Stop download** beside the transfer in Log Library to interrupt all active workers and the rest of the batch. This also switches off automatic Push or Pull for that direction. Unchecking the corresponding box has the same effect. Stopping a USB transfer works the same way. Switching off Google Drive stops Drive transfers and keeps your account and direction settings for when you enable it again.

Completed files stay in place. An upload already being finalized may finish or leave a `.partial` file. To continue, repeat the selected transfer or re-enable the automatic direction. The library skips completed copies and starts an unfinished file from the beginning.

## Troubleshooting a stopped transfer

The library shows the current file, stage, acknowledged upload bytes and totals. Counts are for unique log contents. Already present files are skipped. A file-specific error such as a checksum mismatch allows the next file to run. A network, quota or authorization failure stops the batch. It's tried again after 30 seconds, then less often, up to every 10 minutes. To try sooner, select a file and transfer it. Completed files are skipped.

Hover over either log button in Debug or focus it with Tab to compare the two formats. Press Escape to dismiss the explanation.

Look for **UI request** in the library rows to see source and direction switches, manual transfers, refreshes and stops submitted by the user. OK on a request means the app received it. Check subsequent rows for the result. **UI setting saved** records changes made through settings, including Robot Pull, USB Pull and Drive upload workers. These events appear in both formats. They exclude file selections and folder addresses.

Before quitting, choose **View transfer log → Export redacted log** or **Debug → Export redacted log**. One file covers all transfer types from the most recent 5,000 events this session, independent of display filters. Each row includes a timestamp, transfer type, operation and outcome, plus byte counts and timings where available. The export keeps structured library diagnostics and strips paths and free-form messages from other transfer types. Review the file before sharing it. **Show raw local log** reveals the same event stream on disk across launches, including potentially private paths, hostnames and errors. You usually only need the redacted export.

Run `npm test` from `apps/diagnostics` for mocked OAuth and Drive tests plus filesystem failure cases. These tests require no credentials. Real Google consent, shared drive permissions and physical device removal need separate testing.
