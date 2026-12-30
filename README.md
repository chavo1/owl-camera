# Owl Camera

A Mac app for watching a Hikvision video recorder (NVR), made because the recorder's own web page needs a Windows plug-in to show video.

It does not use any Hikvision software, and has no dependencies beyond Node.js.

![Owl Camera showing live view, with the calendar on the left and today's clips on the right](docs/screenshot.png)

## What it does

- **Live:** full quality or low bandwidth, sound, digital zoom, full screen, snapshots and recording
- **Playback:** calendar of recorded days, clip list by kind, timeline with zoom, jump to a time, ¼× to 4× speed
- **Downloads:** whole clips or any part of a day, saved as MP4 files that open in QuickTime (picture only, no sound)
- **Camera movement:** pan, tilt, zoom, focus, iris, presets, patrols, light and wiper, for cameras that support them
- **Alerts:** motion and other alarms as the recorder reports them
- **Pictures:** browse the pictures stored on the recorder
- **Configuration:** picture, motion detection, video quality, clock and restart

Not included: two-way talk, user accounts, network settings, recording schedules and disk formatting. Use the recorder's own page for those.

## Start

You need a Mac with [Node.js](https://nodejs.org) 20 or later.

```bash
git clone https://github.com/chavo1/owl-camera.git
cd owl-camera
npm install
npm start
```

`npm install` is only needed the first time. It finishes at once, because the app uses no npm modules.

Your browser opens http://localhost:8110. Enter the recorder's address (for example `192.168.1.64`) and the username and password you use on the recorder's own page.

Use a current version of Chrome or Safari. Press Ctrl+C in the terminal to stop. If port 8110 is taken, use another one: `PORT=8200 npm start`.

## Install as a Mac app

This gives you an app with its own window, which can remember your login in the Keychain. It needs macOS 13.3 or later, Node.js, and Apple's command line tools (`xcode-select --install`).

```bash
npm run build
```

Then move `build/Owl Camera.app` to your Applications folder. macOS asks once for permission to reach devices on your network.

## Delete the Mac app

1. Quit Owl Camera.
2. In your Applications folder, drag **Owl Camera** to the Trash.
3. To remove its settings and saved login as well, run:

```bash
rm -rf ~/Library/"Application Support"/"Owl Camera" ~/Library/WebKit/local.owl-camera
defaults delete local.owl-camera
security delete-generic-password -s "Owl Camera"
```

If the last two commands say that nothing was found, there was nothing to remove.

Your snapshots, recordings and downloads stay in `Movies/Owl Camera`. Delete that folder too if you no longer want them. Nothing on the recorder is changed.

## How it works

A small local server (`server.mjs`) talks to the recorder: video over RTSP, everything else over its HTTP interface (ISAPI). The page (`index.html`) decodes the video with WebCodecs. The Mac app is a window around that page.

Files are saved in `Movies/Owl Camera`.

## Security

- The server listens on this computer only, and refuses requests from other web pages.
- Your login stays in memory. If you tick "Remember", the Mac app stores it in your Keychain.
- A refused login is never retried automatically, so the recorder should not lock you out.
- Video and commands travel unencrypted between this computer and the recorder, so use it on a network you trust, or through a VPN. Do not open the recorder's ports to the internet.

## Testing

`test/fake-recorder.mjs` is a pretend recorder. It covers login, video, playback, downloads, alarms and settings without real hardware.

Recorders differ between models and firmware, so some features may not work on yours. This project is not affiliated with Hikvision.
