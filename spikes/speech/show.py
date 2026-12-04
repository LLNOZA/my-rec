import json,sys
d=json.load(open(sys.argv[1])); print('mode',d['mode'],'wall',round(d['wallSeconds'],1))
for r in sorted(d['results'],key=lambda r:r['file']): print(r['file'],round(r['seconds'],2),r.get('error') or r['text'])
