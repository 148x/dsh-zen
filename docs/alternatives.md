# Egress alternatives research

This note records researched egress options beyond the native `direct`, `warp`,
and `tor` lanes. None of the options below is implemented as a native runtime
lane in dsh-zen today. The native failover chain is `fallbackChain`, whose
default is `[warp, tor]` and accepts an explicit `direct` entry. Adding a new
native lane requires a pinned dependency or protocol implementation, tests,
fail-closed routing, and documentation.

## Native lanes and how they differ

| Lane | Native? | What it routes | Fresh exit per session? | Main tradeoff |
| --- | --- | --- | --- | --- |
| Direct | Yes | Normal DSH network path; ambient proxy env may apply | No | No rotation or isolation |
| WARP | Yes | All managed provider traffic except loopback/private LAN | No; shared tunnel exit | Fast, stable exit; one shared IP per tunnel |
| Tor | Yes | `opencode.ai` and `*.opencode.ai` only | Yes; per-session circuit via `IsolateSOCKSAuth` | Higher latency; many exits may be limited or blocked |

## Researched alternatives

### Psiphon

- **What it is:** circumvention network with its own client and proxy modes,
  including HTTP/SOCKS proxy support and region selection.
- **Feasibility:** can be wrapped as a local HTTP/SOCKS proxy similar to a Tor
  bridge, but it has no per-session circuit isolation comparable to
  `IsolateSOCKSAuth`. Exit identity is controlled by Psiphon's network.
- **Terms and privacy:** Psiphon is intended for censorship circumvention and
  has its own acceptable-use and privacy policies. Using it to reset provider
  free-tier quotas may violate provider terms. Psiphon sees traffic metadata
  and potentially unencrypted destinations depending on protocol.
- **Status:** not a native lane. Would need pinned client handling, lifecycle,
  health checks, and a way to verify exit IP through the proxy.

### i2pd / I2P

- **What it is:** I2P router implementing garlic routing and an HTTP/SOCKS
  proxy interface for I2P destinations.
- **Feasibility:** poor fit for reaching clearnet `opencode.ai` endpoints. I2P
  is designed for hidden services inside the I2P network, not general
  clearnet egress. Running an outproxy adds an external dependency and
  unreliable latency.
- **Terms and privacy:** outproxies can observe traffic and may block or limit
  use. Provider terms still apply.
- **Status:** not suitable as a native clearnet egress lane.

### Proxy pools, residential, and mobile proxies

- **What it is:** pools of HTTP(S)/SOCKS proxies, often commercial, billed by
  traffic or IP. Entries may be datacenter, residential, or mobile carrier
  addresses.
- **Feasibility:** technically straightforward to add as a configurable proxy
  URL list or an external local proxy. dsh-zen previously deferred native
  proxy-pool runtime support. A usable implementation needs per-proxy health
  checks, auth handling, rotation state, and a parser that does not log
  credentials.
- **Terms and privacy:** residential and mobile proxies usually require a
  provider account and bind users to that provider's terms. Operators can
  observe traffic metadata, and some networks have questionable consent
  provenance. Rotating IPs to evade free-tier quotas can violate AI provider
  terms and local law. Never share API keys or prompts with untrusted proxies.
- **Status:** not a native lane. Use an explicit external proxy only if you
  understand the terms and privacy risk.

### SSH / VPS SOCKS tunnels

- **What it is:** SSH dynamic forwarding (`ssh -D`) or a SOCKS daemon on a
  virtual private server. Gives a fixed datacenter exit IP per server.
- **Feasibility:** straightforward as an external SOCKS5 proxy, or as a native
  lane with managed SSH processes and health checks. Per-session exits require
  multiple servers or multiple outbound addresses; one VPS is one shared exit.
- **Terms and privacy:** the VPS provider's acceptable-use policy applies, and
  the server operator can observe traffic. Many provider IP ranges are
  classified as datacenter or VPN, which can trigger provider abuse controls.
  Rotating VPS IPs raises cost and may violate terms.
- **Status:** not a native lane. A single VPS does not provide per-session
  fresh exits.

### AWS and cloud egress

- **What it is:** NAT gateway, EC2 instances, Lambda, ECS, or managed proxy
  fleets with elastic IPs; exit IPs rotate by creating or reassigning
  addresses.
- **Feasibility:** technically possible but operationally heavy and costly.
  Elastic IP quotas, instance startup time, and cloud account controls limit
  practical rotation. Metered NAT and data transfer costs can be significant.
- **Terms and privacy:** cloud provider acceptable-use policies and AI
  provider terms apply. Automated IP churn can trip fraud and abuse systems.
  Cloud account credentials become sensitive operational material.
- **Status:** not a native lane and not recommended for free-tier rotation.

### Cloudflare Workers, edge functions, and relay proxies

- **What it is:** small edge relays or reverse proxies forwarding provider
  requests.
- **Feasibility:** Workers cannot make arbitrary outbound connections with
  per-session source isolation, and Cloudflare's edge egress is shared and
  managed by Cloudflare. A relay also breaks end-to-end trust and may fail
  provider anti-proxy controls for `opencode.ai`.
- **Terms and privacy:** Cloudflare's terms restrict using its network to
  evade third-party terms or quotas. A relay operator can see prompts and
  credentials. Hosting provider auth tokens on a relay is high risk.
- **Status:** not a native lane and not recommended.

### Other user-supplied proxy endpoints

- **What it is:** any external HTTP/SOCKS proxy URL supplied through an
  environment variable or local proxy tool.
- **Feasibility:** the gateway already supports the app-owned loopback Tor and
  WARP endpoints. A general proxy-pool lane is not exposed in settings.
- **Terms and privacy:** unknown proxies are untrusted. They can log requests,
  inject responses, and expose bearer tokens.
- **Status:** not a native lane.

## Decision summary

- **Implemented native lanes:** `direct`, `warp`, `tor`.
- **Implemented failover:** session-scoped limit streak; after
  `fallbackAfterLimits` consecutive free limits, try the next usable lane in
  `fallbackChain` (default `[warp, tor]`, cyclic). Non-exit probe verdicts stop
  recovery without burning rotation budget.
- **Deferred:** native proxy-pool runtime support. No Psiphon, i2pd, SSH/VPS,
  AWS, edge relay, residential, or mobile proxy code is shipped.
- **Before adding a lane:** define the pinned dependency or protocol, verify
  fail-closed behavior, add exit verification and per-session isolation tests
  where claimed, document terms and privacy risk, and record the decision in
  `context.md`.
