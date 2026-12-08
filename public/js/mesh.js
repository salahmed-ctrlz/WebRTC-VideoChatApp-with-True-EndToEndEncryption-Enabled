import { cleanAvatar } from './avatar.js';
import { deriveSenderKey, open, seal, deriveEpochKeys, newEpochSecret, newPairKeys, derivePairKey, isPub, unb64u } from './crypto.js';

export const e2eeSupported = typeof RTCRtpScriptTransform !== 'undefined' && typeof Worker !== 'undefined';

const MAX_NAME = 40;
const MAX_CHAT = 2000;
const SWITCH_DELAY_MS = 1000;

// Strip control and bidirectional-override characters so names can't spoof or reorder text.
const clean = (v, max) =>
  typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max) : '';

/**
 * Full mesh of RTCPeerConnections. Every signalling message (offers, answers, ICE candidates,
 * names, status, chat) is sealed with the room key before it reaches the relay, and every encoded
 * media frame is encrypted with a per-sender key by a worker (see e2ee-worker.js).
 *
 * Events: 'peer' (a peer's info, streams or connection changed), 'peer-joined', 'peer-left',
 * 'chat', 'hand'.
 */
export class Mesh extends EventTarget {
  peers = new Map();
  camStream = new MediaStream();
  screenStream = null;
  state = { name: '', audio: false, video: false, hand: false, cam: null, screen: null, e2ee: false };

  #sig;
  #roomId;
  #secret = '';
  #rotation = false;
  #rotateOnLeave = true;
  #rotateEveryMs = 0;
  #rotateTimer = null;
  #epoch = 0;
  #epochKeys = new Map(); // epoch -> { signalKey, mediaRoot, safetyCode, fingerprint }
  #epochSecrets = new Map();
  #locked = false;
  #order = []; // join order; the earliest member still present is the host
  #pair = null;
  #waitingEmitted = false;
  #keys;
  #iceServers;
  #selfId = '';
  #selfKey = null;
  #worker = null;
  #destroyed = false;

  constructor({ signaling, roomId, keys, secret, rotation = true, rotateOnLeave = true, rotateEveryMinutes = 0, iceServers, selfId, name, useFrameEncryption }) {
    super();
    this.#sig = signaling;
    this.#roomId = roomId;
    this.#keys = keys;
    this.#secret = secret || '';
    this.#rotation = !!(rotation && secret);
    this.#rotateOnLeave = rotateOnLeave;
    this.#rotateEveryMs = Math.max(0, rotateEveryMinutes) * 60_000;
    this.#epochKeys.set(0, keys);
    this.#iceServers = iceServers;
    this.#selfId = selfId;
    this.state.name = name;
    this.state.cam = this.camStream.id;
    this.state.e2ee = useFrameEncryption;
    this.state.pub = null;
    this.ready = (async () => {
      if (useFrameEncryption) this.#selfKey = await deriveSenderKey(keys.mediaRoot, selfId);
      if (this.#rotation) {
        this.#pair = await newPairKeys();
        this.state.pub = this.#pair.pub;
      }
    })();
    if (useFrameEncryption) {
      this.#worker = new Worker(new URL('./e2ee-worker.js', import.meta.url), { type: 'module' });
      this.#worker.onmessage = ({ data }) => this.#onWorker(data);
      this.#worker.onerror = (e) => console.error('e2ee worker error', e.message);
    }
  }

  get selfId() {
    return this.#selfId;
  }

  get frameEncryption() {
    return !!this.#worker;
  }

  /** Key generation. 0 is the one derived from the link; every rotation adds one. */
  get epoch() {
    return this.#epoch;
  }

  get rotationEnabled() {
    return this.#rotation;
  }

  get locked() {
    return this.#locked;
  }

  /** The earliest member still in the room. Hosts rotate keys, remove people and admit newcomers. */
  get isHost() {
    return this.#order[0] === this.#selfId;
  }

  get hostId() {
    return this.#order[0] || '';
  }

  get safetyCode() {
    return this.#epochKeys.get(this.#epoch).safetyCode;
  }

  get fingerprint() {
    return this.#epochKeys.get(this.#epoch).fingerprint;
  }

  /** Call once the members who were already present have been added, in the order the server listed them. */
  rosterReady() {
    if (!this.#order.includes(this.#selfId)) this.#order.push(this.#selfId);
    this.#scheduleRotation();
  }

  /** People who hold the link but have not been let in yet. Only meaningful for the host. */
  get knocks() {
    return [...this.peers.values()].filter((p) => p.knock).map((p) => ({ id: p.id, name: p.knock.name }));
  }

  /** Resolves once our own frame key exists. Peers are only built after this. */
  ready = Promise.resolve();

  async init() {
    await this.ready;
  }

  /* ---------- sending ---------- */

  // Sealing is async and a description is much larger than a candidate, so without a queue a
  // candidate can overtake the offer it belongs to. Messages leave strictly in the order queued.
  #outbox = Promise.resolve();

  // Messages are tagged with the key generation that sealed them ("e3.") or "p." for a private
  // pairwise message, so the receiver knows which key to try without guessing.
  #send(to, payload, { pair = false, epoch = this.#epoch } = {}) {
    this.#outbox = this.#outbox
      .then(async () => {
        if (this.#destroyed) return;
        const data = await this.#sealFor(to, payload, { pair, epoch });
        if (data) this.#sig.send(to, data);
      })
      .catch((e) => console.warn('send failed', e));
    return this.#outbox;
  }

  async #sealFor(to, payload, { pair, epoch }) {
    if (pair) {
      const key = await this.#pairKey(this.peers.get(to));
      return key ? `p.${await seal(key, payload, this.#roomId, this.#selfId, to)}` : null;
    }
    const n = pair ? 0 : Math.min(epoch, this.#epoch);
    return `e${n}.${await seal(this.#epochKeys.get(n).signalKey, payload, this.#roomId, this.#selfId, to)}`;
  }

  async #pairKey(peer) {
    if (!peer || !this.#pair || !isPub(peer.pub)) return null;
    peer.pairKey ||= await derivePairKey(this.#pair.priv, peer.pub, this.#roomId, this.#selfId, peer.id);
    return peer.pairKey;
  }

  #emit(type, detail) {
    if (!this.#destroyed) this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  setState(patch) {
    Object.assign(this.state, patch);
    this.#send('*', { k: 'state', s: this.state });
  }

  sendChat(text) {
    const msg = { k: 'chat', text: String(text).slice(0, MAX_CHAT), ts: Date.now() };
    this.#send('*', msg);
    return msg;
  }

  /* ---------- peers ---------- */

  /**
   * `initiator` is true for peers that were already in the room when we arrived (and for
   * newcomers we are told about): exactly one side makes the first offer, so the initial
   * connection never involves two offers colliding. Perfect negotiation still covers later changes.
   */
  addPeer(id, { initiator = false } = {}) {
    if (id === this.#selfId) return null;
    const existing = this.peers.get(id);
    if (existing) return existing;
    const peer = {
      id,
      initiator,
      polite: this.#selfId > id, // exactly one side of each pair is polite
      making: false,
      ignore: false,
      pc: null,
      key: null,
      info: { name: '', audio: true, video: true, hand: false, cam: null, screen: null, e2ee: true, av: null },
      streams: new Map(),
      senders: { cam: {}, screen: [] },
      conn: 'connecting',
      crypto: { decrypted: 0, dropped: 0, byStream: {} },
      queue: Promise.resolve(),
      pub: null,
      pairKey: null,
      keys: [],
      // Once the room has rotated, a newcomer is not built until they prove they hold the current key.
      admitted: this.#epoch === 0,
      knock: null,
    };
    this.peers.set(id, peer);
    if (!this.#order.includes(id)) this.#order.push(id);
    peer.queue = (async () => {
      await this.ready;
      if (this.#worker) {
        peer.key = await deriveSenderKey(this.#epochKeys.get(this.#epoch).mediaRoot, id);
        peer.keys = [peer.key];
      }
      if (this.#destroyed || this.peers.get(id) !== peer) return;
      if (peer.admitted) this.#build(peer);
    })().catch((e) => console.warn('peer setup failed', e));
    return peer;
  }

  removePeer(id, { silent = false } = {}) {
    const peer = this.peers.get(id);
    if (!peer) return;
    this.peers.delete(id);
    this.#order = this.#order.filter((x) => x !== id);
    clearTimeout(peer.fallback);
    try {
      peer.pc?.close();
    } catch {
      /* already closed */
    }
    this.#applyBitrates();
    this.dispatchEvent(new CustomEvent('peer-left', { detail: { id, name: peer.info.name } }));
    // Someone who knew the key just left: roll to a fresh one that they never receive.
    if (!silent && peer.admitted && peer.info.name && this.#rotation && this.#rotateOnLeave && this.isHost && this.peers.size) {
      this.rotate({ reason: 'left' });
    }
  }

  #build(peer) {
    const pc = new RTCPeerConnection({ iceServers: this.#iceServers, bundlePolicy: 'max-bundle' });
    peer.pc = pc;

    pc.onicecandidate = ({ candidate }) => {
      if (candidate) this.#send(peer.id, { k: 'ice', c: candidate.toJSON() });
    };

    pc.onnegotiationneeded = () => {
      if (!peer.initiator && !pc.remoteDescription) return; // wait for their first offer
      this.#negotiate(peer);
    };
    if (!peer.initiator) {
      // Safety net: if the other side never offers, do it ourselves.
      peer.fallback = setTimeout(() => {
        if (this.peers.get(peer.id) === peer && !pc.remoteDescription && pc.signalingState === 'stable') {
          peer.initiator = true;
          this.#negotiate(peer);
        }
      }, 6000);
    }

    pc.ontrack = ({ track, receiver, streams }) => {
      this.#decryptWith(peer, receiver);
      const stream = streams[0] || new MediaStream([track]);
      peer.streams.set(stream.id, stream);
      stream.addEventListener('removetrack', () => {
        if (!stream.getTracks().length) {
          peer.streams.delete(stream.id);
          this.#changed(peer);
        }
      });
      this.#changed(peer);
    };

    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === 'connected') {
        peer.conn = 'connected';
        this.#applyBitrates();
      } else if (s === 'disconnected') peer.conn = 'reconnecting';
      else if (s === 'failed') {
        peer.conn = 'reconnecting';
        pc.restartIce();
      } else if (s === 'connecting' || s === 'new') peer.conn = peer.conn === 'connected' ? 'reconnecting' : 'connecting';
      this.#changed(peer);
    };

    for (const track of this.camStream.getTracks()) peer.senders.cam[track.kind] = this.#addTrack(peer, track, this.camStream);
    if (this.screenStream) {
      peer.senders.screen = this.screenStream.getTracks().map((t) => this.#addTrack(peer, t, this.screenStream));
    }
    this.#send(peer.id, { k: 'state', s: this.state });
    this.#applyBitrates();
  }

  async #negotiate(peer) {
    const pc = peer.pc;
    try {
      peer.making = true;
      await pc.setLocalDescription();
      const { type, sdp } = pc.localDescription;
      await this.#send(peer.id, { k: 'desc', d: { type, sdp } });
    } catch (e) {
      console.warn('negotiation failed', e);
    } finally {
      peer.making = false;
    }
  }

  // Chrome ignores a receiver transform that is first assigned inside `ontrack` when the
  // transceiver was created locally (addTrack), so it is also set as soon as the transceiver exists.
  #decryptWith(peer, receiver) {
    if (!this.#worker || !peer.key || receiver.transform) return;
    receiver.transform = new RTCRtpScriptTransform(this.#worker, {
      operation: 'decrypt',
      key: peer.key,
      kind: receiver.track.kind,
      peerId: peer.id,
    });
  }

  #addTrack(peer, track, stream) {
    const sender = peer.pc.addTrack(track, stream);
    const transceiver = peer.pc.getTransceivers().find((t) => t.sender === sender);
    if (transceiver) this.#decryptWith(peer, transceiver.receiver);
    if (this.#worker && this.#selfKey) {
      sender.transform = new RTCRtpScriptTransform(this.#worker, {
        operation: 'encrypt',
        key: this.#selfKey,
        kind: track.kind,
        peerId: peer.id,
      });
    }
    if (track.kind === 'video') this.#preferVp8(peer.pc, sender);
    return sender;
  }

  // Frame encryption keeps the first bytes of each frame readable so the RTP packetiser still
  // works; those offsets are the VP8 ones, so VP8 is the only video codec we offer.
  #preferVp8(pc, sender) {
    try {
      const tr = pc.getTransceivers().find((t) => t.sender === sender);
      const codecs = RTCRtpSender.getCapabilities('video')?.codecs || [];
      const allowed = codecs.filter((c) => /video\/(vp8|rtx|red|ulpfec)/i.test(c.mimeType));
      if (tr && allowed.some((c) => /vp8/i.test(c.mimeType))) tr.setCodecPreferences(allowed);
    } catch {
      /* older browsers: negotiation falls back to defaults */
    }
  }

  /* ---------- local media ---------- */

  setCameraTrack(kind, track) {
    const current = this.camStream.getTracks().find((t) => t.kind === kind);
    if (current && current !== track) this.camStream.removeTrack(current);
    if (track && current !== track) this.camStream.addTrack(track);
    for (const peer of this.peers.values()) {
      if (!peer.pc) continue;
      const sender = peer.senders.cam[kind];
      if (sender) sender.replaceTrack(track).catch(() => {});
      else if (track) peer.senders.cam[kind] = this.#addTrack(peer, track, this.camStream);
    }
    this.#applyBitrates();
  }

  startScreen(stream) {
    this.screenStream = stream;
    this.setState({ screen: stream.id });
    for (const peer of this.peers.values()) {
      if (peer.pc) peer.senders.screen = stream.getTracks().map((t) => this.#addTrack(peer, t, stream));
    }
    this.#applyBitrates();
  }

  stopScreen() {
    if (!this.screenStream) return;
    for (const peer of this.peers.values()) {
      for (const s of peer.senders.screen) {
        try {
          peer.pc.removeTrack(s);
        } catch {
          /* connection closed */
        }
      }
      peer.senders.screen = [];
    }
    this.screenStream.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    this.setState({ screen: null });
  }

  // Mesh upload cost grows with every person, so each outgoing stream gets a smaller share.
  #applyBitrates() {
    const remotes = Math.max(1, this.peers.size);
    const camBps = Math.min(1_500_000, Math.max(250_000, Math.floor(2_400_000 / remotes)));
    const scale = remotes >= 4 ? 2 : remotes === 3 ? 1.5 : 1;
    const screenBps = Math.min(2_500_000, Math.max(500_000, Math.floor(3_000_000 / remotes)));
    for (const peer of this.peers.values()) {
      if (!peer.pc) continue;
      const apply = (sender, bps, scaleDown, hint) => {
        if (!sender?.track || sender.track.kind !== 'video') return;
        const p = sender.getParameters();
        if (!p.encodings?.length) p.encodings = [{}];
        p.encodings[0].maxBitrate = bps;
        p.encodings[0].scaleResolutionDownBy = scaleDown;
        p.degradationPreference = hint;
        sender.setParameters(p).catch(() => {});
      };
      apply(peer.senders.cam.video, camBps, scale, 'balanced');
      for (const s of peer.senders.screen) apply(s, screenBps, 1, 'maintain-resolution');
    }
  }

  /* ---------- receiving ---------- */

  handleMessage({ from, to, d }) {
    if (from === this.#selfId || typeof d !== 'string') return;
    const dot = d.indexOf('.');
    if (dot < 1) return;
    const tag = d.slice(0, dot);
    const body = d.slice(dot + 1);
    const peer = this.peers.get(from) || this.addPeer(from);
    if (!peer) return;
    // Keep per-peer processing in order: SDP and ICE must be applied in the order they were sent.
    peer.queue = peer.queue
      .then(async () => {
        const payload = await this.#openTagged(peer, tag, body, from, to);
        if (payload && this.peers.get(from) === peer) await this.#process(peer, payload, tag);
      })
      .catch((e) => console.warn('message failed', e));
  }

  async #openTagged(peer, tag, body, from, to) {
    if (tag === 'p') {
      const key = await this.#pairKey(peer);
      return key ? open(key, body, this.#roomId, from, to) : null;
    }
    const m = /^e(\d{1,6})$/.exec(tag);
    if (!m) return null;
    const n = Number(m[1]);
    const keys = this.#epochKeys.get(n);
    if (!keys) {
      // Sealed with a generation we never received: the room rotated and we were not given the key.
      if (n > this.#epoch && !this.#waitingEmitted) {
        this.#waitingEmitted = true;
        this.#emit('waiting', {});
      }
      return null;
    }
    const payload = await open(keys.signalKey, body, this.#roomId, from, to);
    if (payload && n > 0 && n === this.#epoch && !peer.admitted) {
      peer.admitted = true;
      peer.knock = null;
      this.#emit('knock-clear', { id: peer.id });
      if (peer.pc === null) await this.#finishAdmit(peer);
    }
    return payload;
  }

  async #finishAdmit(peer) {
    await this.ready;
    if (this.#worker && !peer.keys.length) {
      peer.key = await deriveSenderKey(this.#epochKeys.get(this.#epoch).mediaRoot, peer.id);
      peer.keys = [peer.key];
    }
    if (!this.#destroyed && this.peers.get(peer.id) === peer && !peer.pc) this.#build(peer);
  }

  async #process(peer, p, tag) {
    // After a rotation, a message sealed with the link-only key can only be a knock from a newcomer
    // (or the host's admit). Everything else from it is ignored.
    if (tag === 'e0' && this.#epoch > 0) {
      if (p?.k === 'state' && !peer.admitted) this.#onKnock(peer, p.s);
      return;
    }
    switch (p?.k) {
      case 'state':
        return this.#onState(peer, p.s);
      case 'admit':
        return this.#onAdmit(peer, p);
      case 'rekey':
        return tag === 'p' && peer.id === this.hostId ? this.#onRekey(p) : undefined;
      case 'removed':
        if (tag === 'p' && peer.id === this.hostId) this.#emit('removed', {});
        return;
      case 'room':
        if (peer.id === this.hostId && typeof p.locked === 'boolean') {
          this.#locked = p.locked;
          this.#emit('epoch', { epoch: this.#epoch, reason: p.locked ? 'locked' : 'unlocked', locked: this.#locked });
        }
        return;
      case 'chat': {
        const text = typeof p.text === 'string' ? p.text.slice(0, MAX_CHAT) : '';
        if (text.trim()) {
          this.dispatchEvent(
            new CustomEvent('chat', { detail: { from: peer.id, name: peer.info.name || '…', text, ts: Date.now() } }),
          );
        }
        return;
      }
      case 'desc':
        return this.#onDescription(peer, p.d);
      case 'ice':
        if (!peer.pc || !p.c) return;
        if (!peer.pc.remoteDescription) {
          (peer.pendingIce ||= []).push(p.c); // arrived before the offer/answer; apply it afterwards
          return;
        }
        try {
          await peer.pc.addIceCandidate(p.c);
        } catch (e) {
          if (!peer.ignore) console.warn('candidate rejected', e);
        }
    }
  }

  /* ---------- key rotation and admission ---------- */

  #onKnock(peer, s) {
    if (!s || typeof s !== 'object') return;
    if (isPub(s.pub)) {
      if (!peer.pub || peer.pub.x !== s.pub.x || peer.pub.y !== s.pub.y) peer.pairKey = null;
      peer.pub = s.pub;
    }
    if (!this.isHost || !this.#rotation) return;
    const name = clean(s.name, MAX_NAME) || 'Guest';
    if (!this.#locked) {
      this.admit(peer.id);
    } else if (!peer.knock) {
      peer.knock = { name };
      this.#emit('knock', { id: peer.id, name });
    }
  }

  /** Host: give a newcomer the current key generation. */
  async admit(id) {
    const peer = this.peers.get(id);
    const e = this.#epochSecrets.get(this.#epoch);
    if (!this.isHost || !peer || !e || !(await this.#pairKey(peer))) return false;
    peer.knock = null;
    this.#emit('knock-clear', { id });
    this.#outbox = this.#outbox
      .then(async () => {
        const blob = await seal(await this.#pairKey(peer), { k: 'rekey', epoch: this.#epoch, e, locked: this.#locked }, this.#roomId, this.#selfId, id);
        // The outer layer uses the link key: the newcomer cannot derive a pairwise key until it has our public key.
        const outer = await seal(this.#epochKeys.get(0).signalKey, { k: 'admit', hpub: this.#pair.pub, blob }, this.#roomId, this.#selfId, id);
        this.#sig.send(id, `e0.${outer}`);
      })
      .catch((err) => console.warn('admit failed', err));
    return true;
  }

  /** Host: refuse a newcomer. They simply never receive the key. */
  deny(id) {
    const peer = this.peers.get(id);
    if (peer) peer.knock = null;
    this.#emit('knock-clear', { id });
  }

  async #onAdmit(peer, p) {
    // Only the host can admit, and only someone still on the link-only key needs it.
    if (peer.id !== this.hostId || this.#epoch !== 0 || !isPub(p.hpub) || typeof p.blob !== 'string' || !this.#pair) return;
    peer.pub = p.hpub;
    peer.pairKey = null;
    const key = await this.#pairKey(peer);
    const inner = key && (await open(key, p.blob, this.#roomId, peer.id, this.#selfId));
    if (inner?.k === 'rekey') await this.#install(inner, { joiner: true });
  }

  async #onRekey(p) {
    if (Array.isArray(p.kicked)) for (const id of p.kicked) if (typeof id === 'string' && id !== this.#selfId) this.removePeer(id, { silent: true });
    await this.#install(p, { joiner: false });
  }

  /** Host: move everyone still here to a fresh key generation. `exclude` are removed from the room. */
  rotate({ reason = 'manual', lock, exclude = [] } = {}) {
    if (!this.#rotation || !this.isHost || this.#destroyed) return Promise.resolve(false);
    const task = this.#outbox.then(async () => {
      if (this.#destroyed) return false;
      const epoch = this.#epoch + 1;
      const e = newEpochSecret();
      const locked = typeof lock === 'boolean' ? lock : this.#locked;
      for (const peer of this.peers.values()) {
        const key = peer.admitted && !peer.knock && (await this.#pairKey(peer));
        if (!key) continue;
        if (exclude.includes(peer.id)) {
          this.#sig.send(peer.id, `p.${await seal(key, { k: 'removed' }, this.#roomId, this.#selfId, peer.id)}`);
        } else {
          const msg = { k: 'rekey', epoch, e, locked, kicked: exclude };
          this.#sig.send(peer.id, `p.${await seal(key, msg, this.#roomId, this.#selfId, peer.id)}`);
        }
      }
      for (const id of exclude) this.removePeer(id, { silent: true });
      await this.#install({ epoch, e, locked }, { joiner: false, reason });
      return true;
    }).catch((err) => {
      console.warn('rotation failed', err);
      return false;
    });
    this.#outbox = task;
    return task;
  }

  /** Host: remove someone. The room rotates without them and locks so they cannot walk back in. */
  kick(id) {
    return this.rotate({ reason: 'removed', lock: true, exclude: [id] });
  }

  /** Host: lock or unlock the room. Locking rotates, because the link alone must stop being enough. */
  async setLocked(locked) {
    if (!this.isHost) return;
    if (locked && this.#epoch === 0) return this.rotate({ reason: 'locked', lock: true });
    this.#locked = locked;
    this.#send('*', { k: 'room', locked });
    this.#emit('epoch', { epoch: this.#epoch, reason: locked ? 'locked' : 'unlocked', locked });
  }

  async #install({ epoch, e, locked }, { joiner = false, reason = 'rotated' } = {}) {
    if (!Number.isInteger(epoch) || epoch <= this.#epoch || typeof e !== 'string') return;
    try {
      if (unb64u(e).length !== 32) return;
    } catch {
      return;
    }
    const keys = await deriveEpochKeys(this.#roomId, this.#secret, e, epoch);
    if (epoch <= this.#epoch) return;
    this.#epochKeys.set(epoch, keys);
    this.#epochSecrets.set(epoch, e);
    for (const n of [...this.#epochKeys.keys()]) {
      if (n < epoch - 1 && n !== 0) this.#epochKeys.delete(n);
    }
    this.#epoch = epoch;
    this.#locked = !!locked;
    this.#waitingEmitted = false;

    if (joiner) {
      // Anything built on the link-only key never reached anyone; start every connection over.
      for (const peer of this.peers.values()) {
        clearTimeout(peer.fallback);
        try {
          peer.pc?.close();
        } catch {
          /* already closed */
        }
        Object.assign(peer, { pc: null, making: false, ignore: false, pendingIce: [], conn: 'connecting', admitted: true });
        peer.streams.clear();
        peer.senders = { cam: {}, screen: [] };
      }
    }
    // Receivers learn the new key at once and keep the previous one for a moment.
    if (this.#worker) {
      for (const peer of this.peers.values()) {
        const nk = await deriveSenderKey(keys.mediaRoot, peer.id);
        peer.keys = joiner ? [nk] : [nk, ...peer.keys.slice(0, 1)];
        peer.key = nk;
        this.#worker.postMessage({ type: 'keys', operation: 'decrypt', peerId: peer.id, keys: peer.keys });
      }
      const next = await deriveSenderKey(keys.mediaRoot, this.#selfId);
      const apply = () => {
        if (this.#destroyed || this.#epoch !== epoch) return;
        this.#selfKey = next;
        this.#worker.postMessage({ type: 'keys', operation: 'encrypt', keys: [next] });
      };
      // Senders switch a moment later so every receiver already holds the new key.
      if (joiner) apply();
      else setTimeout(apply, SWITCH_DELAY_MS);
    }
    if (joiner) for (const peer of this.peers.values()) this.#build(peer);
    this.#emit('epoch', { epoch, reason: joiner ? 'joined' : reason, locked: this.#locked });
    this.#send('*', { k: 'state', s: this.state });
    this.#scheduleRotation();
  }

  // Periodic rotation: whoever is host when the timer fires rolls the keys. Calls keep running
  // because receivers hold the old key briefly and senders only switch once everyone has the new one.
  #scheduleRotation() {
    clearTimeout(this.#rotateTimer);
    if (!this.#rotation || !this.#rotateEveryMs || this.#destroyed) return;
    this.#rotateTimer = setTimeout(() => {
      if (this.isHost && this.peers.size) this.rotate({ reason: 'timer' });
      else this.#scheduleRotation();
    }, this.#rotateEveryMs);
  }

  #onState(peer, s) {
    if (!s || typeof s !== 'object') return;
    const first = !peer.info.name;
    const prev = peer.info;
    peer.info = {
      name: clean(s.name, MAX_NAME) || prev.name || 'Guest',
      audio: s.audio !== false,
      video: s.video !== false,
      hand: s.hand === true,
      cam: typeof s.cam === 'string' ? s.cam : null,
      screen: typeof s.screen === 'string' ? s.screen : null,
      e2ee: s.e2ee !== false,
      av: cleanAvatar(s.av),
    };
    if (isPub(s.pub) && (!peer.pub || peer.pub.x !== s.pub.x || peer.pub.y !== s.pub.y)) {
      peer.pub = s.pub;
      peer.pairKey = null;
    }
    if (first) this.dispatchEvent(new CustomEvent('peer-joined', { detail: { id: peer.id, name: peer.info.name } }));
    if (peer.info.hand && !prev.hand) {
      this.dispatchEvent(new CustomEvent('hand', { detail: { id: peer.id, name: peer.info.name } }));
    }
    this.#changed(peer);
  }

  // "Perfect negotiation": if both sides offer at once, the polite one rolls back and accepts.
  async #onDescription(peer, desc) {
    const pc = peer.pc;
    if (!pc || !desc || (desc.type !== 'offer' && desc.type !== 'answer') || typeof desc.sdp !== 'string') return;
    const collision = desc.type === 'offer' && (peer.making || pc.signalingState !== 'stable');
    peer.ignore = !peer.polite && collision;
    if (peer.ignore) return;
    await pc.setRemoteDescription({ type: desc.type, sdp: desc.sdp });
    for (const c of peer.pendingIce?.splice(0) || []) {
      await pc.addIceCandidate(c).catch(() => {});
    }
    if (desc.type === 'offer') {
      await pc.setLocalDescription();
      const { type, sdp } = pc.localDescription;
      await this.#send(peer.id, { k: 'desc', d: { type, sdp } });
    }
  }

  #onWorker(data) {
    if (data?.type !== 'stats' || data.operation !== 'decrypt') return;
    const peer = this.peers.get(data.peerId);
    if (!peer) return;
    peer.crypto.byStream[data.kind] = { decrypted: data.decrypted, dropped: data.dropped };
    const all = Object.values(peer.crypto.byStream);
    peer.crypto.decrypted = all.reduce((n, s) => n + s.decrypted, 0);
    peer.crypto.dropped = all.reduce((n, s) => n + s.dropped, 0);
    this.#changed(peer);
  }

  #changed(peer) {
    if (!this.#destroyed) this.dispatchEvent(new CustomEvent('peer', { detail: peer.id }));
  }

  /** Which streams to show for a peer: one camera tile and, if they're presenting, one screen tile. */
  tilesFor(peer) {
    const tiles = [];
    const screen = peer.info.screen && peer.streams.get(peer.info.screen);
    const cam = [...peer.streams.values()].find((s) => s.id !== peer.info.screen);
    tiles.push({ kind: 'camera', stream: cam || null });
    if (screen) tiles.push({ kind: 'screen', stream: screen });
    return tiles;
  }

  destroy({ keepLocal = false } = {}) {
    this.#destroyed = true;
    clearTimeout(this.#rotateTimer);
    for (const peer of this.peers.values()) {
      clearTimeout(peer.fallback);
      try {
        peer.pc?.close();
      } catch {
        /* ignore */
      }
    }
    this.peers.clear();
    this.#worker?.terminate();
    this.screenStream?.getTracks().forEach((t) => t.stop());
    this.screenStream = null;
    if (!keepLocal) this.camStream.getTracks().forEach((t) => t.stop());
  }
}
