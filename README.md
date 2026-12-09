# ShareVision

**Send your PC screen and sound to an Android TV over Wi-Fi.** No Chromecast, no Miracast lottery, no cable.

🇧🇷 [Leia em português](LEIA-ME.md)

![PC app](docs/pc.png)

## What it does

- **Native Game mode** (Windows): the screen is captured straight from the GPU and encoded to H.264 by its hardware encoder (NVENC, AMF or Quick Sync); the TV decodes it on its video chip in low-latency mode and draws it directly, no browser in between. FFmpeg is downloaded automatically the first time (~100 MB). The **Compatible** engine (WebRTC) is still there for streaming single windows.

- **Finds TVs on its own**: open ShareVision on the TV and it shows up on the PC
- **Whole screen or a single window**, switchable while streaming
- **PC sound on the TV**, optionally muting the PC
- **Low latency**: WebRTC with H.264 encoded by your GPU and decoded by the TV's video chip. The PC app shows the estimated screen-to-screen delay live.
- **Game mode**: 1080p60 tuned for the lowest delay. The TV switches to its own game mode (ALLM), Wi-Fi power saving is turned off on the TV, and video never waits for audio sync.
- **Quality presets**: Smooth (1080p60), Sharp (up to 1440p for text), Light (720p for weak Wi-Fi), Max (up to 4K60)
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
- **Channel up/down**: scroll
- **Menu or Info**: latency panel
- **Back twice**: stops the stream

## How it works

**Native Game mode:** FFmpeg captures with `ddagrab` (Desktop Duplication) and encodes on the GPU's encoder with a lowest-latency preset (no B-frames, CBR with a ~2-frame buffer). Output is FLV because each tag is exactly one frame, so the PC sends every frame to the TV (TCP port 47813) the moment the encoder emits it. On the TV, `MediaCodec` runs with `KEY_LOW_LATENCY` plus each chip vendor's low-latency keys, rendering into a `SurfaceView` under the page. Controller, mouse and rumble travel over the control connection (TCP 47812), straight between Android and the Windows helper.

**Compatible engine:**

1. **Discovery:** the PC broadcasts `{"t":"find"}` over UDP port 47810 and each TV answers with its name, version and screen size. Only the PC asks, so Windows doesn't need a firewall exception.
2. **Signaling:** the PC opens a TCP connection to the TV (port 47812) and they exchange newline-delimited JSON (offer, answer, ICE). The TV is the server, again to stay clear of the PC firewall.
3. **Media:** WebRTC straight between them. The PC prefers H.264 and starts at a high bitrate. The TV asks for zero jitter buffer and stereo Opus. The receiver is a web page inside a native WebView shell (`android/app/src/main/assets`).

The `.jks` signing key is committed on purpose so CI can sign every version with the same key (Android refuses updates signed with a different one).

## Roadmap

- **v0.3**: TV as a second monitor (extend, not mirror), plus a DeckFriend button

---

Made by [Caio Damasceno de Carvalho](https://github.com/CaioDamascenoLK).
