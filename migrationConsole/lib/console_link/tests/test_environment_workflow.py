from unittest.mock import MagicMock, patch
import pytest
from console_link.environment import Environment, WorkflowConfigException
from console_link.models.cluster import SourceCluster
from console_link.models.kafka import StandardKafka, MSK, ScramKafka


def test_get_cluster_from_workflow_config_valid():
    config = {
        "targetClusters": {
            "test-target": {
                "endpoint": "http://localhost:9200",
                "auth": {"type": "no_auth"}
            }
        }
    }
    # Mock map_cluster_from_workflow_config to return a valid config dict
    with patch('console_link.environment.map_cluster_from_workflow_config') as mock_map:
        mock_map.return_value = {"endpoint": "http://localhost:9200", "allow_insecure": False}
        # Mock Cluster constructor
        with patch('console_link.environment.Cluster') as mock_cluster:
            mock_cluster_instance = MagicMock()
            mock_cluster.return_value = mock_cluster_instance

            cluster = Environment._get_cluster_from_workflow_config(config, "targetClusters", "target cluster")

            assert cluster is not None
            assert cluster == mock_cluster_instance


def test_get_cluster_from_workflow_config_missing():
    config = {}
    cluster = Environment._get_cluster_from_workflow_config(config, "targetClusters", "target cluster")
    assert cluster is None


def test_get_cluster_from_workflow_config_invalid():
    config = {
        "targetClusters": {
            "test-target": {
                "invalid": "data"
            }
        }
    }
    with patch('console_link.environment.map_cluster_from_workflow_config') as mock_map:
        mock_map.side_effect = ValueError("Invalid config")

        cluster = Environment._get_cluster_from_workflow_config(config, "targetClusters", "target cluster")

        assert cluster is None


@patch('console_link.environment.WorkflowConfigStore')
def test_from_workflow_config(mock_store_cls):
    mock_store = MagicMock()
    mock_store_cls.return_value = mock_store

    mock_config = {
        "targetClusters": {"t1": {}},
        "sourceClusters": {"s1": {}}
    }
    mock_store.load_config.return_value = mock_config

    with patch.object(Environment, '_get_cluster_from_workflow_config') as mock_get_cluster, \
            patch.object(Environment, '_get_source_cluster_from_workflow_config') as mock_get_source_cluster:
        mock_target = MagicMock()
        mock_source = MagicMock()
        mock_get_cluster.return_value = mock_target
        mock_get_source_cluster.return_value = mock_source

        env = Environment.from_workflow_config()

        assert env is not None
        assert env.target_cluster == mock_target
        assert env.source_cluster == mock_source

        # Verify calls
        mock_get_cluster.assert_called_once_with(mock_config, "targetClusters", "target cluster")
        mock_get_source_cluster.assert_called_once_with(mock_config)


def test_get_source_cluster_from_workflow_config_attaches_proxy():
    config = {
        "sourceClusters": {
            "source": {
                "endpoint": "https://elasticsearch-master-headless:9200",
                "allowInsecure": True,
                "authConfig": {
                    "basic": {
                        "secretName": "source-creds"
                    }
                }
            }
        },
        "traffic": {
            "proxies": {
                "capture-proxy": {
                    "source": "source",
                    "proxyConfig": {
                        "listenPort": 9201
                    }
                }
            }
        }
    }

    cluster = Environment._get_source_cluster_from_workflow_config(config)

    assert isinstance(cluster, SourceCluster)
    assert cluster.proxy is not None
    assert cluster.proxy.endpoint == "https://capture-proxy:9201"


@patch.object(Environment, '_resolve_strimzi_bootstrap', return_value="default-kafka-bootstrap.ma.svc:9093")
@patch.object(Environment, '_resolve_strimzi_scram_credentials', return_value=("test-password", "/tmp/fake-ca.crt"))
def test_get_kafka_from_workflow_config_implicit_default_cluster(mock_creds, mock_bootstrap):
    # kafkaClusters is omitted entirely; the proxy's implicit "default" cluster must still resolve.
    config = {
        "traffic": {
            "proxies": {
                "capture-proxy": {
                    "source": "source"
                }
            }
        }
    }

    kafka = Environment._get_kafka_from_workflow_config(config)

    assert kafka is not None
    assert isinstance(kafka, ScramKafka)
    assert kafka.brokers == "default-kafka-bootstrap.ma.svc:9093"
    mock_bootstrap.assert_called_once_with("default", "tls")


@patch.object(Environment, '_resolve_strimzi_bootstrap', side_effect=RuntimeError("k8s unavailable"))
@patch.object(Environment, '_resolve_strimzi_scram_credentials', return_value=("test-password", None))
def test_get_kafka_from_workflow_config_implicit_default_cluster_lookup_failure_returns_none(mock_creds, mock_bootstrap):
    config = {"traffic": {"proxies": {"capture-proxy": {"source": "source"}}}}

    assert Environment._get_kafka_from_workflow_config(config) is None


@patch.object(Environment, '_resolve_strimzi_bootstrap')
@patch.object(Environment, '_resolve_strimzi_scram_credentials')
def test_get_kafka_from_workflow_config_implicit_cluster_skips_non_default_reference(mock_creds, mock_bootstrap):
    config = {"traffic": {"proxies": {"capture-proxy": {"source": "source", "kafka": "other"}}}}

    assert Environment._get_kafka_from_workflow_config(config) is None
    mock_bootstrap.assert_not_called()


@patch.object(Environment, '_resolve_strimzi_bootstrap', return_value="default-kafka-bootstrap.ma.svc:9093")
@patch.object(Environment, '_resolve_strimzi_scram_credentials', return_value=("test-password", "/tmp/fake-ca.crt"))
def test_get_kafka_from_workflow_config_autocreate_default_cluster(mock_creds, mock_bootstrap):
    # When the user omits auth on an autoCreate cluster, the workflow's
    # transform-time policy resolves it to scram-sha-512 (single "tls"
    # listener on 9093). The console must read it the same way.
    config = {
        "traffic": {
            "kafkaClusters": {
                "default": {
                    "autoCreate": {}
                }
            },
            "proxies": {
                "capture-proxy": {
                    "source": "source"
                }
            }
        }
    }

    kafka = Environment._get_kafka_from_workflow_config(config)

    assert isinstance(kafka, ScramKafka)
    assert kafka.brokers == "default-kafka-bootstrap.ma.svc:9093"
    mock_bootstrap.assert_called_once_with("default", "tls")


def test_get_kafka_from_workflow_config_existing_cluster_uses_reference():
    config = {
        "traffic": {
            "kafkaClusters": {
                "myKafka": {
                    "existing": {
                        "enableMSKAuth": True,
                        "kafkaConnection": "broker.a:9092,broker.b:9092",
                        "kafkaTopic": ""
                    }
                }
            },
            "proxies": {
                "capture-proxy": {
                    "source": "source",
                    "kafka": "myKafka"
                }
            }
        }
    }

    kafka = Environment._get_kafka_from_workflow_config(config)

    assert isinstance(kafka, MSK)
    assert kafka.brokers == "broker.a:9092,broker.b:9092"


@patch.object(Environment, '_resolve_strimzi_bootstrap', return_value="default-kafka-bootstrap.ma.svc:9093")
@patch.object(Environment, '_resolve_strimzi_scram_credentials', return_value=("test-password", "/tmp/fake-ca.crt"))
def test_get_kafka_from_workflow_config_autocreate_scram(mock_creds, mock_bootstrap):
    config = {
        "traffic": {
            "kafkaClusters": {
                "default": {
                    "autoCreate": {
                        "auth": {
                            "type": "scram-sha-512"
                        }
                    }
                }
            },
            "proxies": {
                "capture-proxy": {
                    "source": "source"
                }
            }
        }
    }

    kafka = Environment._get_kafka_from_workflow_config(config)

    assert isinstance(kafka, ScramKafka)
    assert kafka.brokers == "default-kafka-bootstrap.ma.svc:9093"
    assert kafka.username == "default-migration-app"
    assert kafka.password == "test-password"
    mock_creds.assert_called_once_with("default")
    mock_bootstrap.assert_called_once_with("default", "tls")


@patch.object(Environment, '_resolve_strimzi_bootstrap', return_value="default-kafka-bootstrap.ma.svc:9092")
def test_get_kafka_from_workflow_config_autocreate_explicit_none_auth(mock_bootstrap):
    # Explicit auth.type: "none" still selects the plain listener on 9092,
    # matching the workflow transformer when the user opts out of SCRAM.
    config = {
        "traffic": {
            "kafkaClusters": {
                "default": {
                    "autoCreate": {
                        "auth": {"type": "none"}
                    }
                }
            },
            "proxies": {
                "capture-proxy": {"source": "source"}
            }
        }
    }

    kafka = Environment._get_kafka_from_workflow_config(config)

    assert isinstance(kafka, StandardKafka)
    assert kafka.brokers == "default-kafka-bootstrap.ma.svc:9092"
    mock_bootstrap.assert_called_once_with("default", "plain")


def test_get_kafka_consumer_groups_returns_replayer_target_groups():
    # Each replayer's group is `replayer-<toTarget>` per fullMigration.ts;
    # mirror that here so `console kafka` resolves the right groups in EKS.
    config = {
        "traffic": {
            "replayers": {
                "first": {"fromCapturedTraffic": "p1", "toTarget": "alpha"},
                "second": {"fromCapturedTraffic": "p1", "toTarget": "beta"},
            }
        }
    }
    groups = Environment._get_kafka_consumer_groups_from_workflow_config(config)
    assert groups == ["replayer-alpha", "replayer-beta"]


def test_get_kafka_consumer_groups_dedupes_when_replayers_share_target():
    config = {
        "traffic": {
            "replayers": {
                "r1": {"fromCapturedTraffic": "p1", "toTarget": "default"},
                "r2": {"fromCapturedTraffic": "p2", "toTarget": "default"},
            }
        }
    }
    groups = Environment._get_kafka_consumer_groups_from_workflow_config(config)
    assert groups == ["replayer-default"]


def test_get_kafka_consumer_groups_empty_when_no_replayers():
    assert Environment._get_kafka_consumer_groups_from_workflow_config({}) == []
    assert Environment._get_kafka_consumer_groups_from_workflow_config(
        {"traffic": {"proxies": {"p": {"source": "s"}}}}
    ) == []


def test_get_kafka_consumer_groups_skips_replayers_missing_totarget():
    config = {
        "traffic": {
            "replayers": {
                "good": {"fromCapturedTraffic": "p", "toTarget": "tgt"},
                "missing": {"fromCapturedTraffic": "p"},
                "blank": {"fromCapturedTraffic": "p", "toTarget": ""},
            }
        }
    }
    assert Environment._get_kafka_consumer_groups_from_workflow_config(config) == ["replayer-tgt"]


@patch.object(Environment, '_get_cluster_from_workflow_config', return_value=None)
@patch.object(Environment, '_get_source_cluster_from_workflow_config', return_value=None)
@patch.object(Environment, '_get_kafka_from_workflow_config', return_value=None)
@patch('console_link.environment.WorkflowConfigStore')
def test_from_workflow_config_populates_kafka_consumer_groups(
    mock_store_cls, _mock_kafka, _mock_source, _mock_target,
):
    mock_store_cls.return_value.load_config.return_value = {
        "traffic": {
            "replayers": {
                "r": {"fromCapturedTraffic": "p", "toTarget": "my-target"},
            }
        }
    }
    env = Environment.from_workflow_config()
    assert env.kafka_consumer_groups == ["replayer-my-target"]


@patch('console_link.environment.WorkflowConfigStore')
def test_from_workflow_config_no_config(mock_store_cls):
    mock_store = MagicMock()
    mock_store_cls.return_value = mock_store
    mock_store.load_config.return_value = None

    with pytest.raises(WorkflowConfigException):
        Environment.from_workflow_config()


@patch('console_link.cli.can_use_k8s_config_store')
@patch('console_link.environment.WorkflowConfigStore')
def test_from_workflow_config_allow_empty(mock_store_cls, mock_can_use_k8s):
    # Test that allow_empty=True returns an empty Environment when no config is found
    mock_store = MagicMock()
    mock_store_cls.return_value = mock_store
    mock_store.load_config.return_value = None
    mock_can_use_k8s.return_value = True

    # Should not raise exception when allow_empty=True
    env = Environment.from_workflow_config(allow_empty=True)

    assert env is not None
    # Verify it's an empty environment with no clusters configured
    assert env.source_cluster is None
    assert env.target_cluster is None


@patch('console_link.cli.can_use_k8s_config_store')
@patch('console_link.environment.Environment.from_k8s_resource_catalog')
def test_context_init_with_allow_empty_workflow_config(mock_from_k8s_catalog, mock_can_use_k8s):
    # Test that Context.__init__ passes allow_empty_workflow_config to the k8s catalog loader.
    from console_link.cli import Context

    # Use k8s environment
    mock_can_use_k8s.return_value = True
    mock_env = MagicMock()
    mock_from_k8s_catalog.return_value = mock_env

    # Test with allow_empty_workflow_config=True
    ctx = Context(config_file='/fake/path', allow_empty_workflow_config=True)

    # Verify from_k8s_resource_catalog was called with allow_empty=True
    mock_from_k8s_catalog.assert_called_once_with(allow_empty=True)
    assert ctx.env == mock_env
