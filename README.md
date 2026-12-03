# Get-Drive

**Download entire shared folders at full speed, with automatic resume and the same folder structure.**

Get-Drive is a Chrome extension for people who receive large amounts of files through share
links, such as video editors getting hundreds of gigabytes of raw footage from clients. Paste
the link, choose where to save, and Get-Drive downloads everything for you.

## Features

- **Whole folders in one click.** Every subfolder and file is downloaded, with no manual selecting.
- **Same structure on your drive.** Folders are recreated exactly as they appear in the share.
- **Never starts over.** Dropped connections, internet outages, Chrome crashes and PC restarts all resume from where they stopped.
- **Full speed.** Several files download at once, each over multiple connections.
- **External drives.** Save straight to an external hard drive. If the drive is unplugged, the download pauses safely.
- **Skips what you already have.** Files already in the folder are not downloaded again.

## Supported services

| Service | Status |
|---|---|
| Google Drive | ✅ Supported |
| Dropbox | ✅ Supported (beta) |
| OneDrive (personal, Business and SharePoint) | ✅ Supported |
| WeTransfer | ✅ Supported (beta) |
| TeraBox | ✅ Supported (beta), sign-in required |

## Install

Works in Google Chrome on Windows and Mac.

1. Download the latest `get-drive-chrome.zip` and unzip it.
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the unzipped folder.
5. Pin the Get-Drive icon to your toolbar.

## How to use

1. Open the client's share link in Chrome and click the **Get-Drive** icon.
   Get-Drive opens in its own tab and scans the folder.
   You can also right-click a link and choose **Download with Get-Drive**.
2. Check the folder list, file count and total size.
3. Click **Choose folder** and pick where to save, for example a folder for the client on your external drive.
4. Click **Start download**.
5. Leave the Get-Drive tab open until it shows **Completed**. You'll get a notification when it's done.

## Good to know

- **Keep the Get-Drive tab open.** Closing it pauses the download. Your computer won't go to sleep while files are downloading.
- **After a crash or restart,** open Chrome again and Get-Drive continues on its own. If Chrome asks for access to your folder again, click **Resume**, then **Allow**.
- **If the drive is unplugged,** plug it back in and click **Resume**.
- **Public links need no sign-in.** For links shared only with your account, sign in to that service in Chrome first.
- **TeraBox needs a TeraBox account.** Sign in once at terabox.com in Chrome (a free account works). TeraBox slows down downloads on free accounts; Get-Drive can't change that.
- **Password-protected links:** open the link in Chrome, enter the password, then scan again.
- **Google Docs, Sheets and Slides are skipped,** because they aren't downloadable files.
- **Use exFAT for external drives** if you move them between Windows and Mac. FAT32 can't hold files over 4 GB, and a Mac can't write to NTFS drives.
- **On a Mac,** if macOS asks whether Chrome may access a removable volume, click **Allow**. Keep the lid open (or the Mac plugged into a display): closing it puts the Mac to sleep and pauses the download.
- **WeTransfer links expire** after a few days, so start those downloads soon.
- **Private by design.** Files go directly from the cloud service to your computer. Nothing passes through any other server.

---

For developers: see [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).
