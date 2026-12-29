# Security

Use GitHub's private **Report a vulnerability** option if available. Otherwise ask the maintainer for a private contact channel without posting technical details. Do not include credentials, customer code, access files or personal paths in public reports. A minimal synthetic project, affected platform and version, expected behavior and observed effect are helpful.

## Working with a project

- Inspect unfamiliar builds and scripts before granting execution or opening a shell. JVM toolchains, Gradle tasks and terminals can execute code with your user permissions.
- Review the destination and expected commit before pushing or submitting a GitHub review. Use your local credential manager and GitHub CLI. Never put access tokens in remote URLs.
- Connect only files you intend every authorized Relay client to read. A client can request all saved source and visible history. Automated checks cannot detect all embedded credentials.
- Keep Relay stores and access files private and outside repositories. Stop the local server when finished. Disconnecting a project rotates access. Removing access cannot recall a client's earlier copy.
- Review local plugins before installation. An inspection or panel can read the file contents granted to it. Reports, diagnostics and exported recordings can contain source details. Review exports before sharing.
- Only send HTTP requests to a service you intend to change. Keep credentials out of shared project files. Inspect the SQL connection and destination before exporting a database.
- Treat repository text and model responses as untrusted input. Review proposed changes and run the affected tests.
- Verify the supplied compiler files with `python3 -B tools/verify.py`. These checksums detect a mismatch with the checkout. Obtain the checkout itself from a trusted source.
