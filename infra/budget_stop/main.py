"""Hard budget stop: when a budget notification reports cost >= budget, unlink billing from the project.

Deployed as a Cloud Run function (Pub/Sub trigger on the budget's topic); docs/DEPLOY.md, "Budget hard stop", has the
setup. Unlinking billing stops every paid service in the project at once (Cloud Run, Vertex AI, Vector Search,
Storage...). Re-link billing in the console to resume; some resources may be removed by Google if billing stays off
for long.

A notification that cannot be judged and a failed API call are logged as ERROR and raised: the alert on this
service's log fires, and Pub/Sub delivers the message again (--retry). They are never read as "under budget".
"""
import base64
import json
import math
import os

import functions_framework
from googleapiclient import discovery

PROJECT_ID = os.environ["TARGET_PROJECT"]
DRY_RUN = os.environ.get("DRY_RUN", "false").lower() == "true"


def log(severity: str, message: str) -> None:
    """One structured line: Cloud Logging takes `severity` from it, and the alert filters on that."""
    print(json.dumps({"severity": severity, "message": message}), flush=True)


def amount(data: dict, key: str) -> float:
    """A finite number from the notification; ValueError when it is missing or is not one."""
    try:
        value = float(data[key])
    except (KeyError, TypeError, ValueError):
        raise ValueError(f"the notification has no usable {key}") from None
    if not math.isfinite(value):
        raise ValueError(f"the notification has no usable {key}")
    return value


def over_budget(data: dict) -> bool:
    cost, budget = amount(data, "costAmount"), amount(data, "budgetAmount")
    if budget <= 0:
        raise ValueError("the notification's budgetAmount is not above 0")
    return cost >= budget


def unlink_billing() -> None:
    billing = discovery.build("cloudbilling", "v1", cache_discovery=False)
    name = f"projects/{PROJECT_ID}"
    if not billing.projects().getBillingInfo(name=name).execute().get("billingEnabled"):
        log("INFO", "billing already disabled")
        return
    if DRY_RUN:
        log("WARNING", "DRY_RUN: over budget, but billing was left on")
        return
    after = billing.projects().updateBillingInfo(name=name, body={"billingAccountName": ""}).execute()
    if after.get("billingEnabled"):
        raise RuntimeError("the API accepted the call but billing is still enabled")
    log("WARNING", f"billing disabled for {PROJECT_ID}")


@functions_framework.cloud_event
def stop_billing(cloud_event) -> None:
    try:
        data = json.loads(base64.b64decode(cloud_event.data["message"]["data"]).decode())
        over = over_budget(data)
    except Exception as e:
        log("ERROR", f"budget notification not understood, so the budget was NOT checked: {e}")
        raise
    log("INFO", f"budget notification: cost {data['costAmount']} of {data['budgetAmount']} {data.get('currencyCode')}")
    if not over:
        return
    try:
        unlink_billing()
    except Exception as e:
        log("ERROR", f"over budget and billing could not be disabled, BILLING IS STILL ON: {type(e).__name__}: {e}")
        raise
