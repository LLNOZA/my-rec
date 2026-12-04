# 文字誤り率（CER）。句読点・空白・記号を除き、漢数字は算用数字に揃えて比べる
import json,sys,re
ref={l.split('\t')[0]:l.rstrip('\n').split('\t')[2] for l in open('sentences.tsv',encoding='utf-8')}
kan={'一':'1','二':'2','三':'3','四':'4','五':'5','六':'6','七':'7','八':'8','九':'9'}
def norm(s):
    s=s.replace('十五','15')
    s=''.join(kan.get(c,c) for c in s)
    return re.sub(r'[\s、。，．,.？?！!「」]','',s)
def lev(a,b):
    p=list(range(len(b)+1))
    for i,ca in enumerate(a,1):
        c=[i]
        for j,cb in enumerate(b,1): c.append(min(p[j]+1,c[j-1]+1,p[j-1]+(ca!=cb)))
        p=c
    return p[-1]
d=json.load(open(sys.argv[1])); E=N=0
for r in sorted(d['results'],key=lambda r:r['file']):
    k=r['file'].replace('.wav','').strip()
    if k not in ref: continue
    a,b=norm(ref[k]),norm(r['text']); e=lev(a,b); E+=e; N+=len(a)
    print(f"{k} CER {e/len(a):5.1%}  {r['text']}")
print(f"合計 CER {E/N:.1%}（{E}/{N}文字）")
