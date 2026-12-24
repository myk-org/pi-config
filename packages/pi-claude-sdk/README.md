# Claude Agent SDK Provider for Pi

Use the models of your Claude plan in [Pi](https://pi.dev). The provider runs your own, unmodified `claude` through the
official [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview). You sign in with `claude` itself; the
provider never reads, stores, or sends your credentials.

```bash
claude auth login
pi install npm:@myk-org/pi-claude-sdk
pi --model claude-sdk/claude-sonnet-5-6
```

- The provider appears only when `claude` is on `PATH` (or named by `PI_CLAUDE_SDK_BINARY`) and signed in with a plan.
- The model list comes from your plan: `pi --list-models claude-sdk`.
- Pi keeps its own system prompt, tools, and compaction. Claude Code's tools and settings are off.
- Usage counts against your plan's limits.
- Instead of `claude auth login` you can use a token: run `claude setup-token` and start Pi with it in
  `CLAUDE_CODE_OAUTH_TOKEN`. When it is set, it is used instead of the login. pi-config's Podman peers always need it,
  because your login is never copied into containers.
- The Agent SDK brings its own copy of `claude` (about 330 MB) that npm downloads and this provider does not use.

Anthropic's rules for plans in other tools can change. Read
[Legal and compliance](https://code.claude.com/docs/en/legal-and-compliance) before you rely on this.

Full documentation: [Claude Agent SDK Provider](https://github.com/myk-org/pi-config/blob/main/docs/claude-sdk-provider.md).

## License

MIT
