# ShareVision

**Send your PC screen and sound to an Android TV over Wi-Fi.** No Chromecast, no Miracast lottery, no cable.

🇧🇷 [Leia em português](LEIA-ME.md)

![PC app](docs/pc.png)

## What it does

- **Native Game mode** (Windows): the screen is captured straight from the GPU and encoded to H.264 by its hardware encoder (NVENC, AMF or Quick Sync); the TV decodes it on its video chip in low-latency mode and draws it directly, no browser in between. FFmpeg is downloaded automatically the first time (~100 MB). Sound goes the same way: raw PCM over its own connection, played by the TV in low-latency mode.

- **Second monitor**: the TV becomes an extra Windows screen (extend, not mirror), to the right of your monitor. Uses the [Virtual Display Driver](https://github.com/VirtualDrivers/Virtual-Display-Driver) (open source, signed), installed by the app in one click. When you stop, the extra screen goes away and windows come back.
- **`sharevision://` links**: `sharevision://toggle`-style control with `alternar`, `transmitir`, `parar` (optional `?tv=TV name`). [DeckFriend](https://github.com/CaioDamascenoLK/deckfriend) has a ready-made button for it.
- **Finds TVs on its own**: open ShareVision on the TV and it shows up on the PC
- **PC sound on the TV**, optionally muting the PC
- **Quality presets**: Game (1080p60, 20 Mbps), Smooth, Sharp (up to 1440p for text), Light (720p), Max (up to 4K60)
- **Controllers paired to the TV become an Xbox controller on the PC** (up to 4, with rumble), so any game works. Needs the ViGEmBus driver once; the app offers to install it.
- **TV remote as a PC mouse**: arrows move (accelerating), OK clicks, hold OK for right click, play/pause controls music
- **Reconnects by itself** if the TV drops
- **Both apps update themselves** from GitHub Releases

![TV app](docs/tv.png)

## Install

**PC (Windows):** download `ShareVision-Setup-x.y.z.exe` from [Releases](https://github.com/CaioDamascenoLK/sharevision/releases). Windows may say "Windows protected your PC" (the app isn't code-signed): **More info → Run anyway**.

**TV (Android TV / Google TV):** install the **Downloader** app from the Play Store, allow it to install unknown apps, and open this address:

```
github.com/CaioDamascenoLK/sharevision/releases/latest/download/ShareVision-TV.apk
```

After that, **update the TV from the PC**: when the TV app is older than the PC app, its card shows an **Update the TV** button. The TV downloads the new version by itself; on Android 12+ later updates install without any prompt. (Pressing OK on the TV's "new version" banner also works.)

For the best result: PC on cable or 5 GHz Wi-Fi, TV on 5 GHz.

**For gaming:** pick the **Game** preset, run the game in **borderless fullscreen** (exclusive fullscreen sometimes captures as black) and pair the controller to the TV (or plug it into the PC, either works).

## On the TV remote

- **Arrows / OK**: mouse and click (hold OK = right click)
- **Play/pause, next, previous**: media keys on the PC
- **Menu** (or green button): scroll mode, where the arrows scroll the page (smooth, accelerating) and OK goes back to the mouse
- **Channel up/down**: scroll
- **Menu or Info**: latency panel
- **Back twice**: stops the stream

## How it works

**Native Game mode:** FFmpeg captures with `ddagrab` (Desktop Duplication) and encodes on the GPU's encoder with a lowest-latency preset (no B-frames, CBR with a ~2-frame buffer). Output is FLV because each tag is exactly one frame, so the PC sends every frame to the TV (TCP port 47813) the moment the encoder emits it. On the TV, `MediaCodec` runs with `KEY_LOW_LATENCY` plus each chip vendor's low-latency keys, rendering into a `SurfaceView` under the page. Controller, mouse and rumble travel over the control connection (TCP 47812), straight between Android and the Windows helper.


1. **Discovery:** the PC broadcasts `{"t":"find"}` over UDP port 47810 and each TV answers with its name, version and screen size. Only the PC asks, so Windows doesn't need a firewall exception.
2. **Signaling:** the PC opens a TCP connection to the TV (port 47812) and they exchange newline-delimited JSON (commands, controller, mouse, stats). The TV is the server, again to stay clear of the PC firewall.

The `.jks` signing key is committed on purpose so CI can sign every version with the same key (Android refuses updates signed with a different one).

## Roadmap

- Open to ideas!

---

Made by [Caio Damasceno de Carvalho](https://github.com/CaioDamascenoLK).
