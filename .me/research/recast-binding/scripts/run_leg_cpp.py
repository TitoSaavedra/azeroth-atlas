#!/usr/bin/env python3
"""Runs the C++ reference leg: upstream Recast/Detour 1.6.0 on the synthetic scene.

One command from a clean checkout plus the generated scene. The script verifies (or regenerates) the scene
files, then runs ``reference-cpp/container-run.sh`` in a disposable ``gcc`` container. The container fetches
the unmodified upstream source at tag ``v1.6.0``, builds it with 64-bit polygon references and runs the
``refbench`` program, which writes ``results/reference-cpp-linux.json``.

No host folder is bind-mounted (that hangs on this PC). The inputs go in with ``docker cp`` as one tar stream,
the container runs with ``docker start -a``, the result comes out with ``docker cp``, and the container and
its ``rbspike-`` build volume are removed at the end.

Usage:
    python -I run_leg_cpp.py [--jobs N] [--cache-volume NAME] [--timeout SECONDS]

``--cache-volume`` keeps the upstream clone and the build in a named Docker volume (name must start with
``rbspike-``) so repeated development runs skip the build. Leave it out for the recorded run.
"""

from __future__ import annotations

import argparse
import hashlib
import io
import json
import os
import subprocess
import sys
import tarfile
import tempfile
from pathlib import Path

IMAGE = "gcc:14.2.0-bookworm"
HERE = Path(__file__).resolve().parent
RB = HERE.parent
SCENE = RB / "scene"
RESULTS = RB / "results" / "reference-cpp-linux.json"
LOGS = RB / "logs"


def shown(path: Path) -> str:
    """Formats a path for messages: relative to the research folder when inside it, else only its name.

    Args:
        path: Any path.

    Returns:
        A string with no absolute host path.
    """
    try:
        return path.resolve().relative_to(RB).as_posix()
    except ValueError:
        return path.name


def sha256_of(path: Path) -> str:
    """Returns the SHA-256 hex digest of a file.

    Args:
        path: File to hash.

    Returns:
        The lowercase hex digest.
    """
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def scene_is_current() -> bool:
    """Checks that every geometry file exists and matches the hash in scene.json.

    Returns:
        True when all nine files are present and their hashes match.
    """
    scene_json = SCENE / "scene.json"
    if not scene_json.exists():
        return False
    scene = json.loads(scene_json.read_text(encoding="utf-8"))
    for world in scene["worlds"]:
        for entry in world["files"].values():
            path = SCENE / entry["file"]
            if not path.exists() or sha256_of(path) != entry["sha256"]:
                return False
    return True


def ensure_stress_pairs() -> None:
    """Generates the seeded stress pairs file with gen_stress_pairs.py when it is missing.

    Raises:
        SystemExit: When the generator does not produce the file.
    """
    pairs_file = SCENE / "world3.stress-pairs.json"
    if pairs_file.exists():
        return
    print("stress pairs missing: running gen_stress_pairs.py", flush=True)
    subprocess.run([sys.executable, "-I", str(HERE / "gen_stress_pairs.py")], check=True, stdin=subprocess.DEVNULL)
    if not pairs_file.exists():
        raise SystemExit("gen_stress_pairs.py did not write world3.stress-pairs.json")


def ensure_scene() -> None:
    """Regenerates the scene with the scene role's generator when a file is missing or stale.

    Raises:
        SystemExit: When the regenerated files still do not match scene.json.
    """
    if scene_is_current():
        ensure_stress_pairs()
        return
    print("scene files missing or stale: running gen_scene.py", flush=True)
    subprocess.run([sys.executable, "-I", str(HERE / "gen_scene.py")], check=True, stdin=subprocess.DEVNULL)
    if not scene_is_current():
        raise SystemExit("the regenerated scene does not match the hashes in scene.json")
    ensure_stress_pairs()


def run(command: list[str], timeout: int, log_path: Path | None = None) -> subprocess.CompletedProcess:
    """Runs a command with no input, a time limit and an optional log file.

    Args:
        command: Argument vector.
        timeout: Time limit in seconds.
        log_path: When given, stdout and stderr are written there instead of being captured.

    Returns:
        The completed process.
    """
    env = dict(os.environ, MSYS_NO_PATHCONV="1")
    if log_path is None:
        return subprocess.run(
            command, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout, env=env, check=False
        )
    with log_path.open("w", encoding="utf-8") as log:
        return subprocess.run(
            command, stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, timeout=timeout, env=env, check=False
        )


def image_digest() -> str:
    """Returns the repo digest of the pinned image, pulling it first when it is absent.

    Returns:
        The digest string, or "unknown" when Docker does not report one.
    """
    inspect = ["docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}", IMAGE]
    result = run(inspect, 60)
    if result.returncode != 0:
        pulled = run(["docker", "pull", IMAGE], 1800)
        if pulled.returncode != 0:
            raise SystemExit(f"docker pull {IMAGE} failed: {pulled.stderr.strip()}")
        result = run(inspect, 60)
    return result.stdout.strip() or "unknown"


def build_input_tar() -> bytes:
    """Packs the program sources and the scene files into one tar stream rooted at ``work/``.

    Returns:
        The tar bytes: ``work/scripts/reference-cpp/**`` and ``work/scene/*``.
    """
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode="w") as archive:
        for source in sorted((HERE / "reference-cpp").rglob("*")):
            if source.is_file():
                archive.add(source, arcname="work/scripts/reference-cpp/" + source.relative_to(HERE / "reference-cpp").as_posix())
        for source in sorted(SCENE.iterdir()):
            if source.is_file() and source.suffix in (".bin", ".json"):
                archive.add(source, arcname="work/scene/" + source.name)
    return buffer.getvalue()


def run_container(name: str, volume: str, digest: str, args: argparse.Namespace, log_path: Path) -> int:
    """Creates the container, copies the inputs in, runs it, and copies the results file out.

    Args:
        name: Container name (starts with ``rbspike-``).
        volume: Named build volume (starts with ``rbspike-``) mounted at ``/build``.
        digest: Image repo digest recorded in the results.
        args: Parsed command line (jobs and time limit).
        log_path: Where the container output goes.

    Returns:
        0 on success, 124 on a time limit, otherwise a non-zero Docker or program exit code.
    """
    create = [
        "docker", "create", "--name", name, "-v", f"{volume}:/build",
        "-e", f"RB_IMAGE={IMAGE}", "-e", f"RB_IMAGE_DIGEST={digest}", "-e", f"RB_JOBS={args.jobs}",
        IMAGE, "sh", "/work/scripts/reference-cpp/container-run.sh",
    ]
    created = run(create, 120)
    if created.returncode != 0:
        print(f"docker create failed: {created.stderr.strip()}", file=sys.stderr)
        return created.returncode
    env = dict(os.environ, MSYS_NO_PATHCONV="1")
    copied = subprocess.run(
        ["docker", "cp", "-", f"{name}:/"], input=build_input_tar(), capture_output=True, timeout=300, env=env, check=False
    )
    if copied.returncode != 0:
        print(f"docker cp (in) failed: {copied.stderr.decode(errors='replace').strip()}", file=sys.stderr)
        return copied.returncode
    try:
        started = run(["docker", "start", "-a", name], args.timeout, log_path)
    except subprocess.TimeoutExpired:
        return 124
    if started.returncode != 0:
        return started.returncode
    RESULTS.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory() as scratch:
        fetched = run(["docker", "cp", f"{name}:/work/results/reference-cpp-linux.json", scratch], 300)
        if fetched.returncode != 0:
            print(f"docker cp (out) failed: {fetched.stderr.strip()}", file=sys.stderr)
            return fetched.returncode
        RESULTS.write_bytes((Path(scratch) / "reference-cpp-linux.json").read_bytes())
    return 0


def cleanup(name: str, volume: str | None) -> None:
    """Removes the container and, when given, the build volume; prints what was removed.

    Args:
        name: Container name.
        volume: Volume name to remove, or None to keep it.
    """
    removed = run(["docker", "rm", "-f", name], 120)
    print(f"docker rm {name}: exit {removed.returncode}")
    if volume is not None:
        gone = run(["docker", "volume", "rm", volume], 120)
        print(f"docker volume rm {volume}: exit {gone.returncode}")


def summarize() -> None:
    """Prints the headline numbers of the results file."""
    data = json.loads(RESULTS.read_text(encoding="utf-8"))
    timings = data["timings"]
    print(f"results: {shown(RESULTS)}")
    print(f"toolchain: {data['toolchain']['compiler']}; {data['toolchain']['cmake']}")
    failed = [c["name"] for c in data["checks"] if c["pass"] is False]
    print(f"checks: {len(data['checks'])} total, failed: {failed or 'none'}")
    for key in (
        "bakeMsMedian",
        "pairQueryUsMedian",
        "pairQueryUsP95",
        "longRouteUsMedian",
        "longRouteUsP95",
        "longRouteCompleteCount",
        "bakePeakBytes",
        "stressBakeMs",
    ):
        print(f"  {key}: {timings[key]}")


def main() -> int:
    """Parses arguments, runs the container and prints a summary.

    Returns:
        Process exit code: 0 on success, the container's code otherwise.
    """
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--jobs", type=int, default=6, help="parallel compile jobs in the container (at most 12)")
    parser.add_argument("--cache-volume", default=None, help="named volume rbspike-* for the upstream clone and build")
    parser.add_argument("--timeout", type=int, default=3600, help="time limit of the container run in seconds")
    args = parser.parse_args()
    if args.jobs < 1 or args.jobs > 12:
        raise SystemExit("--jobs must be between 1 and 12")
    if args.cache_volume is not None and not args.cache_volume.startswith("rbspike-"):
        raise SystemExit("the cache volume name must start with rbspike-")

    ensure_scene()
    LOGS.mkdir(parents=True, exist_ok=True)
    RESULTS.parent.mkdir(parents=True, exist_ok=True)
    digest = image_digest()

    name = f"rbspike-cpp-{os.getpid()}"
    volume = args.cache_volume or f"rbspike-cpp-build-{os.getpid()}"
    log_path = LOGS / "cpp-run.log"
    print(f"running {IMAGE} ({digest}); container {name}, volume {volume}; log: {shown(log_path)}", flush=True)
    try:
        code = run_container(name, volume, digest, args, log_path)
    finally:
        cleanup(name, None if args.cache_volume else volume)
    if code == 124:
        print(f"timed out after {args.timeout} s; container {name} removed", file=sys.stderr)
        return code
    if code != 0:
        print(f"container failed with exit code {code}; last lines of {shown(log_path)}:", file=sys.stderr)
        tail = log_path.read_text(encoding="utf-8", errors="replace").splitlines()[-40:]
        print("\n".join(tail), file=sys.stderr)
        return code
    summarize()
    return 0


if __name__ == "__main__":
    sys.exit(main())
