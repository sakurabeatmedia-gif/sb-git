# Security policy

## Reporting a vulnerability

Do not open a public issue for a security problem. Use the private
vulnerability report on the affected repository instead: open the
repository, go to the **Security** tab, and submit a private report.
Maintainers can read and triage it there; it is never shown publicly.

For a problem in SB Git itself (this repository), open a private
vulnerability report on this repository once it is hosted on an SB Git
instance, or open a normal issue in this repository describing the
problem without including any secret, token, or credential.

## What is (and is not) covered

- Secret scanning on push uses local patterns (AWS keys, private keys,
  generic high-entropy tokens). It is not GitHub's partner secret
  catalogue and cannot notify third-party providers.
- No code-scanning engine is bundled; the Security tab says so.
- Authentication is email + password (bcrypt), personal access tokens,
  and optional TOTP two-factor authentication. There is no default
  password and no placeholder secret: the admin account is created
  only from environment variables, and `ADMIN_JWT_SECRET` must be at
  least 32 random characters or the backend refuses to start.

## Supported versions

Only the latest commit on the main branch is supported. Older
snapshots are not patched.
