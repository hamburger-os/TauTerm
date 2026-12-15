// Shared parsing of Tauri updater signatures.
//
// The updater runtime enforces `requireSignedVersion`: the version and file name recorded in the
// signature's trusted comment must match what the manifest announces. Release tooling must apply
// the same rule, otherwise a release can be published that every installed client rejects.

export function decodeTauriSignature(encoded, label) {
  const compact = String(encoded ?? "").trim();
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw new Error(`Updater signature is not valid base64: ${label}`);
  }
  const decoded = Buffer.from(compact, "base64").toString("utf8");
  if (
    !decoded.startsWith("untrusted comment:") ||
    !decoded.includes("\ntrusted comment:")
  ) {
    throw new Error(`Updater signature does not contain a valid minisign signature box: ${label}`);
  }
  return decoded;
}

export function signedComment(decoded, label) {
  const line = String(decoded ?? "")
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("trusted comment:"));
  const version = line?.match(/(?:^|\s)version:(\S+)/)?.[1];
  const file = line?.match(/(?:^|\s)file:(\S+)/)?.[1];
  if (!version || !file) {
    throw new Error(
      `Updater signature does not record the signed version and file name: ${label}`,
    );
  }
  return { version, file };
}

export function assertSignedArtifact(decoded, { label, version, file }) {
  const signed = signedComment(decoded, label);
  if (signed.version !== version) {
    throw new Error(
      `Updater signature for ${file} covers version ${signed.version}, expected ${version}.`,
    );
  }
  if (signed.file !== file) {
    throw new Error(
      `Updater signature for ${file} covers file ${signed.file}; refusing a mismatched artifact.`,
    );
  }
  return signed;
}
