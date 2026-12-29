# com0com distribution source and license

TauTerm redistributes selected **unmodified** Windows binaries from com0com 3.0.0.0 as a separate driver/tool payload.

- Upstream project: https://sourceforge.net/projects/com0com/
- Upstream version: 3.0.0.0
- Signed binary package used by TauTerm: https://sourceforge.net/projects/com0com/files/com0com/3.0.0.0/com0com-3.0.0.0-i386-and-x64-signed.zip/download
- Corresponding upstream source archive: https://sourceforge.net/projects/com0com/files/com0com/3.0.0.0/com0com-3.0.0.0.zip/download
- Pinned SHA-256 of `com0com-3.0.0.0.zip`: `6751E911F73980B23CC878A456EB99D1DC6D0603C11C1D3CED109ABE1C556380` (the verified upstream archive is 218,810 bytes)
- TauTerm release copy: every release workflow downloads the archive into a temporary path, verifies this pinned SHA-256 with `scripts/verify-com0com-source.mjs`, checks the ZIP integrity, and only then adds it to the release assets as `com0com-3.0.0.0-source.zip` beside the TauTerm release artifacts. A download, hash or ZIP failure fails the assemble job before any release is created.
- Upstream license classification: GNU General Public License version 2 or later (GPL-2.0-or-later)
- GPL version 2 license text shipped by TauTerm: `COPYING-GPL-2.0.txt`

TauTerm does not link com0com into the TauTerm executable. The main application invokes the separately distributed setup/driver components through a narrow privileged integration on Windows.

The pin is owned by `scripts/verify-com0com-source.mjs`; `scripts/assemble-release.js` and `scripts/publish-release.mjs` verify it again when `com0com-3.0.0.0-source.zip` is present, so a tampered archive cannot be checksummed, attested or uploaded. `scripts/test-com0com-source.mjs` self-tests the verifier and the workflow/provenance contract, and `scripts/check-third-party.js` requires the pin to stay documented here and wired into the release workflow.

The exact binaries expected by the TauTerm build are validated by `scripts/check-com0com.js`. When the bundled com0com payload is refreshed, verify the upstream release, replace the architecture-specific files, update the pinned SHA-256 in `scripts/verify-com0com-source.mjs` together with this notice and the workflow/contract checks, and keep this source/license notice together with the redistributed binaries.

This file is distribution provenance, not TauTerm implementation documentation. Maintainer implementation notes live in `.agents/skills/tauterm-com0com/SKILL.md`.
