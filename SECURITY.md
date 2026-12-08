# Security

Fragment is a small project by one maintainer. It has **not** had an independent security audit. Read the threat model below before relying on it for anything serious.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Use GitHub's private reporting instead: open the **Security** tab of this repository and choose **Report a vulnerability**. I aim to reply within a week.

## Threat model

**What the server is trusted with:** introducing browsers to each other. Nothing else.

**What the server (or anyone watching the network) can see:** that a room exists, how many connections it has, IP addresses, and the size and timing of messages. The key generation number is visible on each signalling message.

**What it cannot see:** video, audio, chat, display names, connection details (SDP and ICE), and every encryption key. The secret in the link sits after the `#`, which browsers never send.

**What a person who has the link can do:** join, unless the room is locked and the host does not admit them. Treat the link like a password.

**What a person who leaves or is removed keeps:** whatever they already saw. They cannot read anything after the key rotation that follows their departure.

## Known limits

- The host is the earliest member still present, as reported by the relay. It is not a verified identity, and a malicious relay could misreport join order (this can disrupt a meeting; it cannot reveal keys).
- Anyone who gets the link while the room is unlocked can join as a normal participant. Lock the room after a leak.
- Key rotation works in generations, not as a per-message ratchet, and the scheme is custom. It is described in [docs/KEYS.md](docs/KEYS.md) so it can be reviewed.
- You trust whoever serves the JavaScript. Self-host it.
- Participants can see each other's IP addresses (peer-to-peer).
- Mesh topology: small groups only.

Review of [docs/KEYS.md](docs/KEYS.md) and the code in `public/js/crypto.js` and `public/js/mesh.js` is the most useful feedback you can give.
