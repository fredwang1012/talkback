"""The budget hard stop (infra/budget_stop), with a fake Cloud Billing client: nothing here reaches Google.

    uv run --no-project --with-requirements infra/budget_stop/requirements.txt --with pytest pytest infra/tests
"""
import base64
import importlib.util
import json
from pathlib import Path

import pytest
from cloudevents.http import CloudEvent


class FakeBilling:
    def __init__(self, enabled=True, error=None, stuck=False):
        self.enabled, self.error, self.stuck, self.calls = enabled, error, stuck, []

    def projects(self):
        return self

    def _request(self, call, result):
        fake = self

        class Request:
            def execute(self):
                fake.calls.append(call)
                if fake.error == call[0]:
                    raise RuntimeError("403: the caller does not have permission")
                return result()
        return Request()

    def getBillingInfo(self, name):
        return self._request(("get", name), lambda: {"billingEnabled": self.enabled})

    def updateBillingInfo(self, name, body):
        def unlink():
            self.enabled = self.stuck
            return {"billingEnabled": self.enabled}
        return self._request(("update", name, body["billingAccountName"]), unlink)

    @property
    def unlinked(self):
        return ("update", "projects/my-project", "") in self.calls


@pytest.fixture
def stop(monkeypatch):
    """stop(data, fake, dry_run) -> the log lines; raises what the function raises."""
    def run(data, fake, dry_run=None):
        monkeypatch.setenv("TARGET_PROJECT", "my-project")
        monkeypatch.delenv("DRY_RUN", raising=False)
        if dry_run is not None:
            monkeypatch.setenv("DRY_RUN", dry_run)
        spec = importlib.util.spec_from_file_location("budget_stop_main", Path(__file__).parents[1] / "budget_stop" / "main.py")
        main = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(main)
        monkeypatch.setattr(main.discovery, "build", lambda *a, **k: fake)
        raw = data if isinstance(data, bytes) else json.dumps(data).encode()
        event = CloudEvent({"type": "google.cloud.pubsub.topic.v1.messagePublished", "source": "//pubsub"},
                           {"message": {"data": base64.b64encode(raw).decode()}})
        main.stop_billing(event)
    return run


def logs(capsys):
    return [json.loads(line) for line in capsys.readouterr().out.splitlines()]


def notice(cost, budget=50.0):
    return {"budgetDisplayName": "Talkback", "costAmount": cost, "budgetAmount": budget,
            "budgetAmountType": "SPECIFIED_AMOUNT", "currencyCode": "USD"}


@pytest.mark.parametrize("cost", [50.0, 73.2, "50.0"])
def test_at_or_over_the_budget_billing_is_unlinked(stop, capsys, cost):
    fake = FakeBilling()
    stop(notice(cost), fake)
    assert fake.unlinked
    assert "billing disabled for my-project" in logs(capsys)[-1]["message"]


def test_under_the_budget_nothing_is_touched(stop, capsys):
    fake = FakeBilling()
    stop(notice(49.99), fake)
    assert fake.calls == []
    assert {line["severity"] for line in logs(capsys)} == {"INFO"}


@pytest.mark.parametrize("data", [
    {"costAmount": 900.0, "currencyCode": "USD"},                         # no budget amount: once read as "no limit"
    {"budgetAmount": 50.0},                                               # no cost
    notice(900.0, None), notice(None), notice(1.0, 0), notice(1.0, -5), notice(1.0, "lots"),
    notice(float("nan")), notice(1.0, float("inf")), [], b"not json",
])
def test_a_notice_that_cannot_be_judged_is_a_loud_failure(stop, capsys, data):
    fake = FakeBilling()
    with pytest.raises(ValueError):
        stop(data, fake)
    assert fake.calls == []
    assert logs(capsys)[-1]["severity"] == "ERROR"


@pytest.mark.parametrize("call", ["get", "update"])
def test_an_api_error_is_a_loud_failure(stop, capsys, call):
    fake = FakeBilling(error=call)
    with pytest.raises(RuntimeError):
        stop(notice(60.0), fake)
    last = logs(capsys)[-1]
    assert last["severity"] == "ERROR" and "BILLING IS STILL ON" in last["message"]


def test_billing_that_stays_on_after_the_call_is_a_failure(stop, capsys):
    with pytest.raises(RuntimeError):
        stop(notice(60.0), FakeBilling(stuck=True))
    assert logs(capsys)[-1]["severity"] == "ERROR"


def test_already_unlinked_is_left_alone(stop, capsys):
    fake = FakeBilling(enabled=False)
    stop(notice(60.0), fake)
    assert not fake.unlinked and "already" in logs(capsys)[-1]["message"]


def test_a_dry_run_only_warns(stop, capsys):
    fake = FakeBilling()
    stop(notice(60.0), fake, dry_run="true")
    last = logs(capsys)[-1]
    assert not fake.unlinked and last["severity"] == "WARNING" and "DRY_RUN" in last["message"]
