# Security Policy

## Supported versions

Security fixes are applied to the latest version on the `main` branch.

## Deployment boundary

This gateway is intentionally designed for controlled networks:

- It does not provide authentication for downstream clients.
- It does not apply application-level concurrency, request-body, or tool-result limits.
- It does not impose an application-level tool execution timeout.
- The default host is `0.0.0.0`, which listens on all available interfaces.

Do not expose this service directly to the public Internet. Use a VPN,
firewall, network ACL, or a trusted reverse proxy with authentication and
rate limiting in front of the gateway. Restrict access to authorized users
and networks.

## Reporting a vulnerability

Please use GitHub private vulnerability reporting for this repository when it
is enabled. Do not open a public issue with exploit details, credentials, or
private upstream addresses.

## Secrets

Keep upstream URLs, authorization headers, API keys, and other credentials in
environment variables or a secret manager. Never commit a real `.env` file,
upstream token, private key, or other credential to Git.
