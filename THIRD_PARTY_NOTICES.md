# Third-party notices

`dsh-zen` is an independent community project for DeepSeek Harness (DSH). It
adapts behavior and implementation ideas from LarpCode, depends on DSH
packages, and downloads pinned third-party helper binaries at runtime. This
file lists those components, their licenses, and where to find their terms.

The dsh-zen repository itself is MIT-licensed:

```text
MIT License

Copyright (c) 2027 148x

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## MIT-licensed components and references

The following components and references use the MIT License. Each copyright
notice is listed here, followed by the common MIT license text.

- **DeepSeek Harness (DSH)** — `https://github.com/deepseek-ai/deepseek-harness`
  - Copyright (c) 2026 DeepSeek
  - DSH is the host framework and the source of the plugin, service, settings,
    profile, persistence, and LLM adapter contracts used by dsh-zen.
- **Cordis** — `https://github.com/cordiverse/cordis`
  - Copyright (c) 2021-present Shigma
  - Plugin/service framework used through DSH.
- **Schemastery** — `https://github.com/cordiverse/schemastery`
  - Copyright (c) 2021-present Shigma
  - Schema validation library used through DSH.
- **LarpCode** — `https://github.com/Tazmyan/LarpCode`
  - Copyright (c) 2025 opencode
  - LarpCode is the behavioral and implementation reference for app-scoped
    egress routing, WARP/Tor setup, exit rotation, persistence, limit
    detection, recovery, and provider wire behavior. No LarpCode source file is
    vendored in this repository; this notice credits the MIT-licensed reference
    work from which dsh-zen's implementation and behavior are derived.
  - LarpCode's own `THIRD_PARTY_NOTICES.md` also credits OpenCode and
    olliEcode; product names and trademarks remain with their owners.
- **usque v5.0.0** — `https://github.com/Diniboy1123/usque`
  - Copyright © 2025, github.com/Diniboy1123
  - App-owned WARP MASQUE helper. dsh-zen downloads the pinned v5.0.0 release
    and verifies its SHA-256 before use. It is not committed to this repository.
- **wgcf v2.3.1** — `https://github.com/ViRb3/wgcf`
  - Copyright (c) 2020 ViRb3
  - WARP registration and WireGuard profile generator. dsh-zen downloads the
    pinned v2.3.1 release and verifies its SHA-256 before use. It is not
    committed to this repository.
- **curl-impersonate v2.3.2** — `https://github.com/lexiforest/curl-impersonate`
  - Copyright (c) 2026 curl_cffi developers
  - TLS-fingerprint helper pinned in the dependency manifest for the lexiforest
    fork. dsh-zen currently pins the asset but does not invoke it in the
    provider transport. It is not committed to this repository.

Common MIT License text for the components above:

```text
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## wireproxy v1.1.3 (ISC)

`https://github.com/windtf/wireproxy`

App-owned WARP WireGuard helper providing local HTTP CONNECT and SOCKS5
listeners. dsh-zen downloads the pinned v1.1.3 release and verifies its SHA-256
before use. It is not committed to this repository.

```text
Copyright (c) 2026 Tsz Fung Wong <im@windtfw.com>

Permission to use, copy, modify, and distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

## Tor Expert Bundle v16.0.1 (BSD-3-Clause)

`https://www.torproject.org/`

dsh-zen uses the Tor Expert Bundle (including the Tor daemon and its bundled
pluggable transport binaries `lyrebird` and `conjure-client`) for app-owned Tor
tunnels. The bundle is distributed by the Tor Project under the BSD 3-Clause
license. dsh-zen downloads the pinned v16.0.1 release and verifies its SHA-256
before use. The downloaded archive includes the Tor Project's license and
attribution files; see <https://www.torproject.org/> and
<https://gitlab.torproject.org/tpo/core/tor/-/blob/main/LICENSE> for the current
license text and attribution.

## Pinned runtime assets from `packages/zen-egress/src/manifest.ts`

The manifest pins these exact versions, release URLs, per-platform SHA-256
digests, and license references. The table summarizes the identifiers; the
source file is authoritative for hashes and platform availability. Nothing is
downloaded at install time; downloads occur on demand when WARP or Tor is
selected.

| Asset ID | Version | Source | License recorded in manifest/reference |
| --- | --- | --- | --- |
| `wireproxy` | 1.1.3 | <https://github.com/windtf/wireproxy/releases/tag/v1.1.3> | ISC; pinned license <https://raw.githubusercontent.com/windtf/wireproxy/v1.1.3/LICENSE> (SHA-256 `12e05cf70e2876d0cfd1c649e1c0032f82a370b365dcccd7d5a03feee17f2625`) |
| `wgcf` | 2.3.1 | <https://github.com/ViRb3/wgcf/releases/tag/v2.3.1> | MIT; pinned license <https://raw.githubusercontent.com/ViRb3/wgcf/v2.3.1/LICENSE> (SHA-256 `6f59111d0cb4d443c0cda4b85932c1f93a32137e31903b24877899e44e5d4a07`) |
| `usque` | 5.0.0 | <https://github.com/Diniboy1123/usque/releases/tag/v5.0.0> | MIT; pinned license <https://raw.githubusercontent.com/Diniboy1123/usque/v5.0.0/LICENSE.md> (SHA-256 `b3e9fec720528afc8d92644ee0ec9b2659324970dea9d34d8c547c783124fd4b`) |
| `impersonate` (`curl-impersonate`) | 2.3.2 | <https://github.com/lexiforest/curl-impersonate/releases/tag/v2.3.2> | MIT; pinned license <https://raw.githubusercontent.com/lexiforest/curl-impersonate/v2.3.2/LICENSE> (SHA-256 `c25fc35eb1692c95fa1406efca2f08cc14afda2c71d5cb1ae44da60358d1787b`) |
| `tor` (Tor Expert Bundle) | 16.0.1 | Tor Project archive `https://archive.torproject.org/tor-package-archive/torbrowser/16.0.1/` | BSD-3-Clause per Tor Project; archive includes Tor Project attribution/license files |
| `lyrebird`, `conjure-client` | same archive as Tor 16.0.1 | Tor Expert Bundle transport binaries | Covered by the Tor Expert Bundle archive and its notices |

Protocol and service references:

- **OpenCode Zen** wire protocol, model catalog, and client-identity behavior:
  <https://opencode.ai/docs/zen/> and the LarpCode OpenCode provider reference.
  OpenCode is MIT-licensed software; OpenCode Zen is a third-party service.
- **Kilo Free** keyless gateway route `kilo-auto/free`:
  <https://api.kilo.ai/api/gateway> and <https://kilocode.ai/docs/gateway>.
- **Cloudflare trace** (`https://www.cloudflare.com/cdn-cgi/trace` /
  `https://cloudflare.com/cdn-cgi/trace`) and `https://api.ipify.org` are used
  for exit verification; `check.torproject.org` is used for Tor checks.
- **LarpCode** reference baseline `8b1f3a5` and **DeepSeek Harness** reference
  baseline `c66d0951` are recorded in `docs/project.md`.

## Downloaded binaries and runtime overrides

No third-party helper binary is committed to this repository. Runtime downloads
are pinned by version, URL, and SHA-256 in
`packages/zen-egress/src/manifest.ts`. License files for the pinned dependencies
are referenced in the same manifest. Helper binaries can also be supplied by
the user through `DSH_ZEN_*_BIN` environment overrides; those binaries remain
under the license of their source.

Other `@deepseek-ai/*` packages installed alongside dsh-zen are distributed by
their respective owners under their own licenses and notices.

## Third-party services and trademarks

dsh-zen is not affiliated with or endorsed by the providers below. It does not
operate these services; their availability, quotas, limits, terms, and data
handling can change at any time.

- **OpenCode Zen** — requests go to `https://opencode.ai/zen/v1`. Free model
  pools may log prompts or use them for service improvement. Check OpenCode
  Zen documentation (<https://opencode.ai/docs/zen/>) and OpenCode's current
  terms and privacy policy. Do not send secrets or sensitive data.
- **Kilo Free** — requests go to `https://api.kilo.ai/api/gateway` on the
  `kilo-auto/free` route. Free-model traffic may be logged or used to improve
  the service and is not suitable for sensitive work. See
  <https://kilo.ai/terms>, <https://kilo.ai/privacy>, and
  <https://kilocode.ai/docs/gateway>.
- **Cloudflare WARP** — WARP mode uses Cloudflare WARP endpoints and
  registration. Cloudflare's terms and privacy policy apply to that service.
- **Tor Project** — Tor mode uses the Tor network and the Tor Project's
  software. Tor Project terms and trademark policies apply.

Cloudflare, WARP, OpenCode, Kilo, Tor, DeepSeek, and all other product names and
trademarks belong to their respective owners.
