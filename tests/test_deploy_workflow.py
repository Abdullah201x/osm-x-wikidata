"""The deploy gate must not ship code whose own CI is not green, and must keep data refreshes flowing."""
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest
import yaml

WORKFLOW = Path(__file__).resolve().parent.parent / ".github" / "workflows" / "deploy.yml"
JOBS = yaml.safe_load(WORKFLOW.read_text(encoding="utf-8"))["jobs"]
BASH = shutil.which("bash")
# System32/WindowsApps bash is the WSL launcher, which does not see this environment.
NO_BASH = BASH is None or "system32" in BASH.lower() or "windowsapps" in BASH.lower()


def test_deploy_builds_exactly_the_commit_the_gate_approved():
    assert JOBS["deploy"]["needs"] == "gate"
    assert JOBS["deploy"]["if"] == "needs.gate.outputs.sha != ''"
    assert JOBS["deploy"]["steps"][0]["with"]["ref"] == "${{ needs.gate.outputs.sha }}"
    assert JOBS["gate"]["outputs"]["sha"] == "${{ steps.pick.outputs.sha }}"


def test_run_scripts_never_interpolate_event_values():
    for job in JOBS.values():
        for step in job["steps"]:
            assert "${{ github.event" not in step.get("run", "")


def _git(repo, *args, author="Dev"):
    out = subprocess.run(
        ["git", "-c", f"user.name={author}", "-c", "user.email=x@example.invalid", "-c", "commit.gpgsign=false", *args],
        cwd=repo, check=True, capture_output=True, text=True)
    return out.stdout.strip()


@pytest.fixture
def run_gate(tmp_path):
    if NO_BASH:
        pytest.skip("needs a native bash")
    repo = tmp_path / "repo"
    repo.mkdir()
    _git(repo, "init", "-q")
    (repo / "app.js").write_text("version = 1", encoding="utf-8")
    _git(repo, "add", "app.js")
    _git(repo, "commit", "-q", "-m", "code", author="github-actions[bot]")
    code = _git(repo, "rev-parse", "HEAD")
    (repo / "pipeline").mkdir()
    (repo / "pipeline" / "ml_matcher_model.joblib").write_bytes(b"fixture")
    _git(repo, "add", "pipeline")
    _git(repo, "commit", "-q", "-m", "data", author="github-actions[bot]")
    head = _git(repo, "rev-parse", "HEAD")
    step = next(s for s in JOBS["gate"]["steps"] if s.get("id") == "pick")

    def run(event, ci_sha="", green=0):
        # A bash function stands in for the GitHub CLI and records the query.
        script = 'gh() { echo "$2" > gh_call; echo "$GREEN"; }\n' + step["run"]
        ci_sha = {"code": code}.get(ci_sha, ci_sha)
        env = {**os.environ, "EVENT_NAME": event, "CI_SHA": ci_sha, "GREEN": str(green),
               "GITHUB_REPOSITORY": "o/r", "GITHUB_OUTPUT": "out"}
        (repo / "out").write_text("", encoding="utf-8")
        subprocess.run([BASH, "-e", "-c", script], cwd=repo, env=env, check=True, capture_output=True)
        call = repo / "gh_call"
        if call.exists():
            assert f"head_sha={code}&" in call.read_text(encoding="utf-8")
        return (repo / "out").read_text(encoding="utf-8").strip() == f"sha={head}"

    return run


def test_data_refresh_deploys_when_the_code_under_it_is_green(run_gate):
    assert run_gate("workflow_run", green=1)


def test_data_refresh_does_not_deploy_code_without_green_ci(run_gate):
    assert not run_gate("workflow_run", green=0)


def test_ci_for_an_older_commit_does_not_deploy_newer_untested_code(run_gate):
    assert not run_gate("workflow_run", ci_sha="0" * 40, green=0)


def test_ci_for_the_newest_code_commit_deploys(run_gate):
    assert run_gate("workflow_run", ci_sha="code", green=0)


def test_manual_dispatch_always_deploys(run_gate):
    assert run_gate("workflow_dispatch", green=0)


def _step(jobs, job, name):
    return next(s for s in jobs[job]["steps"] if s.get("name") == name)


@pytest.mark.skipif(NO_BASH, reason="needs a native bash")
@pytest.mark.parametrize("web, api, live", [
    ("new", "new", True),
    ("old", "new", False),
    ("new", "old", False),
    ("", "new", False),
])
def test_verify_live_passes_only_when_both_images_serve_the_commit(tmp_path, web, api, live):
    script = """
sleep() { :; }
python3() { "$PY" "$@"; }
curl() {
  case "${@: -1}" in
    */revision.txt) [ -n "$WEB" ] && echo "$WEB" ;;
    */api/healthz) echo "{\\"status\\": \\"ok\\", \\"revision\\": \\"$API\\"}" ;;
    */api/v1/reverse*) echo '{"total": 5}' ;;
  esac
}
seq() { echo 1; }
""" + _step(JOBS, "verify-live", "Wait until production serves this commit")["run"]
    env = {**os.environ, "PY": Path(sys.executable).as_posix(), "SITE": "https://x.invalid", "REVISION": "new",
           "WEB": web, "API": api}
    out = subprocess.run([BASH, "-e", "-c", script], cwd=tmp_path, env=env, capture_output=True, text=True)
    assert (out.returncode == 0) is live, out.stdout + out.stderr


def test_both_images_are_built_with_the_revision_the_check_expects():
    for name in ("Publish web", "Publish api"):
        assert _step(JOBS, "deploy", name)["with"]["build-args"] == "REVISION=${{ steps.revision.outputs.sha }}"


@pytest.mark.skipif(NO_BASH, reason="needs a native bash")
def test_data_push_survives_a_commit_that_landed_during_the_run(tmp_path):
    jobs = yaml.safe_load(WORKFLOW.with_name("update-data.yml").read_text(encoding="utf-8"))["jobs"]
    run = _step(jobs, "update-data", "Commit and push updated datasets")["run"]
    run = run.replace("${{ github.event_name == 'workflow_dispatch' && inputs.retrain }}", "false")
    assert "${{" not in run

    origin, dev, bot = tmp_path / "origin.git", tmp_path / "dev", tmp_path / "bot"
    _git(tmp_path, "init", "-q", "--bare", "-b", "main", str(origin))
    _git(tmp_path, "init", "-q", "-b", "main", str(dev))
    (dev / "data").mkdir()
    (dev / "data" / "summary.json").write_text("{}", encoding="utf-8")
    _git(dev, "add", ".")
    _git(dev, "commit", "-q", "-m", "base")
    _git(dev, "remote", "add", "origin", origin.as_uri())
    _git(dev, "push", "-q", "origin", "main")
    # Shallow, like actions/checkout
    _git(tmp_path, "clone", "-q", "--depth", "1", origin.as_uri(), str(bot))

    (dev / "app.js").write_text("code", encoding="utf-8")
    _git(dev, "add", ".")
    _git(dev, "commit", "-q", "-m", "code")
    _git(dev, "push", "-q", "origin", "main")

    (bot / "data" / "summary.json").write_text('{"updated_at": "now"}', encoding="utf-8")
    env = {**os.environ, "GIT_CONFIG_GLOBAL": str(tmp_path / "gitconfig")}  # the step runs git config --global
    out = subprocess.run([BASH, "-e", "-c", run], cwd=bot, env=env, capture_output=True, text=True)
    assert out.returncode == 0, out.stdout + out.stderr
    assert _git(origin, "log", "--format=%s", "main").splitlines() == [
        "Auto-update GCC OSM x Wikidata datasets", "code", "base"]
