"""Tests for the "this suggestion is wrong" reports (/api/v1/feedback). Offline: OSM is mocked with respx."""

import httpx
import pytest

from app import config
from app.routers import feedback
from app.routers import me as me_module

OSM_URL = "https://api.openstreetmap.org/api/0.6/user/details.json"
FINDING = {
    "osm_type": "n", "osm_id": 5, "qid": "Q9", "kind": "broken_osm_tag",
    "suggested_fix": {"action": "migrate_tag", "to_tag": "brand:wikidata", "value": "Q9"},
}
REPORT = {"osm_type": "n", "osm_id": 5, "qid": "Q9", "kind": "broken_osm_tag", "reason": "link_is_right"}
CANDIDATE = {"osm_type": "w", "osm_id": 8, "qid": "Q10", "kind": "candidate", "reason": "not_same_place"}


@pytest.fixture(autouse=True)
def feedback_env(client, respx_mock, monkeypatch, tmp_path):
    me_module._IDENTITY_CACHE.clear()
    monkeypatch.setattr(config, "FEEDBACK_DB", str(tmp_path / "feedback.db"))
    monkeypatch.setattr(client.app.state.store, "reverse_datasets", {"sa": {"items": [FINDING]}})
    # The token text is the uid
    respx_mock.get(OSM_URL).mock(side_effect=lambda req: httpx.Response(
        200, json={"user": {"id": int(req.headers["authorization"].split()[1]), "display_name": "Mapper"}}))
    yield
    me_module._IDENTITY_CACHE.clear()


_ip = iter(range(1, 250))


def post(client, body, uid=1):
    headers = {"X-Real-IP": f"198.51.100.{next(_ip)}"}
    if uid:
        headers["Authorization"] = f"Bearer {uid}"
    return client.post("/api/v1/feedback", json=body, headers=headers)


def listed(client):
    r = client.get("/api/v1/feedback", headers={"X-Real-IP": f"198.51.100.{next(_ip)}"})
    assert r.status_code == 200
    return r.json()["items"]


def test_reports_are_counted_per_mapper_and_listed_without_uids(client):
    for uid in (1, 1, 2):  # the same mapper twice is one report
        assert post(client, REPORT, uid).json() == {"status": "saved"}
    [row] = listed(client)
    assert row.pop("last_at")
    assert row == {**REPORT, "fix": "migrate_tag brand:wikidata Q9", "mappers": 2}


def test_withdrawing_removes_only_my_report(client):
    post(client, REPORT, 1)
    post(client, REPORT, 2)
    assert post(client, {**REPORT, "withdraw": True}, 1).json() == {"status": "withdrawn"}
    assert [r["mappers"] for r in listed(client)] == [1]


def test_candidate_reports_need_no_published_finding(client):
    assert post(client, CANDIDATE).status_code == 200
    assert listed(client)[0]["fix"] == "link"
    assert post(client, {**CANDIDATE, "qid": "x"}).status_code == 400


def test_login_is_required(client):
    assert post(client, REPORT, uid=None).status_code == 401
    assert listed(client) == []


@pytest.mark.parametrize("change, status", [
    ({"osm_id": 6}, 404), ({"kind": "conflict"}, 404), ({"kind": "review_gap"}, 422), ({"reason": "spam"}, 422),
])
def test_unknown_suggestions_are_refused(client, change, status):
    assert post(client, {**REPORT, **change}).status_code == status


def test_one_account_cannot_fill_the_disk(client, monkeypatch):
    monkeypatch.setattr(feedback, "MAX_REPORTS_PER_USER", 1)
    assert post(client, REPORT).status_code == 200
    assert post(client, CANDIDATE).status_code == 403
    assert post(client, {**REPORT, "reason": "other"}).status_code == 200, "changing a report adds none"
    assert post(client, CANDIDATE, uid=2).status_code == 200


@pytest.mark.parametrize("path", ["", "/missing-dir/feedback.db"])
def test_without_storage_a_report_fails_loudly(client, monkeypatch, path):
    monkeypatch.setattr(config, "FEEDBACK_DB", path)
    assert post(client, REPORT).status_code == 503


def test_a_place_without_an_item_can_be_reported(client, monkeypatch):
    finding = {"osm_type": "n", "osm_id": 6, "qid": "", "kind": "no_item", "suggested_fix": {"action": "create_item"}}
    monkeypatch.setattr(client.app.state.store, "reverse_datasets", {"sa": {"items": [finding]}})
    body = {"osm_type": "n", "osm_id": 6, "qid": "", "kind": "no_item", "reason": "has_item"}
    assert post(client, body).json() == {"status": "saved"}
    assert [(r["qid"], r["reason"], r["fix"]) for r in listed(client)] == [("", "has_item", "create_item")]
    assert post(client, {**CANDIDATE, "qid": ""}).status_code == 400
