---
alwaysApply: false
globs: ["*.html", "*.htm", "*.svg", "*.tsx", "*.jsx"]
keywords: ["html", "preview", "browser", "frontend", "localhost", "mockup", "httpd"]
---
# File Preview

After you generate or change HTML or another file to view in a browser, save it under `$PWD` or `${PROJECT_TMP_DIR}` and run:

```bash
uv run --no-project python3 "$HOME/.pi/agent/npm/node_modules/pi-orchestrator-config/scripts/httpd.py" <file-or-folder>
```

It starts a server in the background and prints the URL. Give that URL to the user; on an error, report the error instead. The server stops by
itself when it is not used for 12 hours.
