"""The deploy scripts keep the owner's own Google Cloud project, buckets and sign-in email out of git: they come from
the environment or from scripts/deploy.env (git-ignored). Runs the real scripts with stand-in `git` and `gcloud`
commands, so nothing is deployed and nothing reaches the network."""
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[2]
SCRIPTS = ("_deploy_env.sh", "deploy_cloudrun.sh", "deploy_public_api.sh", "deploy.env.example")
NAMES = ("GCP_PROJECT", "GCP_PROJECT_NUMBER", "DATA_BUCKET", "PUBLIC_BUCKET", "OWNER_EMAILS")

pytestmark = pytest.mark.skipif(sys.platform == "win32" or shutil.which("bash") is None, reason="needs a POSIX bash")


@pytest.fixture
def sandbox(tmp_path):
    """A copy of the scripts in an empty folder, with `git` and `gcloud` replaced by stand-ins that log their calls."""
    (tmp_path / "scripts").mkdir()
    for name in SCRIPTS:
        shutil.copy(REPO / "scripts" / name, tmp_path / "scripts" / name)
    fake = tmp_path / "bin"
    fake.mkdir()
    (fake / "git").write_text("#!/bin/sh\n[ \"$1\" = rev-parse ] && echo abc1234\nexit 0\n")
    (fake / "gcloud").write_text(f"#!/bin/sh\necho \"$@\" >> '{tmp_path}/gcloud.log'\nexit 0\n")
    for tool in ("git", "gcloud"):
        (fake / tool).chmod(0o755)
    return tmp_path


def run(sandbox, script, *args, **env):
    clean = {k: v for k, v in os.environ.items() if k not in NAMES}
    clean["PATH"] = f"{sandbox / 'bin'}{os.pathsep}{clean['PATH']}"
    return subprocess.run(["bash", str(sandbox / "scripts" / script), *args], env={**clean, **env}, cwd=sandbox,
                          capture_output=True, text=True, timeout=60)


def test_main_deploy_stops_and_names_every_missing_setting(sandbox):
    r = run(sandbox, "deploy_cloudrun.sh", "--yes")
    assert r.returncode == 2
    for name in ("GCP_PROJECT", "GCP_PROJECT_NUMBER", "DATA_BUCKET", "OWNER_EMAILS"):
        assert f"{name} is not set." in r.stderr
    assert "PUBLIC_BUCKET" not in r.stderr          # only the public API script needs it
    assert "scripts/deploy.env" in r.stderr
    assert not (sandbox / "gcloud.log").exists()    # stopped before any gcloud call


def test_public_deploy_needs_only_its_own_settings(sandbox):
    r = run(sandbox, "deploy_public_api.sh", "--yes", GCP_PROJECT="proj-a")
    assert r.returncode == 2 and "PUBLIC_BUCKET is not set." in r.stderr and "GCP_PROJECT is" not in r.stderr
    r = run(sandbox, "deploy_public_api.sh", GCP_PROJECT="proj-a", PUBLIC_BUCKET="bucket-p")
    assert r.returncode == 1                        # no --yes: prints the plan only
    assert "talkback-public@proj-a.iam.gserviceaccount.com" in r.stdout and "gs://bucket-p" in r.stdout
    assert not (sandbox / "gcloud.log").exists()


def test_plan_uses_the_environment_values(sandbox):
    r = run(sandbox, "deploy_cloudrun.sh", GCP_PROJECT="proj-a", GCP_PROJECT_NUMBER="111", DATA_BUCKET="bucket-d",
            OWNER_EMAILS="owner@example.com")
    assert r.returncode == 1
    assert "gs://bucket-d" in r.stdout and "us-central1-docker.pkg.dev/proj-a/talkback/api:abc1234" in r.stdout
    assert "IAP_AUDIENCE=/projects/111/locations/us-central1/services/talkback" in r.stdout
    assert "OWNER_EMAILS=owner@example.com" in r.stdout


def test_settings_file_is_read_and_the_environment_wins(sandbox):
    """A file saved on Windows (CRLF), with comments, spaces and quotes. Names the scripts do not own are ignored."""
    (sandbox / "scripts" / "deploy.env").write_bytes(
        b"# my deployment\r\n\r\nGCP_PROJECT=proj-file\r\nGCP_PROJECT_NUMBER = 222 \r\nDATA_BUCKET=\"bucket-file\"\r\n"
        b"OWNER_EMAILS='file@example.com'\r\nPATH=/nowhere\r\nUPLOAD_BOOK_CAP_USD=999\r\n$(touch pwned)\r\n")
    r = run(sandbox, "deploy_cloudrun.sh", "--yes", DATA_BUCKET="bucket-env")
    assert r.returncode == 0, r.stderr
    calls = (sandbox / "gcloud.log").read_text()
    assert "--project proj-file" in calls and "bucket=bucket-env" in calls and "bucket-file" not in calls
    assert "IAP_AUDIENCE=/projects/222/locations/us-central1/services/talkback" in calls
    assert "OWNER_EMAILS=file@example.com," in calls
    assert "UPLOAD_BOOK_CAP_USD=4," in calls        # not taken from the file: only the five names above are
    assert "\r" not in calls and not (sandbox / "pwned").exists()


def test_example_file_is_blank_and_the_real_one_is_ignored():
    example = (REPO / "scripts" / "deploy.env.example").read_text(encoding="utf-8")
    values = dict(line.split("=", 1) for line in example.splitlines() if line and not line.startswith("#"))
    assert set(values) == set(NAMES) and not any(values.values())
    if (REPO / ".git").exists() and shutil.which("git"):
        assert subprocess.run(["git", "check-ignore", "-q", "scripts/deploy.env"], cwd=REPO).returncode == 0
        assert subprocess.run(["git", "check-ignore", "-q", "scripts/deploy.env.example"], cwd=REPO).returncode == 1


def test_migration_script_has_no_built_in_owner():
    r = subprocess.run([sys.executable, str(REPO / "scripts" / "migrate_per_user.py"), "--data-dir", str(REPO)],
                       env={**os.environ, "OWNER_EMAILS": ""}, cwd=REPO / "backend",   # wins over a developer's .env
                       capture_output=True, text=True, timeout=120)
    assert r.returncode == 2 and "--owner is required" in r.stderr
