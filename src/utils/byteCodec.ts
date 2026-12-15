/**
 * Binary <-> base64 helpers used for IPC payloads.
 *
 * Tauri sends command arguments as JSON. Passing `Array.from(bytes)` makes a number array
 * (5 bytes of JSON per byte of data), which freezes the WebView main thread for multi-megabyte
 * pastes. Base64 is ~1.33 bytes of JSON per byte and is what the Rust side decodes/encodes.
 */

// 8 KiB keeps the spread argument count well inside WebKit/JSC limits.
const CHUNK = 0x2000;

export function encodeBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.length; offset += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + CHUNK));
  }
  return btoa(binary);
}

export function decodeBase64(value: string): Uint8Array {
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}
