# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.0] - 2026-08-21

Initial release.

### Added

- `<.splat_viewer />` — a Phoenix component rendering a Gaussian splat, with
  `src`, `camera`, `height`, `autorotate`, `background`, `dpr_cap`,
  `pause_offscreen` and `interactive`.
- A LiveView hook, shipped in `priv/static/splat_viewer.js` and importable as
  a node module from `deps/splat_viewer`.
- `SplatViewer.Camera` — a viewpoint, accepting either the struct
  `splat_tools` produces or the JSON that comes back out of a database column.

### Design notes

- **The engine is not bundled.** PlayCanvas is about two megabytes; a Hex
  package should neither ship that nor pin which copy an application uses. It
  is imported at runtime from a configurable URL.
- **Options are validated in Elixir.** A bad camera or a bad colour raises at
  render time with a message naming the problem. The same mistake caught in
  the hook is a console warning nobody reads, on a page showing an empty box.
  `:background` is interpolated into a style attribute, so it is checked
  against a colour grammar rather than trusted.
- **The lifecycle is the substance.** Teardown, container-based resizing,
  capped device pixel ratio, WebGL context loss, pausing off-screen, and
  surviving LiveView re-renders — each is covered by the hook's own test
  suite, which runs against a stub DOM under `mix test`.
