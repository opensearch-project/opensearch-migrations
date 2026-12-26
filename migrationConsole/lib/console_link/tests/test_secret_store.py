"""Unit tests for the workflow SecretStore using an in-memory Kubernetes API mock."""

import base64
import logging
from unittest.mock import Mock

import pytest
from kubernetes import client
from kubernetes.client.rest import ApiException

from console_link.workflow.models import secret_store
from console_link.workflow.models.secret_store import SecretStore


@pytest.fixture
def api():
    return Mock(spec=client.CoreV1Api)


@pytest.fixture
def store(api):
    return SecretStore(namespace="test-ns", k8s_client=api)


def test_injected_client_needs_no_configuration_or_cleanup(api, mocker):
    load_config = mocker.patch.object(secret_store, "load_k8s_config")

    store = SecretStore(k8s_client=api)
    store.close()

    load_config.assert_not_called()
    assert api.mock_calls == []


def test_store_configures_client_when_none_supplied(mocker):
    load_config = mocker.patch.object(secret_store, "load_k8s_config")
    k8s = mocker.patch.object(secret_store, "client")

    store = SecretStore()
    store.delete_secret("source")

    load_config.assert_called_once_with()
    k8s.ApiClient.assert_called_once_with(k8s.Configuration.get_default_copy.return_value)
    k8s.CoreV1Api.assert_called_once_with(k8s.ApiClient.return_value)
    k8s.CoreV1Api.return_value.delete_namespaced_secret.assert_called_once_with(name="source", namespace="default")


def test_save_secret_patches_existing_secret(store, api):
    data = {"username": "example", "password": "synthetic-π"}
    original = data.copy()
    message = store.save_secret("source", data, secret_type="kubernetes.io/basic-auth",
                                labels={"component": "custom"}, annotations={"owner": "team"})

    assert message == "Secret updated: source"
    assert data == original
    expected = client.V1Secret(
        metadata=client.V1ObjectMeta(
            name="source",
            labels={"app": "migration-assistant", "component": "custom", "secret-name": "source"},
            annotations={"owner": "team"},
        ),
        type="kubernetes.io/basic-auth",
        string_data=original,
    )
    api.patch_namespaced_secret.assert_called_once_with(name="source", namespace="test-ns", body=expected)
    api.create_namespaced_secret.assert_not_called()
    assert store.default_labels == {"app": "migration-assistant", "component": "workflow-secret"}


def test_save_secret_creates_missing_secret_with_store_labels(api):
    api.patch_namespaced_secret.side_effect = ApiException(status=404)
    store = SecretStore(namespace="test-ns", default_labels={"use-case": "azure-storage-credentials"}, k8s_client=api)

    assert store.save_secret("storage", {"accountKey": "example"}) == "Secret created: storage"

    expected = client.V1Secret(
        metadata=client.V1ObjectMeta(
            name="storage", labels={"use-case": "azure-storage-credentials", "secret-name": "storage"}
        ),
        type="Opaque",
        string_data={"accountKey": "example"},
    )
    api.patch_namespaced_secret.assert_called_once_with(name="storage", namespace="test-ns", body=expected)
    api.create_namespaced_secret.assert_called_once_with(namespace="test-ns", body=expected)


def test_save_secret_propagates_create_failure(store, api):
    api.patch_namespaced_secret.side_effect = ApiException(status=404)
    conflict = ApiException(status=409)
    api.create_namespaced_secret.side_effect = conflict

    with pytest.raises(ApiException) as excinfo:
        store.save_secret("source", {"username": "example"})

    assert excinfo.value is conflict


def test_load_secret_decodes_utf8_by_default_and_supports_raw_values(store, api):
    data = {"username": "café", "password": "synthetic-π"}
    encoded = {key: base64.b64encode(value.encode()).decode() for key, value in data.items()}
    api.read_namespaced_secret.return_value = client.V1Secret(data=encoded)

    assert store.load_secret("source") == data
    api.read_namespaced_secret.assert_called_once_with(name="source", namespace="test-ns")
    assert store.load_secret("source", decode=False) == encoded


def test_load_secret_raw_preserves_non_utf8_data(store, api):
    encoded = base64.b64encode(b"\xff\xfe").decode("ascii")
    api.read_namespaced_secret.return_value = client.V1Secret(data={"binary": encoded})

    assert store.load_secret("source", decode=False) == {"binary": encoded}


def test_saving_and_loading_do_not_log_credential_values(store, api, caplog):
    caplog.set_level(logging.INFO, logger=secret_store.__name__)
    value = "synthetic-test-value"
    encoded = base64.b64encode(value.encode()).decode()
    api.read_namespaced_secret.return_value = client.V1Secret(data={"password": encoded})

    store.save_secret("source", {"password": value})
    store.load_secret("source")

    assert "Updated secret: source" in caplog.text
    assert "Loaded secret: source" in caplog.text
    assert value not in caplog.text
    assert encoded not in caplog.text


@pytest.mark.parametrize("data", [None, {}])
def test_existing_secret_without_data_has_no_values_or_keys(store, api, data):
    api.read_namespaced_secret.return_value = client.V1Secret(data=data)

    assert store.load_secret("empty") is None
    assert store.get_secret_keys("empty") == []


def test_get_secret_keys_does_not_decode_values(store, api):
    api.read_namespaced_secret.return_value = client.V1Secret(data={"sasToken": "/w==", "extra": ""})

    assert set(store.get_secret_keys("storage")) == {"sasToken", "extra"}
    api.read_namespaced_secret.assert_called_once_with(name="storage", namespace="test-ns")


@pytest.mark.parametrize("labels, managed", [
    ({"app": "migration-assistant", "component": "workflow-secret", "extra": "label"}, True),
    ({"app": "migration-assistant"}, False),
    ({"app": "migration-assistant", "component": "other"}, False),
    (None, False),
])
def test_managed_secret_requires_matching_labels_but_resource_check_does_not(store, api, labels, managed):
    api.read_namespaced_secret.return_value = client.V1Secret(metadata=client.V1ObjectMeta(labels=labels))

    assert store.secret_exists("source") is managed
    assert store.secret_resource_exists("source") is True


@pytest.mark.parametrize("use_case", ["http-basic-credentials", "azure-storage-credentials"])
def test_only_matching_credential_store_manages_secret(api, use_case):
    api.read_namespaced_secret.return_value = client.V1Secret(
        metadata=client.V1ObjectMeta(labels={"use-case": use_case})
    )
    basic = SecretStore(default_labels={"use-case": "http-basic-credentials"}, k8s_client=api)
    azure = SecretStore(default_labels={"use-case": "azure-storage-credentials"}, k8s_client=api)

    assert basic.secret_exists("source") is (use_case == "http-basic-credentials")
    assert azure.secret_exists("source") is (use_case == "azure-storage-credentials")
    assert basic.secret_resource_exists("source") is True
    assert azure.secret_resource_exists("source") is True


@pytest.mark.parametrize("read, expected", [
    (SecretStore.load_secret, None),
    (SecretStore.get_secret_keys, None),
    (SecretStore.secret_exists, False),
    (SecretStore.secret_resource_exists, False),
])
def test_missing_secret_reads_return_absence(store, api, read, expected):
    api.read_namespaced_secret.side_effect = ApiException(status=404)

    assert read(store, "missing") is expected
    api.read_namespaced_secret.assert_called_once_with(name="missing", namespace="test-ns")


def test_delete_secret_uses_store_namespace(store, api):
    assert store.delete_secret("source") == "Secret deleted: source"
    api.delete_namespaced_secret.assert_called_once_with(name="source", namespace="test-ns")


def test_delete_missing_secret_reports_not_found(store, api):
    api.delete_namespaced_secret.side_effect = ApiException(status=404)

    with pytest.raises(ApiException) as excinfo:
        store.delete_secret("missing")

    assert excinfo.value.status == 404
    assert "missing" in excinfo.value.reason


def _secret_list(labels):
    return client.V1SecretList(items=[
        client.V1Secret(metadata=client.V1ObjectMeta(name="source", labels=labels)),
        client.V1Secret(),
        client.V1Secret(metadata=client.V1ObjectMeta()),
        client.V1Secret(metadata=client.V1ObjectMeta(name="target", labels=labels)),
    ])


@pytest.mark.parametrize("selector, additional, expected", [
    (None, None, {"use-case": "http-basic-credentials"}),
    (None, {"team": "test"}, {"use-case": "http-basic-credentials", "team": "test"}),
    ("app=external", {"team": "ignored"}, {"app": "external"}),
])
def test_list_secrets_filters_by_labels_and_skips_unnamed_items(api, selector, additional, expected):
    store = SecretStore(namespace="test-ns", default_labels={"use-case": "http-basic-credentials"}, k8s_client=api)
    api.list_namespaced_secret.return_value = _secret_list(expected)

    assert store.list_secrets(label_selector=selector, additional_labels=additional) == ["source", "target"]

    api.list_namespaced_secret.assert_called_once()
    args = api.list_namespaced_secret.call_args.kwargs
    assert args["namespace"] == "test-ns"
    assert set(args["label_selector"].split(",")) == {f"{key}={value}" for key, value in expected.items()}


def test_additional_labels_apply_only_to_current_list_request(api):
    store = SecretStore(default_labels={"use-case": "http-basic-credentials"}, k8s_client=api)
    api.list_namespaced_secret.return_value = client.V1SecretList(items=[])

    store.list_secrets(additional_labels={"team": "test"})
    store.list_secrets()

    filtered, default = api.list_namespaced_secret.call_args_list
    assert set(filtered.kwargs["label_selector"].split(",")) == {"use-case=http-basic-credentials", "team=test"}
    assert default.kwargs["label_selector"] == "use-case=http-basic-credentials"


def test_secrets_exist_checks_all_names_in_one_filtered_request(api):
    labels = {"use-case": "http-basic-credentials"}
    store = SecretStore(namespace="test-ns", default_labels=labels, k8s_client=api)
    api.list_namespaced_secret.return_value = _secret_list(labels)

    assert store.secrets_exist(["source", "missing"]) == {"source": True, "missing": False}

    api.list_namespaced_secret.assert_called_once_with(
        namespace="test-ns", label_selector="use-case=http-basic-credentials"
    )
    api.read_namespaced_secret.assert_not_called()


def test_secrets_exist_skips_api_for_empty_input(store, api):
    assert store.secrets_exist([]) == {}
    assert api.mock_calls == []


@pytest.mark.parametrize("operation, args, api_method", [
    (SecretStore.save_secret, ("source", {"username": "example"}), "patch_namespaced_secret"),
    (SecretStore.load_secret, ("source",), "read_namespaced_secret"),
    (SecretStore.get_secret_keys, ("source",), "read_namespaced_secret"),
    (SecretStore.secret_exists, ("source",), "read_namespaced_secret"),
    (SecretStore.secret_resource_exists, ("source",), "read_namespaced_secret"),
    (SecretStore.delete_secret, ("source",), "delete_namespaced_secret"),
    (SecretStore.list_secrets, (), "list_namespaced_secret"),
    (SecretStore.secrets_exist, (["source"],), "list_namespaced_secret"),
])
def test_api_permission_errors_propagate_without_creating_secrets(store, api, operation, args, api_method):
    error = ApiException(status=403)
    getattr(api, api_method).side_effect = error

    with pytest.raises(ApiException) as excinfo:
        operation(store, *args)

    assert excinfo.value is error
    api.create_namespaced_secret.assert_not_called()
