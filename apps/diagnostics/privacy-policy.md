# Greybots Diagnostics privacy policy

Last updated: December 26, 2026

Greybots Diagnostics is a desktop app for managing and reading robot logs. It's made by FRC Team 973, the Greybots ("we"), an after-school robotics program for high-school students, for the team's own students and mentors.

## In short

- The app is for robot data, not data about people. The only personal details it uses are those needed to sign in.
- Signing in is optional: to a team account, to Google Drive, to both or to neither.
- We don't track you, show ads, or sell or rent anyone's data. The app sends us no analytics or crash reports.
- What the app reads from your Google account goes to your computer, not to us.

## What stays on your computer

Robot logs, reports, notes, settings and the app's own activity log are kept on the computer running the app. They describe the robot: its motors, sensors, code and matches. They aren't meant to contain personal information, so please don't put any in notes or file names.

These files leave the computer only when someone copies, exports or shares them, or turns on a feature below that does.

## Google Drive

You can connect Google Drive to copy robot logs to and from a folder you choose. It's off until you turn it on. Google asks you to allow two permissions:

| Permission | What the app uses it for |
| --- | --- |
| See and download all your Google Drive files (`drive.readonly`) | Finding the folder you choose, listing the folders and files in it, and downloading robot logs from it |
| See, edit, create and delete the specific Drive files you use with this app (`drive.file`) | Uploading robot logs, and creating the folders they go in |

Google has no permission for reading just one existing folder, so the first covers your whole Drive. The app only looks in the folder you choose and the folders inside it, and only downloads robot logs.

The app also reads your Google account's email address, to show which account is signed in. It never sees your Google password.

**Where it's kept.** Downloaded logs are saved on your computer. Your sign-in is forgotten when the app closes, unless you choose to stay signed in. Then your email address and a Google sign-in token are saved on that computer, encrypted.

**Who gets it.** The app talks directly to Google. We don't receive your email address, sign-in token or files from Google. Logs you upload can be seen by anyone who has access to that Drive folder.

**How it's limited.** Greybots Diagnostics' use and transfer to any other app of information received from Google APIs will adhere to the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including the Limited Use requirements. We don't use Google data for advertising or to train AI models.

**How to stop.** Sign out in the app to delete the saved sign-in from that computer. To take away the app's access everywhere, remove it in your [Google account's connections](https://myaccount.google.com/connections). Neither one deletes logs already downloaded or uploaded: delete those from your computer or Drive yourself.

## Team accounts

Team members can sign in with a Greybots account, which our other team apps use too, to share saved views, report templates and automatic reports. For each account we store:

- an email address, and a password that the app doesn't keep
- a name
- a role in each app, such as member or lead
- when the account was created

We use these only to sign people in, decide what they can do, and show who made a shared item. Other members of the team can see that name. Robot logs, reports and notes aren't sent to the team's database.

Accounts and shared items are stored for us by [Supabase](https://supabase.com/privacy). We keep an account until it's no longer needed or its owner asks us to delete it.

## Other connections

- **AI assistants.** You can let an AI assistant on your computer, such as Claude Code or Codex, use the app. It's off until you turn it on. What the assistant reads, which can include logs downloaded from Drive, is sent to the company that runs it, under that company's privacy policy.
- **CTRE's log reader.** If you accept CTRE's license to read its Hoot logs, the app downloads a tool from CTRE. Like any download, this shows CTRE your internet address. No logs are sent.

## Students

The app is for high-school students and the adults who mentor them. It isn't meant for children under 13, and we don't knowingly collect their personal information. A parent or guardian can ask to see, correct or delete what we hold about their student.

## Your choices

To see, correct or delete your account information, email us at the address below. If you ask us to delete it, we'll also take your name off items you shared.

## Changes

If this policy changes, we'll update this page and the date at the top. Earlier versions are in the [page's history](https://github.com/Team973/greybots-apps/commits/main/apps/diagnostics/privacy-policy.md). We'll tell team members before we start using their data in a new way.

## Contact

FRC Team 973, the Greybots: [greybots-diagnostics-app@greybots.com](mailto:greybots-diagnostics-app@greybots.com)
