"""Static markdown -> HTML renderer for the documentation site.

Deterministic rendering only: no AI generation, no network, no external runtime
services. Repeated runs over identical inputs produce byte-identical HTML,
``llms.txt``, ``llms-full.txt``, and ``search-index.json``.

HTML sanitization uses a strict HTMLParser allowlist (``_HTMLAllowlistSanitizer``)
rather than regex stripping, which previously missed four bypass classes:
``<base href=...>``, ``<script src=...></script >`` (space before ``>``),
unclosed ``<iframe srcdoc="&lt;script&gt;...">``, and ``<script>`` bodies
surviving as visible text.
"""

from __future__ import annotations

import hashlib
import html as _html_mod
import logging
import re
import threading
import urllib.parse
from collections.abc import Iterable, Iterator
from html.parser import HTMLParser
from pathlib import Path
from typing import Any

import markdown
from jinja2 import Environment, FileSystemLoader, select_autoescape

logger = logging.getLogger(__name__)

# Fallback link for the generator attribution link when no repo URL is known.
# Never hardcode a specific repo URL so sites built elsewhere never leak it.
DEFAULT_BADGE_URL = "https://example.invalid"
DEFAULT_BADGE_LABEL = "pi-docsite"

# Deliberately NOT re.DOTALL, and the title is restricted to a single line
# ([^\n]+ rather than .+) so a real multi-paragraph document ending with this
# phrase is never misclassified as a stub.
_FAILURE_STUB_RE = re.compile(r"^#[ \t]+[^\n]+\n\n\*Documentation generation failed\.(?: Please re-run\.)?\*\s*$")


TEMPLATES_DIR = Path(__file__).parent / "templates"
STATIC_DIR = Path(__file__).parent / "static"
_jinja_env: Environment | None = None


def _get_jinja_env() -> Environment:
    global _jinja_env
    if _jinja_env is None:
        _jinja_env = Environment(
            loader=FileSystemLoader(str(TEMPLATES_DIR)),
            autoescape=select_autoescape(["html"]),
        )
    return _jinja_env


# Sanitizer allowlist. Anything not listed is dropped or escaped as inert text.
# Patching regex strippers does not converge against parser quirks (<base href>,
# </script >, unclosed <iframe srcdoc>, surviving script text), so we parse and
# re-serialize only allowlisted elements and attributes.
_ALLOWED_TAGS = frozenset(
    """
    p br hr h1 h2 h3 h4 h5 h6 ul ol li a code pre blockquote strong em b i del
    ins table thead tbody tfoot tr th td img span div details summary kbd sub
    sup dl dt dd
    """.split()
)

# Void elements have no closing tag, so dropping one never swallows following prose.
_VOID_TAGS = frozenset("area base br col embed hr img input link meta param source track wbr".split())

# Known active or navigational void elements: dropped outright rather than escaped
# because <base href>, <meta http-equiv=refresh>, <link>, and <embed> are attack
# surface, never documentation placeholders.
_DROP_TAGS = frozenset("area base col embed input link meta param source track".split())

# Containers whose contents are dropped along with the tag so script/style/iframe
# payloads never survive as visible text. Unknown non-dangerous tags in prose
# (e.g. ``No <name> configured``) are re-emitted as escaped inert text instead.
_DROP_CONTENT_TAGS = frozenset(
    """
    script style iframe object form noscript template svg math applet
    frameset
    """.split()
)

# Deny-by-default blocks on* handlers, style, srcdoc, and formaction without
# enumerating them. class/id stay allowed for Pygments tokens and TOC anchors.
_ALLOWED_ATTRS = frozenset("id class colspan rowspan title start type open".split())
_TAG_ATTRS: dict[str, frozenset[str]] = {
    "a": frozenset({"href"}),
    "img": frozenset({"src", "alt"}),
}

# Browsers ignore TAB/LF/CR and control bytes inside URLs before scheme parsing,
# so "java\tscript:" executes unless control noise is stripped first.
_URL_NOISE_RE = re.compile(r"[\s\x00-\x20\x7f]")


def _is_safe_url(url: str) -> bool:
    """Return True if ``url`` is safe to keep in an href/src.

    Normalization order is fixed: HTML-entity unescape first (catches
    ``&sol;&sol;host``), then control-byte stripping (catches ``java\\tscript:``),
    then backslash-to-slash folding (catches ``\\\\host`` and ``/\\host``), and
    only then scheme and protocol-relative checks.
    """
    decoded = _html_mod.unescape(url).strip()
    decoded = _URL_NOISE_RE.sub("", decoded)
    decoded = decoded.replace("\\", "/")
    lowered = decoded.lower()
    if lowered.startswith(("http://", "https://", "mailto:")):
        return True
    if decoded.startswith("#"):
        return True
    if decoded.startswith("//"):
        return False
    if decoded.startswith("/"):
        return True
    try:
        return not urllib.parse.urlsplit(decoded).scheme
    except ValueError:
        return False


class _HTMLAllowlistSanitizer(HTMLParser):
    """Re-serialise HTML, emitting only allowlisted tags and attributes.

    Text is escaped on output so malformed tags or stray ``<`` never become live
    markup. Tracks nesting depth for dropped containers so an inner closing tag
    cannot prematurely release a drop region.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self._out: list[str] = []
        self._open: list[str] = []
        self._drop_tag: str | None = None
        self._drop_depth = 0

    def _attrs(self, tag: str, attrs: list[tuple[str, str | None]]) -> str:
        allowed = _ALLOWED_ATTRS | _TAG_ATTRS.get(tag, frozenset())
        parts: list[str] = []
        for name, value in attrs:
            name = name.lower()
            if name not in allowed:
                continue
            if value is None:
                parts.append(f" {name}")
                continue
            if name in ("href", "src") and not _is_safe_url(value):
                value = "#"
            parts.append(f' {name}="{_html_mod.escape(value, quote=True)}"')
        return "".join(parts)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if self._drop_tag is not None:
            if tag == self._drop_tag:
                self._drop_depth += 1
            return
        if tag not in _ALLOWED_TAGS:
            if tag in _DROP_CONTENT_TAGS and tag not in _VOID_TAGS:
                self._drop_tag, self._drop_depth = tag, 1
                return
            if tag in _DROP_TAGS:
                return
            self._out.append(_html_mod.escape(self.get_starttag_text() or f"<{tag}>", quote=False))
            return
        rendered = f"<{tag}{self._attrs(tag, attrs)}>"
        self._out.append(rendered)
        if tag not in _VOID_TAGS:
            self._open.append(tag)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if self._drop_tag is not None:
            if tag == self._drop_tag:
                self._drop_depth -= 1
                if self._drop_depth == 0:
                    self._drop_tag = None
            return
        if tag in _VOID_TAGS or tag not in self._open:
            return
        while self._open:
            open_tag = self._open.pop()
            self._out.append(f"</{open_tag}>")
            if open_tag == tag:
                break

    def handle_data(self, data: str) -> None:
        if self._drop_tag is not None:
            return
        self._out.append(_html_mod.escape(data, quote=False))

    def handle_comment(self, data: str) -> None:
        pass

    def handle_decl(self, decl: str) -> None:
        pass

    def handle_pi(self, data: str) -> None:
        pass

    def unknown_decl(self, data: str) -> None:
        pass

    def result(self) -> str:
        self.close()
        while self._open:
            self._out.append(f"</{self._open.pop()}>")
        return "".join(self._out)


def _sanitize_html(html: str) -> str:
    """Reduce HTML to an allowlist of safe elements, attributes and URL schemes."""
    parser = _HTMLAllowlistSanitizer()
    parser.feed(html)
    return parser.result()


# A fence opens with 3+ backticks or 3+ tildes; the two never close each other.
_FENCE_RE = re.compile(r"^(`{3,}|~{3,})(.*)$")

_CODE_FENCE_ANNOTATION_RE = re.compile(r"^(`{3,}|~{3,})\d+:\d+:(.+)$", re.MULTILINE)
_CODE_FENCE_FILEPATH_RE = re.compile(r"^(`{3,}|~{3,})((?:\S+/)+\S+)\s*$", re.MULTILINE)
_CODE_FENCE_BARE_FILE_RE = re.compile(
    r"^(`{3,}|~{3,})([A-Za-z0-9_.-]+\.[A-Za-z0-9_.-]+)\s*$",
    re.MULTILINE,
)
_FENCE_TITLE_RE = re.compile(r"""(?:^|\s)title=(?:"([^"]+)"|'([^']+)'|(\S+))""")


def _fence_marker(line: str) -> tuple[str, str] | None:
    """Return ``(fence_run, rest)`` if ``line`` is a fence marker, else ``None``."""
    match = _FENCE_RE.match(line.lstrip())
    if match is None:
        return None
    return match.group(1), match.group(2).strip()


def _iter_with_fence_state(
    lines: Iterable[str],
    *,
    allow_indented: bool = True,
    strict_close: bool = True,
) -> Iterator[tuple[str, str, tuple[str, str] | None]]:
    """Yield ``(line, state, marker)`` while tracking fenced code blocks."""
    opening_fence = ""
    opening_fence_len = 0

    for line in lines:
        candidate = line.lstrip() if allow_indented else line
        match = _FENCE_RE.match(candidate)
        marker = (match.group(1), match.group(2).strip()) if match is not None else None

        if marker is not None:
            fence_run, rest = marker
            if not opening_fence:
                opening_fence = fence_run
                opening_fence_len = len(fence_run)
                yield line, "open", marker
                continue
            closes = fence_run[0] == opening_fence[0] and (
                not strict_close or (len(fence_run) >= opening_fence_len and not rest)
            )
            if closes:
                opening_fence = ""
                opening_fence_len = 0
                yield line, "close", marker
                continue

        yield line, ("inside" if opening_fence else "outside"), marker


_EXT_TO_LANG: dict[str, str] = {
    ".py": "python",
    ".js": "javascript",
    ".ts": "typescript",
    ".go": "go",
    ".java": "java",
    ".rb": "ruby",
    ".rs": "rust",
    ".sh": "bash",
    ".bash": "bash",
    ".zsh": "bash",
    ".yml": "yaml",
    ".yaml": "yaml",
    ".json": "json",
    ".toml": "toml",
    ".html": "html",
    ".css": "css",
    ".sql": "sql",
    ".md": "markdown",
    ".xml": "xml",
    ".ini": "ini",
    ".cfg": "ini",
    ".dockerfile": "dockerfile",
    ".groovy": "groovy",
    ".kt": "kotlin",
    ".swift": "swift",
    ".c": "c",
    ".cpp": "cpp",
    ".h": "c",
    ".hpp": "cpp",
    ".cs": "csharp",
    ".r": "r",
    ".pl": "perl",
    ".lua": "lua",
    ".ex": "elixir",
    ".exs": "elixir",
    ".tf": "hcl",
    ".proto": "protobuf",
    ".graphql": "graphql",
    ".scss": "scss",
    ".less": "less",
}

_FILENAME_TO_LANG: dict[str, str] = {
    "Dockerfile": "dockerfile",
    "Makefile": "makefile",
    "Jenkinsfile": "groovy",
    "Vagrantfile": "ruby",
    "Gemfile": "ruby",
    "Rakefile": "ruby",
    "Procfile": "",
    "Brewfile": "ruby",
}

_LANG_DISPLAY: dict[str, str] = {
    "python": "python",
    "py": "python",
    "javascript": "javascript",
    "js": "javascript",
    "typescript": "typescript",
    "ts": "typescript",
    "tsx": "tsx",
    "jsx": "jsx",
    "bash": "bash",
    "sh": "shell",
    "shell": "shell",
    "zsh": "zsh",
    "json": "json",
    "yaml": "yaml",
    "yml": "yaml",
    "toml": "toml",
    "html": "html",
    "css": "css",
    "go": "go",
    "rust": "rust",
    "java": "java",
    "ruby": "ruby",
    "sql": "sql",
    "dockerfile": "dockerfile",
    "docker": "dockerfile",
    "xml": "xml",
    "markdown": "markdown",
    "md": "markdown",
    "plaintext": "text",
    "text": "text",
    "ini": "ini",
    "diff": "diff",
    "pi": "pi",
}


def _lang_from_filepath(filepath: str) -> str:
    """Extract a language identifier from a file path's extension or filename."""
    filepath = filepath.strip()
    basename = filepath.rsplit("/", 1)[-1] if "/" in filepath else filepath
    if "." not in basename:
        return _FILENAME_TO_LANG.get(basename, "")
    ext = "." + basename.rsplit(".", 1)[-1].lower()
    return _EXT_TO_LANG.get(ext, "")


def _clean_code_fence_annotations(md_text: str) -> str:
    """Strip file reference annotations from outermost code fence opening lines."""

    def _replace_annotated_fence(match: re.Match[str]) -> str:
        return f"{match.group(1)}{_lang_from_filepath(match.group(2).strip())}"

    def _replace_filepath_fence(match: re.Match[str]) -> str:
        return f"{match.group(1)}{_lang_from_filepath(match.group(2))}"

    def _replace_bare_file_fence(match: re.Match[str]) -> str:
        return f"{match.group(1)}{_lang_from_filepath(match.group(2))}"

    result: list[str] = []
    for line, state, marker in _iter_with_fence_state(md_text.split("\n")):
        if state == "open" and marker is not None:
            original_line = line
            fence_run, rest = marker
            line = _CODE_FENCE_ANNOTATION_RE.sub(_replace_annotated_fence, line)
            line = _CODE_FENCE_FILEPATH_RE.sub(_replace_filepath_fence, line)
            line = _CODE_FENCE_BARE_FILE_RE.sub(_replace_bare_file_fence, line)
            if line == original_line and rest in _FILENAME_TO_LANG:
                indent = line[: len(line) - len(line.lstrip())]
                line = f"{indent}{fence_run}{_FILENAME_TO_LANG[rest]}"
        result.append(line)

    return "\n".join(result)


_FENCE_ATTR_LANG_RE = re.compile(r"^\{\s*\.([A-Za-z0-9_+-]+)")


def _display_lang_from_info(info: str) -> str:
    """Extract display language from a fence info string (including `{.python ...}` attr lists)."""
    if not info:
        return ""
    attr_match = _FENCE_ATTR_LANG_RE.match(info)
    if attr_match:
        return attr_match.group(1)
    token = info.split()[0]
    return "" if token.startswith("{") else token


def _extract_fence_metadata(md_text: str) -> tuple[str, dict[str, tuple[str, str]]]:
    """Bind language and optional ``title="..."`` directly to each top-level fenced block.

    Only top-level fences with <= 3 leading spaces are tagged with an immediate
    preceding placeholder paragraph so 4-space indented code blocks, list-indented
    blocks, and raw ``<pre>`` elements can never shift metadata onto later blocks.
    Preserves fence attribute lists such as ``{.python hl_lines="2"}`` intact.
    """
    metadata: dict[str, tuple[str, str]] = {}
    out: list[str] = []
    open_fence = ""
    open_len = 0

    for line in md_text.split("\n"):
        stripped = line.lstrip(" ")
        indent_len = len(line) - len(stripped)
        if not open_fence:
            # CommonMark: fenced blocks can have at most 3 leading spaces and no tabs.
            m_fence = _FENCE_RE.match(stripped) if indent_len <= 3 and "\t" not in line[:indent_len] else None
            if m_fence is not None:
                fence_run, info = m_fence.group(1), m_fence.group(2).strip()
                open_fence = fence_run
                open_len = len(fence_run)
                title = ""
                title_match = _FENCE_TITLE_RE.search(info)
                if title_match:
                    title = title_match.group(1) or title_match.group(2) or title_match.group(3) or ""
                    info = _FENCE_TITLE_RE.sub("", info).strip()
                lang = _display_lang_from_info(info)
                # Python-Markdown fenced_code accepts either `{.lang ...}` attribute lists
                # or a single language token; trailing Docusaurus-style hints like `jsx {1,4-6}`
                # must be reduced to `lang` so the fence still renders as a code block.
                emitted_info = info if (info.startswith("{") and info.endswith("}")) else lang
                token = f"PIDOCSITEFENCEMETA{len(metadata)}TOKEN"
                while token in md_text:
                    token += "X"
                metadata[token] = (lang, title)
                if out and out[-1].strip() != "":
                    out.append("")
                out.append(token)
                out.append("")
                out.append(f"{' ' * indent_len}{fence_run}{emitted_info}")
                continue
        else:
            m_close = _FENCE_RE.match(stripped) if indent_len <= 3 and "\t" not in line[:indent_len] else None
            if (
                m_close is not None
                and m_close.group(1)[0] == open_fence[0]
                and len(m_close.group(1)) >= open_len
                and not m_close.group(2).strip()
            ):
                open_fence = ""
                open_len = 0
                out.append(line)
                continue

        out.append(line)

    return "\n".join(out), metadata


def _ensure_blank_lines(md_text: str) -> str:
    """Ensure blank lines before markdown block elements outside code fences."""
    result: list[str] = []
    for i, (line, state, _marker) in enumerate(_iter_with_fence_state(md_text.split("\n"))):
        stripped = line.lstrip()
        indent = len(line) - len(stripped)

        if state not in ("inside", "close") and indent == 0 and i > 0 and result and result[-1].strip() != "":
            needs_blank = False
            prev_stripped = result[-1].lstrip()

            is_quote = stripped == ">" or stripped.startswith("> ")
            prev_is_quote = prev_stripped == ">" or prev_stripped.startswith("> ")
            if (
                (stripped.startswith(("- ", "* ")) and not prev_stripped.startswith(("- ", "* ")))
                or re.match(r"^\d+\. ", stripped)
                and not re.match(r"^\d+\. ", prev_stripped)
                or is_quote
                and not prev_is_quote
                or _FENCE_RE.match(stripped) is not None
                and _FENCE_RE.match(prev_stripped) is None
            ):
                needs_blank = True

            if needs_blank:
                result.append("")

        result.append(line)

    return "\n".join(result)


def _wrap_tables(content_html: str) -> str:
    """Wrap each table in a horizontally scrollable div."""
    return re.sub(
        r"(<table\b[^>]*>.*?</table>)",
        r'<div class="table-wrap">\1</div>',
        content_html,
        flags=re.DOTALL,
    )


_CODE_BLOCK_RE = re.compile(
    r"(?:<p>(PIDOCSITEFENCEMETA\d+TOKENX*)</p>\s*)?"
    r'(<div class="highlight"><pre>.*?</pre></div>|<pre><code[^>]*>.*?</code></pre>)',
    re.DOTALL,
)
_LANG_CLASS_RE = re.compile(r'class="[^"]*language-([A-Za-z0-9_+-]+)')


def _wrap_code_blocks(content_html: str, fence_metadata: dict[str, tuple[str, str]]) -> str:
    """Wrap rendered code blocks with a crisp header bar (language + optional filename)."""

    def _replace(match: re.Match[str]) -> str:
        token = match.group(1)
        block = match.group(2)
        lang, title = fence_metadata.get(token, ("", "")) if token else ("", "")
        if not lang:
            lang_match = _LANG_CLASS_RE.search(block)
            if lang_match:
                lang = lang_match.group(1)
        display_lang = _LANG_DISPLAY.get(lang.lower(), lang.lower()) if lang else "text"
        escaped_lang = _html_mod.escape(display_lang)
        if title:
            escaped_title = _html_mod.escape(title)
            label_html = (
                f'<span class="code-filename">{escaped_title}</span>'
                f'<span class="code-sep">&middot;</span>'
                f"<span>{escaped_lang}</span>"
            )
        else:
            label_html = f"<span>{escaped_lang}</span>"
        return (
            '<div class="code-block">'
            '<div class="code-header">'
            f'<span class="code-lang">{label_html}</span></div>'
            f"{block}"
            "</div>"
        )

    wrapped = _CODE_BLOCK_RE.sub(_replace, content_html)
    # Clean any stray marker whose fence did not emit a code block (e.g., malformed markdown).
    for token in fence_metadata:
        wrapped = wrapped.replace(f"<p>{token}</p>", "")
    return wrapped


def _icon_svg(inner: str) -> str:
    return (
        '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" '
        'stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
        f"{inner}</svg>"
    )


# Callout metadata (trusted internal SVGs injected ONLY after HTML sanitization).
_INFO_SVG = _icon_svg('<circle cx="12" cy="12" r="10"/><path d="M12 16v-4m0-4h.01"/>')
_TIP_SVG = _icon_svg(
    '<path d="M9 18h6m-5 4h4M12 2a7 7 0 0 0-4 12.74V17a1 1 0 0 0 1 1h6a1 1 0 0 0 1-1v-2.26A7 7 0 0 0 12 2Z"/>'
)
_STAR_SVG = _icon_svg('<path d="M12 2 15 8.5 22 9.3 17 14 18.3 21 12 17.7 5.7 21 7 14 2 9.3 9 8.5 12 2Z"/>')
_WARNING_SVG = _icon_svg(
    '<path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3'
    'L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4m0 4h.01"/>'
)
_DANGER_SVG = _icon_svg(
    '<polygon points="7.86 2 16.14 2 22 7.86 22 16.14 16.14 22 7.86 22 2 16.14 2 7.86 7.86 2"/>'
    '<line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>'
)

_CALLOUT_META: dict[str, tuple[str, str, str]] = {
    "note": ("note", "Note", _INFO_SVG),
    "info": ("note", "Note", _INFO_SVG),
    "tip": ("tip", "Tip", _TIP_SVG),
    "hint": ("tip", "Tip", _TIP_SVG),
    "important": ("important", "Important", _STAR_SVG),
    "warning": ("warning", "Warning", _WARNING_SVG),
    "caution": ("danger", "Caution", _DANGER_SVG),
    "danger": ("danger", "Danger", _DANGER_SVG),
    "error": ("danger", "Error", _DANGER_SVG),
}

_BLOCKQUOTE_RE = re.compile(r"<blockquote>(.*?)</blockquote>", re.DOTALL)
_GFM_ALERT_RE = re.compile(
    r"^\s*<p>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(?:<br\s*/?>|\n)?\s*(.*?)</p>(.*)$",
    re.DOTALL | re.IGNORECASE,
)
_LEGACY_CALLOUT_RE = re.compile(
    r"^\s*<p>\s*<strong>(note|info|tip|hint|important|warning|caution|danger|error):?</strong>:?\s*(.*?)</p>(.*)$",
    re.DOTALL | re.IGNORECASE,
)


def _upgrade_callouts(content_html: str) -> str:
    """Convert sanitized GFM alert and legacy bold-prefix blockquotes into structured callouts."""

    def _replace(match: re.Match[str]) -> str:
        inner = match.group(1)
        gfm = _GFM_ALERT_RE.match(inner)
        if gfm:
            key = gfm.group(1).lower()
            first_body = gfm.group(2).strip()
            rest = gfm.group(3).strip()
        else:
            legacy = _LEGACY_CALLOUT_RE.match(inner)
            if not legacy:
                return match.group(0)
            key = legacy.group(1).lower()
            first_body = legacy.group(2).strip()
            rest = legacy.group(3).strip()

        kind, label, icon_svg = _CALLOUT_META[key]
        body_parts: list[str] = []
        if first_body:
            body_parts.append(f"<p>{first_body}</p>")
        if rest:
            body_parts.append(rest)
        body_html = "\n".join(body_parts)
        return (
            f'<div class="callout callout-{kind}" role="note">'
            f'<div class="callout-title">{icon_svg}<span>{label}</span></div>'
            f'<div class="callout-body">{body_html}</div>'
            "</div>"
        )

    return _BLOCKQUOTE_RE.sub(_replace, content_html)


_HEADING_WITH_ID_RE = re.compile(r'(<h([23])\s+id="([^"]+)">)(.*?)(</h\2>)', re.DOTALL)
_LEAD_PARAGRAPH_RE = re.compile(r"(</h1>\s*)<p>(.*?)</p>", re.DOTALL)


def _decorate_headings_and_lead(content_html: str) -> str:
    """Add lead class to the intro paragraph after H1 and subtle # anchors to H2/H3."""
    content_html = _LEAD_PARAGRAPH_RE.sub(r'\1<p class="lead">\2</p>', content_html, count=1)

    def _add_anchor(match: re.Match[str]) -> str:
        open_tag, _level, hid, inner, close_tag = match.groups()
        return (
            f'{open_tag}{inner} <a class="heading-anchor" href="#{hid}" aria-label="Link to section">#</a>{close_tag}'
        )

    return _HEADING_WITH_ID_RE.sub(_add_anchor, content_html)


_SECTION_SPLIT_RE = re.compile(r"(<h2\b[^>]*>.*?</h2>)", re.DOTALL)
_NUMBERED_H3_RE = re.compile(r'(<h3\s+id="([^"]+)">)\s*(\d+)\.\s+(.*?)(</h3>)', re.DOTALL)


def _is_top_level_offset(fragment: str, pos: int) -> bool:
    """True when ``pos`` is not inside an unclosed container like <blockquote> or <details>."""
    prefix = fragment[:pos].lower()
    for tag in ("blockquote", "details", "div", "table"):
        opens = len(re.findall(rf"<{tag}\b", prefix))
        closes = prefix.count(f"</{tag}>")
        if opens != closes:
            return False
    return True


def _enhance_numbered_steps(content_html: str) -> str:
    """Wrap consecutive sequential top-level numbered H3 subsections (1., 2., 3.) in a stepped timeline."""
    parts = _SECTION_SPLIT_RE.split(content_html)
    out: list[str] = []
    for part in parts:
        if part.startswith("<h2"):
            out.append(part)
            continue
        matches = [m for m in _NUMBERED_H3_RE.finditer(part) if _is_top_level_offset(part, m.start())]
        nums = [int(m.group(3)) for m in matches]
        if len(nums) >= 2 and nums == list(range(1, len(nums) + 1)):
            prefix = part[: matches[0].start()]
            steps_html: list[str] = ['<div class="steps">']
            for idx, m in enumerate(matches):
                step_num = m.group(3)
                heading = f"{m.group(1)}{m.group(4)}{m.group(5)}"
                body_end = matches[idx + 1].start() if idx + 1 < len(matches) else len(part)
                body = part[m.end() : body_end]
                steps_html.append(f'<div class="step"><span class="step-num">{step_num}</span>{heading}{body}</div>')
            steps_html.append("</div>")
            out.append(prefix + "".join(steps_html))
        else:
            out.append(part)
    return "".join(out)


_MARKDOWN = markdown.Markdown(
    extensions=["fenced_code", "codehilite", "tables", "toc"],
    extension_configs={
        "codehilite": {"css_class": "highlight", "guess_lang": False},
        "toc": {"toc_depth": "2-3"},
    },
)
_MARKDOWN_LOCK = threading.Lock()


_MD_GFM_ALERT_RE = re.compile(
    r"^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\n|$)",
    re.IGNORECASE,
)
_MD_LEGACY_CALLOUT_RE = re.compile(
    r"^\s*\*\*(note|info|tip|hint|important|warning|caution|danger|error):?\*\*:?[ \t]*",
    re.IGNORECASE,
)
# CommonMark: a blockquote marker has at most 3 leading spaces (4+ is an indented code block).
_QUOTE_LINE_RE = re.compile(r"^[ ]{0,3}>(?:[ \t]?|$)")
_REF_LINK_DEF_RE = re.compile(r"^[ ]{0,3}\[[^\]]+\]:[ \t]+\S")
_ATTR_ID_RE = re.compile(r'\bid="([^"]+)"')


def _collect_reference_defs(md_text: str) -> str:
    """Collect Markdown link reference definitions outside code fences."""
    defs: list[str] = []
    for line, state, _marker in _iter_with_fence_state(md_text.split("\n")):
        if state == "outside" and _REF_LINK_DEF_RE.match(line):
            defs.append(line)
    return "\n".join(defs)


def _extract_callout_blocks(md_text: str) -> tuple[str, list[tuple[str, str, str, str, str]]]:
    """Extract top-level callout blockquotes before Markdown parsing.

    python-markdown's ``fenced_code`` extension does not parse fenced code
    blocks nested inside ``> `` blockquotes. Extracting callout blockquotes and
    rendering their de-quoted inner Markdown through the full sanitized
    pipeline ensures nested fenced code blocks, lists, and tables render
    natively with syntax highlighting and headers.
    """
    lines = list(_iter_with_fence_state(md_text.split("\n")))
    out: list[str] = []
    callouts: list[tuple[str, str, str, str, str]] = []
    i = 0
    n = len(lines)

    while i < n:
        line, state, _marker = lines[i]
        prev_is_list = bool(out and re.match(r"^[ \t]*(?:[-*+]|\d+\.)[ \t]+", out[-1]))
        is_indented_list_quote = prev_is_list and line.startswith(" ")
        if state == "outside" and not is_indented_list_quote and _QUOTE_LINE_RE.match(line):
            block_lines: list[str] = []
            j = i
            while j < n and lines[j][1] == "outside" and _QUOTE_LINE_RE.match(lines[j][0]):
                block_lines.append(re.sub(r"^[ ]{0,3}>[ \t]?", "", lines[j][0], count=1))
                j += 1
            inner_md = "\n".join(block_lines)
            gfm = _MD_GFM_ALERT_RE.match(inner_md)
            legacy = None if gfm else _MD_LEGACY_CALLOUT_RE.match(inner_md)
            if gfm or legacy:
                key = (gfm.group(1) if gfm else legacy.group(1)).lower()  # type: ignore[union-attr]
                rest_md = inner_md[(gfm.end() if gfm else legacy.end()) :].lstrip("\n")  # type: ignore[union-attr]
                kind, label, icon_svg = _CALLOUT_META[key]
                idx = len(callouts)
                token = f"PIDOCSITECALLOUTPLACEHOLDER{idx}TOKEN"
                while token in md_text:
                    token += "X"
                callouts.append((token, kind, label, icon_svg, rest_md))
                if out and out[-1].strip() != "":
                    out.append("")
                out.append(token)
                if j < n and lines[j][0].strip() != "":
                    out.append("")
                i = j
                continue
        out.append(line)
        i += 1

    return "\n".join(out), callouts


def _dedupe_callout_ids(callout_html: str, used_ids: set[str]) -> str:
    """Disambiguate any heading/element ID inside a callout that collides with outer IDs."""

    def _replace_id(match: re.Match[str]) -> str:
        base = match.group(1)
        candidate = base
        suffix = 1
        while candidate in used_ids:
            candidate = f"{base}-{suffix}"
            suffix += 1
        used_ids.add(candidate)
        return f'id="{candidate}"'

    return _ATTR_ID_RE.sub(_replace_id, callout_html)


def _render_markdown_body(md_text: str) -> tuple[str, str]:
    """Run markdown -> sanitize -> wrap tables/code blocks. Returns (html, toc)."""
    md_text = _clean_code_fence_annotations(md_text)
    md_text, fence_metadata = _extract_fence_metadata(md_text)
    md_text = _ensure_blank_lines(md_text)
    with _MARKDOWN_LOCK:
        raw_html = _MARKDOWN.reset().convert(md_text)
        raw_toc = getattr(_MARKDOWN, "toc", "")
    content_html = _sanitize_html(raw_html)
    content_html = _wrap_tables(content_html)
    content_html = _wrap_code_blocks(content_html, fence_metadata)
    return content_html, raw_toc


def _md_to_html(md_text: str) -> tuple[str, str]:
    """Convert markdown to HTML. Returns (content_html, toc_html)."""
    ref_defs = _collect_reference_defs(md_text)
    outer_md, callouts = _extract_callout_blocks(md_text)
    content_html, raw_toc = _render_markdown_body(outer_md)
    # Run heading decoration and step timelines on outer HTML BEFORE inserting
    # callout bodies so step wrappers never cross a callout boundary.
    content_html = _decorate_headings_and_lead(content_html)
    content_html = _enhance_numbered_steps(content_html)

    used_ids = set(_ATTR_ID_RE.findall(content_html))
    for token, kind, label, icon_svg, inner_md in callouts:
        scoped_md = f"{inner_md}\n\n{ref_defs}" if ref_defs else inner_md
        inner_html, _ = _render_markdown_body(scoped_md)
        inner_html = _dedupe_callout_ids(inner_html, used_ids)
        callout_html = (
            f'<div class="callout callout-{kind}" role="note">'
            f'<div class="callout-title">{icon_svg}<span>{label}</span></div>'
            f'<div class="callout-body">{inner_html}</div>'
            "</div>"
        )
        content_html = content_html.replace(f"<p>{token}</p>", callout_html, 1)

    content_html = _upgrade_callouts(content_html)
    toc_html = _sanitize_html(raw_toc)
    return content_html, toc_html


def _asset_version() -> str:
    """Short content hash of the static assets, for cache-busting URLs."""
    digest = hashlib.sha256()
    for path in sorted(STATIC_DIR.iterdir()):
        if path.is_file():
            digest.update(path.name.encode())
            digest.update(path.read_bytes())
    return digest.hexdigest()[:10]


def _brand_glyph(project_name: str) -> str:
    """Short geometric glyph for the top-bar brand mark."""
    clean = (project_name or "D").strip()
    if clean.lower().startswith("pi-") or clean.lower() == "pi":
        return "π"
    return clean[0].upper() if clean else "D"


def render_page(
    markdown_content: str,
    page_title: str,
    project_name: str,
    tagline: str,
    navigation: list[dict[str, Any]],
    current_slug: str,
    prev_page: dict[str, str] | None = None,
    next_page: dict[str, str] | None = None,
    repo_url: str = "",
    version: str | None = None,
    search_index: str | None = None,
    badge_label: str = DEFAULT_BADGE_LABEL,
    asset_version: str | None = None,
    group_title: str = "",
) -> str:
    env = _get_jinja_env()
    template = env.get_template("page.html")
    content_html, toc_html = _md_to_html(markdown_content)
    BADGE_HEAD, BADGE_ACCENT = _badge_parts(badge_label)
    if not group_title:
        for grp in navigation:
            if any(p.get("slug") == current_slug for p in grp.get("pages", [])):
                group_title = grp.get("group", "")
                break
    return template.render(
        title=page_title,
        project_name=project_name,
        brand_glyph=_brand_glyph(project_name),
        tagline=tagline,
        content=content_html,
        toc=toc_html,
        navigation=navigation,
        current_slug=current_slug,
        group_title=group_title,
        prev_page=prev_page,
        next_page=next_page,
        repo_url=repo_url,
        badge_url=_safe_badge_url(repo_url),
        BADGE_HEAD=BADGE_HEAD,
        BADGE_ACCENT=BADGE_ACCENT,
        search_index=search_index,
        asset_version=_asset_version() if asset_version is None else asset_version,
        version=version,
    )


def render_index(
    project_name: str,
    tagline: str,
    navigation: list[dict[str, Any]],
    repo_url: str = "",
    version: str | None = None,
    search_index: str | None = None,
    badge_label: str = DEFAULT_BADGE_LABEL,
    asset_version: str | None = None,
    install_command: str = "",
    start_here_slugs: list[str] | None = None,
    hero_intro_markdown: str = "",
) -> str:
    env = _get_jinja_env()
    template = env.get_template("index.html")
    BADGE_HEAD, BADGE_ACCENT = _badge_parts(badge_label)

    all_pages = [p for g in navigation for p in g.get("pages", [])]
    page_by_slug = {p["slug"]: p for p in all_pages}

    start_pages: list[dict[str, Any]] = []
    if start_here_slugs:
        start_pages = [page_by_slug[s] for s in start_here_slugs if s in page_by_slug][:3]
    elif navigation:
        start_pages = list(navigation[0].get("pages", []))[:3]

    primary_cta = start_pages[0] if start_pages else (all_pages[0] if all_pages else None)

    start_slugs = {p["slug"] for p in start_pages}
    directory_groups: list[dict[str, Any]] = []
    for grp in navigation:
        remaining = [p for p in grp.get("pages", []) if p["slug"] not in start_slugs]
        if remaining:
            directory_groups.append({**grp, "pages": remaining})

    hero_intro_html = ""
    if hero_intro_markdown.strip():
        hero_intro_html, _ = _md_to_html(hero_intro_markdown)

    return template.render(
        title=project_name,
        project_name=project_name,
        brand_glyph=_brand_glyph(project_name),
        tagline=tagline,
        navigation=navigation,
        start_pages=start_pages,
        directory_groups=directory_groups,
        primary_cta=primary_cta,
        install_command=install_command.strip(),
        hero_intro_html=hero_intro_html,
        repo_url=repo_url,
        current_slug="",
        badge_url=_safe_badge_url(repo_url),
        BADGE_HEAD=BADGE_HEAD,
        BADGE_ACCENT=BADGE_ACCENT,
        asset_version=_asset_version() if asset_version is None else asset_version,
        search_index=search_index,
        version=version,
    )


def _badge_parts(label: str) -> tuple[str, str]:
    """Split the badge label on its first '-' so the suffix keeps the accent styling."""
    head, sep, tail = (label or DEFAULT_BADGE_LABEL).partition("-")
    parts = (head, f"{sep}{tail}") if sep else (head, "")
    logger.debug("badge_parts: label=%s head=%s accent=%s", label, parts[0], parts[1])
    return parts


def _safe_badge_url(repo_url: str) -> str:
    """Badge href, scheme-checked."""
    return repo_url if repo_url and _is_safe_url(repo_url) else DEFAULT_BADGE_URL


def _build_search_index(pages: dict[str, str], plan: dict[str, Any]) -> list[dict[str, str]]:
    index: list[dict[str, str]] = []
    title_map: dict[str, str] = {}
    group_map: dict[str, str] = {}
    desc_map: dict[str, str] = {}
    for group in plan.get("navigation", []):
        group_name = group.get("group", "")
        for page in group.get("pages", []):
            slug = page.get("slug", "")
            title_map[slug] = page.get("title", "")
            group_map[slug] = group_name
            desc_map[slug] = page.get("description", "")
    for slug, content in pages.items():
        entry: dict[str, str] = {
            "slug": slug,
            "title": title_map.get(slug, slug),
            "content": content,
        }
        if group_map.get(slug):
            entry["group"] = group_map[slug]
        if desc_map.get(slug):
            entry["description"] = desc_map[slug]
        index.append(entry)
    return index


def _build_llms_txt(
    plan: dict[str, Any],
    navigation: list[dict[str, Any]] | None = None,
) -> str:
    """Build llms.txt index file."""
    project_name = plan.get("project_name", "Documentation")
    tagline = plan.get("tagline", "")
    nav = navigation if navigation is not None else plan.get("navigation", [])
    lines = [f"# {project_name}", ""]
    if tagline:
        lines.extend([f"> {tagline}", ""])
    for group in nav:
        lines.extend([f"## {group.get('group', '')}", ""])
        for page in group.get("pages", []):
            desc = page.get("description", "")
            page_title = page.get("title", "")
            page_slug = page.get("slug", "")
            if desc:
                lines.append(f"- [{page_title}]({page_slug}.md): {desc}")
            else:
                lines.append(f"- [{page_title}]({page_slug}.md)")
        lines.append("")
    return "\n".join(lines)


def _iter_indented_fenced_lines(text: str) -> Iterator[str]:
    """Yield lines of ``text`` with fenced code block bodies indented by 4 spaces."""
    for line, state, _marker in _iter_with_fence_state(
        text.split("\n"),
        allow_indented=False,
        strict_close=False,
    ):
        if state == "inside" and line.strip():
            yield f"    {line}"
        else:
            yield line


def _indent_fenced_blocks(text: str) -> str:
    """Indent the body of every fenced code block by 4 spaces, fences unchanged."""
    return "\n".join(_iter_indented_fenced_lines(text))


def _build_llms_full_txt(
    plan: dict[str, Any],
    pages: dict[str, str],
    navigation: list[dict[str, Any]] | None = None,
    *,
    strip_trailing: bool = False,
) -> str:
    """Build llms-full.txt with all content concatenated."""
    project_name = plan.get("project_name", "Documentation")
    tagline = plan.get("tagline", "")
    nav = navigation if navigation is not None else plan.get("navigation", [])
    lines: list[str] = []

    def _append(raw: str) -> None:
        if not strip_trailing:
            lines.append(raw)
        elif "\n" in raw:
            lines.extend(part.rstrip() for part in raw.split("\n"))
        else:
            lines.append(raw.rstrip())

    _append(f"# {project_name}")
    lines.append("")
    if tagline:
        _append(f"> {tagline}")
        lines.append("")
    lines.extend(["---", ""])
    for group in nav:
        for page in group.get("pages", []):
            slug = page.get("slug", "")
            _append(f"Source: {slug}.md")
            lines.append("")
            indented = _iter_indented_fenced_lines(pages.get(slug, ""))
            if strip_trailing:
                lines.extend(line.rstrip() for line in indented)
            else:
                lines.extend(indented)
            lines.extend(["", "---", ""])
    if strip_trailing:
        while lines and not lines[-1]:
            lines.pop()
        return "\n".join(lines) + "\n"
    return "\n".join(lines)
