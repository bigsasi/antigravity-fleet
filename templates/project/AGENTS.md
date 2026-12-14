# Project Agent Guide

## Overview

<!-- Briefly describe what this project does and who uses it. -->

## Architecture & Key Paths

- Source code: `src/` (update to match repository layout)
- Tests: `tests/`
- Environment & verification commands: `.agents/environment.json`

## Commands

- Install dependencies: `<install command>`
- Run tests: `<test command>`
- Lint / typecheck: `<lint/typecheck command>`
- Build: `<build command>`

## Project Conventions

- Keep changes focused, modular, and covered by automated tests.
- Never commit secrets, credentials, or machine-local paths.
- Update documentation and tests alongside behavioral changes.

## Verification

Before finishing work, run the verification commands defined in `.agents/environment.json` and confirm all checks pass.
