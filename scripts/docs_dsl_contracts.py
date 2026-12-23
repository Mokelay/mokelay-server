"""Read the authored contracts before the deployment URL/envelope transformation.

Generating DSL from the rendered client catalog would duplicate parameters and
wrap results again each time documentation is rebuilt.
"""
from pathlib import Path
import importlib.util
import sys

def authored(design:Path):
    root=design/'docs'
    spec=importlib.util.spec_from_file_location('_docs_authoring',root/'api.py')
    api=importlib.util.module_from_spec(spec)
    sys.path.insert(0,str(root))
    previous=sys.modules.pop('content',None)
    try:
        spec.loader.exec_module(api)
        api.write=lambda *_:None
        oa,operations=api.build()
    finally:
        sys.path.pop(0)
        sys.modules.pop('content',None)
        if previous is not None:sys.modules['content']=previous
    schemas=oa['components']['schemas']
    for op in operations:
        op['parameters']=oa['paths'][op['path']][op['method']]['parameters']
        op['request_schema']=schemas.get(op['request'])
        op['response_schema']=schemas.get(op['response'])
    return schemas,{op['operation_id']:op for op in operations}
