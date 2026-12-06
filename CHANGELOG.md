# Changelog

Product versions follow Semantic Versioning. During 0.x, an incompatible change
increments the minor version. A release is the git tag `vX.Y.Z` and the GitHub
Release of the same name.

This number is not the DLL/CLI protocol. That contract stays at protocol 3 until
`cli/civ2ctl.py` and the injected DLL change together.

## [0.1.0] - 2026-12-06

- First numbered release. This tree is the baseline: the injected DLL and launcher,
  the Python command line, the agent runner, and the local dashboard.
- The runner depends on js-agent-runtime 0.3.2.
