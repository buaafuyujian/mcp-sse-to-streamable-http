# Contributing

## Requirements

- Node.js `>=20.12`
- npm
- Docker is optional for container builds

## Local setup

```powershell
Copy-Item .env.example .env
# Edit .env and provide a reachable upstream endpoint.
npm ci
npm run check
```

## Before opening a pull request

Run:

```powershell
npm run check
```

Keep new tests independent of real upstream infrastructure. Use the local Mock
SSE upstream for automated tests.

Never commit real upstream URLs, authorization headers, API keys, private keys,
`.env` files, logs, or generated build artifacts.

## Pull requests

Explain the behavior change, update the README when configuration or protocol
behavior changes, and include tests for new behavior.

By contributing, you agree that your contribution will be licensed under the
MIT License in this repository.
