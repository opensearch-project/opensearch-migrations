from typing import Any, Dict, Generator, NamedTuple, Optional, TypeAlias
from urllib.parse import urlparse
from enum import Enum
import json
import logging
import subprocess
import tempfile
import time
from pydantic import BaseModel

import boto3
from cerberus import Validator
import requests
import requests.auth
from requests.auth import HTTPBasicAuth
from console_link.models.client_options import ClientOptions
from console_link.models.schema_tools import contains_one_of
from console_link.models.utils import SigV4AuthPlugin, create_boto3_client, append_user_agent_header_for_requests
from console_link.models.kubectl_runner import KubectlRunner

requests.packages.urllib3.disable_warnings()  # ignore: type

logger = logging.getLogger(__name__)

# opensearch-benchmark exits with 64 when a run fails, for example after its 2-second internet check timed out.
# Any other non-zero code (command not found, wrong arguments, killed) will not be fixed by another attempt.
BENCHMARK_FAILURE_EXIT_CODE = 64
BENCHMARK_MAX_ATTEMPTS = 3
BENCHMARK_RETRY_DELAY_SECONDS = 10

AuthMethod = Enum("AuthMethod", ["NO_AUTH", "BASIC_AUTH", "SIGV4"])
HttpMethod = Enum("HttpMethod", ["GET", "POST", "PUT", "DELETE", "HEAD"])
SIGV4_SIGNING_ENDPOINT_KEY = "sigv4_signing_endpoint"


NO_AUTH_SCHEMA = {
    "nullable": True,
}


def validate_basic_auth_options(field, value, error):
    username = value.get("username")
    password = value.get("password")
    user_secret_arn = value.get("user_secret_arn")
    k8s_secret_name = value.get("k8s_secret_name")

    has_user_pass = username is not None and password is not None
    has_secret = user_secret_arn is not None or k8s_secret_name is not None

    if has_user_pass and has_secret:
        error(field, "Cannot provide both (username + password) and a secret (user_secret_arn or k8s_secret_name)")
    elif has_user_pass and (username == "" or password == ""):
        error(field, "Both username and password must be non-empty")
    elif not has_user_pass and not has_secret:
        error(field, "Must provide either (username + password) or a secret (user_secret_arn or k8s_secret_name)")
    elif user_secret_arn is not None and k8s_secret_name is not None:
        error(field, "Only one secret reference can be provided")


BASIC_AUTH_SCHEMA = {
    "type": "dict",
    "schema": {
        "username": {
            "type": "string",
            "required": False,
        },
        "password": {
            "type": "string",
            "required": False,
        },
        "user_secret_arn": {
            "type": "string",
            "required": False,
        },
        "k8s_secret_name": {
            "type": "string",
            "required": False
        }
    },
    "check_with": validate_basic_auth_options
}

SIGV4_SCHEMA = {
    "nullable": True,
    "type": "dict",
    "schema": {
        "region": {"type": "string", "required": False},
        "service": {"type": "string", "required": False}
    }
}


def validate_client_cert_options(field, value, error):
    cert_path = value.get("cert_path")
    key_path = value.get("key_path")
    k8s_secret_name = value.get("k8s_secret_name")

    has_paths = cert_path is not None or key_path is not None
    if has_paths and not (cert_path and key_path):
        error(field, "Both cert_path and key_path must be provided")
    elif has_paths and k8s_secret_name is not None:
        error(field, "Only one client certificate source can be provided")
    elif not has_paths and k8s_secret_name is None:
        error(field, "Must provide either (cert_path + key_path) or k8s_secret_name")


CLIENT_CERT_SCHEMA = {
    "type": "dict",
    "schema": {
        "cert_path": {
            "type": "string",
            "required": False,
        },
        "key_path": {
            "type": "string",
            "required": False,
        },
        "k8s_secret_name": {
            "type": "string",
            "required": False,
        },
    },
    "check_with": validate_client_cert_options,
}


DEFAULT_SOLR_CONTEXT_PATH = "/solr"


def normalize_solr_context_path(context_path: Optional[str]) -> str:
    """Normalize the path Solr is served under to "" or a "/"-prefixed path with no trailing slash.

    None means unset and yields the stock "/solr"; an explicit empty value means Solr is served
    at the root of the host. Kept in parity with SolrContextPath.normalize on the Java side so a
    value the CLI would reject fails here too, rather than silently building a malformed URL.
    """
    if context_path is None:
        return DEFAULT_SOLR_CONTEXT_PATH
    path = context_path.strip()
    if "://" in path or "?" in path or "#" in path:
        raise ValueError(
            "Solr context path must be a path such as '/solr' (or empty when Solr is served at the "
            f"root), not a URL or query string: {context_path}")
    path = path.rstrip("/")
    if not path:
        return ""
    return path if path.startswith("/") else "/" + path


SCHEMA = {
    "cluster": {
        "type": "dict",
        "schema": {
            "endpoint": {"type": "string", "required": True},
            "allow_insecure": {"type": "boolean", "required": False},
            "ca_cert_path": {"type": "string", "required": False},
            "version": {"type": "string", "required": False},
            "solr_context_path": {"type": "string", "required": False},
            SIGV4_SIGNING_ENDPOINT_KEY: {"type": "string", "required": False},
            "no_auth": NO_AUTH_SCHEMA,
            "basic_auth": BASIC_AUTH_SCHEMA,
            "sigv4": SIGV4_SCHEMA,
            "client_cert": CLIENT_CERT_SCHEMA,
        },
        "check_with": contains_one_of({auth.name.lower() for auth in AuthMethod})
    }
}

SOURCE_PROXY_SCHEMA = {
    "type": "dict",
    "schema": {
        "name": {"type": "string", "required": False},
        "endpoint": {"type": "string", "required": True},
        "allow_insecure": {"type": "boolean", "required": False},
        "client_cert": CLIENT_CERT_SCHEMA,
    }
}

SOURCE_CLUSTER_SCHEMA = {
    "cluster": {
        "type": "dict",
        "schema": {
            "endpoint": {"type": "string", "required": True},
            "allow_insecure": {"type": "boolean", "required": False},
            "version": {"type": "string", "required": False},
            "solr_context_path": {"type": "string", "required": False},
            SIGV4_SIGNING_ENDPOINT_KEY: {"type": "string", "required": False},
            "no_auth": NO_AUTH_SCHEMA,
            "basic_auth": BASIC_AUTH_SCHEMA,
            "sigv4": SIGV4_SCHEMA,
            "client_cert": CLIENT_CERT_SCHEMA,
            "proxy": SOURCE_PROXY_SCHEMA,
        },
        "check_with": contains_one_of({auth.name.lower() for auth in AuthMethod})
    }
}


class AuthDetails(NamedTuple):
    username: str
    password: str


class Cluster:
    """
    An Elasticsearch or OpenSearch cluster.
    """

    config: Dict
    endpoint: str = ""
    version: Optional[str] = None
    aws_secret_arn: Optional[str] = None
    auth_type: Optional[AuthMethod] = None
    auth_details: Optional[Dict[str, Any]] = None
    client_cert_details: Optional[Dict[str, Any]] = None
    allow_insecure: bool = False
    ca_cert_path: Optional[str] = None
    solr_context_path: str = DEFAULT_SOLR_CONTEXT_PATH
    client_options: Optional[ClientOptions] = None
    _client_cert_paths: Optional[tuple[str, str]] = None

    def __init__(self, config: Dict, client_options: Optional[ClientOptions] = None) -> None:
        logger.info(
            "Initializing cluster client with auth type %s",
            next(
                (
                    auth.name.lower()
                    for auth in AuthMethod
                    if auth.name.lower() in config
                ),
                "unknown",
            ),
        )
        v = Validator(SCHEMA)
        if not v.validate({'cluster': config}):
            raise ValueError("Invalid config file for cluster", v.errors)

        self.config = config
        self.endpoint = config["endpoint"]
        self.version = config.get("version", None)
        self.solr_context_path = normalize_solr_context_path(config.get("solr_context_path"))
        self.allow_insecure = config.get("allow_insecure", False) if self.endpoint.startswith(
            "https") else config.get("allow_insecure", True)
        self.ca_cert_path = config.get("ca_cert_path")
        if 'no_auth' in config:
            self.auth_type = AuthMethod.NO_AUTH
        elif 'basic_auth' in config:
            self.auth_type = AuthMethod.BASIC_AUTH
            self.auth_details = config["basic_auth"]
        elif 'sigv4' in config:
            self.auth_type = AuthMethod.SIGV4
            self.auth_details = config["sigv4"] if config["sigv4"] is not None else {}
        self.client_cert_details = config.get("client_cert")
        self._client_cert_paths = None
        self.client_options = client_options

    @property
    def is_serverless(self) -> bool:
        """Check if this is an Amazon OpenSearch Serverless (AOSS) collection.
        Config-based detection: SigV4 service=aoss or .aoss.amazonaws.com endpoint pattern.
        For runtime detection (like Java's GET / probe), use detect_serverless_collection_type()."""
        if (self.auth_type == AuthMethod.SIGV4 and
                self.auth_details is not None and
                self.auth_details.get("service") == "aoss"):
            return True
        try:
            hostname = urlparse(self.endpoint or "").hostname or ""
            return hostname.endswith(".aoss.amazonaws.com")
        except Exception:
            return False

    def detect_serverless_collection_type(self, skip_root_probe: bool = False) -> Optional[str]:
        """Detect AOSS collection type by mirroring Java OpenSearchClientFactory logic:
        1. Probe GET / — if 200, not serverless (return None). Skip if skip_root_probe=True.
        2. If 404 (or skip_root_probe), probe with invalid KNN index to detect SEARCH/TIMESERIES/VECTOR.
        Returns 'SEARCH', 'TIMESERIES', 'VECTOR', 'UNKNOWN' (serverless but undetected), or None (not serverless).
        When UNKNOWN, sets self._collection_type_probe_error with the diagnostic message."""
        self._collection_type_probe_error = None
        if not skip_root_probe:
            # Step 1: probe root API (mirrors Java getClusterVersion())
            try:
                r = self.call_api("/", raise_error=False, timeout=5)
                if r.status_code == 200:
                    return None  # Not serverless
                if r.status_code != 404:
                    logger.debug(f"Unexpected status {r.status_code} from GET /, cannot determine serverless type")
                    return None
            except Exception as e:
                logger.debug(f"GET / probe failed: {e}")
                return None

        # Step 2: KNN probe to detect collection type (mirrors Java detectServerlessCollectionType())
        probe_index = f"migrations_type_probe_{int(time.time())}"
        probe_body = json.dumps({
            "settings": {"index.knn": True},
            "mappings": {"properties": {"v": {"type": "knn_vector", "dimension": -1}}}
        })
        status_code = None
        try:
            r = self.call_api(f"/{probe_index}", method=HttpMethod.PUT,
                              data=probe_body,
                              headers={"Content-Type": "application/json"},
                              raise_error=False, timeout=10)
            body = r.text or ""
            status_code = r.status_code
            if r.status_code < 400:
                self.call_api(f"/{probe_index}", method=HttpMethod.DELETE, raise_error=False)
        except Exception as e:
            body = str(e)

        if "KNN features not supported on TIMESERIES collection type" in body:
            return "TIMESERIES"
        elif "KNN features not supported on SEARCH collection type" in body:
            return "SEARCH"
        elif "Dimension value must be greater than 0" in body:
            return "VECTOR"
        self._collection_type_probe_error = f"HTTP {status_code}: {body}" if status_code else body
        return "UNKNOWN"

    @property
    def display_name(self) -> str:
        """Human-readable cluster type label."""
        return "Amazon OpenSearch Serverless" if self.is_serverless else "cluster"

    def get_basic_auth_details(self) -> AuthDetails:
        """Return a tuple of (username, password) for basic auth. Will use username/password if provided in plaintext,
        otherwise will pull both username/password as keys in the specified secrets manager secret.
        """
        assert self.auth_type == AuthMethod.BASIC_AUTH
        assert self.auth_details is not None  # for mypy's sake
        if "username" in self.auth_details and "password" in self.auth_details:
            return AuthDetails(username=self.auth_details["username"], password=self.auth_details["password"])

        # Pull password from AWS Secrets Manager
        if "user_secret_arn" in self.auth_details:
            client = create_boto3_client(aws_service_name="secretsmanager", client_options=self.client_options)
            secret_response = client.get_secret_value(SecretId=self.auth_details["user_secret_arn"])
            try:
                secret_dict = json.loads(secret_response["SecretString"])
            except json.JSONDecodeError:
                raise ValueError(f"Expected secret {self.auth_details['user_secret_arn']} to be a JSON object with"
                                 " username and password fields")
        # Pull password from k8s secret
        elif "k8s_secret_name" in self.auth_details:
            kubectl_runner = KubectlRunner("ma", "")
            secret_dict = kubectl_runner.read_secret(self.auth_details["k8s_secret_name"])

        if not secret_dict or not isinstance(secret_dict, dict):
            raise ValueError("Secret is not a valid object containing a username and password.")

        missing_keys = [k for k in ("username", "password") if k not in secret_dict]
        if missing_keys:
            raise ValueError(
                f"Secret {self.auth_details['user_secret_arn']} is missing required key(s): {', '.join(missing_keys)}"
            )

        return AuthDetails(username=secret_dict["username"], password=secret_dict["password"])

    def _get_sigv4_details(self, force_region=False) -> tuple[str, Optional[str]]:
        """Return the service signing name and region name. If force_region is true,
        it will instantiate a boto3 session to guarantee that the region is not None.
        This will fail if AWS credentials are not available.
        """
        assert self.auth_type == AuthMethod.SIGV4
        if force_region and 'region' not in self.auth_details:
            session = boto3.session.Session()
            return self.auth_details.get("service", "es"), self.auth_details.get("region", session.region_name)
        return self.auth_details.get("service", "es"), self.auth_details.get("region", None)

    def _generate_auth_object(self) -> requests.auth.AuthBase | None:
        if self.auth_type == AuthMethod.BASIC_AUTH:
            assert self.auth_details is not None  # for mypy's sake
            auth_details = self.get_basic_auth_details()
            return HTTPBasicAuth(auth_details.username, auth_details.password)
        elif self.auth_type == AuthMethod.SIGV4:
            service_name, region_name = self._get_sigv4_details(force_region=True)
            return SigV4AuthPlugin(
                service_name,
                region_name,
                signing_endpoint=self.config.get(SIGV4_SIGNING_ENDPOINT_KEY)
            )
        elif self.auth_type is AuthMethod.NO_AUTH:
            return None
        raise NotImplementedError(f"Auth type {self.auth_type} not implemented")

    def _get_client_cert_files(self) -> Optional[tuple[str, str]]:
        if not self.client_cert_details:
            return None
        if self._client_cert_paths is not None:
            return self._client_cert_paths

        if "cert_path" in self.client_cert_details and "key_path" in self.client_cert_details:
            self._client_cert_paths = (
                self.client_cert_details["cert_path"],
                self.client_cert_details["key_path"],
            )
            return self._client_cert_paths

        secret_name = self.client_cert_details.get("k8s_secret_name")
        if not secret_name:
            return None

        secret = KubectlRunner("ma", "").read_secret(secret_name)
        missing_keys = [key for key in ("tls.crt", "tls.key") if key not in secret]
        if missing_keys:
            raise ValueError(
                f"Secret {secret_name} is missing required client certificate key(s): {', '.join(missing_keys)}"
            )

        cert_path = self._write_temp_client_cert_file(secret["tls.crt"], suffix=".crt")
        key_path = self._write_temp_client_cert_file(secret["tls.key"], suffix=".key")
        self._client_cert_paths = (cert_path, key_path)
        return self._client_cert_paths

    @staticmethod
    def _write_temp_client_cert_file(contents: str, suffix: str) -> str:
        with tempfile.NamedTemporaryFile(
            mode="w",
            prefix="migration-console-client-",
            suffix=suffix,
            delete=False,
        ) as f:
            f.write(contents)
            return f.name

    def call_api(self, path, method: HttpMethod = HttpMethod.GET, data=None, headers=None,
                 timeout=None, session=None, raise_error=True, **kwargs) -> requests.Response:
        """
        Calls an API on the cluster.
        """
        if session is None:
            session = requests.Session()

        auth = self._generate_auth_object()

        request_headers = headers
        if self.client_options and self.client_options.user_agent_extra:
            user_agent_extra = self.client_options.user_agent_extra
            request_headers = append_user_agent_header_for_requests(headers=headers, user_agent_extra=user_agent_extra)

        # Extract query parameters from kwargs
        params = kwargs.get('params', {})
        client_cert = self._get_client_cert_files()

        request_kwargs = {
            "verify": self.ca_cert_path or (not self.allow_insecure),
            "params": params,
            "auth": auth,
            "data": data,
            "headers": request_headers,
            "timeout": timeout,
        }
        if client_cert is not None:
            request_kwargs["cert"] = client_cert

        r = session.request(method.name, f"{self.endpoint}{path}", **request_kwargs)
        logger.info(f"call_api request {method.name} {self.endpoint}{path}, response: {r.status_code} {r.text[:1000]}")
        if raise_error:
            r.raise_for_status()
        return r

    def execute_benchmark_workload(self, workload: str,
                                   workload_params='bulk_size:10,bulk_indexing_clients:1',
                                   test_procedure: str = None):
        client_options_parts = []
        if self.allow_insecure:
            client_options_parts.append("verify_certs:false")
        if self.endpoint.startswith("https"):
            client_options_parts.append("use_ssl:true")
        password_to_censor = ""
        if self.auth_type == AuthMethod.BASIC_AUTH:
            auth_details = self.get_basic_auth_details()
            username = auth_details.username
            password_to_censor = auth_details.password
            client_options_parts.append(f"basic_auth_user:{username}")
            client_options_parts.append(f"basic_auth_password:{password_to_censor}")
        elif self.auth_type == AuthMethod.SIGV4:
            service, region = self._get_sigv4_details(force_region=True)
            client_options_parts.append("amazon_aws_log_in:session")
            client_options_parts.append(f"service:{service}")
            client_options_parts.append(f"region:{region}")
        client_cert = self._get_client_cert_files()
        if client_cert is not None:
            client_options_parts.append(f"client_cert:{client_cert[0]}")
            client_options_parts.append(f"client_key:{client_cert[1]}")
        client_options = ",".join(client_options_parts)
        logger.info(f"Running opensearch-benchmark with '{workload}' workload")
        command = (f"opensearch-benchmark run "
                   f"--exclude-tasks=check-cluster-health "
                   f"--target-host={self.endpoint} "
                   f"--workload={workload} "
                   f"--pipeline=benchmark-only "
                   "--test-mode --kill-running-processes "
                   f"--workload-params={workload_params} "
                   f"--client-options={client_options}")
        if test_procedure:
            command += f" --test-procedure={test_procedure}"
        # While a little wordier, this approach prevents us from censoring the password if it appears in other contexts,
        # e.g. username:admin,password:admin.
        display_command = command.replace(f"basic_auth_password:{password_to_censor}", "basic_auth_password:********")
        logger.info(f"Executing command: {display_command}")
        # Each workload deletes and recreates its indices first, so a new attempt starts from a clean state.
        for attempt in range(1, BENCHMARK_MAX_ATTEMPTS + 1):
            result = subprocess.run(command, shell=True)
            if result.returncode == 0:
                return
            # Do not expose the command's credentials through a CalledProcessError.
            failure = (f"OpenSearch Benchmark workload '{workload}' failed with exit code {result.returncode} "
                       f"(attempt {attempt} of {BENCHMARK_MAX_ATTEMPTS}).")
            if result.returncode != BENCHMARK_FAILURE_EXIT_CODE or attempt == BENCHMARK_MAX_ATTEMPTS:
                raise RuntimeError(failure)
            logger.warning(f"{failure} Retrying in {BENCHMARK_RETRY_DELAY_SECONDS} seconds.")
            time.sleep(BENCHMARK_RETRY_DELAY_SECONDS)

    def scroll_hit_pages(self, index_name: str, search: dict) -> Generator[list, None, None]:
        """Yield pages from the same search snapshot and release the latest scroll ID on exit."""
        path = f"/{index_name}/_search?scroll=1m"
        body = search
        scroll_id = None
        headers = {"Content-Type": "application/json"}
        with requests.Session() as session:
            try:
                while True:
                    page = self.call_api(path, method=HttpMethod.POST, data=json.dumps(body),
                                         headers=headers, session=session).json()
                    next_id = page.get("_scroll_id")
                    scroll_id = next_id or scroll_id
                    if page.get("timed_out") or page.get("_shards", {}).get("failed", 0):
                        raise RuntimeError(f"Incomplete search response from {index_name}")
                    hits = page["hits"]["hits"]
                    if not hits:
                        break
                    yield hits
                    if not next_id:
                        break
                    path = "/_search/scroll"
                    body = {"scroll": "1m", "scroll_id": next_id}
            finally:
                if scroll_id:
                    self.call_api("/_search/scroll", method=HttpMethod.DELETE,
                                  data=json.dumps({"scroll_id": scroll_id}), headers=headers,
                                  session=session, raise_error=False)

    def fetch_all_documents(self, index_name: str, batch_size: int = 100) -> Generator[Dict[str, Any], None, None]:
        for hits in self.scroll_hit_pages(index_name, {"size": batch_size, "query": {"match_all": {}}}):
            yield {hit["_id"]: hit["_source"] for hit in hits}


class SourceCluster(Cluster):
    proxy: Optional[Cluster] = None
    proxy_name: Optional[str] = None

    def __init__(self, config: Dict, client_options: Optional[ClientOptions] = None) -> None:
        logger.info(f"Initializing source cluster with config: {config}")
        v = Validator(SOURCE_CLUSTER_SCHEMA)
        if not v.validate({'cluster': config}):
            raise ValueError("Invalid config file for source cluster", v.errors)

        proxy_config = config.get("proxy")
        base_config = {k: v for k, v in config.items() if k != "proxy"}
        super().__init__(config=base_config, client_options=client_options)

        if proxy_config is not None:
            merged_proxy_config = {
                **base_config,
                "endpoint": proxy_config["endpoint"],
                "allow_insecure": proxy_config.get("allow_insecure", False),
                **({"client_cert": proxy_config["client_cert"]} if "client_cert" in proxy_config else {}),
            }
            if self.auth_type == AuthMethod.SIGV4:
                merged_proxy_config[SIGV4_SIGNING_ENDPOINT_KEY] = self.endpoint
            self.proxy = Cluster(config=merged_proxy_config, client_options=client_options)
            self.proxy_name = proxy_config.get("name")


class NoSourceClusterDefinedError(Exception):
    def __init__(self):
        super().__init__("Unable to continue without a source cluster specified")


class NoTargetClusterDefinedError(Exception):
    def __init__(self):
        super().__init__("Unable to continue without a target cluster specified")


class AuthModelType(str, Enum):
    no_auth = "no_auth"
    basic_auth_arn = "basic_auth_arn"
    sig_v4_auth = "sig_v4_auth"


class AuthBase(BaseModel):
    type: AuthModelType


class NoAuth(AuthBase):
    type: AuthModelType = AuthModelType.no_auth


class BasicAuthArn(AuthBase):
    type: AuthModelType = AuthModelType.basic_auth_arn
    user_secret_arn: str


class SigV4Auth(AuthBase):
    type: AuthModelType = AuthModelType.sig_v4_auth
    region: str
    service: str


AuthType: TypeAlias = NoAuth | BasicAuthArn | SigV4Auth


class ClusterInfo(BaseModel):
    endpoint: str
    protocol: str
    enable_tls_verification: bool
    auth: AuthType
    version_override: Optional[str] = None
