// Runs inside a Worker. Every RTCRtpSender / RTCRtpReceiver gets an RTCRtpScriptTransform that
// points here; frames are encrypted just before they are packetised and decrypted right after
// they are reassembled, so neither the network nor any relay ever sees plain media.
//
// Keys live in a ring per direction so they can be rotated while a call is running:
// the sender always encrypts with the newest key, receivers try the newest key first and fall
// back to the previous one while everyone is switching over.
import { encryptFrame, decryptFrame } from './frame-crypto.js';

const rings = new Map(); // 'encrypt' or 'decrypt|<peerId>' -> CryptoKey[]
const ringId = (operation, peerId) => (operation === 'encrypt' ? 'encrypt' : `decrypt|${peerId}`);

self.onmessage = ({ data }) => {
  if (data?.type === 'keys' && Array.isArray(data.keys)) rings.set(ringId(data.operation, data.peerId), data.keys);
};

self.onrtctransform = (event) => {
  const { transformer } = event;
  const { operation, key, kind, peerId } = transformer.options;
  const id = ringId(operation, peerId);
  if (!rings.has(id) && key) rings.set(id, [key]);
  const stats = { encrypted: 0, decrypted: 0, dropped: 0 };
  let lastReport = 0;

  const report = () => {
    const now = Date.now();
    if (now - lastReport < 1000) return;
    lastReport = now;
    self.postMessage({ type: 'stats', peerId, operation, kind, ...stats });
  };

  const transform = async (frame, controller) => {
    try {
      const bytes = new Uint8Array(frame.data);
      const keys = rings.get(id) || [];
      // `type` is undefined for audio frames; for video it is 'key' or 'delta'.
      if (operation === 'encrypt') {
        frame.data = (await encryptFrame(keys[0], bytes, kind, frame.type)).buffer;
        stats.encrypted++;
        controller.enqueue(frame);
      } else {
        let plain = null;
        for (const k of keys) {
          plain = await decryptFrame(k, bytes, kind, frame.type);
          if (plain) break;
        }
        if (plain) {
          frame.data = plain.buffer;
          stats.decrypted++;
          controller.enqueue(frame);
        } else {
          // Wrong key, tampered or unencrypted frame: never hand it to the decoder.
          stats.dropped++;
        }
      }
    } catch {
      stats.dropped++; // never let one bad frame take down the stream
    }
    report();
  };

  transformer.readable
    .pipeThrough(new TransformStream({ transform }))
    .pipeTo(transformer.writable)
    .catch(() => {});
};
