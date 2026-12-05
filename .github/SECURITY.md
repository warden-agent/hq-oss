# Security

## Reporting a vulnerability

Please report it privately: open this repository's **Security** tab and choose **Report a vulnerability**. Don't open a public issue, pull request or discussion with the details.

If that button isn't there, open an issue that only asks for a private way to reach the maintainer, with no details of the problem.

Please include what HQ version or commit you ran, your operating system, and the steps that show the problem.

## What counts

HQ runs on your own computer and starts coding agents for you. Reports about any of these are welcome:

- something that lets code in a project (a branch, a dependency, a test) run outside HQ's sandbox, or read or change files the sandbox should keep from it;
- a way for a web page or another program on the machine to use HQ's servers (they listen only on 127.0.0.1);
- secrets (tokens, `.env` files, credentials) that HQ shows, logs, stores or sends where it shouldn't;
- the npm package or its release workflow shipping something it shouldn't.

HQ's sandbox protects your machine from accidents and careless code; it isn't a full security boundary against a determined attacker (see the README). A way past it is still worth reporting.

## Supported versions

Only the latest release gets fixes.
