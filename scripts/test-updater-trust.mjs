import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  UPDATER_BRIDGE_TRUST_FILE,
  decodeUpdaterPublicKey,
  loadUpdaterTrust,
  verifyUpdaterSignature,
} from "./lib/updater-trust.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

function encodedKey(idHex, seedHex) {
  const key = Buffer.concat([
    Buffer.from("Ed", "latin1"),
    Buffer.from(idHex, "hex"),
    Buffer.from(seedHex.repeat(32).slice(0, 64), "hex"),
  ]);
  assert.equal(key.length, 42, "minisign Ed25519 public key is 42 bytes");
  const publicKey = key.toString("base64");
  assert.ok(publicKey.startsWith("RW"), "minisign public key base64 starts with RW");
  const text = `untrusted comment: minisign public key: ${idHex.toUpperCase()}\n${publicKey}\n`;
  return {
    keyId: idHex.toUpperCase(),
    publicKey,
    encoded: Buffer.from(text, "utf8").toString("base64"),
  };
}

const ACTIVE = encodedKey("1111111111111111", "ab");
const PREVIOUS = encodedKey("2222222222222222", "cd");
const PREVIOUS_TWO = encodedKey("4444444444444444", "ef");
const UNKNOWN = encodedKey("3333333333333333", "12");
const VERSION = "0.8.0";

const DEFAULT_BRIDGE = { schemaVersion: 1, bridgeVersion: null, previousPublicKeys: [] };

function makeRoot({ active = ACTIVE.encoded, bridge, bridgeRaw } = {}) {
  const root = mkdtempSync(join(tmpdir(), "tauterm-updater-trust-"));
  mkdirSync(join(root, "src-tauri"), { recursive: true });
  writeFileSync(
    join(root, "src-tauri/tauri.conf.json"),
    JSON.stringify({ plugins: { updater: { pubkey: active } } }),
  );
  if (bridgeRaw !== undefined) {
    writeFileSync(join(root, UPDATER_BRIDGE_TRUST_FILE), bridgeRaw);
  } else if (bridge !== undefined) {
    writeFileSync(join(root, UPDATER_BRIDGE_TRUST_FILE), JSON.stringify(bridge));
  }
  return root;
}

function withRoot(options, fn) {
  const root = makeRoot(options);
  try {
    return fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Fake minisign runner: succeeds only for the listed decoded public keys. */
function accepting(...acceptedKeys) {
  const calls = [];
  const runner = (publicKey) => {
    calls.push(publicKey);
    return acceptedKeys.includes(publicKey)
      ? { status: 0, stdout: "", stderr: "" }
      : { status: 1, stdout: "", stderr: "Signature verification failed" };
  };
  return { runner, calls };
}

const verifyArgs = { artifactPath: "artifact", signaturePath: "artifact.sig", label: "artifact" };
let passed = 0;

function test(name, fn) {
  fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

test("checked-in trust file is valid for the current package version", () => {
  const { version } = JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"));
  const trust = loadUpdaterTrust({ root: REPO_ROOT, version });
  assert.ok(trust.activeKey.publicKey.startsWith("RW"));
  assert.match(trust.activeKey.keyId ?? "", /^[0-9A-F]{16}$/);
  if (trust.isBridge) {
    // A bridge PR legitimately checks in a non-empty bridge file for exactly
    // its own version; the next release PR must remove it or this throws when
    // the package version moves on.
    assert.equal(trust.bridgeVersion, version);
    assert.ok(trust.previousKeys.length > 0);
  } else {
    assert.equal(trust.bridgeVersion, null);
    assert.deepEqual(trust.previousKeys, []);
  }
});

test("absent bridge file means active key only", () => {
  withRoot({}, (root) => {
    const trust = loadUpdaterTrust({ root, version: VERSION });
    assert.equal(trust.isBridge, false);
    assert.deepEqual(trust.previousKeys, []);
  });
});

test("empty bridge file means active key only", () => {
  withRoot({ bridge: DEFAULT_BRIDGE }, (root) => {
    const trust = loadUpdaterTrust({ root, version: VERSION });
    assert.equal(trust.isBridge, false);
    assert.equal(trust.bridgeVersion, null);
    assert.deepEqual(trust.previousKeys, []);
  });
});

test("bridge release lists the previous key for its declared version", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [PREVIOUS.encoded, PREVIOUS_TWO.encoded],
      },
    },
    (root) => {
      const trust = loadUpdaterTrust({ root, version: VERSION });
      assert.equal(trust.isBridge, true);
      assert.equal(trust.bridgeVersion, VERSION);
      assert.equal(trust.activeKey.publicKey, ACTIVE.publicKey);
      assert.equal(trust.activeKey.keyId, ACTIVE.keyId);
      assert.deepEqual(
        trust.previousKeys.map((key) => [key.publicKey, key.keyId, key.role]),
        [
          [PREVIOUS.publicKey, PREVIOUS.keyId, "bridge"],
          [PREVIOUS_TWO.publicKey, PREVIOUS_TWO.keyId, "bridge"],
        ],
      );
    },
  );
});

test("bridge release accepts an artifact signed with the previous key", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [PREVIOUS.encoded],
      },
    },
    (root) => {
      const trust = loadUpdaterTrust({ root, version: VERSION });
      const fake = accepting(PREVIOUS.publicKey);
      const result = verifyUpdaterSignature({ trust, ...verifyArgs, runner: fake.runner });
      assert.equal(result.usedBridgeKey, true);
      assert.equal(result.key.keyId, PREVIOUS.keyId);
      assert.equal(result.key.role, "bridge");
      assert.deepEqual(fake.calls, [ACTIVE.publicKey, PREVIOUS.publicKey]);
    },
  );
});

test("bridge release rejects an artifact signed by an unknown key", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [PREVIOUS.encoded],
      },
    },
    (root) => {
      const trust = loadUpdaterTrust({ root, version: VERSION });
      const fake = accepting(UNKNOWN.publicKey);
      assert.throws(
        () => verifyUpdaterSignature({ trust, ...verifyArgs, runner: fake.runner }),
        /no trusted key verified the artifact/,
      );
      assert.deepEqual(fake.calls, [ACTIVE.publicKey, PREVIOUS.publicKey]);
    },
  );
});

test("bridge release still accepts an artifact signed with the active key", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [PREVIOUS.encoded],
      },
    },
    (root) => {
      const trust = loadUpdaterTrust({ root, version: VERSION });
      const fake = accepting(ACTIVE.publicKey);
      const result = verifyUpdaterSignature({ trust, ...verifyArgs, runner: fake.runner });
      assert.equal(result.usedBridgeKey, false);
      assert.equal(result.key.role, "active");
      assert.deepEqual(fake.calls, [ACTIVE.publicKey]);
    },
  );
});

test("normal release never tries a previous key", () => {
  withRoot({ bridge: DEFAULT_BRIDGE }, (root) => {
    const trust = loadUpdaterTrust({ root, version: VERSION });
    const fake = accepting(PREVIOUS.publicKey);
    assert.throws(
      () => verifyUpdaterSignature({ trust, ...verifyArgs, runner: fake.runner }),
      /no trusted key verified the artifact/,
    );
    assert.deepEqual(fake.calls, [ACTIVE.publicKey]);
  });
});

test("stale bridge file for another version fails closed", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [PREVIOUS.encoded],
      },
    },
    (root) => {
      assert.throws(
        () => loadUpdaterTrust({ root, version: "0.8.1" }),
        /declares a bridge release for 0\.8\.0, but this release is 0\.8\.1/,
      );
    },
  );
});

test("bridgeVersion without previous keys fails closed", () => {
  withRoot(
    { bridge: { schemaVersion: 1, bridgeVersion: VERSION, previousPublicKeys: [] } },
    (root) => {
      assert.throws(
        () => loadUpdaterTrust({ root, version: VERSION }),
        /sets bridgeVersion 0\.8\.0 but lists no previousPublicKeys/,
      );
    },
  );
});

test("previous keys without bridgeVersion fail closed", () => {
  withRoot(
    { bridge: { schemaVersion: 1, bridgeVersion: null, previousPublicKeys: [PREVIOUS.encoded] } },
    (root) => {
      assert.throws(
        () => loadUpdaterTrust({ root, version: VERSION }),
        /lists previousPublicKeys without declaring bridgeVersion/,
      );
    },
  );
});

test("malformed bridge keys fail closed", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: ["not-a-public-key"],
      },
    },
    (root) => {
      assert.throws(
        () => loadUpdaterTrust({ root, version: VERSION }),
        /previousPublicKeys\[0\]/,
      );
    },
  );
});

test("bridge previous keys cannot duplicate the active key", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [ACTIVE.encoded],
      },
    },
    (root) => {
      assert.throws(
        () => loadUpdaterTrust({ root, version: VERSION }),
        /lists the active updater public key as a previous key/,
      );
    },
  );
});

test("bridge previous keys cannot be listed twice", () => {
  withRoot(
    {
      bridge: {
        schemaVersion: 1,
        bridgeVersion: VERSION,
        previousPublicKeys: [PREVIOUS.encoded, PREVIOUS.encoded],
      },
    },
    (root) => {
      assert.throws(
        () => loadUpdaterTrust({ root, version: VERSION }),
        /same previous public key more than once/,
      );
    },
  );
});

test("unsupported bridge schema and malformed JSON fail closed", () => {
  withRoot({ bridge: { schemaVersion: 2, bridgeVersion: null, previousPublicKeys: [] } }, (root) => {
    assert.throws(() => loadUpdaterTrust({ root, version: VERSION }), /schemaVersion 1/);
  });
  withRoot({ bridgeRaw: "{ not json" }, (root) => {
    assert.throws(() => loadUpdaterTrust({ root, version: VERSION }), /Invalid JSON/);
  });
});

test("invalid active key in tauri.conf.json fails closed", () => {
  withRoot({ active: Buffer.from("not a minisign key").toString("base64") }, (root) => {
    assert.throws(() => loadUpdaterTrust({ root, version: VERSION }), /minisign public key/);
  });
  assert.throws(() => decodeUpdaterPublicKey("", "test"), /Missing Tauri updater public key/);
});

test("release scripts use the shared trust policy", () => {
  const assemble = readFileSync(join(REPO_ROOT, "scripts/assemble-release.js"), "utf8");
  const verify = readFileSync(join(REPO_ROOT, "scripts/verify-published-updater.js"), "utf8");
  for (const [name, source] of [
    ["assemble-release.js", assemble],
    ["verify-published-updater.js", verify],
  ]) {
    assert.match(source, /from "\.\/lib\/updater-trust\.js"/, `${name} imports updater-trust`);
    assert.match(source, /loadUpdaterTrust\(\{ root, version \}\)/, `${name} loads trust for the version`);
    assert.match(source, /verifyUpdaterSignature\(\{/, `${name} verifies through the trust policy`);
    assert.doesNotMatch(source, /spawnSync\(\s*"minisign"/, `${name} no longer spawns minisign directly`);
  }
});

console.log(`\n✅ ${passed} updater trust tests passed.`);

// Release-channel tests and the runnable key-rotation drill belong to the same
// updater trust suite. Importing them here means the existing
// `node scripts/test-updater-trust.mjs` CI command exercises them without
// needing a separate CI step (they can still be run directly).
await import("./test-updater-release-channel.mjs");
const { runUpdaterKeyRotationDrill } = await import("./drill-updater-key-rotation.mjs");
await runUpdaterKeyRotationDrill();
