# Contributing to Ship

Thank you for your interest in contributing to Ship! This document provides guidelines and instructions for contributing.

## Code of Conduct

We expect all contributors to be respectful and professional in their interactions. By participating in this project, you agree to maintain a welcoming and inclusive environment.

## How to Contribute

### Reporting Issues

If you find a bug or have a feature request:

1. Check existing issues to avoid duplicates
2. Create a new issue with a clear title and description
3. Include steps to reproduce bugs
4. Add relevant labels if available

### Submitting Changes

1. Fork the repository
2. Create a feature branch (`git checkout -b feature/your-feature`)
3. Make your changes
4. Write or update tests as needed
5. Ensure all tests pass (`pnpm test`)
6. Commit your changes with clear commit messages
7. Push to your fork
8. Submit a pull request

### Pull Request Guidelines

- Keep PRs focused on a single feature or fix
- Include a clear description of changes
- Reference any related issues
- Ensure CI checks pass
- Be responsive to feedback

### Automated Codex Review

Merge requests targeting `main` receive an automated Codex review by default. For intentionally low-risk changes where the automated review would add noise, name the source branch with the `skip-codex-review/` prefix, for example:

```bash
git checkout -b skip-codex-review/docs-typo
```

This only skips the automated Codex review jobs. Normal CI, required approvals, and human review expectations still apply.

For the rest of the agent CI branch names, labels, workflow variables, and runner notes, see [Codex CI Automation Reference](docs/codex-ci-automation.md).

## Development Setup

```bash
# Install dependencies
pnpm install

# Start development servers
pnpm dev

# Run tests
pnpm test

# Type check
pnpm type-check
```

## Questions?

If you have questions, feel free to open an issue for discussion.

## License

By contributing, you agree that your contributions will be licensed under the MIT License.
