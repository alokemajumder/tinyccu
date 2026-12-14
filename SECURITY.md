# Security policy

Tiny CCU is a public, read-only visualisation: it has no user accounts and stores no personal data. It does hold API keys for its data sources as Cloudflare Worker secrets.

## Reporting a vulnerability

If you find a security problem (for example a way to read the Worker's secrets, run up its data-provider quotas, or inject content into the page), please **do not open a public issue**. Instead, report it privately through GitHub's [private vulnerability reporting](https://github.com/alokemajumder/tinyccu/security/advisories/new).

Please include what you found, how to reproduce it, and its impact. You will get a reply as soon as the maintainer can, and credit in the fix if you would like it.

## Supported versions

Only the live site at [tinyccu.com](https://tinyccu.com) and the `main` branch are supported.
