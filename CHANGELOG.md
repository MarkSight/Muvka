# Changelog

## 2026-06-13

- Fixed local web dev startup by binding the Next.js app to `127.0.0.1:4520` and allowing that dev origin.
- Moved episode scripts into the script workspace as a peer tab beside story skeleton and adaptation strategy.
- Updated the project workspace shell so the left navigation and center work area scroll independently while preserving the right panel behavior.
- Improved structured agent output parsing so story skeleton, adaptation strategy, and episode scripts are routed into the correct durable state.
- Fixed episode creation to fill missing episode numbers first, allowing EP1 to be recreated when only later episodes exist.
- Normalized agent-written episode script payloads so `<scriptItem>` wrappers are unwrapped into correct title, episode number, and clean content before saving.
