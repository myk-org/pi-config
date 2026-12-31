#!/usr/bin/env python3
"""Size, use and broken references of skills. Read-only.

skillstat.py PATH...          a skill folder, or a folder of skills
skillstat.py --use PATH...    also how many sessions read each skill in the last 30 days (Pi and Claude Code logs)
skillstat.py --check PATH...  exit code 1 when the frontmatter is broken or a file of the skill is missing
"""

import argparse
import pathlib
import re
import shutil
import sys
import time

HOME = pathlib.Path.home()
LOGS = (HOME / ".pi/agent/sessions", HOME / ".claude/projects")
OWN_FILES = tuple(f"missing: {folder}/" for folder in ("scripts", "references", "areas"))
# Words at the start of a shell line that are no programs to look for.
SHELL = set(
    "if then else elif fi for while do done case esac function return exit export local set unset cd echo test"
    " source trap wait shift disown read".split()
)


def skills(paths: list[str]) -> list[pathlib.Path]:
    found = []
    for raw in paths:
        path = pathlib.Path(raw).expanduser()
        if (path / "SKILL.md").is_file():
            found.append(path)
        else:
            found += sorted(p.parent for p in path.glob("*/SKILL.md"))
    return found


def problems(folder: pathlib.Path, text: str) -> list[str]:
    out = []
    head = re.match(r"---\n(.*?)\n---\n", text, re.S)
    if not head:
        return ["no frontmatter"]
    name = re.search(r"^name:\s*[\"']?([^\"'\n]+)", head[1], re.M)
    if not name or name[1].strip() != folder.name:
        out.append("the name differs from the folder")
    if not re.search(r"^description:\s*\S", head[1], re.M):
        out.append("no description")
    # Files of the skill that the text names, and home or absolute paths without placeholders.
    for ref in sorted(set(re.findall(r"(?<![\w./~-])((?:~/|/home/|scripts/|references/|areas/)[\w./@+-]*\w)", text))):
        target = pathlib.Path(ref).expanduser() if ref[0] in "~/" else folder / ref
        # A path may also be meant from the root of the project that holds the skill.
        if not target.exists() and not any((up / ref).exists() for up in folder.resolve().parents):
            out.append(f"missing: {ref}")
    # Other paths, such as docs/api.md, when the project has that folder but not the file.
    project = next((up for up in folder.resolve().parents if (up / ".git").exists()), None)
    for ref in (
        sorted(set(re.findall(r"(?<![\w./~<>-])((?:[\w.-]+/)+[\w@+-][\w.@+-]*\.\w+)\b", text))) if project else ()
    ):
        top = ref.split("/")[0]
        # .pi/ holds files that exist only while Pi runs.
        if (
            top not in (".", "..", ".pi")
            and (project / top).is_dir()
            and not (project / ref).exists()
            and not (folder / ref).exists()
        ):
            out.append(f"missing: {ref}")
    out = list(dict.fromkeys(out))
    missing = set()
    for block in re.findall(r"^[ \t]*```(?:bash|sh|shell)\n(.*?)^[ \t]*```", text, re.S | re.M):
        block = re.sub(r"<<-?\s*['\"]?(\w+)['\"]?.*?^\s*\1$", "", block, flags=re.S | re.M).replace("\\\n", " ")
        for line in block.splitlines():
            word = line.strip().split(" ")[0]
            if (
                re.fullmatch(r"[a-z][a-z0-9_-]+", word)
                and word not in SHELL
                and not shutil.which(word)
                and f"{word}()" not in block
            ):
                missing.add(word)
    return out + [f"no such program: {w}" for w in sorted(missing)]


def usage(names: list[str]) -> dict[str, int]:
    count = dict.fromkeys(names, 0)
    want = {n: f"skills/{n}/".encode() for n in names}
    limit = time.time() - 30 * 86400
    for root in LOGS:
        for log in root.rglob("*.jsonl") if root.is_dir() else ():
            try:
                if log.stat().st_mtime < limit:
                    continue
                seen = set()
                with log.open("rb") as lines:
                    for line in lines:
                        # Calls of the model and skills that Pi handed over; the list of skills is in every session.
                        if b'"toolCall"' in line or b'"tool_use"' in line or b'"realPaths"' in line:
                            seen |= {
                                n
                                for n, key in want.items()
                                if n not in seen and (key in line or b'"skill":"%s"' % n.encode() in line)
                            }
            except OSError:
                continue
            for name in seen:
                count[name] += 1
    return count


def is_error(problem: str) -> bool:
    """Something in the skill itself. Other paths and programs may exist only on another machine."""
    if problem.startswith("no such program"):
        return False
    return not problem.startswith("missing: ") or problem.startswith(OWN_FILES)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--use", action="store_true")
    ap.add_argument("--check", action="store_true")
    ap.add_argument("paths", nargs="+")
    args = ap.parse_args()
    found = skills(args.paths)
    if not found:
        sys.exit("STOP: no SKILL.md there")
    used = usage([f.name for f in found]) if args.use else {}
    print(
        f"{'skill':34} {'SKILL.md':>9} {'~tokens':>8} {'descr.':>7} {'other files':>12}"
        + (f" {'sessions/30d':>13}" if args.use else "")
    )
    failed = False
    for folder in found:
        text = (folder / "SKILL.md").read_text(errors="replace")
        size = len(text.encode())
        descr = re.search(r"^description:\s*(.*)$", text, re.M)
        rest = sum(f.stat().st_size for f in folder.rglob("*") if f.is_file() and f.name != "SKILL.md")
        print(
            f"{folder.name:34} {size:9} {size // 4:8} {len(descr[1]) if descr else 0:7} {rest:12}"
            + (f" {used[folder.name]:13}" if args.use else "")
        )
        for problem in problems(folder, text):
            print(f"    ! {problem}")
            failed = failed or is_error(problem)
    names = [f.name for f in found]
    if args.use and (twice := sorted({n for n in names if names.count(n) > 1})):
        print(f"Same name in two folders, so their sessions are counted together: {', '.join(twice)}")
    return int(args.check and failed)


if __name__ == "__main__":
    sys.exit(main())
