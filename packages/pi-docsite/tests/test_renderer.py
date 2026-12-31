"""Self-checks for the vendored renderer: llms-full indenting and HTML sanitizing."""

from __future__ import annotations

import pytest
from pi_docsite.renderer.renderer import (
    _ensure_blank_lines,
    _indent_fenced_blocks,
    _md_to_html,
    _sanitize_html,
)


# --- Fences -----------------------------------------------------------------
@pytest.mark.parametrize(
    "src,expected",
    [
        (
            "# Title\n\nprose\n\n```yaml\n# config.yaml\nkey: value\n\n  # indented comment\n```\n\nafter\n",
            (
                "# Title\n\nprose\n\n```yaml\n    # config.yaml\n    key: value\n\n      # indented comment\n"
                "```\n\nafter\n"
            ),
        ),
        # Fences still toggle, and every fence passing through stays indented.
        (
            "```\nplain\n```\n```sh\necho '# not a heading'\n```\n",
            "```\n    plain\n```\n```sh\n    echo '# not a heading'\n```\n",
        ),
        (
            "~~~\n# config.yaml\nkey: value\n\n~~~\nafter\n",
            "~~~\n    # config.yaml\n    key: value\n\n~~~\nafter\n",
        ),
        # A ``` line inside a ~~~ block is content, not a closer - and vice versa.
        (
            "~~~\n```\n# still inside\n```\n~~~\n",
            "~~~\n    ```\n    # still inside\n    ```\n~~~\n",
        ),
        (
            "```\n~~~\n# still inside\n~~~\n```\n",
            "```\n    ~~~\n    # still inside\n    ~~~\n```\n",
        ),
    ],
)
def test_indent_fenced_blocks_indents_only_the_fence_body(src: str, expected: str) -> None:
    assert _indent_fenced_blocks(src) == expected


@pytest.mark.parametrize(
    "markdown,expected",
    [
        ("intro\n- item\n> quote\nafter", "intro\n\n- item\n\n> quote\nafter"),
        # Fence bodies are never touched, whatever marker they use.
        (
            "intro\n- item\n> quote\n```python\n- code\n> code\n```\nafter",
            "intro\n\n- item\n\n> quote\n\n```python\n- code\n> code\n```\nafter",
        ),
        ("intro\n~~~\n- item\n> quote\n~~~\nafter", "intro\n\n~~~\n- item\n> quote\n~~~\nafter"),
        # The ``` lines inside the ~~~ block are content, not closers.
        ("intro\n~~~\n```\n- item\n```\n~~~\n- item\nafter", "intro\n\n~~~\n```\n- item\n```\n~~~\n\n- item\nafter"),
    ],
)
def test_ensure_blank_lines_skips_fence_bodies_but_not_prose(markdown: str, expected: str) -> None:
    assert _ensure_blank_lines(markdown) == expected


# --- Sanitizing: dangerous tags leave no trace ------------------------------
@pytest.mark.parametrize(
    "html,must_contain,must_not_contain",
    [
        # Known dangerous VOID tags: dropped, not escaped, leaving nothing behind.
        *[
            (
                f"<p>before {tag} after</p>",
                ["<p>before  after</p>"],
                [f"<{tag}", "evil.example"],
            )
            for tag in [
                '<embed srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;">',
                '<base href="https://evil.example">',
                '<meta http-equiv="refresh" content="0;url=https://evil.example">',
                '<link rel="stylesheet" href="https://evil.example/x.css">',
                '<input type="image" src="https://evil.example/pwn.png" onerror="alert(1)">',
                '<source srcset="https://evil.example/x.png">',
                '<track src="https://evil.example/x.vtt">',
                '<param name="movie" value="https://evil.example/x.swf">',
                '<area href="https://evil.example">',
                '<col span="2">',
            ]
        ],
        # Whitespace before ">" hid the script tag from the old regex.
        (
            '<script src="https://evil.example/x.js"></script >\n<p>body</p>',
            ["<p>body</p>"],
            ["<script", "evil.example"],
        ),
        # <base href> re-points every relative link on the page: never live,
        # never printed as a literal, in any of its shapes.
        (
            '<base href="https://evil.example">\n<p>body</p>',
            ["<p>body</p>"],
            ["<base", "&lt;base", "evil.example"],
        ),
        ('<base href="https://attacker.example/" />', [], ["<base", "&lt;base", "attacker.example"]),
        (
            '<h1 id="t">Title</h1>\n<base href="https://attacker.example">\n<p>text</p>',
            ["<p>text</p>"],
            ["<base", "&lt;base", "attacker.example"],
        ),
        # Unclosed containers with an encoded payload inside an attribute.
        *[
            (f'<{tag} srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;">', [], [f"<{tag}", "srcdoc"])
            for tag in ["iframe", "object", "embed", "form"]
        ],
    ],
)
def test_dangerous_tags_leave_no_trace_at_all(html: str, must_contain: list[str], must_not_contain: list[str]) -> None:
    cleaned = _sanitize_html(html)
    for expected in must_contain:
        assert expected in cleaned
    for leak in must_not_contain:
        assert leak not in cleaned


# --- Sanitizing: disallowed containers drop their whole content -------------
@pytest.mark.parametrize(
    "html,expected",
    [
        # Code or markup carrying tags: the payload dies with the element.
        *[
            (f"<{tag}>SECRET-PAYLOAD</{tag}><p>after</p>", "<p>after</p>")
            for tag in [
                "script",
                "style",
                "iframe",
                "object",
                "form",
                "noscript",
                "template",
                "svg",
                "math",
                "frameset",
            ]
        ],
        # The script BODY must not survive as visible text, either alone or
        # inside prose, next to escaped unknown tags, or with a src.
        ("<p>ok</p><script>window.__pwned_marker__</script><p>after</p>", "<p>ok</p><p>after</p>"),
        ("<p>before <script>alert(1)</script> after</p>", "<p>before  after</p>"),
        ('<p>keep</p><script src="x">alert(1)</script >', "<p>keep</p>"),
        ("<p>No <name> here</p><script>alert(1)</script><p>after</p>", "<p>No &lt;name&gt; here</p><p>after</p>"),
        # The documents the regression was found in: the placeholder is escaped,
        # everything the sanitizer must keep still works around it.
        ('<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe><p>after</p>', "<p>after</p>"),
        (
            '<iframe srcdoc="&lt;script&gt;alert(1)&lt;/script&gt;"></iframe><object data="evil.html"></object>',
            "",
        ),
        # `<embed>` has no end tag, so it must not open a drop region.
        ("<p>before <embed src=x> after</p>", "<p>before  after</p>"),
        # A disallowed element inside allowed markup: dropped whole.
        ("<div><iframe src='x'>hidden</iframe>visible</div>", "<div>visible</div>"),
        ("<form><p>inner</p></form><p>after</p>", "<p>after</p>"),
        # An inner </div> must not release the <form> drop and leak the rest.
        ("<form><div>hidden</div>still hidden</form><p>visible</p>", "<p>visible</p>"),
    ],
)
def test_disallowed_elements_drop_their_contents(html: str, expected: str) -> None:
    assert _sanitize_html(html) == expected


# --- Sanitizing: unknown tags are escaped, never dropped --------------------
# python-markdown passes raw HTML through, so `No <name> configured ...` reaches
# the parser as an unrecognised tag. The placeholder must stay readable - in
# prose, before other elements, with inner text, or as a void tag.
@pytest.mark.parametrize(
    "html,expected",
    [
        ("<p>No <name> configured for this repository</p>", "<p>No &lt;name&gt; configured for this repository</p>"),
        (
            "<p>No <name> configured for this repository</p><p>next</p>",
            "<p>No &lt;name&gt; configured for this repository</p><p>next</p>",
        ),
        (
            "<p>Unknown <thing> here</p><ul><li>kept</li></ul>",
            "<p>Unknown &lt;thing&gt; here</p><ul><li>kept</li></ul>",
        ),
        ("<p><thing>inner text</thing> tail</p>", "<p>&lt;thing&gt;inner text tail</p>"),
        ('<p><thing id="a b" data-x=1>text</p>', '<p>&lt;thing id="a b" data-x=1&gt;text</p>'),
        ("<p>a <xyz> b</p>", "<p>a &lt;xyz&gt; b</p>"),
        ('<p>a <foo bar="1"/> b</p>', '<p>a &lt;foo bar="1"/&gt; b</p>'),
    ],
)
def test_unknown_tags_are_escaped_not_dropped(html: str, expected: str) -> None:
    assert _sanitize_html(html) == expected


def test_markdown_table_after_prose_with_an_unknown_tag_survives() -> None:
    md = (
        'Unknown names get a *"No <name> configured for this repository"* comment.\n\n'
        "Supported names depend on the repository configuration:\n\n"
        "| Test name | Runs |\n| --- | --- |\n"
        "| `tox` | The Python test suite |\n"
        "| `pre-commit` | Runs pre-commit hooks and checks |\n"
    )
    content_html, _toc_html = _md_to_html(md)
    for expected in (
        "<table>",
        "<thead>",
        "<th>Test name</th>",
        "<th>Runs</th>",
        "<tr>",
        "<td><code>tox</code></td>",
        "<td>The Python test suite</td>",
        "<td><code>pre-commit</code></td>",
        "<td>Runs pre-commit hooks and checks</td>",
        "</table>",
    ):
        assert expected in content_html
    assert "configured for this repository" in content_html


# --- Sanitizing: URLs -------------------------------------------------------
@pytest.mark.parametrize(
    "html,expected",
    [
        (
            '<a href="javascript:alert(1)">j</a>'
            '<a href="vbscript:msgbox">v</a>'
            '<a href="//evil.example">pr</a>'
            '<img src="data:text/html;base64,PHNjcmlwdD4=">',
            '<a href="#">j</a><a href="#">v</a><a href="#">pr</a><img src="#">',
        ),
        ('<a href="javascript:alert(1)">x</a>', '<a href="#">x</a>'),
        ('<img src="data:text/html;base64,PHNjcmlwdD4=">', '<img src="#">'),
        # Browsers drop TAB/LF/CR before resolving the scheme, so this is live JS.
        ('<a href="java\tscript:alert(1)">x</a>', '<a href="#">x</a>'),
    ],
)
def test_dangerous_url_schemes_are_replaced_with_a_fragment(html: str, expected: str) -> None:
    cleaned = _sanitize_html(html)
    assert cleaned == expected
    for bad in ("javascript:", "vbscript:", "data:", "evil.example"):
        assert bad not in cleaned


# Browsers fold "\" to "/", so "\host" navigates to that authority.
_BACKSLASH_AUTHORITY_URLS = [
    "\\\\evil.example",  # \\evil.example
    "/\\evil.example",  # /\evil.example
    "\\/evil.example",  # \/evil.example
    "/\\/evil.example",  # /\evil.example
    "\\\\\\evil.example",  # \\\evil.example
    "\\\\evil.example/p",  # \\evil.example/p
    "\\\\evil.example\\p",  # \\evil.example\p
]


@pytest.mark.parametrize("url", _BACKSLASH_AUTHORITY_URLS)
def test_backslash_authority_is_rejected_in_href_and_src(url: str) -> None:
    assert _sanitize_html(f'<a href="{url}">x</a><img src="{url}">') == '<a href="#">x</a><img src="#">'


@pytest.mark.parametrize("url", _BACKSLASH_AUTHORITY_URLS)
def test_backslash_authority_stays_rejected_behind_entities_and_noise(url: str) -> None:
    # &bsol; is a real HTML5 named ref for "\" and &#47; for "/", so entity
    # encoding must not be a way around the fold.
    encoded = url.replace("\\", "&bsol;").replace("/", "&#47;")
    assert _sanitize_html(f'<a href="{encoded}">x</a>') == '<a href="#">x</a>'
    assert _sanitize_html(f'<img src="{encoded}">') == '<img src="#">'
    # TAB/LF/CR/NUL are dropped by the browser before the authority is parsed.
    assert _sanitize_html(f'<a href=" \t{url}\n ">x</a>') == '<a href="#">x</a>'


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com/x",
        "https://example.com/x",
        "mailto:someone@example.com",
        "#section",
        "#",
        "/absolute/page",
        "relative.html",
        "quick-start.html",
        "../README.md",
        "guide/webhooks.html#events",
    ],
)
def test_legitimate_urls_are_unaffected(url: str) -> None:
    # The docs link each other, the repo and their assets; none of it may break.
    html = f'<a href="{url}">x</a><img src="assets/style.css">'
    assert _sanitize_html(html) == html


def test_malformed_ipv6_authority_does_not_break_the_render() -> None:
    # urlsplit() raises ValueError on "x://["; the sanitizer must not take the
    # whole docs build down over it.
    assert _sanitize_html('<a href="x://[">x</a><p>after</p>') == '<a href="#">x</a><p>after</p>'


@pytest.mark.parametrize(
    "malformed",
    [
        "<div><p>unclosed",
        "<p>stray < lt and > gt</p>",
        '<a href="unbalanced>text</a>',
        '<p>unterminated tag <span class="x',
        "<p>a</div></span></p>stray closers",
        "<!-- unterminated comment <p>x</p>",
        "<![CDATA[<script>alert(1)</script>]]>",
    ],
)
def test_malformed_input_does_not_raise_and_leaks_no_raw_markup(malformed: str) -> None:
    try:
        cleaned = _sanitize_html(malformed)
    except Exception as exc:  # noqa: BLE001 - the guarantee under test is "never raises"
        pytest.fail(f"_sanitize_html({malformed!r}) raised {exc!r}")
    assert "<script" not in cleaned
    assert "alert(1)" not in cleaned


@pytest.mark.parametrize(
    "html,expected",
    [
        ("<div><p>unclosed", "<div><p>unclosed</p></div>"),
        ("<div><span>inner</div></span>", "<div><span>inner</span></div>"),
    ],
)
def test_unbalanced_input_is_balanced_on_output(html: str, expected: str) -> None:
    assert _sanitize_html(html) == expected


@pytest.mark.parametrize(
    "html,expected",
    [
        ("bare & ampersand < less > more", "bare &amp; ampersand &lt; less &gt; more"),
        ("<p>a &amp; b &lt; c</p>", "<p>a &amp; b &lt; c</p>"),
    ],
)
def test_text_escaping_escapes_bare_markup_and_keeps_entities(html: str, expected: str) -> None:
    assert _sanitize_html(html) == expected


# --- Sanitizing: the markup the site itself generates -----------------------


def test_toc_script_in_heading_is_neutralised() -> None:
    _content_html, toc_html = _md_to_html("# Title <script>alert(1)</script>\n\n## Sub <img src=x onerror=alert(2)>\n")
    assert "<script" not in toc_html
    assert "alert(1)" not in toc_html
    assert "onerror" not in toc_html
    assert "alert(2)" not in toc_html


def test_md_to_html_concurrent_calls_isolate_per_thread_output() -> None:
    import threading
    from concurrent.futures import ThreadPoolExecutor

    num_threads = 6
    barrier = threading.Barrier(num_threads, timeout=2.0)

    def render_worker(idx: int) -> tuple[int, str, str]:
        md = f"## Thread {idx} Heading Alpha\n\n### Thread {idx} Subheading Beta\n\nBody {idx}.\n"
        barrier.wait()
        html, toc = _md_to_html(md)
        return idx, html, toc

    with ThreadPoolExecutor(max_workers=num_threads) as executor:
        results = list(executor.map(render_worker, range(num_threads)))

    for idx, content_html, toc_html in results:
        assert f'id="thread-{idx}-heading-alpha"' in content_html
        assert f'href="#thread-{idx}-heading-alpha"' in toc_html
        assert f'href="#thread-{idx}-subheading-beta"' in toc_html
        for other in range(num_threads):
            if other != idx:
                assert f"Thread {other}" not in content_html
                assert f"Thread {other}" not in toc_html
                assert f"thread-{other}-" not in toc_html
