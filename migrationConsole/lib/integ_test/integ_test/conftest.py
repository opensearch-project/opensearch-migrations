# conftest.py
#
# Test ID naming convention:
#   0001-0003  Basic tests (single doc backfill, coordinator cluster, approval gates)
#   0004-0005  Multi-type index tests (union, split)
#   0006       Benchmark backfill (OpenSearch Benchmark)
#   0008       Optional snapshot stage skipping (metadata-only / backfill-only)
#   0010-0019  Snapshot-only tests (BYOS / externally managed snapshots). These need a
#              pre-existing external S3 snapshot supplied via BYOS_* environment
#              variables, so they only run in the BYOS pipeline — not the local k8s jobs.
#   0020       GCS snapshot migration tests
#   0021       Combined AOSS collection test (search, time-series, vector)
#   0024       AOSS per-account endpoint routing to NextGen collections (0022-0023 are retired)
#   0025       AOSS NextGen vector collection through its own endpoint (no collection routing)
#   0029       Azure snapshot migration tests
#   0031-0039  CDC tests (capture proxy + replayer + live traffic)
#   0040-0049  CDC full E2E tests (capture proxy + replayer + backfill + generate-data)
#   0050-0059  Observability tests (metrics/tracing backends)
#   0060-0069  BYOC captured-traffic tests
#   0070-0079  Solr backup tests
#   0080-0089  Load tests (k6 traffic driven through the capture proxy). These need the
#              standalone k6LoadTest chart, which the test runner installs when one of
#              these IDs is selected. Explicit-selection only.
#   0090-0096  RFS crash escalation and memory-tier scaling (docs/rfsMemoryTierScaling.md). Explicit-selection only.
#   0100       Successive snapshot data correctness on kind or EKS.
#   0101       Unmet backfill lag target. Explicit-selection only.
#   0102-0103  Child workflow recovery and bounded repeat growth on kind.
#   0104       1000-round no-op variant. Explicit nightly/manual selection only.
#
import json
import os
from pathlib import Path

import pytest
import uuid
import logging
from typing import List

from .test_cases.ma_argo_test_base import ClusterVersionCombinationUnsupported, MATestBase, MATestUserArguments
from .test_cases.basic_tests import *
from .test_cases.multi_type_tests import *
from .test_cases.backfill_tests import *
from .test_cases.snapshot_only_tests import *
from .test_cases.cdc_tests import *
from .test_cases.cdc_pem_env_var_tests import *
from .test_cases.change_restriction_override_tests import *
from .test_cases.backpressure_tests import *
from .test_cases.cdc_generate_data_tests import *
from .test_cases.cdc_mixed_operations_tests import *
from .test_cases.cdc_simple_bulk_e2e_tests import *
from .test_cases.mountable_transform_tests import *
from .test_cases.cdc_aoss_tests import *
from .test_cases.aoss_collection_tests import *
from .test_cases.aoss_collection_routing_tests import *
from .test_cases.aoss_nextgen_direct_tests import *
from .test_cases.solr_tests import *
from .test_cases.observability_tests import *
from .test_cases.byoc_captured_traffic_tests import *
from .test_cases.gcs_snapshot_tests import *
from .test_cases.azure_snapshot_tests import *
from .test_cases.k6_load_test_tests import *
from .test_cases.memory_tier_scaling_tests import *
from .test_cases.continuous_backfill_tests import *

logger = logging.getLogger(__name__)

# Dynamically collect all test case classes that have been imported above
ALL_TEST_CASES = [cls for cls in globals().values() if isinstance(cls, type) and
                  cls.__module__.__contains__("integ_test.test_cases") and
                  cls.__name__.startswith("Test")]


def _split_test_ids(option_str: str):
    # Split the string by comma and strip whitespace
    return [tid.strip() for tid in option_str.split(",")]


def pytest_addoption(parser):
    parser.addoption("--unique_id", action="store", default=uuid.uuid4().hex)
    parser.addoption("--stage", action="store", default="dev")
    parser.addoption("--test_ids", action="store", default=[], type=_split_test_ids,
                     help="Specify test IDs like '0001,0003' to filter tests to execute")
    parser.addoption("--source_version", action="store", default=None)
    parser.addoption("--target_version", action="store", default=None)
    parser.addoption("--target_type", action="store", default="OS",
                     help="Target type: 'OS' (default) or 'AOSS' for Amazon OpenSearch Serverless")
    parser.addoption("--keep_workflows", action="store_true", default=False,
                     help="If set, will not delete Argo workflows created by tests")
    parser.addoption("--skip_workflow_reset", action="store_true", default=False,
                     help="If set, will not reset Migration Assistant resources during test teardown")
    parser.addoption("--reuse_clusters", action="store_true", default=False,
                     help="If set, will reuse source and target clusters if they already exist")
    parser.addoption("--config_file_path", action="store", default="/config/migration_services.yaml",
                     help="Path to config file for console library")
    parser.addoption("--source_proxy_alb_endpoint", action="store", default=None,
                     help="Specify the Migration ALB endpoint for the source capture proxy")
    parser.addoption("--target_proxy_alb_endpoint", action="store", default=None,
                     help="Specify the Migration ALB endpoint for the target proxy")
    parser.addoption("--replayer_group_id", action="store", default=None,
                     help="Kafka consumer group of the deployed traffic replayer "
                          "(default: logging-group-<unique_id>)")
    parser.addoption("--image_registry_prefix", action="store", default="",
                     help="Registry prefix for custom ES cluster images (e.g. 'localhost:5000/')")
    parser.addoption("--speedup_factor", type=int, default=20,
                     help="Speedup factor for traffic replayer (default: 20)")
    parser.addoption("--observed_packet_timeout", type=int, default=30,
                     help="Observed packet connection timeout for traffic replayer (default: 30)")
    parser.addoption("--transform_image_basic", action="store", default="",
                     help="Digest-pinned transform image containing the basic transform fixture bank")
    parser.addoption("--transform_image_sequence", action="store", default="",
                     help="Digest-pinned transform image containing the sequence transform fixture bank")
    parser.addoption("--transform_image_context", action="store", default="",
                     help="Digest-pinned transform image containing the context-only transform fixture bank")
    parser.addoption("--capture_proxy_service_type", action="store", default="LoadBalancer",
                     choices=("LoadBalancer", "ClusterIP"),
                     help="Capture proxy Kubernetes Service type for CDC workflow tests")
    parser.addoption("--dump_all_workflow_output_artifacts", action="store_true", default=False,
                     help="On failure, additionally read every output artifact from current workflow nodes")


def pytest_configure(config):
    # Store data to print in report at end of test execution
    config.collected_data = []
    config.test_summary = {
        "passed": 0,
        "failed": 0,
        "expected": 0,
        "source_version": "",
        "target_version": "",
        # Names of test classes that could not even be constructed. A non-empty list
        # means the selection was silently truncated and the run is NOT trustworthy.
        "uncollectable": []
    }


def pytest_generate_tests(metafunc):
    if metafunc.function.__name__ == "test_migration_assistant_workflow":
        source_version = metafunc.config.getoption("source_version")
        target_version = metafunc.config.getoption("target_version")
        target_type = metafunc.config.getoption("target_type")
        reuse_clusters = metafunc.config.getoption("reuse_clusters")
        if not source_version:
            raise ValueError("The migration_assistant_workflow test requires a '--source_version' parameter")
        if target_type != "AOSS" and not target_version:
            raise ValueError("The migration_assistant_workflow test requires a '--target_version' parameter "
                             "(or use '--target_type=AOSS' for serverless targets)")
        unique_id = metafunc.config.getoption("unique_id")
        metafunc.config.test_summary["source_version"] = source_version
        metafunc.config.test_summary["target_version"] = target_version if target_type != "AOSS" else "AOSS"
        test_ids_list = metafunc.config.getoption("test_ids")
        image_registry_prefix = metafunc.config.getoption("image_registry_prefix")
        speedup_factor = metafunc.config.getoption("speedup_factor")
        observed_packet_timeout = metafunc.config.getoption("observed_packet_timeout")
        transform_image_basic = metafunc.config.getoption("transform_image_basic")
        transform_image_sequence = metafunc.config.getoption("transform_image_sequence")
        transform_image_context = metafunc.config.getoption("transform_image_context")
        capture_proxy_service_type = metafunc.config.getoption("capture_proxy_service_type")
        user_args = MATestUserArguments(source_version=source_version, target_version=target_version,
                                        target_type=target_type, unique_id=unique_id, reuse_clusters=reuse_clusters,
                                        image_registry_prefix=image_registry_prefix,
                                        speedup_factor=speedup_factor,
                                        observed_packet_timeout=observed_packet_timeout,
                                        transform_image_basic=transform_image_basic,
                                        transform_image_sequence=transform_image_sequence,
                                        transform_image_context=transform_image_context,
                                        capture_proxy_service_type=capture_proxy_service_type)
        broken_test_cases = []
        test_cases_param = _generate_test_cases(user_args=user_args, test_ids_list=test_ids_list,
                                                broken_test_cases=broken_test_cases)
        metafunc.config.test_summary["expected"] = len(test_cases_param)
        if broken_test_cases:
            metafunc.config.test_summary["uncollectable"] = [name for name, _ in broken_test_cases]
            details = "; ".join(f"{name}: {type(exc).__name__}: {exc}" for name, exc in broken_test_cases)
            metafunc.config.test_summary["error"] = (
                f"Some selected test cases could not be constructed and were skipped: {details}"
            )
        if not test_cases_param and not test_ids_list:
            target_label = target_version if target_type != "AOSS" else "AOSS"
            metafunc.config.test_summary["error"] = (
                f"No default test cases compatible with {source_version} → {target_label}. "
                f"Version pair may be untested."
            )
        metafunc.parametrize("test_case", test_cases_param)


def _filter_test_cases(test_ids_list: List[str]) -> List:
    """
    Filter test cases based on test_ids_list.

    - If test_ids_list is empty: return all tests EXCEPT those with requires_explicit_selection=True
    - If test_ids_list is provided: return only tests whose class name begins with Test{id}.

    Matching is anchored on the Test{id} prefix so a stray substring
    (e.g. '004' inside a longer numeric, description, or file path)
    cannot leak into the selection set. Test IDs are themselves expected
    to be unique per class.
    """
    if not test_ids_list:
        # Default run: exclude tests that require explicit selection
        return [case for case in ALL_TEST_CASES if not getattr(case, 'requires_explicit_selection', False)]

    # Explicit selection: include matching tests regardless of requires_explicit_selection
    prefixes = tuple(f"Test{tid}" for tid in test_ids_list)
    unmatched_ids = [
        test_id
        for test_id, prefix in zip(test_ids_list, prefixes)
        if not any(case.__name__.startswith(prefix) for case in ALL_TEST_CASES)
    ]
    if unmatched_ids:
        raise pytest.UsageError(f"No test classes match requested test IDs: {', '.join(unmatched_ids)}")
    return [case for case in ALL_TEST_CASES if case.__name__.startswith(prefixes)]


def _generate_test_cases(user_args: MATestUserArguments, test_ids_list: List[str],
                         broken_test_cases: List = None):
    test_cases_to_run = []
    unsupported_test_cases = []
    if broken_test_cases is None:
        broken_test_cases = []
    cases = _filter_test_cases(test_ids_list)
    for test_case in cases:
        try:
            valid_case: MATestBase = test_case(user_args=user_args)
            test_cases_to_run.append(valid_case)
        except ClusterVersionCombinationUnsupported:
            unsupported_test_cases.append(test_case)
        except Exception as e:
            # A constructor that raises anything else would otherwise propagate out of
            # pytest_generate_tests and abort collection for the WHOLE session, silently
            # taking every unrelated test with it. Isolate the damage to the one class
            # and let the rest of the run proceed.
            broken_test_cases.append((test_case.__name__, e))
            logger.error(f"Test case {test_case.__name__} could not be constructed and will be skipped: "
                         f"{type(e).__name__}: {e}", exc_info=True)
    logger.info(f"Test cases to run ({len(test_cases_to_run)}) - {test_cases_to_run}")
    if unsupported_test_cases:
        logger.info(f"The following tests are incompatible with the cluster version specified and will be "
                    f"skipped: {unsupported_test_cases}")
    return test_cases_to_run


@pytest.hookimpl(hookwrapper=True)
def pytest_runtest_makereport(item, call):
    # Hook invoked after each test phase, used to update test success/failure data
    outcome = yield
    rep = outcome.get_result()
    # Store report on item for access in teardown
    setattr(item, f"rep_{rep.when}", rep)
    if rep.when == "call":
        # Retrieve any custom data attached during the test, if available.
        test_data = getattr(item, "test_data", {})
        test_data["result"] = "passed" if rep.passed else "failed"
        test_data["duration"] = rep.duration
        # Update the summary counts.
        if rep.passed:
            item.config.test_summary["passed"] += 1
        else:
            item.config.test_summary["failed"] += 1
            if hasattr(rep.longrepr, "reprcrash"):
                test_data["error"] = rep.longrepr.reprcrash.message
        item.config.collected_data.append(test_data)


def pytest_sessionfinish(session, exitstatus):
    # Version pairs with zero compatible tests (expected==0) surface via
    # summary.expected only — the outer test_runner.py treats that as
    # non-failure. We intentionally do NOT synthesise a pseudo-test entry
    # here; it would appear as a new column in the cross-version matrix.
    _ = session.config.test_summary.get("error")

    # Write test report file at end of test session
    unique_id = session.config.getoption("unique_id")
    results = {
        "summary": session.config.test_summary,
        "tests": session.config.collected_data,
    }
    library_dir = Path(__file__).resolve().parent.parent
    file_path_to_create = f"{library_dir}/results/{unique_id}/test_report.json"
    directory = os.path.dirname(file_path_to_create)
    if directory:
        os.makedirs(directory, exist_ok=True)
    with open(file_path_to_create, "w") as f:
        json.dump(results, f, indent=4)


@pytest.fixture
def record_data(request):
    # Fixture for tests to record data to print in test report
    def _record(test_data):
        request.node.test_data = test_data
    return _record


@pytest.fixture
def unique_id(pytestconfig):
    return pytestconfig.getoption("unique_id")


@pytest.fixture
def keep_workflows(pytestconfig):
    return pytestconfig.getoption("keep_workflows")


@pytest.fixture
def skip_workflow_reset(pytestconfig):
    return pytestconfig.getoption("skip_workflow_reset")


@pytest.fixture
def dump_all_workflow_output_artifacts(pytestconfig):
    return pytestconfig.getoption("dump_all_workflow_output_artifacts")
