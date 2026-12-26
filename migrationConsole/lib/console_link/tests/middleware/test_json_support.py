import json
from unittest.mock import Mock

import pytest
import yaml

from console_link.middleware.json_support import support_json_return
from console_link.models.utils import ExitCode


@pytest.mark.parametrize("as_json", [False, True])
@pytest.mark.parametrize("exit_code", [ExitCode.SUCCESS, ExitCode.FAILURE])
@pytest.mark.parametrize("payload", [
    {"message": "café", "nested": {"enabled": True, "value": None}},
    ["first", {"count": 2}],
    "line one\nline two",
    {},
    [],
    "",
])
def test_support_json_return_serializes_payload_and_preserves_exit_code(as_json, exit_code, payload):
    operation = Mock(return_value=(exit_code, payload))
    wrapped = support_json_return()(operation)

    actual_code, output = wrapped(as_json=as_json)

    assert actual_code is exit_code
    assert isinstance(output, str)
    deserialize = json.loads if as_json else yaml.safe_load
    assert deserialize(output) == payload
    operation.assert_called_once_with()


def test_support_json_return_defaults_to_yaml():
    payload = {"status": "running"}
    wrapped = support_json_return()(lambda: (ExitCode.SUCCESS, payload))

    exit_code, output = wrapped()

    assert exit_code is ExitCode.SUCCESS
    assert output == yaml.safe_dump(payload)


@pytest.mark.parametrize("as_json, serialize", [
    (False, yaml.safe_dump),
    (True, json.dumps),
])
def test_support_json_return_uses_requested_format(as_json, serialize):
    payload = {"status": "running"}
    wrapped = support_json_return()(lambda: (ExitCode.SUCCESS, payload))

    exit_code, output = wrapped(as_json=as_json)

    assert exit_code is ExitCode.SUCCESS
    assert output == serialize(payload)


@pytest.mark.parametrize("as_json, expected_exception", [
    (False, yaml.representer.RepresenterError),
    (True, TypeError),
])
def test_support_json_return_propagates_serialization_errors(as_json, expected_exception):
    operation = Mock(return_value=(ExitCode.SUCCESS, {"unsupported": object()}))
    wrapped = support_json_return()(operation)

    with pytest.raises(expected_exception):
        wrapped(as_json=as_json)

    operation.assert_called_once_with()


@pytest.mark.parametrize("as_json", [False, True])
def test_support_json_return_forwards_arguments_without_format_flag(as_json):
    service = object()
    operation = Mock(return_value=(ExitCode.SUCCESS, {"status": "running"}))
    wrapped = support_json_return()(operation)

    wrapped(service, "details", limit=3, as_json=as_json)

    operation.assert_called_once_with(service, "details", limit=3)


@pytest.mark.parametrize("as_json", [False, True])
def test_support_json_return_propagates_wrapped_exception(as_json):
    error = ValueError("could not read status")
    operation = Mock(side_effect=error)
    wrapped = support_json_return()(operation)

    with pytest.raises(ValueError) as excinfo:
        wrapped(as_json=as_json)

    assert excinfo.value is error
    operation.assert_called_once_with()
