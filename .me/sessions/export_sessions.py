"""Export this project's Claude Code sessions (chat, agent messages, tool calls and edits) to plain .md files.

Each session and each of its subagents becomes one file under `.me/sessions/<YYYY-MM-DD>/`, in order. The output is
a raw copy of every message, with no formatting. Two things are left out: `<system-reminder>` blocks (they repeat
global instructions and account context) and the model's private reasoning blocks. The account email is masked.

Usage:
    python -I .me/sessions/export_sessions.py

Re-running overwrites the files with the latest content of each session.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

PROJECTS = Path.home() / ".claude" / "projects"
OUT_DIR = Path(__file__).resolve().parent

SESSIONS: list[tuple[str, str]] = [
    ("X--Github-Personal-wow-map", "770558f1-b80e-4081-bc8a-79d615d907a0"),
    ("C--Users-TitoS", "6173cba5-4b59-498c-ad61-089d01290be9"),
]

_REMINDER = re.compile(r"<system-reminder>.*?</system-reminder>", re.DOTALL)
_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@gmail\.com")


def clean(text: str) -> str:
    """Remove system reminders and mask email addresses.

    Args:
        text: Raw text from a transcript record.

    Returns:
        The text without `<system-reminder>` blocks and with Gmail addresses masked.
    """
    return _EMAIL.sub("<email>", _REMINDER.sub("", text)).strip()


def block_text(block: object) -> str:
    """Render one message content block as plain text.

    Args:
        block: A content block from a transcript message (a string or a dict).

    Returns:
        The text to write for that block, or an empty string for blocks that are skipped.
    """
    if isinstance(block, str):
        return clean(block)
    if not isinstance(block, dict):
        return ""
    kind = block.get("type")
    if kind == "text":
        return clean(block.get("text", ""))
    if kind == "tool_use":
        payload = json.dumps(block.get("input", {}), ensure_ascii=False, indent=2)
        return f"[tool call: {block.get('name')}]\n{clean(payload)}"
    if kind == "tool_result":
        content = block.get("content")
        if isinstance(content, list):
            content = "\n".join(block_text(item) for item in content)
        return f"[tool result]\n{clean(str(content or ''))}"
    if kind == "image":
        return "[image]"
    return ""


def render(transcript: Path) -> tuple[str, str]:
    """Render a transcript file as plain text.

    Args:
        transcript: Path to a session or subagent `.jsonl` transcript.

    Returns:
        A tuple of the date of the first record (`YYYY-MM-DD`, or `unknown-date`) and the rendered text.
    """
    lines: list[str] = []
    first_date = "unknown-date"
    for raw in transcript.read_text(encoding="utf-8").splitlines():
        try:
            record = json.loads(raw)
        except json.JSONDecodeError:
            continue
        role = record.get("type")
        if role not in ("user", "assistant"):
            continue
        stamp = record.get("timestamp", "")
        if stamp and first_date == "unknown-date":
            first_date = stamp[:10]
        content = (record.get("message") or {}).get("content")
        blocks = content if isinstance(content, list) else [content]
        body = "\n".join(text for text in (block_text(b) for b in blocks if b is not None) if text)
        if body:
            lines.append(f"--- {stamp} {role}\n{body}\n")
    return first_date, "\n".join(lines)


def export() -> None:
    """Export every configured session and its subagents to `.me/sessions/<date>/`."""
    for project, session_id in SESSIONS:
        main = PROJECTS / project / f"{session_id}.jsonl"
        if not main.exists():
            print(f"missing: {main}")
            continue
        date, text = render(main)
        target = OUT_DIR / date
        target.mkdir(parents=True, exist_ok=True)
        (target / f"session-{session_id}.md").write_text(text, encoding="utf-8")
        print(f"wrote {date}/session-{session_id}.md")
        for agent in sorted((PROJECTS / project / session_id / "subagents").glob("agent-*.jsonl")):
            _, agent_text = render(agent)
            name = f"session-{session_id}-{agent.stem}.md"
            (target / name).write_text(agent_text, encoding="utf-8")
            print(f"wrote {date}/{name}")


if __name__ == "__main__":
    export()
