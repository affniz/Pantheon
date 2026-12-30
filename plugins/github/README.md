# @pantheon-plugins/github

GitHub integration plugin for Pantheon, powered by GitHub's own [MCP server](https://github.com/github/github-mcp-server).

## Prerequisites

- [Docker](https://www.docker.com/), running: the server is a container that Pantheon starts when needed
- A GitHub [personal access token](https://github.com/settings/personal-access-tokens): fine-grained, with access to the contents, issues and pull requests of the repositories you want to use, or a classic one with the `repo` scope

## Installation

```bash
# Once, so that the first chat does not have to wait for the download
docker pull ghcr.io/github/github-mcp-server:v2.4.2@sha256:ee8e77d5aef64020a222d95900fc91064259dfd683b71db315c79a618d8eec97

export GITHUB_TOKEN=github_pat_your_token_here
pantheon plugins install ./plugins/github
```

**Upgrading from 0.1.0**, which used the archived `@modelcontextprotocol/server-github`: do the same again, then `pantheon server stop`. Some tools have new names, e.g. `create_issue` is now part of `issue_write`.

The image is pinned to one release. To use a newer one, change it in `pantheon-plugin.json` and install the plugin again.

## Available Tools

Tools are auto-discovered from the MCP server on startup, and prefixed with `github_` (the model calls `github_issue_write`). Among them:

| Tool | Description |
|------|-------------|
| `issue_read` | Details, comments and sub-issues of an issue |
| `issue_write` | Create or update an issue |
| `list_issues`, `search_issues` | Find issues |
| `pull_request_read` | Details, diff, files, reviews and status of a pull request |
| `create_pull_request` | Open a pull request |
| `list_pull_requests` | List pull requests with optional filters |
| `search_code` | Full-text code search across GitHub |
| `get_file_contents` | Read a file from a repository |
| `create_or_update_file` | Create or update a file in a repository |
| `create_branch`, `fork_repository` | Create a branch, fork a repository |

## Usage

Once installed, the GitHub tools are automatically available to all agents:

```
pantheon chat "List all open issues in owner/repo that are labeled 'bug'"
pantheon chat "Create a PR from feature/my-branch to main with the title 'Add feature X'"
pantheon chat "Search for all usages of deprecated_function in the owner/repo codebase"
```

## Configuration

Set required environment variables before starting Pantheon:

```bash
export GITHUB_TOKEN=github_pat_xxxxxxxxxxxx
```

Or add to your shell profile (`.bashrc`, `.zshrc`).

## Security

- GitHub tools are classified as `destructive` (they can modify repositories)
- So you are asked before every call; there is no "always allow" for them
- The MCP server only has access to repositories within your token's scope
