---
alwaysApply: false
globs: ["package.json", "pyproject.toml", "requirements.txt", "Dockerfile"]
keywords: ["security-auditor", "untrusted", "adopt*", "install*", "clone*", "mcp", "pypi", "npm", "docker*", "curl", "uv add", "npx", "skill*"]
---
# External Code Security Audit

Before adopting external code from an untrusted source, delegate a full security audit to `security-auditor` and proceed only if verdict is ✅ SAFE or ⚠️ CAUTION
with acceptable risks (if ❌ UNSAFE, stop and report findings).

| Source | Audit approach |
| --- | --- |
| **Git repos / Pi skills** | Clone/download to `${PROJECT_TMP_DIR}/`, run `security-auditor` |
| **PyPI / npm packages** | Inspect source + install/`postinstall` hooks, scan code |
| **MCP servers / Docker images** | Audit server source or Dockerfile + base image provenance before adding |
| **Remote scripts** | **ALWAYS block** `curl \| bash` — download first, audit, then run if safe |

Skip when the user explicitly says "skip audit", has previously approved the source, or it's a well-known package (e.g. `requests`, `react`, `lodash`).
