from unittest.mock import Mock

import pytest
from cerberus import Validator

from console_link.models.schema_tools import contains_one_of, list_schema


@pytest.mark.parametrize("value", [
    {"basic_auth": {"username": "test-user"}},
    {"no_auth": None},
    {"no_auth": False, "unrelated": True},
])
def test_contains_one_of_accepts_exactly_one_restricted_key(value):
    error = Mock()

    contains_one_of({"basic_auth", "no_auth", "sigv4"})("auth", value, error)

    error.assert_not_called()


@pytest.mark.parametrize("value", [{}, {"unrelated": True}])
def test_contains_one_of_reports_missing_restricted_keys(value):
    error = Mock()

    contains_one_of({"sigv4", "basic_auth", "no_auth"})("auth", value, error)

    error.assert_called_once_with("auth", "No values are present from set: ['basic_auth', 'no_auth', 'sigv4']")


def test_contains_one_of_reports_only_present_restricted_keys_in_sorted_order():
    error = Mock()
    value = {"sigv4": {}, "basic_auth": {}, "unrelated": True}

    contains_one_of({"sigv4", "no_auth", "basic_auth"})("auth", value, error)

    error.assert_called_once_with("auth", "More than one value is present: ['basic_auth', 'sigv4']")


@pytest.mark.parametrize("value, valid", [
    ({"no_auth": None}, True),
    ({}, False),
    ({"no_auth": None, "sigv4": {}}, False),
])
def test_contains_one_of_integrates_with_cerberus(value, valid):
    validator = Validator({
        "auth": {
            "type": "dict",
            "check_with": contains_one_of({"no_auth", "sigv4"}),
        },
    })

    assert validator.validate({"auth": value}) is valid
    assert ("auth" in validator.errors) is not valid


def test_list_schema_defaults_to_optional_strings():
    assert list_schema() == {
        "type": "list",
        "required": False,
        "schema": {"type": "string"},
    }


def test_list_schema_allows_missing_optional_field():
    validator = Validator({"items": list_schema()})

    assert validator.validate({})
    assert validator.errors == {}


@pytest.mark.parametrize("required", [False, True])
@pytest.mark.parametrize("member_type", ["string", "integer", "dict"])
def test_list_schema_uses_requested_options(required, member_type):
    assert list_schema(required=required, list_member_type=member_type) == {
        "type": "list",
        "required": required,
        "schema": {"type": member_type},
    }


@pytest.mark.parametrize("document, valid", [
    ({"items": [1, 2]}, True),
    ({"items": []}, True),
    ({}, False),
    ({"items": ["not an integer"]}, False),
    ({"items": "not a list"}, False),
])
def test_list_schema_enforces_required_list_member_type(document, valid):
    validator = Validator({"items": list_schema(required=True, list_member_type="integer")})

    assert validator.validate(document) is valid


def test_list_schema_returns_independent_nested_schemas():
    first = list_schema()
    second = list_schema()

    first["schema"]["type"] = "integer"

    assert second["schema"]["type"] == "string"
