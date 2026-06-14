# Changelog

## 2026-06-13

- Added root `install.sh` and `run.sh` entry points for one-step dependency setup and local web app startup.
- Fixed local web dev startup by binding the Next.js app to `127.0.0.1:4520` and allowing that dev origin.
- Moved episode scripts into the script workspace as a peer tab beside story skeleton and adaptation strategy.
- Updated the project workspace shell so the left navigation and center work area scroll independently while preserving the right panel behavior.
- Improved structured agent output parsing so story skeleton, adaptation strategy, and episode scripts are routed into the correct durable state.
- Fixed episode creation to fill missing episode numbers first, allowing EP1 to be recreated when only later episodes exist.
- Normalized agent-written episode script payloads so `<scriptItem>` wrappers are unwrapped into correct title, episode number, and clean content before saving.
- Added complete project creation settings for intro, genre, art style, target episode count, episode duration, video ratio, image quality, and project default model fields.
- Added shared project creation validation so the web API and client use the same project package defaults.
- Injected dynamic project context into each agent turn without storing that context in user-visible chat history.
- Improved project and episode production UI behavior around script workspaces, production panels, skills, markdown editing, storyboard routing, and localized labels.
- Added parsing and test coverage for storyboard input and tagged structured output edge cases.
