/** 每 50ms 一個 little-endian float32 RMS，與播放緩衝區同壽命，不保存原始人聲。 */
const tracks = new WeakMap<Buffer, Float32Array>();
export const VOCAL_FRAME_MS = 50;

export function attachVocalEnvelope(pcm: Buffer, bytes: Buffer): boolean {
  const frames = Math.ceil(pcm.length / (48 * 4 * VOCAL_FRAME_MS));
  if (!frames || bytes.length !== frames * 4) return false;
  const levels = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    const value = bytes.readFloatLE(i * 4);
    if (!Number.isFinite(value) || value < 0) return false;
    levels[i] = value;
  }
  tracks.set(pcm, levels);
  return true;
}

export function vocalAt(pcm: Buffer, seconds: number) {
  return tracks.get(pcm)?.subarray(Math.floor(seconds * 1000 / VOCAL_FRAME_MS));
}
