# How the keys work

A short description of the scheme, written so it can be reviewed. Code: `public/js/crypto.js` and `public/js/mesh.js`.

## Generation 0: the link

A meeting link is `https://host/#ROOMID.SECRET`. `SECRET` is 32 random bytes and never leaves the browser. From it, with HKDF-SHA256 and the room id mixed in:

- a **signalling key** (AES-GCM) that seals every signalling message,
- a **media root**, from which each sender's frame key is derived (`frame|<senderId>`),
- a **safety code** people compare out loud.

Every message is sealed with the room and the sender and recipient ids as associated data, so the relay cannot re-address or replay it elsewhere.

## Later generations: rotation

Anyone holding the link can compute generation 0, so it cannot keep a removed person out. A rotation introduces a secret that the link does not contain.

1. Each member has an ephemeral ECDH P-256 key pair created when they join. The public half is sent inside their sealed state message.
2. The **host** (the earliest member still present) picks a fresh random 32-byte `epochSecret` and a number `n` one higher than the current generation.
3. The host sends, to each remaining member, a message sealed with their pairwise key (ECDH, then HKDF bound to the room and both ids): `{ epoch: n, epochSecret }`.
4. Everyone derives generation `n` keys from `HKDF(linkSecret || epochSecret, info with room id and n)`.

The host rotates on a timer (`keyRotationMinutes`), whenever someone leaves, when it removes someone, and on demand. A removed member is never sent step 3, and is told to leave.

## Not interrupting the call

Receivers install the new key immediately and keep the previous one, trying the newest first. Senders switch to the new key one second later, after every receiver has had time to install it. Frames that fail to authenticate are dropped.

## Newcomers after a rotation

A newcomer holds only the link, so they are on generation 0 while the room is on `n`. They send a sealed "knock" that the room recognises. The host either admits them automatically (room unlocked) or waits for approval (room locked, which removing someone sets). Admission sends the current `epochSecret` over their pairwise channel; the host's public key travels in the same message, sealed with the link key.

## What this does not give you

- No per-message ratchet and no post-compromise recovery inside one generation.
- The host is not authenticated. A member who knows the link and the current generation could pretend to be one.
- No formal proof or audit. For group key agreement at scale, the standard answer is MLS (RFC 9420); this is a smaller scheme that fits a small mesh.
