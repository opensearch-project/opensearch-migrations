"""Single-Deployment monitor reconciliation with mocked coordinator and Kubernetes clients."""
from functools import partial
from pathlib import Path
import runpy

import pytest
from kubernetes import client


SCRIPT = (Path(__file__).resolve().parents[4] / "orchestrationSpecs/packages/"
          "migration-workflow-templates/resources/scripts/rfsTierSweep.py")


@pytest.fixture
def fleet(mocker):
    trim = runpy.run_path(str(SCRIPT))["scale_down_single_fleet"]
    mocker.patch("time.sleep")
    apps = mocker.Mock()
    deployment = mocker.Mock()
    deployment.spec.replicas = 4
    deployment.metadata.resource_version = "42"
    apps.list_namespaced_deployment.return_value.items = [deployment]
    core = mocker.Mock()
    cluster = mocker.Mock()
    reconcile = partial(trim, cluster, "work_session", apps, core, "ma", "session-rfs", "component=rfs,owner=session")
    return reconcile, apps, core, cluster


def test_trim_preserves_capacity_for_unexpired_leases_and_protects_busy_pods(fleet):
    trim, apps, core, cluster = fleet
    cluster.scroll_hit_pages.return_value = (page for page in [
        [{"_source": {"leaseHolderId": "busy_uuid", "expiration": 2**40}}],
        [{"_source": {"leaseHolderId": "departed_uuid", "expiration": 2**40}},
         {"_source": {"expiration": 0}}],
    ])
    core.list_namespaced_pod.return_value.items = [
        client.V1Pod(metadata=client.V1ObjectMeta(name=name)) for name in ("busy", "idle-a", "idle-b", "idle-c")]

    trim()

    apps.list_namespaced_deployment.assert_called_once_with(
        "ma", label_selector="component=rfs,owner=session", field_selector="metadata.name=session-rfs")
    core.list_namespaced_pod.assert_called_once_with("ma", label_selector="component=rfs,owner=session")
    costs = {name: patch["metadata"]["annotations"]["controller.kubernetes.io/pod-deletion-cost"]
             for (name, _, patch), _kwargs in core.patch_namespaced_pod.call_args_list}
    assert costs == {"busy": "10000", "idle-a": "0", "idle-b": "0", "idle-c": "0"}
    apps.patch_namespaced_deployment_scale.assert_called_once_with(
        "session-rfs", "ma", {"metadata": {"resourceVersion": "42"}, "spec": {"replicas": 3}})
    index, query = cluster.scroll_hit_pages.call_args.args
    assert index == "work_session"
    assert query["query"]["bool"]["must_not"] == [
        {"exists": {"field": "completedAt"}}, {"ids": {"values": ["shard_setup"]}}]


@pytest.mark.parametrize("replicas", [0, 1])
def test_manual_pause_or_last_worker_never_scaled(fleet, replicas):
    trim, apps, core, cluster = fleet
    apps.list_namespaced_deployment.return_value.items[0].spec.replicas = replicas
    trim()
    cluster.scroll_hit_pages.assert_not_called()
    core.list_namespaced_pod.assert_not_called()
    apps.patch_namespaced_deployment_scale.assert_not_called()


@pytest.mark.parametrize("unfinished", [0, 4])
def test_completion_and_full_demand_do_not_trim(fleet, unfinished):
    trim, apps, core, cluster = fleet

    def pages():
        if unfinished:
            yield [{"_source": {"expiration": 0}}] * unfinished
            pytest.fail("the monitor should stop reading once demand reaches the replica count")

    cluster.scroll_hit_pages.return_value = pages()
    trim()
    core.list_namespaced_pod.assert_not_called()
    apps.patch_namespaced_deployment_scale.assert_not_called()


def test_failed_second_page_cannot_shrink_the_fleet(fleet):
    trim, apps, core, cluster = fleet

    def pages():
        yield [{"_source": {"expiration": 0}}]
        raise RuntimeError("Incomplete search response")

    cluster.scroll_hit_pages.return_value = pages()
    with pytest.raises(RuntimeError, match="Incomplete search response"):
        trim()
    core.patch_namespaced_pod.assert_not_called()
    apps.patch_namespaced_deployment_scale.assert_not_called()
