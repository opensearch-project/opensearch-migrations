"""Tests for resource_tree.py — resource-centric tree building and formatting."""


from rich.tree import Tree

from console_link.workflow.resource_tree import (
    CONFIG_MODE_CURRENT_WORKFLOW,
    CONFIG_MODE_DEPLOYED,
    CONFIG_MODE_PENDING_SUBMIT,
    PENDING_CONFIG_PHASE,
    ResourceGroup,
    ResourceNode,
    ResourceSection,
    PHASE_SYMBOLS,
    _build_tree_from_raw,
    _render_resource,
    active_approval_node,
    apply_config_overlays,
    approval_target_ref,
    format_config_diff_fields,
    format_approval_gate_line,
    format_dependency_line,
    format_resource_diagnostics,
    format_rollout_status_suffix,
    resource_config_change_summary,
    resource_visible_in_config_mode,
    format_spec_fields, format_live_status, maybe_rewrite_wait_step,
    has_notable_steps, collect_notable_steps, find_last_succeeded,
    mark_not_configured_groups,
)


# --- Helpers ---

def make_cr(plural, name, phase='Ready', spec=None, status=None, depends_on=None):
    """Create a minimal CR dict as returned by list_migration_resources_full."""
    return {
        'metadata': {'name': name, 'creationTimestamp': '2026-01-01T00:00:00Z'},
        'spec': {**(spec or {}), 'dependsOn': depends_on or []},
        'status': {'phase': phase, **(status or {})},
    }


def make_resource(plural='snapshotmigrations', name='test', phase='Running',
                  spec=None, status=None, depends_on=None):
    return ResourceNode(
        name=name, plural=plural, phase=phase,
        depends_on=depends_on or [], spec=spec or {}, status=status or {},
    )


def section_by_name(sections, name):
    return next(section for section in sections if section.name == name)


def group_by_plural(sections, plural):
    for section in sections:
        for group in section.groups:
            if group.plural == plural:
                return group
    raise AssertionError(f"Missing group for plural {plural}")


# --- _build_tree_from_raw ---

class TestBuildTreeFromRaw:
    def test_empty_input_returns_empty_sections(self):
        sections = _build_tree_from_raw({})
        assert [section.name for section in sections] == [
            'Sources',
            'Targets',
            'Snapshot Migration',
            'Live Traffic Migration',
        ]
        for s in sections:
            for g in s.groups:
                assert g.resources == []

    def test_dependency_states_are_attached_by_name(self):
        sections = _build_tree_from_raw({
            'captureproxies': [make_cr('captureproxies', 'cap', phase='Pending')],
            'datasnapshots': [make_cr('datasnapshots', 'source-s1', phase='Pending', depends_on=['cap'])],
        })

        snapshot = group_by_plural(sections, 'datasnapshots').resources[0]

        assert snapshot.dependency_states == [
            {'name': 'cap', 'phase': 'Pending', 'plural': 'captureproxies'}
        ]

    def test_snapshot_placed_in_correct_section(self):
        raw = {'datasnapshots': [make_cr('datasnapshots', 'my-snap', 'Completed')]}
        sections = _build_tree_from_raw(raw)
        snapshot_section = section_by_name(sections, 'Snapshot Migration')
        assert snapshot_section.name == 'Snapshot Migration'
        snap_group = group_by_plural(sections, 'datasnapshots')
        assert snap_group.display_name == 'Snapshot'
        assert len(snap_group.resources) == 1
        assert snap_group.resources[0].name == 'my-snap'
        assert snap_group.resources[0].phase == 'Completed'

    def test_multiple_resources_in_same_group(self):
        raw = {'trafficreplays': [
            make_cr('trafficreplays', 'replay-a', 'Running'),
            make_cr('trafficreplays', 'replay-b', 'Pending'),
        ]}
        sections = _build_tree_from_raw(raw)
        replay_group = group_by_plural(sections, 'trafficreplays')
        assert len(replay_group.resources) == 2

    def test_depends_on_parsed(self):
        raw = {'snapshotmigrations': [
            make_cr('snapshotmigrations', 'backfill', 'Pending',
                    depends_on=['my-snap'])
        ]}
        sections = _build_tree_from_raw(raw)
        resource = group_by_plural(sections, 'snapshotmigrations').resources[0]
        assert resource.depends_on == ['my-snap']

    def test_missing_status_defaults_to_unknown(self):
        raw = {'datasnapshots': [{
            'metadata': {'name': 'no-status', 'creationTimestamp': None},
            'spec': {},
        }]}
        sections = _build_tree_from_raw(raw)
        resource = group_by_plural(sections, 'datasnapshots').resources[0]
        assert resource.phase == 'Unknown'


# --- CapturedTraffic placement ---

class TestCapturedTrafficPlacement:
    def test_topic_stays_peer_of_parent_kafka(self):
        raw = {
            'kafkaclusters': [make_cr('kafkaclusters', 'kafka-1')],
            'capturedtraffics': [
                make_cr('capturedtraffics', 'topic-1', spec={'kafkaClusterName': 'kafka-1'}),
            ],
        }

        sections = _build_tree_from_raw(raw)
        buffer_group = group_by_plural(sections, 'kafkaconfigs')

        assert [resource.name for resource in buffer_group.resources] == ['kafka-1', 'topic-1']
        assert buffer_group.resources[0].children == []
        assert format_spec_fields(buffer_group.resources[1]) == ['kafkaClusterName: kafka-1']


# --- format_spec_fields ---

class TestFormatSpecFields:
    def test_displays_configured_fields(self):
        resource = make_resource('captureproxies', spec={
            'podReplicas': 2, 'listenPort': 9201, 'internetFacing': True,
        })
        lines = format_spec_fields(resource)
        assert 'podReplicas: 2' in lines
        assert 'listenPort: 9201' in lines
        assert 'internetFacing: True' in lines

    def test_skips_empty_and_none_values(self):
        resource = make_resource('datasnapshots', spec={
            'snapshotPrefix': 'backfill', 'indexAllowlist': [],
        })
        lines = format_spec_fields(resource)
        assert any('snapshotPrefix: backfill' in ln for ln in lines)
        # Empty list should be skipped
        assert not any('indexAllowlist' in ln for ln in lines)

    def test_nested_field_path(self):
        resource = make_resource('kafkaclusters', spec={
            'auth': {'type': 'NONE'}, 'version': '3.6',
        })
        lines = format_spec_fields(resource)
        assert 'version: 3.6' in lines
        assert 'type: NONE' in lines

    def test_list_value_truncated(self):
        resource = make_resource('datasnapshots', spec={
            'snapshotPrefix': 'test',
            'indexAllowlist': ['idx1', 'idx2', 'idx3', 'idx4'],
        })
        lines = format_spec_fields(resource)
        allowlist_line = [ln for ln in lines if 'indexAllowlist' in ln][0]
        assert 'idx1, idx2, idx3...' in allowlist_line

    def test_unknown_plural_returns_empty(self):
        resource = make_resource('unknowntype', spec={'foo': 'bar'})
        assert format_spec_fields(resource) == ['foo: bar']

    def test_uses_projected_display_fields_when_available(self):
        resource = make_resource('captureproxies', spec={
            'listenPort': 9201, 'podReplicas': 2, 'internetFacing': True,
        })
        resource.display_fields = ['podReplicas', 'listenPort']
        assert format_spec_fields(resource) == ['podReplicas: 2', 'listenPort: 9201']

    def test_hides_static_fields_that_have_config_diffs(self):
        resource = make_resource('kafkaconfigs', spec={
            'type': 'strimzi',
            'clusterName': 'default',
            'authType': 'none',
            'listenerName': 'plain',
        })
        resource.display_fields = ['type', 'clusterName', 'authType', 'listenerName']
        resource.config_diff = {
            'fields': [
                {'path': 'authType', 'values': {}},
                {'path': 'listenerName', 'values': {}},
            ],
        }

        assert format_spec_fields(resource) == ['type: strimzi', 'clusterName: default']

    def test_projected_resource_without_display_fields_uses_concise_defaults(self):
        resource = make_resource('snapshotmigrations', spec={
            'metadataMigrationAllowLooseVersionMatching': True,
            'metadataMigrationOtelMetricsCollectorEndpoint': 'http://otel-collector:4317',
            'documentBackfillPodReplicas': 1,
            'documentBackfillDocumentsPerBulkRequest': 2147483647,
            'sourceVersion': 'ES 7.10',
            'sourceLabel': 'source',
        })
        resource.config_presence = {'deployed': True, 'submitted': True}

        assert format_spec_fields(resource) == [
            'documentBackfillPodReplicas: 1',
            'sourceVersion: ES 7.10',
        ]


class TestConfigOverlays:
    def test_attaches_pending_and_to_submit_values(self):
        resource = make_resource(
            'kafkaclusters',
            name='default',
            spec={'version': '3.6.0', 'auth': {'type': 'none'}},
        )
        sections = [ResourceSection(name='Live Traffic Migration', groups=[
            ResourceGroup(plural='kafkaclusters', display_name='Buffer', resources=[resource])
        ])]

        submitted = {'resources': [{
            'kind': 'KafkaCluster',
            'name': 'default',
            'parameters': {'version': '3.7.0', 'auth': {'type': 'none'}},
        }]}
        pending = {'resources': [{
            'kind': 'KafkaCluster',
            'name': 'default',
            'parameters': {'version': '3.8.0', 'auth': {'type': 'none'}},
        }]}

        apply_config_overlays(sections, submitted, pending)

        assert resource.config_diff['has_submitted_changes'] is True
        assert resource.config_diff['has_pending_submit_changes'] is True
        assert format_config_diff_fields(resource) == [
            'version: deployed=3.6.0 | pending=3.7.0 | to-submit=3.8.0'
        ]
        assert format_config_diff_fields(resource, 'pendingSubmit') == ['version: to-submit=3.8.0']

    def test_adds_virtual_resource_from_saved_config(self):
        sections = _build_tree_from_raw({})
        pending = {'resources': [{
            'kind': 'TrafficReplay',
            'name': 'replay-new',
            'parameters': {'podReplicas': 2, 'speedupFactor': 1.5},
        }]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        replay_group = group_by_plural(sections, 'trafficreplays')
        assert len(replay_group.resources) == 1
        resource = replay_group.resources[0]
        assert resource.name == 'replay-new'
        assert resource.phase == 'Pending Config'
        assert resource.config_presence == {'deployed': False, 'pending': True}
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_PENDING_SUBMIT) is True
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_DEPLOYED) is False
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_CURRENT_WORKFLOW) is False
        assert 'podReplicas: deployed=<absent> | pending=<absent> | to-submit=2' in format_config_diff_fields(resource)

    def test_adds_virtual_captured_traffic_as_kafka_peer(self):
        sections = _build_tree_from_raw({})
        pending = {'resources': [
            {
                'kind': 'CapturedTraffic',
                'name': 'cap-topic',
                'parameters': {
                    'kafkaClusterName': 'default',
                    'topicName': 'aa',
                },
            },
            {
                'kind': 'KafkaCluster',
                'name': 'default',
                'parameters': {
                    'version': '4.0.0',
                    'auth': {'type': 'none'},
                },
            },
        ]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        buffer_group = group_by_plural(sections, 'kafkaconfigs')
        assert [resource.name for resource in buffer_group.resources] == ['cap-topic', 'default']
        topic = next(resource for resource in buffer_group.resources if resource.name == 'cap-topic')
        assert format_config_diff_fields(topic, CONFIG_MODE_PENDING_SUBMIT) == [
            'kafkaClusterName: to-submit=default',
            'topicName: to-submit=aa',
        ]

    def test_adds_virtual_snapshot_migration_from_saved_config(self):
        sections = _build_tree_from_raw({})
        pending = {'resources': [{
            'kind': 'SnapshotMigration',
            'name': 'snapshot migration: source -> target',
            'parameters': {
                'fromSource': 'source',
                'toTarget': 'target',
            },
        }]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        backfill_group = group_by_plural(sections, 'snapshotmigrations')
        assert len(backfill_group.resources) == 1
        resource = backfill_group.resources[0]
        assert resource.name == 'snapshot migration: source -> target'
        assert resource.phase == 'Pending Config'
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_PENDING_SUBMIT) is True
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_DEPLOYED) is False
        assert format_config_diff_fields(resource) == [
            'fromSource: deployed=<absent> | pending=<absent> | to-submit=source',
            'toTarget: deployed=<absent> | pending=<absent> | to-submit=target',
        ]

    def test_deployed_snapshot_migration_config_diff_uses_concise_defaults(self):
        sections = _build_tree_from_raw({
            'snapshotmigrations': [
                make_cr('snapshotmigrations', 'migration-0', 'Pending', spec={
                    'metadataMigrationAllowLooseVersionMatching': True,
                    'metadataMigrationOtelMetricsCollectorEndpoint': 'http://otel-collector:4317',
                    'documentBackfillPodReplicas': 1,
                    'documentBackfillDocumentsPerBulkRequest': 2147483647,
                    'sourceVersion': 'ES 7.10',
                    'sourceLabel': 'source',
                }),
            ],
        })
        submitted = {'resources': [{
            'kind': 'SnapshotMigration',
            'name': 'migration-0',
            'parameters': {},
        }]}

        apply_config_overlays(sections, submitted_resolved_config=submitted)

        resource = group_by_plural(sections, 'snapshotmigrations').resources[0]
        lines = format_config_diff_fields(resource)
        assert lines == [
            'documentBackfillPodReplicas: deployed=1 | pending=<absent> | to-submit=<absent>',
            'sourceVersion: deployed=ES 7.10 | pending=<absent> | to-submit=<absent>',
        ]

    def test_hides_pending_only_defaulted_and_generated_fields(self):
        sections = _build_tree_from_raw({})
        pending = {'resources': [{
            'kind': 'TrafficReplay',
            'name': 'replay-new',
            'parameters': {
                'dependsOn': ['capture'],
                'podReplicas': 1,
                'speedupFactor': 2,
            },
            'parameterProvenance': {
                'dependsOn': {'path': ['dependsOn'], 'presence': 'generated', 'value': ['capture']},
                'podReplicas': {'path': ['podReplicas'], 'presence': 'defaulted', 'value': 1, 'defaultValue': 1},
                'speedupFactor': {'path': ['speedupFactor'], 'presence': 'authored', 'value': 2},
            },
        }]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        resource = group_by_plural(sections, 'trafficreplays').resources[0]
        assert format_config_diff_fields(resource) == [
            'speedupFactor: deployed=<absent> | pending=<absent> | to-submit=2'
        ]
        assert resource_config_change_summary(sections)['to_submit'] == 1

    def test_counts_default_only_pending_resource_as_to_submit(self):
        sections = _build_tree_from_raw({})
        pending = {'resources': [{
            'kind': 'TrafficReplay',
            'name': 'replay-new',
            'parameters': {'podReplicas': 1},
            'parameterProvenance': {
                'podReplicas': {'path': ['podReplicas'], 'presence': 'defaulted', 'value': 1, 'defaultValue': 1},
            },
        }]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        resource = group_by_plural(sections, 'trafficreplays').resources[0]
        assert format_config_diff_fields(resource) == []
        assert resource_config_change_summary(sections) == {'pending': 0, 'to_submit': 1, 'resources': 1}

    def test_adds_partial_loose_resource_and_clears_not_configured_placeholder(self):
        sections = _build_tree_from_raw({})
        capture_group = group_by_plural(sections, 'captureproxies')
        capture_group.not_configured = True
        pending = {'resources': [{
            'kind': 'CaptureProxy',
            'name': 'capture-new',
            'parameters': {'dependsOn': ['capture-new-topic']},
            'diagnostics': [{
                'severity': 'required',
                'path': ['traffic', 'proxies', 'capture-new', 'proxyConfig'],
                'message': 'Invalid input: expected object, received undefined',
            }],
        }]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        assert capture_group.not_configured is False
        assert len(capture_group.resources) == 1
        resource = capture_group.resources[0]
        assert resource.name == 'capture-new'
        assert resource.phase == 'Pending Config'
        assert resource.diagnostics == [{
            'severity': 'required',
            'path': ['traffic', 'proxies', 'capture-new', 'proxyConfig'],
            'message': 'Invalid input: expected object, received undefined',
        }]
        assert format_resource_diagnostics(resource) == [{
            'severity': 'required',
            'label': (
                'required: traffic.proxies.capture-new.proxyConfig: '
                'Invalid input: expected object, received undefined'
            ),
        }]

    def test_attaches_dependencies_after_pending_resources_are_added(self):
        sections = _build_tree_from_raw({})
        pending = {'resources': [
            {
                'kind': 'CapturedTraffic',
                'name': 'p2-topic',
                'parameters': {},
            },
            {
                'kind': 'CaptureProxy',
                'name': 'p2',
                'parameters': {'dependsOn': ['p2-topic']},
            },
            {
                'kind': 'DataSnapshot',
                'name': 'source-snap1',
                'parameters': {'dependsOn': ['p2']},
            },
            {
                'kind': 'SnapshotMigration',
                'name': 'source-target-snap1-migration-0',
                'parameters': {'dependsOn': ['source-snap1']},
            },
        ]}

        apply_config_overlays(sections, pending_resolved_config=pending)

        proxy = group_by_plural(sections, 'captureproxies').resources[0]
        snapshot = group_by_plural(sections, 'datasnapshots').resources[0]
        migration = group_by_plural(
            sections,
            'snapshotmigrations',
        ).resources[0]
        assert proxy.dependency_states == [{
            'name': 'p2-topic',
            'phase': PENDING_CONFIG_PHASE,
            'plural': 'capturedtraffics',
        }]
        assert snapshot.dependency_states == [{
            'name': 'p2',
            'phase': PENDING_CONFIG_PHASE,
            'plural': 'captureproxies',
        }]
        assert migration.dependency_states == [{
            'name': 'source-snap1',
            'phase': PENDING_CONFIG_PHASE,
            'plural': 'datasnapshots',
        }]

    def test_existing_resource_absent_from_saved_config_is_marked_for_delete(self):
        resource = make_resource('trafficreplays', name='replay-old', spec={'podReplicas': 2})
        sections = [ResourceSection(name='Live Traffic Migration', groups=[
            ResourceGroup(plural='trafficreplays', display_name='Replay', resources=[resource])
        ])]
        pending = {'resources': []}

        apply_config_overlays(sections, pending_resolved_config=pending)

        assert resource.config_presence == {'deployed': True, 'pending': False}
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_DEPLOYED) is True
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_PENDING_SUBMIT) is False
        assert format_config_diff_fields(resource) == [
            'podReplicas: deployed=2 | pending=2 | to-submit=<absent>'
        ]

    def test_existing_resource_absent_from_submitted_config_is_marked_for_delete(self):
        resource = make_resource('trafficreplays', name='replay-old', spec={'podReplicas': 2})
        sections = [ResourceSection(name='Live Traffic Migration', groups=[
            ResourceGroup(plural='trafficreplays', display_name='Replay', resources=[resource])
        ])]
        submitted = {'resources': []}

        apply_config_overlays(sections, submitted_resolved_config=submitted)

        assert resource.config_presence == {'deployed': True, 'submitted': False}
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_DEPLOYED) is True
        assert resource_visible_in_config_mode(resource, CONFIG_MODE_CURRENT_WORKFLOW) is False
        assert format_config_diff_fields(resource) == [
            'podReplicas: deployed=2 | pending=<absent> | to-submit=<absent>'
        ]

    def test_adds_virtual_source_config_from_console_resources(self):
        sections = _build_tree_from_raw({})
        submitted_console = {'sources': [{
            'refName': 'legacy',
            'clientConfig': {'endpoint': 'https://old.example.com', 'allow_insecure': False},
        }]}
        pending_console = {'sources': [{
            'refName': 'legacy',
            'clientConfig': {'endpoint': 'https://new.example.com', 'allow_insecure': False},
        }]}

        apply_config_overlays(
            sections,
            submitted_console_config=submitted_console,
            pending_console_config=pending_console,
        )

        config_section = sections[0]
        assert config_section.name == 'Sources'
        source_group = group_by_plural(sections, 'sourceconfigs')
        resource = source_group.resources[0]
        assert resource.name == 'legacy'
        assert resource.plural == 'sourceconfigs'
        assert format_config_diff_fields(resource) == [
            'endpoint: deployed=<absent> | pending=https://old.example.com | to-submit=https://new.example.com'
        ]

    def test_managed_kafka_changes_stay_on_kafka_cluster_resource(self):
        sections = _build_tree_from_raw({})
        deployed_console = {'kafkas': [{
            'refName': 'default',
            'runtime': {
                'type': 'strimzi',
                'clusterName': 'default',
                'authType': 'none',
                'listenerName': 'plain',
            },
        }]}
        pending = {'resources': [{
            'kind': 'KafkaCluster',
            'name': 'default',
            'parameters': {'auth': {'type': 'scram-sha-512'}},
            'parameterProvenance': {
                'auth.type': {
                    'sourcePath': ['traffic', 'kafkaClusters', 'default', 'autoCreate', 'auth', 'type'],
                    'presence': 'authored',
                },
            },
        }]}

        apply_config_overlays(
            sections,
            deployed_console_config=deployed_console,
            pending_resolved_config=pending,
        )

        resource = group_by_plural(sections, 'kafkaconfigs').resources[0]
        assert format_config_diff_fields(resource) == [
            'type: deployed=<absent> | pending=<absent> | to-submit=scram-sha-512',
        ]
        assert format_config_diff_fields(resource, CONFIG_MODE_PENDING_SUBMIT) == [
            'type: to-submit=scram-sha-512',
        ]

    def test_external_kafka_config_remains_virtual_connection(self):
        sections = _build_tree_from_raw({})
        pending_console = {'kafkas': [{
            'refName': 'external',
            'runtime': {
                'type': 'direct',
                'clientConfig': {
                    'broker_endpoints': 'broker.example.com:9093',
                    'scram': {'username': 'migration-app'},
                },
                'secretName': 'external-user',
                'caSecretName': 'external-ca',
            },
            'displayFields': ['type', 'clientConfig.broker_endpoints', 'secretName', 'caSecretName'],
        }]}

        apply_config_overlays(sections, pending_console_config=pending_console)

        resource = group_by_plural(sections, 'kafkaconfigs').resources[0]
        assert resource.name == 'external'
        assert resource.phase == 'Pending Config'
        assert format_config_diff_fields(resource) == [
            'type: deployed=<absent> | pending=<absent> | to-submit=direct',
            'broker_endpoints: deployed=<absent> | pending=<absent> | to-submit=broker.example.com:9093',
            'secretName: deployed=<absent> | pending=<absent> | to-submit=external-user',
            'caSecretName: deployed=<absent> | pending=<absent> | to-submit=external-ca',
        ]

    def test_virtual_source_config_labels_use_authored_config_paths(self):
        sections = _build_tree_from_raw({})
        pending_console = {'sources': [{
            'refName': 'source',
            'clientConfig': {
                'allow_insecure': True,
                'basic_auth': {'k8s_secret_name': 'source-creds'},
            },
            'parameterProvenance': {
                'allow_insecure': {
                    'path': ['allow_insecure'],
                    'value': True,
                    'presence': 'authored',
                    'sourcePath': ['sourceClusters', 'source', 'allowInsecure'],
                },
                'basic_auth.k8s_secret_name': {
                    'path': ['basic_auth', 'k8s_secret_name'],
                    'value': 'source-creds',
                    'presence': 'authored',
                    'sourcePath': ['sourceClusters', 'source', 'authConfig', 'basic', 'secretName'],
                },
            },
        }]}

        apply_config_overlays(sections, pending_console_config=pending_console)

        resource = group_by_plural(sections, 'sourceconfigs').resources[0]
        assert format_config_diff_fields(resource) == [
            'allowInsecure: deployed=<absent> | pending=<absent> | to-submit=true',
            'authConfig.basic.secretName: deployed=<absent> | pending=<absent> | to-submit=source-creds',
        ]

    def test_virtual_source_config_shows_required_diagnostic_path_as_field(self):
        sections = _build_tree_from_raw({})
        pending_console = {'sources': [{
            'refName': 'source',
            'clientConfig': {
                'allow_insecure': False,
                'version': 'ES 7.10',
            },
            'diagnostics': [{
                'severity': 'required',
                'path': ['sourceClusters', 'source', 'endpoint'],
                'message': (
                    'Source endpoint is required because snapshotMigrationConfigs[0], '
                    'traffic.proxies.cap references this source.'
                ),
            }],
        }]}

        apply_config_overlays(sections, pending_console_config=pending_console)

        resource = group_by_plural(sections, 'sourceconfigs').resources[0]
        assert format_config_diff_fields(resource) == [
            'endpoint: deployed=<absent> | pending=<absent> | to-submit=<absent>',
            'allow_insecure: deployed=<absent> | pending=<absent> | to-submit=false',
            'version: deployed=<absent> | pending=<absent> | to-submit=ES 7.10',
        ]
        assert format_resource_diagnostics(resource) == [{
            'severity': 'required',
            'label': (
                'required: sourceClusters.source.endpoint: Source endpoint is required because '
                'snapshotMigrationConfigs[0], traffic.proxies.cap references this source.'
            ),
        }]
        assert resource_config_change_summary(sections) == {'pending': 0, 'to_submit': 1, 'resources': 1}

    def test_virtual_source_config_shows_partial_consumer_adoption(self):
        sections = _build_tree_from_raw({
            'captureproxies': [
                make_cr('captureproxies', 'cap', 'Ready', status={'configChecksum': 'new'}),
                make_cr('captureproxies', 'c2', 'Ready', status={'configChecksum': 'old'}),
            ],
        })
        deployed_console = {'sources': [{
            'refName': 'source',
            'clientConfig': {'endpoint': 'https://new.example.com'},
            'consumers': [
                {'kind': 'CaptureProxy', 'name': 'cap', 'configChecksum': 'new'},
                {'kind': 'CaptureProxy', 'name': 'c2', 'configChecksum': 'new'},
            ],
        }]}

        apply_config_overlays(sections, deployed_console_config=deployed_console)

        source_group = group_by_plural(sections, 'sourceconfigs')
        resource = source_group.resources[0]
        assert resource.phase == 'Deployed Config'
        assert resource.config_presence == {'deployed': True}
        assert resource.virtual_adoption['status'] == 'partial'
        assert format_rollout_status_suffix(resource.virtual_adoption['status']) == ' (rollout partial)'

    def test_virtual_source_config_prioritizes_errored_consumers(self):
        sections = _build_tree_from_raw({
            'captureproxies': [
                make_cr('captureproxies', 'cap', 'Ready', status={'configChecksum': 'new'}),
                make_cr('captureproxies', 'c2', 'Error', status={'configChecksum': 'old'}),
            ],
        })
        deployed_console = {'sources': [{
            'refName': 'source',
            'clientConfig': {'endpoint': 'https://new.example.com'},
            'consumers': [
                {'kind': 'CaptureProxy', 'name': 'cap', 'configChecksum': 'new'},
                {'kind': 'CaptureProxy', 'name': 'c2', 'configChecksum': 'new'},
            ],
        }]}

        apply_config_overlays(sections, deployed_console_config=deployed_console)

        resource = group_by_plural(sections, 'sourceconfigs').resources[0]
        assert resource.virtual_adoption['status'] == 'error'
        assert format_rollout_status_suffix(resource.virtual_adoption['status']) == ' (rollout error)'


# --- format_live_status ---

class TestFormatDependencyLine:
    def test_pending_dependency_renders_waiting_for(self):
        resource = make_resource(
            'datasnapshots',
            phase='Pending',
            depends_on=['cap'],
        )
        resource.dependency_states = [
            {'name': 'cap', 'phase': 'Pending', 'plural': 'captureproxies'}
        ]

        assert format_dependency_line(resource) == 'Waiting for: cap (Pending)'

    def test_ready_dependency_is_not_rendered_as_blocking(self):
        resource = make_resource(
            'captureproxies',
            phase='Pending',
            depends_on=['cap-topic'],
        )
        resource.dependency_states = [
            {'name': 'cap-topic', 'phase': 'Ready', 'plural': 'capturedtraffics'}
        ]

        assert format_dependency_line(resource) is None

    def test_unknown_dependency_keeps_depends_on_label(self):
        resource = make_resource(
            'datasnapshots',
            phase='Pending',
            depends_on=['cap'],
        )

        assert format_dependency_line(resource) == 'Depends on: cap'


class TestFormatApprovalGateLine:
    def test_approval_target_ref_parses_vapretry_gate_name(self):
        node = {
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'capturedtraffic.cap-topic.vapretry'}]},
        }

        assert approval_target_ref(node) == ('capturedtraffics', 'cap-topic')

    def test_running_approval_renders_blocked_reason(self):
        resource = make_resource('captureproxies', name='cap', phase='Error')
        resource.workflow_progress = [{
            'id': 'gate-1',
            'display_name': 'CaptureProxy: cap',
            'phase': 'Running',
            'type': 'Pod',
            'is_approval': True,
            'denial_reason': 'Impossible: listenPort cannot be changed.',
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'captureproxy.cap.vapretry'}]},
            'children': [],
        }]

        assert format_approval_gate_line(resource) == 'BLOCKED: Impossible: listenPort cannot be changed.'

    def test_running_approval_for_different_resource_is_ignored(self):
        resource = make_resource('captureproxies', name='cap', phase='Error')
        resource.workflow_progress = [{
            'id': 'gate-1',
            'display_name': 'CapturedTraffic: cap-topic',
            'phase': 'Running',
            'type': 'Pod',
            'is_approval': True,
            'denial_reason': 'Impossible: kafkaBrokers cannot be changed.',
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'capturedtraffic.cap-topic.vapretry'}]},
            'children': [],
        }]

        assert active_approval_node(resource) is None
        assert format_approval_gate_line(resource) is None

    def test_running_approval_without_reason_renders_required(self):
        resource = make_resource('captureproxies', name='cap', phase='Pending')
        resource.workflow_progress = [{
            'id': 'gate-1',
            'display_name': 'CaptureProxy: cap',
            'phase': 'Running',
            'type': 'Pod',
            'is_approval': True,
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'captureproxy.cap.vapretry'}]},
            'children': [],
        }]

        assert format_approval_gate_line(resource) == 'BLOCKED: approval required'


class TestFormatLiveStatus:
    def test_backfill_running_shows_progress(self):
        resource = make_resource('snapshotmigrations', status={
            'documentBackfill': {
                'phase': 'Running',
                'summary': {
                    'percentageCompleted': 45.5,
                    'shardsTotal': 10,
                    'shardsMigrated': 4,
                    'shardsInProgress': 2,
                    'shardsWaiting': 4,
                    'etaMs': 381000,
                },
                'updatedAt': '2026-06-01T12:00:00Z',
            }
        })
        result = format_live_status(resource)
        assert result is not None
        summary, details = result
        assert 'Backfill status:' in summary
        assert '46%' in summary
        assert 'shards 4/10' in summary
        assert 'ETA' in summary
        assert any('phase: Running' in d for d in details)
        assert any('shards in progress: 2' in d for d in details)

    def test_paused_backfill_keeps_the_recovery_action_alongside_progress(self):
        from console_link.workflow.tree_utils import _format_snapshot_migration_backfill_status
        action = ('Backfill paused. Raise memoryScaling.maxMemory with workflow configure edit, '
                  'then run workflow submit.')
        backfill = {'phase': 'Paused', 'message': action, 'summary': {'shardsTotal': 4, 'shardsMigrated': 2}}
        resource = make_resource('snapshotmigrations', status={'documentBackfill': backfill})
        summary, _ = format_live_status(resource)
        for rendered in [summary, _format_snapshot_migration_backfill_status(backfill)]:
            assert action in rendered
            assert 'shards 2/4' in rendered

    def test_backfill_completed(self):
        resource = make_resource('snapshotmigrations', status={
            'documentBackfill': {
                'phase': 'Completed',
                'summary': {
                    'percentageCompleted': 100,
                    'shardsTotal': 10,
                    'shardsMigrated': 10,
                    'started': '2026-06-01T10:00:00Z',
                    'finished': '2026-06-01T11:00:00Z',
                },
            }
        })
        summary, details = format_live_status(resource)
        assert '100%' in summary
        assert any('started:' in d for d in details)
        assert any('finished:' in d for d in details)

    def test_snapshot_creation_status(self):
        resource = make_resource('datasnapshots', status={
            'snapshotCreation': {
                'phase': 'Running',
                'summary': {'shardsTotal': 20, 'shardsSuccessful': 15, 'shardsFailed': 1,
                            'dataProcessed': 512, 'dataProcessedUnit': 'MiB'},
                'updatedAt': '2026-06-01T12:00:00Z',
            }
        })
        summary, details = format_live_status(resource)
        assert 'Snapshot status:' in summary
        assert 'shards 15/20' in summary
        assert any('shards failed: 1' in d for d in details)
        assert any('data processed: 512 MiB' in d for d in details)

    def test_capture_proxy_endpoint(self):
        resource = make_resource('captureproxies', status={
            'loadBalancerEndpoint': 'abc123.elb.amazonaws.com',
        })
        summary, details = format_live_status(resource)
        assert 'endpoint: abc123.elb.amazonaws.com' in summary
        assert details == []

    def test_no_status_returns_none(self):
        resource = make_resource('snapshotmigrations', status={})
        assert format_live_status(resource) is None

    def test_empty_backfill_summary_returns_none(self):
        resource = make_resource('snapshotmigrations', status={
            'documentBackfill': {'summary': {}}
        })
        assert format_live_status(resource) is None


# --- maybe_rewrite_wait_step ---

class TestMaybeRewriteWaitStep:
    def test_rewrite_wait_with_resource_name(self):
        step = {
            'display_name': 'waitForDataSnapshot(0:configChecksum:abc,resourceName:my-snap)',
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'my-snap'}]},
        }
        result = maybe_rewrite_wait_step(step)
        assert result['display_name'] == 'Waiting for: my-snap'

    def test_rewrite_waitIndefinitely_with_resource_name(self):
        step = {
            'display_name': 'waitIndefinitelyForSnapshotMigrationDeps(0:resourceName:backfill)',
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'backfill'}]},
        }
        result = maybe_rewrite_wait_step(step)
        assert result['display_name'] == 'Waiting for: backfill'

    def test_non_wait_step_unchanged(self):
        step = {'display_name': 'readSnapshotName', 'inputs': {'parameters': []}}
        result = maybe_rewrite_wait_step(step)
        assert result['display_name'] == 'readSnapshotName'

    def test_approval_node_not_rewritten(self):
        step = {
            'display_name': 'waitForUserApproval',
            'templateRef': {'name': 'resource-management', 'template': 'waitforuserapproval'},
            'inputs': {'parameters': [{'name': 'resourceName', 'value': 'test'}]},
        }
        result = maybe_rewrite_wait_step(step)
        assert result['display_name'] == 'waitForUserApproval'

    def test_wait_without_resource_name_strips_params(self):
        step = {
            'display_name': 'waitForSomething(0:param:value)',
            'inputs': {'parameters': []},
        }
        result = maybe_rewrite_wait_step(step)
        assert result['display_name'] == 'waitForSomething'


# --- has_notable_steps / collect_notable_steps ---

class TestNotableSteps:
    def test_running_step_is_notable(self):
        steps = [{'phase': 'Running', 'display_name': 'step1'}]
        assert has_notable_steps(steps) is True
        assert len(collect_notable_steps(steps)) == 1

    def test_succeeded_step_not_notable(self):
        steps = [{'phase': 'Succeeded', 'display_name': 'step1'}]
        assert has_notable_steps(steps) is False
        assert collect_notable_steps(steps) == []

    def test_nested_notable_child_lifts_up(self):
        steps = [{'phase': 'Succeeded', 'display_name': 'parent', 'children': [
            {'phase': 'Failed', 'display_name': 'child'}
        ]}]
        assert has_notable_steps(steps) is True
        notable = collect_notable_steps(steps)
        assert len(notable) == 1
        assert notable[0]['display_name'] == 'child'

    def test_failed_step_is_notable(self):
        steps = [{'phase': 'Failed', 'display_name': 'broken'}]
        assert has_notable_steps(steps) is True


class TestFindLastSucceeded:
    def test_returns_most_recent(self):
        steps = [
            {'phase': 'Succeeded', 'display_name': 'a', 'finished_at': '2026-01-01T10:00:00Z'},
            {'phase': 'Succeeded', 'display_name': 'b', 'finished_at': '2026-01-01T11:00:00Z'},
            {'phase': 'Running', 'display_name': 'c'},
        ]
        result = find_last_succeeded(steps)
        assert result['display_name'] == 'b'

    def test_returns_none_when_no_succeeded(self):
        steps = [{'phase': 'Running', 'display_name': 'c'}]
        assert find_last_succeeded(steps) is None


# --- mark_not_configured_groups ---

class TestMarkNotConfiguredGroups:
    def test_marks_skipped_groups(self):
        sections = _build_tree_from_raw({})
        filtered_tree = [
            {'display_name': 'createKafka', 'phase': 'Skipped'},
            {'display_name': 'createProxy', 'phase': 'Skipped'},
        ]
        mark_not_configured_groups(sections, filtered_tree)
        # Buffer and captureproxies should be marked
        capture_group = group_by_plural(sections, 'captureproxies')
        kafka_group = group_by_plural(sections, 'kafkaconfigs')
        assert capture_group.not_configured is True
        assert kafka_group.not_configured is True

    def test_non_skipped_groups_not_marked(self):
        sections = _build_tree_from_raw({})
        filtered_tree = [{'display_name': 'createKafka', 'phase': 'Running'}]
        mark_not_configured_groups(sections, filtered_tree)
        kafka_group = group_by_plural(sections, 'kafkaconfigs')
        assert kafka_group.not_configured is False

    def test_empty_filtered_tree_no_op(self):
        sections = _build_tree_from_raw({})
        mark_not_configured_groups(sections, [])
        for s in sections:
            for g in s.groups:
                assert g.not_configured is False


class TestPhaseSymbols:
    # Long-lived and terminal phases from statusSchemaFor in
    # orchestrationSpecs/packages/schemas/src/generateMigrationResources.ts.
    # Approval gates are not rendered in the resource tree.
    RESOURCE_PHASES = ['Created', 'Pending', 'Paused', 'Ready', 'Completed', 'Deleting', 'Error']

    def test_symbols_cover_resource_phases(self):
        assert set(self.RESOURCE_PHASES).issubset(PHASE_SYMBOLS)

    def test_rendered_label_uses_phase_symbol(self):
        unknown_symbol = PHASE_SYMBOLS['Unknown'][0]
        for phase in self.RESOURCE_PHASES:
            tree = Tree('root')
            _render_resource(tree, make_resource(phase=phase), show_live_status=False)
            label = str(tree.children[0].label)
            assert PHASE_SYMBOLS[phase][0] in label, phase
            assert unknown_symbol not in label, phase
