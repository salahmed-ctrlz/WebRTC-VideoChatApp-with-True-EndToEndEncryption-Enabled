# Fragment

**Meetings the server can't listen to.**


[![tests](https://github.com/salahmed-ctrlz/WebRTC-VideoChatApp-with-True-EndToEndEncryption-Enabled/actions/workflows/test.yml/badge.svg)](https://github.com/salahmed-ctrlz/WebRTC-VideoChatApp-with-True-EndToEndEncryption-Enabled/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-2447f5.svg)](LICENSE)
[![deploy to Render](https://img.shields.io/badge/deploy-Render-2447f5.svg)](https://render.com/deploy?repo=https://github.com/salahmed-ctrlz/WebRTC-VideoChatApp-with-True-EndToEndEncryption-Enabled)

**Live demo:** https://fragment-f52q.onrender.com (free tier: it sleeps when idle, so the first load can take up to a minute, and calls across strict networks may need a TURN server, see below)

![Fragment landing page](docs/screenshots/landing.png)

<p>
  <img src="docs/screenshots/people.png" width="49%" alt="Four people in a meeting with the host's People panel" />
  <img src="docs/screenshots/key-details.png" width="49%" alt="Key details: safety code, key picture, generation and fingerprint" />
</p>

Fragment (formerly Private Meet) is a self-hosted, browser-based meeting app. Video, audio, chat and even who is talking are encrypted on your device before they leave it. The server only ever relays sealed blobs it cannot read. There are no accounts, no build step, and the whole backend is one small Node process.

Start a meeting, send the link, talk. Up to six people by default, with screen sharing, chat, a spotlight view, and keys that roll over automatically while the call keeps running.

> Originally built as a Master's thesis project on end-to-end encryption in WebRTC video streaming. Version 2 is a ground-up rewrite. See [The story so far](#the-story-so-far).

## Why it exists

Most "secure" video tools encrypt the connection to the server and then trust the server. This project asks a stricter question: what is the smallest amount of trust a video call can get away with?

The answer here is that the server does one job, introducing browsers to each other, and learns nothing about the conversation while doing it. The secret that protects a meeting never leaves the people holding the link.

## Run it

```bash
npm install
npm start
```

Open http://localhost:3000. Cameras only work on `localhost` or over HTTPS, so put it behind TLS when you deploy (see [Deploying](#deploying)).

With Docker:

```bash
docker build -t fragment .
docker run -p 3000:3000 -e TRUST_PROXY=1 fragment
```

## The story so far

### Where it started (v1)

The thesis version, *Implementation of an End-to-End Encryption Mechanism in WebRTC Video Streaming*, proved the idea works: a 1:1 call, an ECDH key exchange through the Web Crypto API, and AES-GCM applied to media with Insertable Streams. It was built on Express, Socket.IO and JWT, with a hand-wired front end.

It worked, but it was a research prototype:

- The signalling server saw everything it relayed: offers, answers, user names, chat.
- Calls were one-to-one only.
- Key exchange happened over the same server that was supposed to be untrusted, so a malicious server could have swapped keys.
- The server stack was large (Express, Socket.IO, Helmet, JWT, rate limiting middleware) for what it actually did.

### Where it is now (v2)

Version 2 keeps the thesis idea and removes the places where the server could cheat.

| | v1 (thesis prototype) | v2 (this version) |
| --- | --- | --- |
| Participants | 1:1 | Multi-party mesh, up to 6 by default |
| Server | Express, Socket.IO, JWT | One `ws` relay, a single runtime dependency |
| What the server sees | Signalling and metadata in the clear | Opaque sealed messages only |
| Key agreement | ECDH negotiated through the server | Secret lives in the URL fragment, never sent to the server |
| Media encryption | AES-GCM frames | Per-sender AES-GCM frames with authenticated headers, in a worker |
| Verification | None | Safety code and key picture to compare, per-person decryption status |
| Key lifetime | One key for the whole call | Fresh key generations: on a timer, whenever someone leaves, or when the host removes someone |
| Control | None | Host can remove people, lock the room and approve newcomers |
| Features | Video and chat | Screen share, spotlight, active speaker, raise hand, device settings |
| Front end | Single script | Vanilla ES modules, no build step, no CDNs, no external fonts |
| Branding | Hard-coded | Whitelabel through one `brand.json` |
| Deployment | Manual | Dockerfile, Render blueprint, CI |
| Tests | None | Crypto and relay unit tests, plus a real-browser end-to-end test |

## How it works

Every meeting link looks like this:

```
https://meet.example.com/#ROOMID.SECRET
```

The browser sends `ROOMID` to the server so it can group people into a room. `SECRET` sits after the `#`, which browsers never include in a request, so the server never receives it. Everything else is derived from that secret in the browser.

- **Signalling.** Offers, answers, ICE candidates, display names, mute state and chat are sealed with AES-GCM before they leave your device. The relay forwards opaque blobs. Each message is bound to the room and to its sender and recipient, so the server cannot re-address, re-attribute or edit it, and it cannot swap the DTLS fingerprints in an offer to sit in the middle of a call.
- **Media.** Audio and video travel directly between participants. On top of the normal DTLS-SRTP, every encoded frame is encrypted in a worker with a key derived per sender from the room secret. Frames that fail authentication are dropped and never decoded.
- **Safety code.** A short code derived from the secret appears in the lobby and in the room. Read it out to confirm everyone holds the same key.
- **Key rotation.** The link gives everyone generation 0. A host (the earliest member still present) can start a new generation at any time: it makes a fresh random secret and sends it to each remaining member over a private pairwise channel (ECDH), then every key is derived from the link secret mixed with that new secret. Someone who only has the link, or who just left or was removed, cannot derive it. This happens automatically every few minutes (`keyRotationMinutes` in `brand.json`), whenever anyone leaves, and on demand. Calls are not interrupted: receivers learn the new key first and keep the previous one for a moment, and senders switch a second later, once everyone has it.
- **Host controls.** The host can remove a person (the room rotates without them and locks) and approve newcomers while the room is locked. After a rotation a newcomer holding only the link has to be admitted by the host, so a leaked link stops being enough.
- **Key details.** The key panel shows the current generation, the safety code, a picture of the key and a fingerprint. A toggle keeps them on screen during the call.
- **Honest status.** The People panel shows, per participant, whether their frames are actually being decrypted.

### What it does not protect

Being clear about limits is part of the design.

- Anyone with the link can join. Treat it like a password. There are no per-user identities; names are whatever people type.
- The server can see that a room exists, how many connections it has, IP addresses, and message sizes and timing.
- Participants can see each other's IP addresses, as with any peer-to-peer call.
- The host is whoever joined first and is still present, not a verified identity. Anyone who gets the link while the room is unlocked can still join as a normal participant. Lock the room, or remove them, if a link leaks.
- Keys rotate in generations, not as a continuous per-message ratchet. A member who leaves keeps whatever they already saw, but nothing after the rotation.
- You trust whoever serves the JavaScript, as with any web app. That is the reason to self-host it.
- A few bytes at the start of each frame (1 for audio, 3 or 10 for video) stay readable because the RTP packetiser needs them. They are authenticated but not secret.

### Limits

- It is a mesh: every person sends their video to every other person. That is fine for small groups and gets heavy past six or eight. `MAX_PEERS` sets the cap, and bitrate drops automatically as people join.
- Video uses VP8, because the frame encryption keeps the VP8 header bytes readable. Other codecs are not offered.
- It needs encoded transforms (`RTCRtpScriptTransform`): current Chrome and Edge, Firefox 117+, Safari 15.4+. Browsers without them are blocked by default (`requireFrameEncryption` in `brand.json`). Development and testing target Chromium; the others follow the standard API but get less testing.
- Default ICE servers are public STUN only. People behind strict NATs or corporate firewalls need a TURN server (see [TURN](#turn)).

## Make it yours

Everything visible is configured in `brand.json`. Point `BRAND_FILE` at a different file to keep it outside the repo.

```json
{
  "name": "Acme Calls",
  "tagline": "Calls for the Acme team.",
  "logo": "/logo.svg",
  "mark": "#",
  "accent": "#5b5bd6",
  "keyRotationMinutes": 10,
  "theme": "system",
  "links": [{ "label": "Terms", "url": "https://acme.example/terms" }],
  "credit": null,
  "features": {
    "chat": true, "screenShare": true, "raiseHand": true,
    "keyRotation": true, "hostControls": true, "keyDetails": true, "avatars": true
  },
  "requireFrameEncryption": true,
  "strings": { "newMeeting": "Start a call" }
}
```

| Field | Meaning |
| --- | --- |
| `name`, `tagline` | Page title, header and landing headline |
| `logo` | Path or URL of an image. Empty shows the name as a wordmark. Put local files in `public/` |
| `mark` | One or two characters shown after the wordmark in the accent colour, or `null` |
| `keyRotationMinutes` | How often the host rolls the keys on its own. `0` turns the timer off (leave and remove still rotate) |
| `accent` | Hex colour for buttons and highlights. Text on top of it is picked for contrast |
| `theme` | `system`, `light` or `dark` default. Users can still toggle |
| `links` | Footer links |
| `credit` | `{ "text", "url" }` shown bottom right, or `null` to hide it |
| `features` | Turn chat, screen sharing, raise hand, key rotation, host controls, the key details panel and avatars on or off |
| `requireFrameEncryption` | `false` lets unsupported browsers in with transport encryption only; the room shows a warning |
| `strings` | Override any UI text. Keys are in `public/js/strings.js` |

For deeper changes the front end is plain ES modules in `public/`, and the styles are CSS variables at the top of `public/css/app.css`.

## Configuration

Set through environment variables (see `.env.example`):

| Variable | Default | Notes |
| --- | --- | --- |
| `PORT`, `HOST` | `3000`, `0.0.0.0` | |
| `MAX_PEERS` | `6` | People per meeting (2 to 16) |
| `ALLOWED_ORIGINS` | same origin | Comma-separated list for the signalling socket |
| `TRUST_PROXY` | `0` | Set to `1` behind a reverse proxy so client IPs and HTTPS come from `X-Forwarded-*` |
| `ICE_SERVERS` | public STUN | JSON array that replaces the default STUN list |
| `TURN_URLS`, `TURN_SECRET` | none | TURN with short-lived credentials generated per request |
| `BRAND_FILE` | `./brand.json` | |

The server also applies a strict Content-Security-Policy, rate-limits every connection, caps connections per IP and rooms in total, and checks the `Origin` of WebSocket upgrades.

## Deploying

Any host that runs Node and supports WebSockets works. You need HTTPS.

- **Render:** `render.yaml` is included for the free web service tier.
- **Docker behind Caddy:** a two-line Caddyfile gives you automatic certificates.

  ```
  meet.example.com {
    reverse_proxy private-meet:3000
  }
  ```

### TURN

STUN is enough for most home and mobile networks. For the rest, run [coturn](https://github.com/coturn/coturn) with `use-auth-secret` and `static-auth-secret=<secret>`, then set:

```
TURN_URLS=turn:turn.example.com:3478,turns:turn.example.com:5349
TURN_SECRET=<secret>
```

Each browser gets credentials that expire after six hours, so the secret never reaches the client.

## Project layout

```
server/     blind WebSocket relay, static file server, config
public/     the client: ES modules, CSS, no build step
  js/       crypto, frame encryption worker, mesh, signalling, UI
test/       unit tests and the real-browser end-to-end test
brand.json  whitelabel configuration
```

## More documentation

- [docs/KEYS.md](docs/KEYS.md): the key scheme, written so it can be reviewed
- [SECURITY.md](SECURITY.md): threat model, known limits, how to report a vulnerability
- [CONTRIBUTING.md](CONTRIBUTING.md)

## Status

Version 2.0. It works and is tested, but it is a one-person project that has not been independently audited. Treat it accordingly, and read the limits above before using it for anything serious.

## Development

```bash
npm run dev      # restart on change
npm test         # crypto, frame encryption and relay tests, no browser needed
```

`test/e2e.mjs` drives three real Chromium instances through a meeting with a fake camera: media flowing and decrypting, chat, mute, screen share, a wrong-key outsider, leaving, recovery after the signalling connection drops, and a phone-sized layout. It needs Playwright:

```bash
npm i -D playwright && npx playwright install chromium
node test/e2e.mjs
```

## Credits

The original research was carried out by Medkour Salah Eddine and Arab Idris, supervised by Dr. Mechouek Khaoula, at Badji Mokhtar University, Annaba, as part of the Master's thesis *Implementation of an End-to-End Encryption Mechanism in WebRTC Video Streaming*. Version 2 was rewritten by Salah Eddine Medkour ([salaheddinemedkour.me](https://salaheddinemedkour.me)).

## License

MIT. See [LICENSE](LICENSE).
