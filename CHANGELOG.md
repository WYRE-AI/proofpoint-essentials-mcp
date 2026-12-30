# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Security

- Node HTTP transport: replaced the Access-Control-Allow-Origin wildcard with an exact Origin allowlist (CORS_ALLOWED_ORIGINS) and Vary: Origin.
- Bump `@hono/node-server` from 1.19.x to 2.1.13 (npm override `^2.1.6`; transitive via `@modelcontextprotocol/node`) to clear GHSA-rmxm-3fg6-px4f (`serveStatic` double-decodes the request path) and the 2.1.6 fixes for GHSA-jpvv-r467-5p4w and GHSA-qv5m-9pm6-hqp3. Major bump: 2.x needs Node 20 or later, and the MCP HTTP transport API is unchanged.
- Bump vite to 8.4.3 (via lockfile refresh) to fix CVE-2026-140097 / GHSA-p4f5-76q4-ffq7 in the dev server (WYREAI-2194).

### Added
- Initial release: MCP server for the Proofpoint Essentials API — organizations,
  domains, users, endpoint discovery, features, licensing, package, reporting, and
  token tools.
- Eight sender-list tools with no `list` argument, so a gateway that grants access per
  tool name can grant block and allow separately: `proofpoint_essentials_org_block_list_add`,
  `_org_block_list_remove`, `_org_allow_list_add`, `_org_allow_list_remove`, and the
  `users_` equivalents (`proofpoint_essentials_users_block_list_add`, and so on).
  `block_list_add` is a routine idempotent write for unattended automation; the other six
  are high-impact. Each reads the current lists, changes one list only, writes only that
  list (the other list is never written), re-reads to verify both lists, and fails closed
  when the lists cannot be read or the write cannot be confirmed. Entries are validated (no host wildcards, no IPv6, CIDR /24 to /32, at most 100,
  no leading zeros in wildcard octets or CIDR prefixes). Invalid entries are named by their
  position in `entries`. Verification compares both lists as sets, and its error reports
  counts so it fits the 300-character error limit.

### Changed
- Requires `@wyre-ai/node-proofpoint-essentials` >= 1.1.0 for `client.senderLists`.
- `proofpoint_essentials_users_update` always reads the existing user and merges on every
  update, also when `type` is supplied, and sends the merged record back in full. It refuses
  to update when the record cannot be read, matched by `primary_email`, or has no account
  type to keep. Empty `data` (also when only blank `type` or `role` remain) and non-string
  `type` or `role` are rejected. Response-only fields (`uid`, `password`, `creation_date`,
  `last_update`, `last_login`) in `data` are ignored, as on create, so `data` made only of
  them is rejected before any vendor call.
- Every handler argument that ends up in an upstream URL path (`orgDomain`, `domain`, user
  `email`) is validated: no whitespace, control characters, `/`, `\`, `?`, `#`, and not `.`
  or `..`, which URL resolution would collapse onto a parent resource. A user `email` used
  as a path segment must also be shaped like an email address.

### Fixed
- **The HTTP transport no longer exits on a malformed request (WYREAI-741).** The request
  target was parsed against the client-supplied `Host` header, and a value that does not parse
  (or a target such as `//`) threw inside the request listener before authentication. The
  target is now parsed against a fixed base, so `Host` is no longer consulted, and a target
  that still cannot be parsed gets a `400` JSON response while the server keeps running.

- `proofpoint_essentials_users_get` now validates `email` like `users_update` and
  `users_delete` (email-shaped, no `/`, `..` or other path characters), because the SDK
  now sends it in the URL path (`GET /orgs/{domain}/users/{email}`) instead of as a query
  parameter. Before, `..` was accepted and would resolve onto the parent resource.
- A sender-list write whose verification re-read fails now keeps the vendor status in the
  error (`HTTP 429: ...`) and puts the "check the current lists before retrying" guidance
  first, so the 300-character cap cannot cut it.
- Tool names are resolved on the handler table's own keys only; before, `constructor`
  returned the SDK client, including the upstream credentials, as the tool result.
- Treat Proofpoint create success items that carry `primary_email`/`email` (users) or
  `name` (domains) with no error fields as succeeded, so `users_create` no longer
  reports created users as unconfirmed.
- Share email redaction and Unicode-aware error limits across error boundaries; redact
  domain-tool hostnames and reduce vendor errors to status/code metadata.
- Clean failed and unconfirmed create results, including error-bearing 201 objects
  and non-JSON response text, instead of returning them raw.
