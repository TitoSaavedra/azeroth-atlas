#!/usr/bin/env python3
"""Runs the Rust leg: navmesh-rs 0.2.6 on the synthetic scene.

One command from a clean checkout plus the generated scene. It builds ``spike/`` in release mode, runs every
subcommand as its own process (peak memory is measured per process), merges the fragments with
``export-metrics`` and rewrites ``results/navmesh-rs-<platform>.json``.

Usage:
    python -I run_leg_rust.py --platform windows
    python -I run_leg_rust.py --platform linux

``--platform linux`` starts a disposable ``rust`` container (pinned image) that runs this same script with
``--in-container``. ``--platform windows`` runs on the host and needs ``mise`` for cargo and cargo-deny.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import platform as platform_module
import shutil
import subprocess
import sys
import threading
from pathlib import Path

IMAGE = "rust:1.96.0"
HERE = Path(__file__).resolve().parent
RB = HERE.parent
SPIKE = HERE / "spike"
SCENE = RB / "scene"
RESULTS = RB / "results"
REPO_ROOT = RB.parents[2] if len(RB.parents) > 2 else RB
DEFAULT_SCRATCH = RB / "logs" / "rust-scratch"
MEMORY_BUDGET_BYTES = 12 * 1024**3
TILES_WORLD1 = ((0, 0), (1, 0))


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


def scene_is_current(scene_dir: Path) -> bool:
    """Checks that every geometry file exists and matches the hash in scene.json.

    Args:
        scene_dir: Directory holding scene.json and the .bin files.

    Returns:
        True when all files are present and their hashes match.
    """
    scene_json = scene_dir / "scene.json"
    if not scene_json.exists():
        return False
    scene = json.loads(scene_json.read_text(encoding="utf-8"))
    for world in scene["worlds"]:
        for entry in world["files"].values():
            path = scene_dir / entry["file"]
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
    if scene_is_current(SCENE):
        ensure_stress_pairs()
        return
    print("scene files missing or stale: running gen_scene.py", flush=True)
    subprocess.run([sys.executable, "-I", str(HERE / "gen_scene.py")], check=True, stdin=subprocess.DEVNULL)
    if not scene_is_current(SCENE):
        raise SystemExit("the regenerated scene does not match the hashes in scene.json")
    ensure_stress_pairs()


def windows_peak_and_current(handle: int) -> tuple[int, int]:
    """Reads the peak and current working set of a process on Windows.

    Args:
        handle: Process handle with query rights.

    Returns:
        A pair (peak working set bytes, current working set bytes).
    """
    import ctypes
    from ctypes import wintypes

    class Counters(ctypes.Structure):
        """The PROCESS_MEMORY_COUNTERS structure."""

        _fields_ = [
            ("cb", wintypes.DWORD),
            ("PageFaultCount", wintypes.DWORD),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    counters = Counters()
    counters.cb = ctypes.sizeof(Counters)
    function = ctypes.windll.psapi.GetProcessMemoryInfo
    function.argtypes = [wintypes.HANDLE, ctypes.POINTER(Counters), wintypes.DWORD]
    function.restype = wintypes.BOOL
    ok = function(wintypes.HANDLE(handle), ctypes.byref(counters), counters.cb)
    if not ok:
        raise OSError("GetProcessMemoryInfo failed")
    return int(counters.PeakWorkingSetSize), int(counters.WorkingSetSize)


def linux_current_bytes(pid: int) -> int:
    """Reads the resident set of a running Linux process.

    Args:
        pid: Process id.

    Returns:
        VmRSS in bytes.
    """
    for line in Path(f"/proc/{pid}/status").read_text(encoding="utf-8").splitlines():
        if line.startswith("VmRSS:"):
            return int(line.split()[1]) * 1024
    raise OSError("VmRSS not found")


def run_measured(
    command: list[str], log_path: Path, timeout: int, env: dict[str, str] | None = None, probe: bool = False
) -> dict:
    """Runs one process with no input, a time limit, a log file and a peak-memory measurement.

    With ``probe`` the child prints ``PROBE <label>`` and waits for a line on stdin; the working set is
    sampled at each probe. Windows reports the peak working set of the finished child, Linux the child's own
    ``ru_maxrss`` from ``wait4``.

    Args:
        command: Argument vector.
        log_path: File receiving stdout and stderr.
        timeout: Time limit in seconds.
        env: Environment, or None for the current one.
        probe: Whether to run the probe handshake.

    Returns:
        A dict with exitCode, peakBytes, wallSeconds and probes (label to current bytes).
    """
    import time

    is_windows = os.name == "nt"
    started = time.perf_counter()
    probes: dict[str, int] = {}
    with log_path.open("w", encoding="utf-8") as log:
        process = subprocess.Popen(
            command,
            stdin=subprocess.PIPE if probe else subprocess.DEVNULL,
            stdout=subprocess.PIPE if probe else log,
            stderr=subprocess.STDOUT if probe else log,
            env=env,
            text=True,
        )
        timer = threading.Timer(timeout, process.kill)
        timer.start()
        try:
            if probe:
                assert process.stdout is not None and process.stdin is not None
                for line in process.stdout:
                    log.write(line)
                    if line.startswith("PROBE "):
                        label = line.split()[1]
                        if is_windows:
                            probes[label] = windows_peak_and_current(int(process._handle))[1]
                        else:
                            probes[label] = linux_current_bytes(process.pid)
                        process.stdin.write("\n")
                        process.stdin.flush()
            if is_windows:
                process.wait()
                peak = windows_peak_and_current(int(process._handle))[0]
                exit_code = process.returncode
            else:
                _, status, usage = os.wait4(process.pid, 0)
                exit_code = os.waitstatus_to_exitcode(status)
                process.returncode = exit_code
                peak = usage.ru_maxrss * 1024
        finally:
            timer.cancel()
    return {
        "exitCode": exit_code,
        "peakBytes": peak,
        "wallSeconds": round(time.perf_counter() - started, 3),
        "probes": probes,
    }


def run_text(command: list[str], cwd: Path | None = None, timeout: int = 600) -> subprocess.CompletedProcess:
    """Runs a command with no input and captured text output.

    Args:
        command: Argument vector.
        cwd: Working directory, or None.
        timeout: Time limit in seconds.

    Returns:
        The completed process.
    """
    return subprocess.run(
        command, cwd=cwd, stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=timeout, check=False
    )


def build(target_dir: Path, scratch: Path, jobs: int, use_mise: bool) -> Path:
    """Builds the spike in release mode with the committed lock file.

    Args:
        target_dir: Cargo target directory.
        scratch: Directory for logs.
        jobs: Parallel compile jobs.
        use_mise: Whether to run cargo through ``mise exec``.

    Returns:
        Path of the built executable.

    Raises:
        SystemExit: When the build fails.
    """
    env = dict(os.environ, CARGO_TARGET_DIR=str(target_dir), CARGO_BUILD_JOBS=str(jobs))
    command = ["cargo", "build", "--release", "--locked", "--manifest-path", str(SPIKE / "Cargo.toml")]
    if use_mise:
        command = ["mise", "exec", "--", *command]
    scratch.mkdir(parents=True, exist_ok=True)
    result = run_measured(command, scratch / "build.log", 1800, env)
    if result["exitCode"] != 0:
        raise SystemExit(f"build failed, see {shown(scratch / 'build.log')}")
    suffix = ".exe" if os.name == "nt" else ""
    return target_dir / "release" / f"navmesh-spike{suffix}"


def toolchain(use_mise: bool, image_digest: str | None) -> dict:
    """Collects the toolchain versions for the results file.

    Args:
        use_mise: Whether cargo runs through ``mise exec``.
        image_digest: Container image digest on Linux, else None.

    Returns:
        A dict of version strings.
    """
    prefix = ["mise", "exec", "--"] if use_mise else []
    rustc = run_text([*prefix, "rustc", "-Vv"]).stdout.strip().splitlines()
    cargo = run_text([*prefix, "cargo", "-V"]).stdout.strip()
    host = next((line.split(": ", 1)[1] for line in rustc if line.startswith("host: ")), "unknown")
    return {
        "rustc": rustc[0] if rustc else "unknown",
        "cargo": cargo,
        "host": host,
        "os": platform_module.platform(),
        "python": platform_module.python_version(),
        "navmeshRs": "=0.2.6 (default-features off; std, recast, detour, polyref64)",
        "upstream": "unmodified C++ Recast/Detour is the C++ leg; this leg is the Rust port at its commit 9f4ce64",
        "image": IMAGE if image_digest else None,
        "imageDigest": image_digest,
    }


def licence_audit(scratch: Path) -> tuple[dict | None, str]:
    """Runs cargo-deny over the spike package.

    Args:
        scratch: Directory for the log.

    Returns:
        A pair (result dict or None, note). The note says why it did not run.
    """
    if os.name != "nt":
        return None, "cargo-deny is not installed in the pinned Linux image; the audit runs on Windows only"
    command = [
        "mise",
        "exec",
        "--",
        "cargo",
        "deny",
        "--manifest-path",
        str(SPIKE / "Cargo.toml"),
        "--config",
        str(REPO_ROOT / "deny.toml"),
        "check",
    ]
    result = run_measured(command, scratch / "deny.log", 900)
    lines = (scratch / "deny.log").read_text(encoding="utf-8", errors="replace").splitlines()
    warnings = [line.strip() for line in lines if line.startswith("warning")]
    errors = [line.strip() for line in lines if line.startswith("error")]
    tail = [line.strip() for line in lines if "advisories" in line or "licenses" in line][-2:]
    summary = f"{len(warnings)} warnings, {len(errors)} errors; {' | '.join(tail)}"
    return {"exitCode": result["exitCode"], "summary": summary, "warnings": sorted(set(warnings))}, ""


def clean_directory(path: Path) -> None:
    """Empties a scratch directory, creating it when absent.

    Args:
        path: Scratch directory owned by this script.
    """
    if path.exists():
        shutil.rmtree(path)
    path.mkdir(parents=True)


def run_steps(exe: Path, scene: Path, work: Path, scratch: Path) -> dict:
    """Runs every subcommand as its own process and collects the runner-side measurements.

    Args:
        exe: The built spike executable.
        scene: Directory with the scene files.
        work: Directory for tiles and fragments.
        scratch: Directory for logs.

    Returns:
        The runner dict (peaks, probes, exit codes) for the results file.

    Raises:
        SystemExit: When a step exits non-zero.
    """
    common = ["--scene", str(scene), "--work", str(work)]
    peaks: dict[str, int] = {}
    walls: dict[str, float] = {}
    probes: dict[str, dict[str, int]] = {}

    def step(name: str, args: list[str], timeout: int, probe: bool = False) -> None:
        result = run_measured([str(exe), *args, *common], scratch / f"{name}.log", timeout, probe=probe)
        peaks[name] = result["peakBytes"]
        walls[name] = result["wallSeconds"]
        probes[name] = result["probes"]
        print(f"  {name}: exit {result['exitCode']}, peak {result['peakBytes'] / 2**20:.0f} MiB, {result['wallSeconds']} s", flush=True)
        if result["exitCode"] != 0:
            raise SystemExit(f"step {name} failed, see {shown(scratch / (name + '.log'))}")

    for tx, ty in TILES_WORLD1:
        step(f"bake_w1_memory_{tx}{ty}", ["bake", "--world", "1", "--tile", f"{tx},{ty}", "--repeat", "1", "--no-write", "--name", f"memory_w1_{tx}{ty}"], 900)
        step(f"bake_w1_t{tx}{ty}", ["bake", "--world", "1", "--tile", f"{tx},{ty}", "--repeat", "5", "--name", f"bake_w1_t{tx}{ty}"], 1800)
    step("bake_w2", ["bake", "--world", "2", "--name", "bake_w2"], 1800)
    step("check", ["check"], 1800)
    step("query", ["query"], 1800)
    step("long_route", ["long-route"], 1800)
    step("cold_load", ["cold-load"], 600)
    step("churn", ["churn", "--probe"], 3600, probe=True)
    step("churn_plateau", ["churn", "--n", "40000", "--name", "churn_plateau", "--probe"], 3600, probe=True)
    step("stress", ["stress"], 1800)
    step("followup", ["followup"], 1800)
    step("sweep_n1280", ["sweep", "--n", "1280"], 900)
    step("sweep_n2000", ["sweep", "--n", "2000"], 900)
    bake_peak = max(peaks[f"bake_w1_memory_{tx}{ty}"] for tx, ty in TILES_WORLD1)
    churn_probes = probes["churn"]
    plateau_probes = probes["churn_plateau"]
    runner = {
        "processPeakBytes": peaks,
        "processWallSeconds": walls,
        "bakePeakBytes": bake_peak,
        "parallelBakesIn12Gb": MEMORY_BUDGET_BYTES // bake_peak if bake_peak else None,
        "parallelBakesNote": "12 GiB divided by the worst single-tile peak working set (a bake process also holds the scene geometry); a bake is single threaded",
        "peakMemoryMethod": "Windows: PeakWorkingSetSize of the finished child; Linux: ru_maxrss of the child from wait4; one fresh process per tile",
        "churnProcess": {
            "startBytes": churn_probes.get("start"),
            "endBytes": churn_probes.get("end"),
        },
        "churnPlateauProcess": {
            "cycles": 40000,
            "startBytes": plateau_probes.get("start"),
            "endBytes": plateau_probes.get("end"),
        },
    }
    return runner


def ledge_diagnostic(exe: Path, scene: Path, work: Path, scratch: Path) -> dict:
    """Re-runs the world 1 bake and checks with the ledge span filter off (diagnostic, not a result).

    Args:
        exe: The built spike executable.
        scene: Directory with the scene files.
        work: Scratch directory of the main run; a sibling directory is used.
        scratch: Directory for logs.

    Returns:
        The details of the Slope band and Steep toggle checks and the Steep polygon counts per tile.

    Raises:
        SystemExit: When a step exits non-zero.
    """
    diagnostic_work = work.parent / (work.name + "-no-ledge")
    clean_directory(diagnostic_work)
    env = dict(os.environ, SPIKE_NO_LEDGE="1")
    common = ["--scene", str(scene), "--work", str(diagnostic_work)]
    for name, args in (("bake", ["bake", "--world", "1"]), ("check", ["check"])):
        result = run_measured([str(exe), *args, *common], scratch / f"no_ledge_{name}.log", 1800, env)
        if result["exitCode"] != 0:
            raise SystemExit(f"no-ledge {name} failed")
    checks = json.loads((diagnostic_work / "fragments" / "check.json").read_text(encoding="utf-8"))["checks"]
    bake = json.loads((diagnostic_work / "fragments" / "bake_w1_n1280.json").read_text(encoding="utf-8"))
    tiles = bake["worlds"][0]["tiles"]
    return {
        "setting": "SPIKE_NO_LEDGE=1 turns BakeConfig.filter_ledge off; everything else equal",
        "checks": {c["name"]: {"pass": c["pass"], "detail": c["detail"]} for c in checks if c["name"] in ("Slope band", "Steep toggle")},
        "polyCountByArea": {f"{t['tx']},{t['ty']}": t["polyCountByArea"] for t in tiles},
    }


def platform_check(own: dict, other: dict | None) -> dict | None:
    """Builds the Platforms check from two results files.

    Args:
        own: Metrics object of this run.
        other: Metrics object of the other platform, or None when it does not exist yet.

    Returns:
        A check dict, or None when there is nothing to compare.
    """
    if other is None:
        return None

    def tile_table(metrics: dict) -> dict:
        table = {}
        for world in metrics["worlds"]:
            for tile in world["tiles"]:
                table[(world["name"], tile["tx"], tile["ty"])] = (
                    tile["polyCountByArea"],
                    tile["vertexCount"],
                )
        return table

    def corner_table(metrics: dict) -> dict:
        return {(q["world"], q["name"]): q["cornerCount"] for q in metrics["queries"]}

    own_tiles, other_tiles = tile_table(own), tile_table(other)
    differing_tiles = sorted(str(k) for k in own_tiles if own_tiles.get(k) != other_tiles.get(k))
    own_corners, other_corners = corner_table(own), corner_table(other)
    differing_queries = sorted(str(k) for k in own_corners if own_corners.get(k) != other_corners.get(k))
    own_hash = {(w["name"], t["tx"], t["ty"]): t["sha256"] for w in own["worlds"] for t in w["tiles"]}
    other_hash = {(w["name"], t["tx"], t["ty"]): t["sha256"] for w in other["worlds"] for t in w["tiles"]}
    differing_bytes = sum(1 for k in own_hash if own_hash.get(k) != other_hash.get(k))
    passed = not differing_tiles and not differing_queries
    detail = (
        f"{own['platform']} vs {other['platform']}: {len(own_tiles)} tiles compared on polygons per area and vertex count, "
        f"{len(differing_tiles)} differ {differing_tiles}; {len(own_corners)} queries compared on corner count, "
        f"{len(differing_queries)} differ {differing_queries}; tile bytes with a different sha256 (recorded, not required): "
        f"{differing_bytes} of {len(own_hash)}"
    )
    return {"name": "Platforms", "pass": passed, "detail": detail}


def finish_platforms(own_path: Path) -> None:
    """Adds or replaces the Platforms check in both results files when both exist.

    Args:
        own_path: Results file this run wrote.
    """
    other_path = RESULTS / ("navmesh-rs-linux.json" if own_path.name.endswith("windows.json") else "navmesh-rs-windows.json")
    if not other_path.exists():
        return
    own = json.loads(own_path.read_text(encoding="utf-8"))
    other = json.loads(other_path.read_text(encoding="utf-8"))
    for metrics, peer, path in ((own, other, own_path), (other, own, other_path)):
        check = platform_check(metrics, peer)
        metrics["checks"] = [c for c in metrics["checks"] if c["name"] != "Platforms"]
        if check is not None:
            metrics["checks"].append(check)
        path.write_text(json.dumps(metrics, indent=2) + "\n", encoding="utf-8")


def run_native(args: argparse.Namespace) -> None:
    """Runs the whole leg on this machine (Windows host or inside the Linux container).

    Args:
        args: Parsed command line.
    """
    is_windows = args.platform == "windows"
    scratch = Path(args.scratch)
    scratch.mkdir(parents=True, exist_ok=True)
    scene = SCENE
    if not is_windows:
        scene = Path(args.scratch) / "scene"
        if scene.exists():
            shutil.rmtree(scene)
        shutil.copytree(SCENE, scene)
        if not scene_is_current(scene):
            raise SystemExit("the scene in the container does not match scene.json")
    target = Path(args.target_dir) if args.target_dir else scratch / "target"
    work = Path(args.work_dir) if args.work_dir else scratch / "work"
    clean_directory(work)
    print(f"building ({args.platform})", flush=True)
    exe = build(target, scratch, args.jobs, use_mise=is_windows)
    print("running steps", flush=True)
    runner = run_steps(exe, scene, work, scratch)
    runner["ledgeFilterOffDiagnostic"] = ledge_diagnostic(exe, scene, work, scratch)
    runner["toolchain"] = toolchain(is_windows, args.image_digest)
    audit, note = licence_audit(scratch)
    runner["licenceAudit"] = audit
    runner["licenceAuditNote"] = note
    (work / "fragments" / "runner.json").write_text(json.dumps(runner), encoding="utf-8")
    export = run_measured(
        [str(exe), "export-metrics", "--scene", str(scene), "--work", str(work), "--platform", args.platform],
        scratch / "export.log",
        300,
    )
    if export["exitCode"] != 0:
        raise SystemExit(f"export-metrics failed, see {shown(scratch / 'export.log')}")
    RESULTS.mkdir(parents=True, exist_ok=True)
    out = RESULTS / f"navmesh-rs-{args.platform}.json"
    shutil.copyfile(work / "fragments" / "metrics.json", out)
    finish_platforms(out)
    metrics = json.loads(out.read_text(encoding="utf-8"))
    for check in metrics["checks"]:
        print(f"{'PASS' if check['pass'] else 'FAIL'} {check['name']}", flush=True)
    print(f"wrote {shown(out)}", flush=True)


def image_digest() -> str:
    """Returns the repo digest of the pinned image, pulling it first when absent.

    Returns:
        The digest string, or "unknown".
    """
    inspect = ["docker", "image", "inspect", "--format", "{{index .RepoDigests 0}}", IMAGE]
    result = run_text(inspect)
    if result.returncode != 0:
        run_text(["docker", "pull", IMAGE], timeout=1800)
        result = run_text(inspect)
    return result.stdout.strip() or "unknown"


def docker_step(args: list[str], log_path: Path, timeout: int) -> dict:
    """Runs one docker command with a time limit and its output in a log file.

    Args:
        args: Arguments after ``docker``.
        log_path: File receiving stdout and stderr.
        timeout: Time limit in seconds; a command that exceeds it is killed and reported.

    Returns:
        The ``run_measured`` result.
    """
    env = dict(os.environ, MSYS_NO_PATHCONV="1")
    return run_measured(["docker", *args], log_path, timeout, env)


def run_linux(args: argparse.Namespace) -> None:
    """Runs the leg in a disposable container, with no host folder mounted.

    The container is created, the inputs are copied in with ``docker cp``, it is started attached, the result
    file and the logs are copied out, and the container is removed. A host path never reaches ``-v``.

    Args:
        args: Parsed command line.

    Raises:
        SystemExit: When a docker step fails or exceeds its time limit.
    """
    ensure_scene()
    digest = image_digest()
    scratch = Path(args.scratch)
    scratch.mkdir(parents=True, exist_ok=True)
    name = f"rbspike-rust-{os.getpid()}"
    inside = "/rbwork"
    log_dir = scratch / "docker"
    log_dir.mkdir(parents=True, exist_ok=True)
    create = [
        "create", "--name", name, "-w", inside, IMAGE, "python3", "-I", f"{inside}/scripts/run_leg_rust.py",
        "--platform", "linux", "--in-container", "--scratch", "/tmp/rbspike", "--jobs", str(min(args.jobs, 4)),
        "--image-digest", digest,
    ]
    created = False
    try:
        print("running the Linux leg in", IMAGE, "as", name, flush=True)
        for label, command, limit in (
            ("create", create, 120),
            ("cp-in", ["cp", f"{RB}{os.sep}.", f"{name}:{inside}"], 300),
        ):
            result = docker_step(command, log_dir / f"{label}.log", limit)
            created = created or label == "create"
            if result["exitCode"] != 0:
                raise SystemExit(f"docker {label} failed or exceeded {limit} s, see {shown(log_dir / (label + '.log'))}")
        result = docker_step(["start", "-a", name], scratch / "linux-run.log", 7200)
        print((scratch / "linux-run.log").read_text(encoding="utf-8", errors="replace")[-3000:], flush=True)
        if result["exitCode"] != 0:
            raise SystemExit(f"the Linux container run failed or exceeded 7200 s, see {shown(scratch / 'linux-run.log')}")
        RESULTS.mkdir(parents=True, exist_ok=True)
        out_name = "navmesh-rs-linux.json"
        (scratch / "container-scratch").mkdir(parents=True, exist_ok=True)
        docker_step(["cp", f"{name}:/tmp/rbspike/.", str(scratch / "container-scratch")], log_dir / "cp-out-logs.log", 300)
        result = docker_step(["cp", f"{name}:{inside}/results/{out_name}", str(RESULTS / out_name)], log_dir / "cp-out-results.log", 300)
        if result["exitCode"] != 0:
            raise SystemExit(f"docker cp of the results failed, see {shown(log_dir / 'cp-out-results.log')}")
        finish_platforms(RESULTS / out_name)
    finally:
        if created:
            docker_step(["rm", "-f", name], log_dir / "rm.log", 120)


def main() -> None:
    """Parses the command line and runs the requested platform."""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=("windows", "linux"), required=True)
    parser.add_argument("--in-container", action="store_true")
    parser.add_argument("--scratch", default=str(DEFAULT_SCRATCH))
    parser.add_argument("--target-dir", default=None)
    parser.add_argument("--work-dir", default=None)
    parser.add_argument("--jobs", type=int, default=8)
    parser.add_argument("--image-digest", default=None)
    args = parser.parse_args()
    if args.platform == "linux" and not args.in_container:
        args.scratch = str(Path(args.scratch))
        run_linux(args)
        return
    if args.platform == "windows":
        args.target_dir = args.target_dir or str(Path(args.scratch) / "target-win")
        args.work_dir = args.work_dir or str(Path(args.scratch) / "work-rust-windows")
        ensure_scene()
    run_native(args)


if __name__ == "__main__":
    main()
