<p align="center">
  <img src="apps/web/public/icon.svg" width="80" height="80" alt="" />
</p>

<h1 align="center">t.racks Studio</h1>

<p align="center">
  Every setting of your t.racks DSP 206 and DSP 408, from a phone, a tablet or a computer.
</p>

<p align="center">
  <b>English</b> · <a href="README.fr.md">Français</a> · <a href="README.de.md">Deutsch</a>
</p>

<p align="center">
  <a href="https://github.com/clabeuhtegrite/t.racks-studio/actions/workflows/ci.yml"><img src="https://github.com/clabeuhtegrite/t.racks-studio/actions/workflows/ci.yml/badge.svg" alt="Tests" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022.18-339933.svg" alt="Node.js 22.18 or newer" />
</p>

![The console of a DSP 408: response curves, meters, faders and mutes of every channel](docs/screenshots/en/console.png)

t.racks Studio replaces the *Processor Editor*, the Windows-only software of the **t.racks DSP 206**
(2 inputs, 6 outputs) and **DSP 408** (4 inputs, 8 outputs) loudspeaker processors sold by Thomann.
It runs in the browser of any screen on the network, in English, French or German, and keeps every
menu, dialog and setting of the Windows editor ([where to find each one](docs/parite-logiciel-windows.md),
in French).

The **DSP 204** can also be exposed on the network through the bridge while connected by USB. This
first integration is intentionally [read-only](docs/dsp204.md): identification, presets, live
configuration and meters are visible, but no setting or system command is sent yet.

> [!NOTE]
> t.racks Studio is an independent project, not made or endorsed by Thomann. Every command has been
> checked against the devices’ own firmware, running in an emulator, but not on a real unit yet. If
> you own one, a [hardware test report](https://github.com/clabeuhtegrite/t.racks-studio/issues/new?template=hardware-test.yml)
> helps a lot.

## Features

**Everything the Windows editor does**

- **Overview** (the home page): every connected DSP at a glance, live: levels, volumes, mutes and
  the processing active on each channel, clipping, compressor and limiter at work, and on each
  output the headroom left before its compressor and limiter act, a line each, with their
  thresholds marked on the meter.
- **Console**: volume, mute, polarity and meters of every input and output, response curves of the
  channels. The meters read like the Windows editor’s: green, yellow and red zones, and on each
  output the orange LED that lights while its compressor or limiter acts.
- **Channels**: parametric EQ (8 bands per input, 9 per output, 9 filter types) on a touch curve,
  high-pass and low-pass filters (20 slopes: Butterworth, Bessel, Linkwitz-Riley), delay, gate
  (inputs), compressor and limiter (outputs), routing and input mix, 31-band graphic EQ (inputs).
- **All the channels side by side**: graphic EQ, dynamics, delays and routing matrix.
- **Presets**: recall and store the 20 user memories and the F00 factory preset, `.prs` presets and
  `.unt` full backups compatible with the Windows editor, factory reset.
- **Device**: channel links, channel copy, channel names, password lock, power-on limit (PTS),
  device ID and IP address, test generator (pink and white noise, 31 sine tones).
- **Tools**: RS-232 command codes with a frame generator, a bounded/pauseable frame-audit console
  with raw command/data export and meter-poll filtering, and a message log.

**And more**

- Several DSPs at once, and any number of screens kept in sync live.
- Access codes: administrator (every setting) and operator (volumes, mutes and preset recall only).
- Undo and redo.
- A library shared by every screen: presets, backups and scenes recalled in one tap without using a
  device memory, with notes.
- One-tap “mute the outputs”, delay alignment from distances, 2- and 3-way crossover assistant,
  delay and wavelength calculators.
- Printable settings sheet (or PDF).
- On a computer every page fits the screen, with nothing to scroll (from 1101 × 600 up to wide
  screens); on a phone or a tablet it reads from top to bottom.
- Light and dark themes, app installable on phones and tablets (over HTTPS).
- Automatic gain for vinyl DJ sets: the bridge gently evens out the level from one record to the
  next (target, tolerance, limits), judging each record on its loud parts, waiting out breakdowns
  and never pushing into a limiter; it was tuned by replaying 69 hours of real vinyl sets ([report,
  in French](docs/gain-auto-sets-reels.md)). A full-screen DJ screen says when to touch the mixer
  gain and pauses the automatic gain for 5 minutes (scratching, a microphone); the summary of the
  night is kept across restarts, with the count of writes to the DSP’s memory.
- **Proxy mode** for a DSP that is already installed and set up: t.racks Studio reads everything it
  holds, its 20 presets included, without changing the sound (the presets are read from its memory,
  never recalled), keeps that "state found" in the library, takes over the changes made elsewhere
  (Windows software, another link) and reconnects by itself after a link loss or a restart of the
  bridge: it controls the DSP for good, automatic gain included. One button puts the state found
  back.
- **Phone and tablet companion**: a QR code shown on the computer opens, on a phone or a tablet of
  the same network, the **Remote** screen (volumes, mutes, presets and automatic gain with big
  buttons) or the full app.
- Runs on a Raspberry Pi wired to the venue network.

![The overview: levels, volumes, mutes and active processing of every channel, with the compressor and limiter at work](docs/screenshots/en/overview.png)

![A channel in the light theme: signal chain, parametric EQ and crossover of an output](docs/screenshots/en/channel.png)

<p align="center">
  <img src="docs/screenshots/en/phone.png" width="760" alt="On a phone: the console, the overview and the parametric EQ of an input" />
</p>

## Getting started

You need [Node.js](https://nodejs.org) 22.18 or newer, on Windows, macOS or Linux. Then, in a
terminal:

```sh
git clone https://github.com/clabeuhtegrite/t.racks-studio.git
cd t.racks-studio
npm install
npm run build
npm start
```

`npm start` runs the **bridge**, a small program that talks to the DSPs and serves the interface on
**http://127.0.0.1:8080 only**. The safe default is local and does not open a LAN listener.

LAN access is an explicit deployment mode. Choose one exact interface address; wildcard binds are
rejected. The sole exception is the isolated public Docker demo, which binds inside its container
but can reach only loopback firmware emulators and synthetic demo devices. The bridge then requires
a trusted certificate/key pair plus distinct administrator and operator secrets of at least 12
printable characters. Until certificate onboarding is automated,
keep the bridge on loopback unless you administer the TLS and client trust yourself.

The bridge prints **bridge not started** and exits without replacing anything when the selected
port is already occupied. Close the other listener or choose a different `--port`; refreshing the
browser cannot start a bridge that failed this preflight.

Then add your DSPs once, on the **Connection** screen. t.racks Studio remembers them: you connect to
them and disconnect from them on that screen.

| | |
|---|---|
| **Demo** | a virtual DSP 206 or DSP 408, to try everything without hardware |
| **Ethernet** | searches the network, or takes the IP address of the DSP (192.168.1.101 out of the box) |
| **USB** | a DSP plugged into the computer that runs the bridge |
| **RS&#8209;232 / RS&#8209;485** | through a serial adapter (`COM3` on Windows, `/dev/ttyUSB0` on Linux); DSPs sharing an RS-485 bus are told apart by their ID |

For a DSP that is already set up and in use, leave the **Proxy mode** box ticked when you add it:
t.racks Studio takes its settings over as they are, without sending it anything, and the **Proxy
mode** page shows what it found. The QR code button of the top bar opens t.racks Studio on a phone
or a tablet.

### Options

`npm start -- --help` lists them all. The main ones:

| Option | |
|---|---|
| `--host address` | exact listening address; `127.0.0.1` by default; wildcard addresses are rejected outside the public sandbox demo |
| `--pin code` | administrator code for loopback use; command-line credentials are rejected in LAN mode |
| `--operator-pin code` | distinct operator code for loopback use |
| `--port n` | HTTP port, 8080 by default |
| `--data folder` | remembered devices and library, `~/.dsp-studio` by default |
| `--cert file --key file` | HTTPS, for the installable app, and for USB or serial in the browser of another computer |
| `--allow-origin url` | one exact extra HTTPS origin; wildcards are rejected |
| `--read-only` | blocks device, bridge-state and library changes even for an administrator |

For LAN mode, inject `DSP_STUDIO_PIN` and `DSP_STUDIO_OPERATOR_PIN` through the service manager or
another protected environment source. Do not put either secret in command-line arguments. Both must
be distinct printable values of 12–128 characters.

### Linux and USB

To open a DSP on USB without being root, install the udev rule, then unplug the DSP and plug it in
again. Serial adapters need your user in the `dialout` group.

```sh
sudo cp deploy/raspberry-pi/60-t.racks-dsp.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules
sudo usermod -aG dialout "$USER"   # serial adapters; takes effect at the next login
```

### Without the bridge

The built interface (`apps/web/dist`) also works on its own, from any web server. Chrome and Edge
then drive a DSP plugged into the computer over USB or serial by themselves (WebHID, Web Serial):
this is the **browser mode** of the Connection screen. Ethernet always needs the bridge, since a
browser cannot open a TCP connection.

## On a Raspberry Pi

For a permanent setup, a Raspberry Pi wired to the venue network runs t.racks Studio for every
screen, and starts it by itself when it is switched on. On Raspberry Pi OS Lite:

```sh
curl -fsSL https://raw.githubusercontent.com/clabeuhtegrite/t.racks-studio/main/deploy/raspberry-pi/install.sh | sudo bash
```

Then open http://tracks-studio.local/. The [Raspberry Pi guide](docs/raspberry-pi.md) covers the
card, the options, a fixed address and the access codes.

## A demo instance

To let anyone try t.racks Studio without a DSP, the Docker image runs a demo instance: the DSP 206
and DSP 408 firmware in the emulator and a demo DSP, open to anyone without giving access to the
network of the server, and back to its starting state by itself:

```sh
docker run -d -p 8080:8080 -v tracks-demo:/data ghcr.io/clabeuhtegrite/t.racks-studio:main demo
```

The [demo guide](docs/demo.md) covers Docker Compose, Kubernetes, reverse proxies and the settings.

## Security

Without codes, the bridge starts on loopback only. A LAN listener fails before binding unless it has
TLS and two strong, distinct roles. WebSocket Origin and Host headers are matched independently
against the configured endpoints; wildcard and missing browser origins are rejected on LAN. The
container demo is the only wildcard exception: it requires exact same-origin Host/Origin headers,
hides stale physical records and refuses their add, probe, connect, remove and control paths. Each
demo bridge child also needs a fresh one-use 256-bit capability tied to its newly recreated private
data directory; the marker is atomically claimed and deleted before authority is issued, so two
starters cannot reuse it. `--sandbox` by itself never relaxes LAN preflight. Public health is redacted. Raw
frames, port paths and library data require administrator access.

WebSocket admission is limited globally, per source address and by handshake rate. Each client also
has bounded queued-message and byte budgets. Disconnecting cancels an active device-ID probe and
closes its transport. Under outbound pressure, only telemetry is coalesced; an RPC result that can
no longer be delivered terminates the connection so the caller observes failure rather than a
silently missing reply. Handshake rate state uses one fixed counter per address in a strictly capped
LRU map, so rejected bursts and fresh-source floods cannot grow retained memory. Probe counts are strict integers from 1 through 250 and have an overall
deadline on both bridge and browser transports.

The bridge replaces each supplied access code with a separately salted, per-start scrypt derivation
and verifies attempts with constant-time digest comparison. Attempts are serialized per source
address, while an anonymous viewer hello performs no password derivation. The browser keeps a successful code only
in the live page memory; it is never written to local storage, so a refresh may ask for it again.
Viewer and operator snapshots expose only the system device ID and IP address, never raw system
memory or password-bearing fields. Browser-visible device identities are persisted random IDs, not
transport-derived keys; USB/serial paths, path-bearing labels and transport errors stay admin-only,
and old path-bearing `lastDevice` preferences are erased on load. Browser-local WebHID and Web Serial
devices use the same persisted opaque identity scheme; their transport keys remain internal.

`--read-only` adds a server-wide guard, and a DSP whose model capability is read-only inherits the
same device-write guard even without that switch. It also suspends automatic gain, proxy relay and
bridge-state persistence for that run without creating, migrating or flushing data files; the web
client shows the bridge-wide immutable state, removes every write control and no longer suggests
that an operator PIN could unlock it. Whole-unit and all-preset downloads are blocked in read-only
mode because affected firmware performs them by recalling presets. Automated certificate generation
and cookie-based LAN sessions remain future hardening work.

## Tested on the real firmware

The firmware of the DSPs runs, instruction by instruction, in an emulator that comes with the
project ([emulator/](emulator/README.md), in French), and the conformance tests check t.racks
Studio against it. The firmware belongs to Thomann: the emulator downloads it from Thomann’s
website to your computer, and it is never included in this repository.

## Documentation

Mostly in French for now:

- [Windows editor parity](docs/parite-logiciel-windows.md): every function of the Windows editor,
  and where it is in t.racks Studio.
- [Hardware tests](docs/essais-materiel.md): what to check on a real unit, and how to record the
  frames when something differs.
- [Architecture](docs/architecture.md) and [protocol of the DSPs](docs/protocole.md).
- [Firmware emulator](emulator/README.md).
- [Raspberry Pi](docs/raspberry-pi.md), in English and [in French](docs/raspberry-pi.fr.md).
- [Demo instance](docs/demo.md), in English and [in French](docs/demo.fr.md).

## Development

```sh
npm test                      # unit tests: protocol, firmware conformance, bridge, translations
npm run typecheck
npm run dev:bridge            # a bridge with its own data (.dev/), then in another terminal:
npm run dev                   # the interface with hot reload, on http://localhost:5173
node apps/web/e2e/flows.cjs   # 62 end-to-end checks in a browser (Playwright, bridge running)
```

| Folder | |
|---|---|
| `packages/protocol` | frames, settings, commands, presets, `.prs` and `.unt` files, virtual DSP (TypeScript, no dependency) |
| `packages/i18n` | translations, shared by the interface and the bridge |
| `apps/bridge` | the bridge: USB, Ethernet, serial, discovery, web and WebSocket server, library |
| `apps/web` | the interface (React) |
| `emulator` | firmware emulator (Python) and its tests |
| `deploy/raspberry-pi` | install script and service for a Raspberry Pi |
| `deploy/demo` | demo instance: launcher, Docker Compose and Kubernetes files |
| `deploy/docker` | entry point of the Docker image (`Dockerfile` at the root) |

### Translations

The interface is written in French, and each French text is the key of its translation in
[`en.json`](packages/i18n/src/en.json) and [`de.json`](packages/i18n/src/de.json). `npm run i18n`
lists the texts left to translate, and the tests check that every translation keeps the
placeholders (`{0}`, `{1}`…) of its text. Corrections are welcome; to add a language, see
[`packages/i18n/src/index.ts`](packages/i18n/src/index.ts).

### Contributing

Issues and pull requests are welcome, in English, French or German. Before a pull request, run
`npm run typecheck` and `npm test`. The end-to-end checks use virtual DSPs; never point them at a
DSP in use, since they change its presets and its lock.

## Credits

Other enthusiasts first described the protocol, and their work was the starting point:
[dxtrzlb/z3r0-dsp206](https://github.com/dxtrzlb/z3r0-dsp206),
[gr4per/dsp206](https://github.com/gr4per/dsp206),
[FlexiFlizz/t.racks-DSP-control](https://github.com/FlexiFlizz/t.racks-DSP-control),
[Aeternitaas/dsp-408-ui](https://github.com/Aeternitaas/dsp-408-ui) and
[DoctorRemoteControl/dsp408-protocol](https://github.com/DoctorRemoteControl/dsp408-protocol). No
code was taken from them: everything was written again and checked against the firmware.

## License

[MIT](LICENSE). t.racks Studio is not developed, supported or endorsed by Thomann. “the t.racks” is
a trademark of Thomann. The firmware of the devices is not part of this project.
