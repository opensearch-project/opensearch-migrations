from unittest.mock import Mock

import pytest

from console_link.middleware.error_handler import handle_errors
from console_link.models.command_result import CommandResult
from console_link.models.utils import ExitCode


@pytest.mark.parametrize("success, expected_code", [
    (True, ExitCode.SUCCESS),
    (False, ExitCode.FAILURE),
])
@pytest.mark.parametrize("value", ["status details", "", None, 0])
def test_handle_errors_defaults_preserve_result_value(success, expected_code, value):
    service = object()
    operation = Mock(return_value=CommandResult(success=success, value=value))
    wrapped = handle_errors("replayer")(operation)

    exit_code, actual_value = wrapped(service, "details", limit=3)

    assert exit_code is expected_code
    assert actual_value is value
    operation.assert_called_once_with(service, "details", limit=3)


@pytest.mark.parametrize("success", [False, True])
@pytest.mark.parametrize("callback_exit_code", [ExitCode.SUCCESS, ExitCode.FAILURE])
def test_handle_errors_calls_only_matching_result_callback(success, callback_exit_code):
    value = {"status": "running"}
    result = CommandResult(success=success, value=value)
    on_success = Mock(return_value=(callback_exit_code, "custom success"))
    on_failure = Mock(return_value=(callback_exit_code, "custom failure"))
    wrapped = handle_errors("backfill", on_success=on_success, on_failure=on_failure)(lambda service: result)

    actual = wrapped(object())

    selected, unselected = (on_success, on_failure) if success else (on_failure, on_success)
    assert actual == selected.return_value
    selected.assert_called_once_with(value)
    unselected.assert_not_called()


@pytest.mark.parametrize("success", [False, True])
def test_handle_errors_propagates_callback_exception(success):
    value = {"status": "running"}
    result = CommandResult(success=success, value=value)
    error = ValueError("could not format status")
    on_success = Mock()
    on_failure = Mock()
    selected, unselected = (on_success, on_failure) if success else (on_failure, on_success)
    selected.side_effect = error
    wrapped = handle_errors("backfill", on_success=on_success, on_failure=on_failure)(lambda service: result)

    with pytest.raises(ValueError) as excinfo:
        wrapped(object())

    assert excinfo.value is error
    selected.assert_called_once_with(value)
    unselected.assert_not_called()


@pytest.mark.parametrize("exception", [
    NotImplementedError("unsupported operation"),
    ValueError("invalid status"),
    RuntimeError("could not read status"),
])
def test_handle_errors_converts_exceptions_to_logged_failures(exception, mocker):
    logger = mocker.patch("console_link.middleware.error_handler.logger")
    on_success = Mock()
    on_failure = Mock()
    service = object()

    def get_status(service):
        raise exception

    wrapped = handle_errors("replayer", on_success=on_success, on_failure=on_failure)(get_status)

    exit_code, message = wrapped(service)

    assert exit_code is ExitCode.FAILURE
    assert "get_status" in message
    assert "replayer" in message
    if isinstance(exception, NotImplementedError):
        assert "not implemented" in message
        assert type(service).__name__ in message
    else:
        assert type(exception).__name__ in message
        assert str(exception) in message
    logger.error.assert_called_once()
    log_message = logger.error.call_args.args[0]
    assert "get_status" in log_message
    assert "replayer" in log_message
    if isinstance(exception, NotImplementedError):
        assert "not implemented" in log_message
    else:
        assert str(exception) in log_message
    on_success.assert_not_called()
    on_failure.assert_not_called()
