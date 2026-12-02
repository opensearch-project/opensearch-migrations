"""Exercise the monitor's worker census and the tier policy passed through a resubmission."""
import base64
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys

import pytest
from kubernetes.client.rest import ApiException

from console_link.models import backfill_rfs


SCRIPTS = (Path(__file__).resolve().parents[4] / 'orchestrationSpecs/packages/'
           'migration-workflow-templates/resources/scripts')


def resolve_tier_config(tmp_path, old_tiers, configured, max_total_pods=None):
    previous = tmp_path / 'previous.json'
    policy = {'data': {'policy.json': json.dumps({'tierTable': old_tiers})}}
    previous.write_text(json.dumps(policy) if old_tiers else '')
    table = tmp_path / 'tier-policy.json'
    scaling = {'tiers': configured}
    if max_total_pods is not None:
        scaling['max_total_pods'] = max_total_pods
    config = {'backfill': {'reindex_from_snapshot': {'backfill_session_name': 'session',
                                                     'memory_scaling': scaling}}}
    encoded = base64.b64encode(json.dumps(config).encode()).decode()
    output = subprocess.check_output([sys.executable, SCRIPTS / 'resolveRfsTierTable.py', previous, table],
                                     env={**os.environ, 'CONSOLE_CONFIG_BASE64': encoded, 'POD_REPLICAS': '6'})
    resolved = json.loads(table.read_text())
    config['backfill']['reindex_from_snapshot']['memory_scaling'] = resolved
    assert json.loads(base64.b64decode(output)) == config
    if len(resolved['tiers']) > 1 or max_total_pods is not None:
        assert resolved['max_total_pods'] == (max_total_pods if max_total_pods is not None else 6)
    else:
        assert 'max_total_pods' not in resolved
    return resolved['tiers']


def test_monitor_and_manifest_renderer_use_the_same_stable_tier_numbers(tmp_path):
    initial = resolve_tier_config(tmp_path, [], ['1Gi', '2400Mi'])
    assert initial == ['1Gi', '2400Mi']
    raised = resolve_tier_config(tmp_path, initial, ['1024Mi', '3Gi'])
    assert raised == ['1Gi', '2400Mi', '3Gi']
    assert resolve_tier_config(tmp_path, raised, ['1Gi', '3072Mi']) == raised
    assert resolve_tier_config(tmp_path, raised, ['1Gi', '4Gi', '8Gi']) == [*raised, '4Gi', '8Gi']


@pytest.mark.parametrize('budget', [None, 2])
def test_extend_single_tier_without_renumbering_or_lowering_the_ceiling(tmp_path, budget):
    assert resolve_tier_config(tmp_path, [], ['4Gi'], budget) == ['4Gi']
    assert resolve_tier_config(tmp_path, ['4Gi'], ['4096Mi'], budget) == ['4Gi']
    assert resolve_tier_config(tmp_path, ['4Gi'], ['4096Mi', '8Gi'], budget) == ['4Gi', '8Gi']
    assert resolve_tier_config(tmp_path, ['4Gi', '8Gi'], ['8Gi'], budget) == ['4Gi', '8Gi']
    with pytest.raises(subprocess.CalledProcessError):
        resolve_tier_config(tmp_path, ['4Gi', '8Gi'], ['4Gi', '6Gi'])


@pytest.mark.parametrize('runnable', [0, 2])
def test_above_limit_demand_cannot_displace_runnable_work_or_keep_workers_alive(mocker, runnable):
    sweep = runpy.run_path(str(SCRIPTS / 'rfsTierSweep.py'))
    gather = sweep['gather_coordinator_state']

    def census(cluster, index, body):
        assert {'range': {'requiredMemoryTier': {'gte': 2}}} in body['query']['bool']['must_not']
        assert body['aggs']['byTier']['terms']['missing'] == 0
        buckets = [{'key': 0, 'doc_count': runnable, 'waiting': {'doc_count': runnable},
                    'neverAttempted': {'doc_count': 0}}] if runnable else []
        return {'_shards': {'failed': 0}, 'aggregations': {'byTier': {'buckets': buckets}}}

    mocker.patch.dict(gather.__globals__, coordinator_search=census)
    mocker.patch.object(backfill_rfs, 'live_lease_holders_by_tier', return_value={})
    tiers, holders = gather(None, 'work', 2)
    sweep['resolve_lease_holders'](tiers, holders, set())
    for tier in tiers:
        tier.update(currentReplicas=2)
    allocation = sweep['compute_allocation']({'maxTotalPods': 2, 'tiers': tiers})
    assert allocation['replicas'] == {'0': runnable, '1': 0}


@pytest.mark.parametrize('initial', [0, 4])
def test_workflow_sets_replicas_only_at_creation_and_refreshes_other_fields(mocker, initial):
    script = runpy.run_path(str(SCRIPTS / 'applyRfsTierDeployment.py'))
    api = mocker.Mock()
    kubectl = mocker.patch.object(subprocess, 'run')

    def manifest(level):
        return {'metadata': {'name': 'worker'}, 'spec': {'replicas': initial, 'template': {
            'spec': {'containers': [{'name': 'worker', 'env': [{'name': 'LOG_LEVEL', 'value': level}]}]}}}}

    script['apply_deployment'](api, 'ma', manifest('INFO'))
    created = api.create_namespaced_deployment.call_args.args[1]
    assert created['spec']['replicas'] == initial
    recorded = json.loads(created['metadata']['annotations'][script['LAST_APPLIED']])
    assert 'replicas' not in recorded['spec']
    kubectl.assert_not_called()

    api.create_namespaced_deployment.side_effect = ApiException(status=409)
    script['apply_deployment'](api, 'ma', manifest('DEBUG'))
    applied = json.loads(kubectl.call_args.kwargs['input'])
    assert 'replicas' not in applied['spec']
    assert applied['spec']['template'] == manifest('DEBUG')['spec']['template']
