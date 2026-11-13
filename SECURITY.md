# Security Policy

## Supported versions

Muvka is under active development. Security fixes land on the latest release and on `main`; older
releases are not patched.

## Reporting a vulnerability

**Please do not open a public issue for security problems.**

Use GitHub's private reporting: open the repository's **Security** tab and choose
**Report a vulnerability** (private vulnerability reporting). Include:

- what you found and which component it affects (for example the Web API, the runtime host, the desktop shell,
  a provider adapter, or the task center);
- steps to reproduce, ideally with a minimal project or request;
- the Muvka version or commit and your operating system;
- the impact you expect (data exposure, code execution, credential leakage, sandbox or outbound-policy bypass).

We aim to acknowledge reports within 5 working days and to share a fix or mitigation plan within 30 days
for confirmed issues. We will credit you in the release notes unless you prefer to stay anonymous.

## Scope

In scope: the code in this repository, including the local runtime host, API routes, the agent and skill
runtime, provider adapters, the task center, and the launcher and packaging scripts.

Out of scope: vulnerabilities in third-party services or models you connect to Muvka, in third-party
dependencies (report those upstream; tell us if a dependency upgrade is needed), and issues that require
an attacker who already controls the machine or the data directory.

## Security model in brief

- Muvka is local-first: it listens on loopback by default and keeps data under the data directory
  (`~/.muvka` unless `MUVKA_DATA_DIR` is set).
- Provider API keys are stored only in a secrets file in the data directory and are not written to logs,
  error messages or client responses.
- Outbound requests are subject to an allow-by-policy outbound check; user-defined provider definitions are
  declarative and never execute user code.
- If you expose Muvka beyond loopback (reverse proxy, shared server), set up authentication, configure
  `MUVKA_ALLOWED_HOSTS` / `MUVKA_TRUST_PROXY` deliberately, and keep it off the public internet unless you
  have hardened it yourself.

Never commit API keys, tokens or personal data to the repository, and rotate any key that has been exposed.
