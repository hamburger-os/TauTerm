# TauTerm Theme Skill — Source References

This directory is non-normative. The **only rules source** is `../SKILL.md`.

Implementation references:

- [src/styles/tokens.css](../../../../src/styles/tokens.css) — Theme + visual-performance tokens
- [src/styles/global.css](../../../../src/styles/global.css) — Surface roles, shared ambient and rendering policy
- [src/styles/controls.css](../../../../src/styles/controls.css) — Interaction roles and control states
- [src/styles/data-display.css](../../../../src/styles/data-display.css) — Table, row and badge roles
- [SegmentedControl](../../../../src/components/common/SegmentedControl.tsx) and [ProgressBar](../../../../src/components/common/ProgressBar.tsx) — Shared controls
- [src/context/ThemeContext.tsx](../../../../src/context/ThemeContext.tsx) — Theme, performance tier, and motion state
- [src/components/Layout/SpectrumAmbientBackground.tsx](../../../../src/components/Layout/SpectrumAmbientBackground.tsx) — Transform-only four-color ambient field
- [src/components/Terminal/TerminalView.tsx](../../../../src/components/Terminal/TerminalView.tsx) — Terminal visibility/paint policy
- [src/components/Layout/SplitView.tsx](../../../../src/components/Layout/SplitView.tsx) — Per-pane content surface assignment
- [src/assets/icons/prompts.md](../../../../src/assets/icons/prompts.md) — Icon generation prompts
