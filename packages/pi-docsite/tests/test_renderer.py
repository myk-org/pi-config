"""Self-checks for the vendored renderer: llms-full indenting and HTML sanitizing."""

from __future__ import annotations

import pi_docsite.renderer.renderer as renderer_module
import pytest
from pi_docsite.renderer.renderer import (
    DEFAULT_BADGE_LABEL,
    _badge_parts,
    _clean_code_fence_annotations,
    _ensure_blank_lines,
    _indent_fenced_blocks,
    _md_to_html,
    _sanitize_html,
    render_index,
    render_page,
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


def test_cleans_annotations_only_on_outermost_code_fence() -> None:
    markdown = "```135:150:src/example.py\nprint('outer')\n```\n\n````markdown\n```config.yaml\nkey: value\n```\n````\n"
    cleaned = _clean_code_fence_annotations(markdown)
    assert "```python" in cleaned
    assert "```config.yaml" in cleaned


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


@pytest.mark.parametrize(
    "lines,states",
    [
        (
            ["# Title", "````markdown", "```yaml", "# inner", "```", "````", "prose"],
            ["outside", "open", "inside", "inside", "inside", "close", "outside"],
        ),
        (["prose", "~~~sh", "```", "~~~"], ["outside", "open", "inside", "close"]),
    ],
)
def test_iter_with_fence_state_tracks_nested_fences(lines: list[str], states: list[str]) -> None:
    assert [state for _, state, _ in renderer_module._iter_with_fence_state(lines)] == states


def test_build_llms_full_txt_strip_trailing_matches_post_pass_normalization() -> None:
    plan = {
        "project_name": "Demo  ",
        "tagline": "Line one  \nLine two\t",
        "navigation": [{"group": "G", "pages": [{"slug": "a", "title": "A"}, {"slug": "b", "title": "B"}]}],
    }
    pages = {
        "a": "# A  \n\n```yaml\n# comment  \nkey: val  \n   \n```\n\nend  \n\n",
        "b": "~~~sh\necho hi  \n~~~\n",
    }
    raw = renderer_module._build_llms_full_txt(plan, pages)
    expected = "\n".join(line.rstrip() for line in raw.split("\n")).rstrip("\n") + "\n"
    actual = renderer_module._build_llms_full_txt(plan, pages, strip_trailing=True)
    assert actual == expected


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


def test_allowed_elements_survive_with_their_allowed_attributes() -> None:
    html = (
        '<p class="lead" id="intro">text</p>'
        "<ul><li><strong>bold</strong> <em>it</em></li></ul>"
        '<table><tr><th colspan="2" title="H">H</th></tr></table>'
    )
    assert _sanitize_html(html) == html
    # Event handlers and inline style are dropped, allowed attributes stay.
    cleaned = _sanitize_html('<p class="x" id="y" onclick="evil()" style="color:red">t</p>')
    assert cleaned == '<p class="x" id="y">t</p>'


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


def test_legitimate_relative_links_survive_markdown_rendering() -> None:
    content_html, _toc_html = _md_to_html("See [next](quick-start.html) and [repo](../README.md).\n")
    assert 'href="quick-start.html"' in content_html
    assert 'href="../README.md"' in content_html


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
def test_pygments_span_classes_inside_pre_code_survive() -> None:
    html = '<pre><code><span class="k">def</span> <span class="nf">f</span><span class="p">():</span></code></pre>'
    assert _sanitize_html(html) == html


def test_heading_ids_survive_so_toc_links_keep_working() -> None:
    assert _sanitize_html('<h2 id="install">Install</h2>') == '<h2 id="install">Install</h2>'
    content_html, toc_html = _md_to_html("## First Heading\n\ntext\n\n### Second Heading\n")
    for anchor in ("first-heading", "second-heading"):
        assert f'id="{anchor}"' in content_html
        assert f'href="#{anchor}"' in toc_html


def test_toc_script_in_heading_is_neutralised() -> None:
    _content_html, toc_html = _md_to_html("# Title <script>alert(1)</script>\n\n## Sub <img src=x onerror=alert(2)>\n")
    assert "<script" not in toc_html
    assert "alert(1)" not in toc_html
    assert "onerror" not in toc_html
    assert "alert(2)" not in toc_html


def test_md_to_html_resets_toc_state_across_calls() -> None:
    first_content, first_toc = _md_to_html("## Overview\n\nBody text.\n")
    _md_to_html("## First Page Heading\n")
    second_content, second_toc = _md_to_html("## Overview\n\nBody text.\n")

    # Same markdown rendered again: identical ids, no _1 suffix, no leak from
    # the intervening call.
    assert 'id="overview"' in first_content
    assert 'id="overview"' in second_content
    assert "overview_1" not in second_content
    assert second_content == first_content
    assert second_toc == first_toc
    assert "First Page Heading" not in second_toc
    assert "Overview" in second_toc


def test_md_to_html_concurrent_calls_isolate_per_thread_output() -> None:
    import threading
    from concurrent.futures import ThreadPoolExecutor

    num_threads = 6
    barrier = threading.Barrier(num_threads, timeout=2.0)

    def render_worker(idx: int) -> tuple[int, str, str]:
        md = f"## Thread {idx} Heading Alpha\n\n### Thread {idx} Subheading Beta\n\nBody {idx}.\n"
        barrier.wait()
        return idx, *_md_to_html(md)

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


# --- Badge and asset versioning ---------------------------------------------
def test_badge_parts_splits_on_first_dash() -> None:
    assert _badge_parts("pi-docsite") == ("pi", "-docsite")
    assert _badge_parts("docs") == ("docs", "")
    assert _badge_parts("") == ("pi", "-docsite")  # empty falls back to the default


def test_render_page_badge_uses_the_default_and_custom_labels() -> None:
    # The label used to be the literal "pi-config", so every vendored site rendered
    # a badge naming this repo while linking to the consumer's own repository.
    def page(badge_label: str | None = None) -> str:
        if badge_label is None:
            return render_page(
                markdown_content="# T",
                page_title="T",
                project_name="p",
                tagline="",
                navigation=[],
                current_slug="t",
            )
        return render_page(
            markdown_content="# T",
            page_title="T",
            project_name="p",
            tagline="",
            navigation=[],
            current_slug="t",
            badge_label=badge_label,
        )

    default_html = page()
    assert DEFAULT_BADGE_LABEL in default_html
    assert 'brand-accent">-config<' not in default_html
    assert 'brand-accent">-docsite<' in default_html

    custom = page("webhook")
    assert ">webhook<" in custom
    assert "brand-accent" not in custom.split("docsite-badge")[1].split("</a>")[0]


def test_render_index_badge_honors_the_label_flag() -> None:
    html = render_index("p", "", [], badge_label="my-docs")
    assert 'my<span class="brand-accent">-docs</span>' in html


def test_md_to_html_renders_gfm_and_legacy_callouts_at_build_time() -> None:
    md = (
        "# Title\n\n"
        "Lead intro paragraph.\n\n"
        "> [!NOTE]\n"
        "> Watch out for `EACCES`.\n"
        ">\n"
        "> ```bash\n"
        "> mkdir -p ~/.npm-global\n"
        "> ```\n\n"
        "> **Warning:** Never edit generated HTML.\n"
    )
    html, _toc = _md_to_html(md)
    assert '<p class="lead">Lead intro paragraph.</p>' in html
    assert '<div class="callout callout-note" role="note">' in html
    assert "<span>Note</span>" in html
    assert '<div class="code-block">' in html
    assert '<div class="callout callout-warning" role="note">' in html
    assert "<span>Warning</span>" in html


def test_md_to_html_wraps_code_blocks_with_language_and_optional_title() -> None:
    md = '# Code\n\n```json title=".pi/pi-config-settings.json"\n{"dco": true}\n```\n'
    html, _toc = _md_to_html(md)
    assert '<div class="code-block">' in html
    assert '<span class="code-filename">.pi/pi-config-settings.json</span>' in html
    assert "<span>json</span>" in html


def test_md_to_html_enhances_sequential_numbered_steps_and_heading_anchors() -> None:
    md = (
        "# Guide\n\n"
        "Summary sentence.\n\n"
        "## Steps\n\n"
        "### 1. Install\n\nFirst step.\n\n"
        "### 2. Configure\n\nSecond step.\n"
    )
    html, toc = _md_to_html(md)
    assert 'class="heading-anchor"' in html
    assert '<div class="steps">' in html
    assert '<span class="step-num">1</span>' in html
    assert '<span class="step-num">2</span>' in html
    assert "#1-install" in toc
    assert "#2-configure" in toc


def test_render_index_renders_start_here_directory_and_install_command() -> None:
    nav = [
        {
            "group": "Getting Started",
            "pages": [
                {"slug": "quickstart", "title": "Quickstart", "description": "Get started fast."},
                {"slug": "features", "title": "Features", "description": "Full capability map."},
            ],
        },
        {
            "group": "Reference",
            "pages": [
                {"slug": "cli", "title": "CLI", "description": "All command flags."},
            ],
        },
    ]
    html = render_index(
        "pi-config",
        "Agent orchestration for Pi.",
        nav,
        install_command="pi install npm:pi-orchestrator-config",
        version="v8.7.1",
    )
    assert "pi install npm:pi-orchestrator-config" in html
    assert 'data-copy-text="pi install npm:pi-orchestrator-config"' in html
    assert "Start here" in html
    assert "Get started fast." in html
    assert "Documentation directory" in html
    assert "All command flags." in html
    assert "v8.7.1" in html


def test_renderer_edge_cases_indented_code_callouts_refs_and_step_isolation() -> None:
    md = (
        "# Edge Cases\n\n"
        "Intro lead.\n\n"
        "    > [!NOTE]\n"
        "    > Indented 4-space code block, NOT a callout.\n\n"
        '```json title="config.json"\n{"a": 1}\n```\n\n'
        "> [!TIP]\n"
        "> Uses a [reference link][ref] and duplicate heading.\n"
        ">\n"
        "> ### 1. Inner Step\n\n"
        "## Outer Section\n\n"
        "### 1. Inner Step\n\nFirst outer.\n\n"
        "### 2. Second Step\n\nSecond outer.\n\n"
        "[ref]: https://example.com/docs\n"
    )
    html, _toc = _md_to_html(md)
    # 4-space indented example stayed a code block (not a note callout).
    assert "callout-note" not in html
    # Exact title bound to the JSON fenced block, NOT shifted onto the 4-space indented block.
    assert '<span class="code-filename">config.json</span>' in html
    # Reference link inside callout resolved to real anchor.
    assert 'href="https://example.com/docs"' in html
    # Duplicate heading ID inside callout disambiguated from outer heading ID.
    assert 'id="1-inner-step"' in html
    assert 'id="1-inner-step-1"' in html
    # Step timeline wraps only the outer section cleanly (does not swallow callout).
    assert html.count('<div class="steps">') == 1


def test_unindented_alert_immediately_after_list_renders_nested_fence() -> None:
    md = "# List Alert\n\nLead.\n\n- item one\n> [!NOTE]\n> Example:\n>\n> ```bash\n> echo hi\n>\n> echo bye\n> ```\n"
    html, _toc = _md_to_html(md)
    assert '<div class="callout callout-note"' in html
    assert '<div class="code-block">' in html
    assert "```" not in html


def test_fence_attribute_lists_survive_metadata_extraction() -> None:
    md = '# Attrs\n\nLead.\n\n```{.python hl_lines="2"}\nx = 1\ny = 2\n```\n\n```jsx {1,4-6}\nconst a = 1;\n```\n'
    html, _toc = _md_to_html(md)
    assert html.count('<div class="code-block">') == 2
    assert "<span>python</span>" in html
    assert "<span>jsx</span>" in html
    assert "hl_lines" not in html
    assert 'class="hll"' in html


def test_render_uses_passed_asset_version_without_rehashing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(
        renderer_module,
        "_asset_version",
        lambda: pytest.fail("_asset_version should not be called when asset_version is provided"),
    )
    page = render_page(
        markdown_content="# Page",
        page_title="Page",
        project_name="proj",
        tagline="",
        navigation=[],
        current_slug="page",
        asset_version="deadbeef00",
    )
    assert "assets/style.css?v=deadbeef00" in page
    index = render_index(project_name="proj", tagline="", navigation=[], asset_version="deadbeef00")
    assert "assets/style.css?v=deadbeef00" in index
