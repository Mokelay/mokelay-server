"""Common v2 JSON builders for Messenger realtime and device jobs."""
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1] / 'server/assets/lark'
F = ROOT / 'apis/fragment'
DB = 'Lark'
TX = {'datasource': DB, 'isolationLevel': 'read committed', 'retries': 0}
ROOT_TX = {**TX, 'mode': 'root'}
UUID = {'type': 'string', 'format': 'uuid'}
ID = {'type': 'string', 'pattern': '^[1-9][0-9]{0,18}$'}


def save(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, ensure_ascii=False, indent=2) + '\n')


def original(name):
    return json.loads((F / (name + '.json')).read_text())


def obj(fields):
    return dict(type='object', properties=fields, required=list(fields), additionalProperties=False)


def t(path, *processors):
    return {'template': '{{' + path + '}}', **({'processors': list(processors)} if processors else {})}


def p(name, param):
    return {'processor': name, 'param': param}


def eq(path, value):
    return t(path, p('compare', {'type': 'strict', 'operator': 'eq', 'value': value}))


def cond(key, value, op='EQ'):
    return dict(group=False, fieldName=key, fieldValue=value, conditionType=op)


def node(name, fn, inputs, outputs=()):
    return dict(uuid=name, functionName=fn, inputs=inputs, outputs=list(outputs))


def branch(name, condition, yes, no):
    return dict(uuid=name, type='controller', functionName='if_controller', inputs={'value': condition},
                nodes=[dict(uuid=name + suffix, value=value, nextBlock=target)
                       for suffix, value, target in [('_yes', True, yes), ('_no', False, no)]])


def call(name, leaf, **params):
    return node(name, 'executeFragment', dict(fragmentUuid=leaf, params=params), ['result'])


def check(name, condition, code='SESSION_REVOKED'):
    return node(name, 'assert', dict(condition=condition, code=code))


def exists(name, code='SESSION_REVOKED'):
    return check(name + '_exists', t('blocks.' + name + '.outputs.data', 'not_null'), code)


def clock(name='clock'):
    return node(name, 'callDbFunction', dict(datasource=DB, functionName='feishu_admin.current_database_time',
                                            args=[], mode='read', fields=['at'], limit=1), ['data'])


def read(name, table, fields, conditions, lock='share'):
    return node(name, 'read', dict(datasource=DB, table='feishu_admin.' + table, fields=fields.split(),
                                   conditions=conditions, **({'lock': lock} if lock else {})), ['data'])


def graph(nodes):
    blocks = [{'uuid': 'starter'}, *nodes]
    for i, block in enumerate(blocks):
        if 'nodes' not in block and 'nextBlock' not in block:
            block['nextBlock'] = blocks[i + 1]['uuid'] if i + 1 < len(blocks) else None
    return blocks


def leaf(name, fields, result, nodes, response=None, *, responses=None, tx=TX):
    save(F / (name + '.json'), dict(schemaVersion=2, module=name.split('__')[0], uuid=name, fragment=True,
                                    params=list(fields), inputSchema=obj(fields), blocks=graph(nodes),
                                    resultSchema=result, **({'transaction': tx} if tx else {}),
                                    **({'responses': responses} if responses else {'response': response})))


def result(block):
    return t('blocks.' + block + '.outputs.result')


def values(block, keys):
    return {key: t('blocks.' + block + '.outputs.result.' + key) for key in keys}

